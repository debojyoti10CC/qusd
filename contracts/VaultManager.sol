// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {QUSD} from "./QUSD.sol";
import {StabilityPool} from "./StabilityPool.sol";
import {PQOracle} from "./PQOracle.sol";
import {PQAuth} from "./lib/PQAuth.sol";

/// @title VaultManager: collateralized vaults that mint qUSD.
/// @notice Liquity-style design: lock collateral, borrow qUSD down to a 110%
/// collateral ratio; unhealthy vaults are liquidated into the StabilityPool,
/// and any debt the pool cannot absorb is redistributed to the other vaults;
/// anyone can redeem qUSD for $1 of collateral, which holds the peg.
///
/// Q-Day protection: on QoreChain an EVM account's classical (ECDSA) key works
/// inside an open EVM window. If that key leaks, it must not be able to drain
/// a vault. So every outflow (withdraw collateral, borrow, close) by a plain
/// ECDSA transaction is capped per day in USD, screened by QoreChain's AI
/// anomaly precompile, and can be switched off entirely (lockdown). Anything
/// beyond that needs an ML-DSA-87 signature by the owner, verified on chain
/// with pqcVerify, and can be relayed by anyone (gasless).
contract VaultManager is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant DECIMAL_PRECISION = 1e18;
    uint256 public constant MCR = 1.1e18; // 110%
    uint256 public constant MIN_DEBT = 10e18;
    uint256 public constant BORROW_FEE_BPS = 50; // 0.5%
    uint256 public constant REDEMPTION_FEE_BPS = 50; // 0.5%
    uint256 public constant LIQUIDATOR_REWARD_BPS = 50; // 0.5% of the collateral
    uint256 public constant DEFAULT_CLASSICAL_LIMIT_USD = 1_000e18;
    bytes32 public constant PQ_ACTION_TYPEHASH = keccak256("qUSD.VaultManager.action.v1");

    enum Action {
        WithdrawCollateral,
        Borrow,
        Close,
        SetClassicalLimit,
        Unlock,
        PoolWithdraw
    }

    struct Vault {
        uint256 coll;
        uint256 debt;
        uint256 stake;
        uint256 snapColl; // L_COLL at last update
        uint256 snapDebt; // L_DEBT at last update
        bool active;
    }

    struct Guard {
        uint128 dailyLimitUsd;
        uint128 usedTodayUsd;
        uint64 day;
        uint64 nonce;
        bool lockdown;
        bool initialized;
    }

    IERC20 public immutable collateral;
    QUSD public immutable qusd;
    StabilityPool public immutable pool;
    PQOracle public immutable oracle;
    address public immutable treasury;

    mapping(address => Vault) public vaults;
    mapping(address => Guard) public guards;
    address[] public owners;
    mapping(address => uint256) private ownerIndex; // index + 1

    uint256 public totalColl; // collateral in active vaults, incl. undistributed rewards
    uint256 public totalDebt;
    uint256 public totalStakes;
    uint256 public L_COLL; // collateral redistributed per unit of stake, 1e18
    uint256 public L_DEBT;

    event VaultUpdated(address indexed owner, uint256 coll, uint256 debt, string op);
    event Liquidated(address indexed owner, address indexed by, uint256 debt, uint256 coll, uint256 toPool, uint256 redistributed);
    event Redeemed(address indexed by, uint256 qusdAmount, uint256 collOut, uint256 fee);
    event PQAction(address indexed owner, Action action, uint256 amount, address to, uint64 nonce, address relayer);
    event Lockdown(address indexed owner, bool on);
    event ClassicalLimit(address indexed owner, uint256 usdPerDay);

    error VaultExists();
    error NoVault();
    error BelowMCR(uint256 icr);
    error DebtTooSmall();
    error Healthy(uint256 icr);
    error LockedDown();
    error ClassicalLimitExceeded(uint256 wantedUsd, uint256 leftUsd);
    error AIFlagged();
    error Expired();
    error ZeroAmount();
    error CannotLiquidateLast();
    error NotAscending();
    error LimitTooLarge();

    constructor(address collateral_, address qusd_, address pool_, address oracle_, address treasury_) {
        collateral = IERC20(collateral_);
        qusd = QUSD(qusd_);
        pool = StabilityPool(pool_);
        oracle = PQOracle(oracle_);
        treasury = treasury_;
    }

    // ---------------------------------------------------------------- views

    function price() public view returns (uint256) {
        return oracle.latestPrice();
    }

    function ownerCount() external view returns (uint256) {
        return owners.length;
    }

    function pendingRewards(address o) public view returns (uint256 coll, uint256 debt) {
        Vault storage v = vaults[o];
        if (!v.active) return (0, 0);
        coll = (v.stake * (L_COLL - v.snapColl)) / DECIMAL_PRECISION;
        debt = (v.stake * (L_DEBT - v.snapDebt)) / DECIMAL_PRECISION;
    }

    /// Collateral and debt including redistributed rewards not yet applied.
    function vaultOf(address o) public view returns (uint256 coll, uint256 debt, bool active) {
        Vault storage v = vaults[o];
        (uint256 pc, uint256 pd) = pendingRewards(o);
        return (v.coll + pc, v.debt + pd, v.active);
    }

    function icrOf(address o) public view returns (uint256) {
        (uint256 c, uint256 d,) = vaultOf(o);
        return _icr(c, d, price());
    }

    function tcr() external view returns (uint256) {
        return _icr(totalColl, totalDebt, price());
    }

    /// True while `o` has classical outflows switched off (also read by the StabilityPool).
    function lockedDown(address o) external view returns (bool) {
        return guards[o].lockdown;
    }

    /// Whether QoreChain's AI anomaly precompile answers on this network. While
    /// it does not, classical outflows rely on the daily cap and lockdown only.
    function aiScreenActive() external view returns (bool) {
        return PQAuth.aiActive();
    }

    function classicalLeftToday(address o) public view returns (uint256) {
        Guard storage g = guards[o];
        if (g.lockdown) return 0;
        uint256 used = g.day == _today() ? g.usedTodayUsd : 0;
        uint256 limit = g.dailyLimitUsd;
        return limit > used ? limit - used : 0;
    }

    function actionDigest(Action a, address o, uint256 amount, address to, uint64 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(PQ_ACTION_TYPEHASH, block.chainid, address(this), a, o, amount, to, nonce, deadline));
    }

    // ------------------------------------------------------- owner (ECDSA)

    function openVault(uint256 collAmount, uint256 debtAmount) external nonReentrant {
        if (vaults[msg.sender].active) revert VaultExists();
        if (debtAmount < MIN_DEBT) revert DebtTooSmall();
        uint256 p = price();
        Guard storage g = guards[msg.sender];
        if (!g.initialized) {
            g.initialized = true;
            g.dailyLimitUsd = uint128(DEFAULT_CLASSICAL_LIMIT_USD);
        }
        _spendClassical(msg.sender, debtAmount, debtAmount);

        collateral.safeTransferFrom(msg.sender, address(this), collAmount);
        uint256 fee = (debtAmount * BORROW_FEE_BPS) / 10_000;
        uint256 debt = debtAmount + fee;
        if (_icr(collAmount, debt, p) < MCR) revert BelowMCR(_icr(collAmount, debt, p));

        Vault storage v = vaults[msg.sender];
        v.coll = collAmount;
        v.debt = debt;
        v.active = true;
        v.snapColl = L_COLL;
        v.snapDebt = L_DEBT;
        _updateStake(v);
        totalColl += collAmount;
        totalDebt += debt;
        if (ownerIndex[msg.sender] == 0) {
            owners.push(msg.sender);
            ownerIndex[msg.sender] = owners.length;
        }
        qusd.mint(msg.sender, debtAmount);
        if (fee > 0) qusd.mint(treasury, fee);
        emit VaultUpdated(msg.sender, v.coll, v.debt, "open");
    }

    function addCollateral(uint256 amount) external nonReentrant {
        Vault storage v = _live(msg.sender);
        if (amount == 0) revert ZeroAmount();
        collateral.safeTransferFrom(msg.sender, address(this), amount);
        v.coll += amount;
        totalColl += amount;
        _updateStake(v);
        emit VaultUpdated(msg.sender, v.coll, v.debt, "add");
    }

    function repay(uint256 amount) external nonReentrant {
        Vault storage v = _live(msg.sender);
        if (amount == 0) revert ZeroAmount();
        if (amount > v.debt || v.debt - amount < MIN_DEBT) revert DebtTooSmall();
        qusd.burn(msg.sender, amount);
        v.debt -= amount;
        totalDebt -= amount;
        emit VaultUpdated(msg.sender, v.coll, v.debt, "repay");
    }

    function withdrawCollateral(uint256 amount) external nonReentrant {
        uint256 p = price();
        _live(msg.sender);
        _spendClassical(msg.sender, (amount * p) / DECIMAL_PRECISION, amount);
        _withdrawColl(msg.sender, amount, msg.sender, p);
    }

    function borrow(uint256 amount) external nonReentrant {
        uint256 p = price();
        _live(msg.sender);
        _spendClassical(msg.sender, amount, amount);
        _borrow(msg.sender, amount, msg.sender, p);
    }

    function closeVault() external nonReentrant {
        uint256 p = price();
        Vault storage v = _live(msg.sender);
        _spendClassical(msg.sender, (v.coll * p) / DECIMAL_PRECISION, v.coll);
        _close(msg.sender, msg.sender);
    }

    /// The panic button: one ECDSA transaction switches off every classical
    /// outflow, from the vault and from the owner's stability-pool deposit.
    /// Only an ML-DSA-87 signature can switch it back on.
    function lockdown() external {
        guards[msg.sender].lockdown = true;
        emit Lockdown(msg.sender, true);
    }

    /// Lowering the classical limit needs no PQ signature; raising does.
    function lowerClassicalLimit(uint256 usdPerDay) external {
        Guard storage g = guards[msg.sender];
        require(usdPerDay < g.dailyLimitUsd, "only lower");
        g.dailyLimitUsd = uint128(usdPerDay);
        emit ClassicalLimit(msg.sender, usdPerDay);
    }

    // ------------------------------------------------ owner (ML-DSA-87, relayed)

    /// Execute an owner action authorized by an ML-DSA-87 signature. Anyone
    /// may submit it. For Close, the caller pays the debt in qUSD. For
    /// PoolWithdraw, `amount` is the owner's stability-pool shares.
    function pqExecute(Action a, address o, uint256 amount, address to, uint256 deadline, bytes calldata signature)
        external
        nonReentrant
    {
        if (block.timestamp > deadline) revert Expired();
        Guard storage g = guards[o];
        uint64 n = g.nonce;
        PQAuth.requireSigned(o, actionDigest(a, o, amount, to, n, deadline), signature);
        g.nonce = n + 1;

        if (a == Action.WithdrawCollateral) {
            _live(o);
            _withdrawColl(o, amount, to, price());
        } else if (a == Action.Borrow) {
            _live(o);
            _borrow(o, amount, to, price());
        } else if (a == Action.Close) {
            _live(o);
            _close(o, to);
        } else if (a == Action.SetClassicalLimit) {
            if (amount > type(uint128).max) revert LimitTooLarge();
            g.dailyLimitUsd = uint128(amount);
            emit ClassicalLimit(o, amount);
        } else if (a == Action.Unlock) {
            g.lockdown = false;
            emit Lockdown(o, false);
        } else {
            pool.withdrawFor(o, amount, to);
        }
        emit PQAction(o, a, amount, to, n, msg.sender);
    }

    // --------------------------------------------------------- permissionless

    function liquidate(address o) external nonReentrant {
        uint256 p = price();
        Vault storage v = _live(o);
        uint256 icr = _icr(v.coll, v.debt, p);
        if (icr >= MCR) revert Healthy(icr);

        uint256 coll = v.coll;
        uint256 debt = v.debt;
        uint256 reward = (coll * LIQUIDATOR_REWARD_BPS) / 10_000;
        uint256 collLeft = coll - reward;

        _removeVault(o, v);
        totalColl -= coll;
        totalDebt -= debt;

        uint256 toPoolDebt = pool.maxOffset();
        if (toPoolDebt > debt) toPoolDebt = debt;
        uint256 toPoolColl = (collLeft * toPoolDebt) / debt;
        if (toPoolDebt > 0) {
            collateral.safeTransfer(address(pool), toPoolColl);
            pool.offset(toPoolDebt, toPoolColl);
        }

        uint256 restDebt = debt - toPoolDebt;
        uint256 restColl = collLeft - toPoolColl;
        if (restDebt > 0) {
            if (totalStakes == 0) revert CannotLiquidateLast();
            L_COLL += (restColl * DECIMAL_PRECISION) / totalStakes;
            L_DEBT += (restDebt * DECIMAL_PRECISION) / totalStakes;
            totalColl += restColl;
            totalDebt += restDebt;
        }
        collateral.safeTransfer(msg.sender, reward);
        emit Liquidated(o, msg.sender, debt, coll, toPoolDebt, restDebt);
    }

    /// Swap qUSD for $1 of collateral per qUSD (minus 0.5%), taken from the
    /// given vaults, which must be listed from the lowest collateral ratio up.
    function redeem(uint256 amount, address[] calldata from) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 p = price();
        uint256 left = amount;
        uint256 collOut;
        uint256 prevIcr;
        for (uint256 i = 0; i < from.length && left > 0; i++) {
            Vault storage v = vaults[from[i]];
            if (!v.active) continue;
            _applyRewards(v);
            uint256 icr = _icr(v.coll, v.debt, p);
            if (icr < prevIcr) revert NotAscending();
            prevIcr = icr;
            if (icr < MCR || v.debt == 0) continue;
            uint256 take = left >= v.debt ? v.debt : left;
            if (take < v.debt && v.debt - take < MIN_DEBT) take = v.debt - MIN_DEBT;
            if (take == 0) continue;
            uint256 c = (take * DECIMAL_PRECISION) / p;
            v.debt -= take;
            v.coll -= c;
            _updateStake(v);
            totalDebt -= take;
            totalColl -= c;
            left -= take;
            collOut += c;
            emit VaultUpdated(from[i], v.coll, v.debt, "redeemed");
        }
        uint256 redeemed = amount - left;
        require(redeemed > 0, "nothing redeemable");
        qusd.burn(msg.sender, redeemed);
        uint256 fee = (collOut * REDEMPTION_FEE_BPS) / 10_000;
        collateral.safeTransfer(treasury, fee);
        collateral.safeTransfer(msg.sender, collOut - fee);
        emit Redeemed(msg.sender, redeemed, collOut, fee);
    }

    // -------------------------------------------------------------- internal

    function _live(address o) internal returns (Vault storage v) {
        v = vaults[o];
        if (!v.active) revert NoVault();
        _applyRewards(v);
    }

    function _applyRewards(Vault storage v) internal {
        uint256 pc = (v.stake * (L_COLL - v.snapColl)) / DECIMAL_PRECISION;
        uint256 pd = (v.stake * (L_DEBT - v.snapDebt)) / DECIMAL_PRECISION;
        v.snapColl = L_COLL;
        v.snapDebt = L_DEBT;
        if (pc != 0 || pd != 0) {
            v.coll += pc;
            v.debt += pd;
            _updateStake(v);
        }
    }

    function _updateStake(Vault storage v) internal {
        totalStakes = totalStakes - v.stake + v.coll;
        v.stake = v.coll;
    }

    function _removeVault(address o, Vault storage v) internal {
        totalStakes -= v.stake;
        delete vaults[o];
        uint256 idx = ownerIndex[o];
        if (idx != 0) {
            address last = owners[owners.length - 1];
            owners[idx - 1] = last;
            ownerIndex[last] = idx;
            owners.pop();
            ownerIndex[o] = 0;
        }
    }

    function _withdrawColl(address o, uint256 amount, address to, uint256 p) internal {
        Vault storage v = vaults[o];
        if (amount == 0 || amount > v.coll) revert ZeroAmount();
        v.coll -= amount;
        if (v.debt > 0 && _icr(v.coll, v.debt, p) < MCR) revert BelowMCR(_icr(v.coll, v.debt, p));
        totalColl -= amount;
        _updateStake(v);
        collateral.safeTransfer(to, amount);
        emit VaultUpdated(o, v.coll, v.debt, "withdraw");
    }

    function _borrow(address o, uint256 amount, address to, uint256 p) internal {
        Vault storage v = vaults[o];
        if (amount == 0) revert ZeroAmount();
        uint256 fee = (amount * BORROW_FEE_BPS) / 10_000;
        v.debt += amount + fee;
        if (_icr(v.coll, v.debt, p) < MCR) revert BelowMCR(_icr(v.coll, v.debt, p));
        totalDebt += amount + fee;
        qusd.mint(to, amount);
        if (fee > 0) qusd.mint(treasury, fee);
        emit VaultUpdated(o, v.coll, v.debt, "borrow");
    }

    /// The caller repays the whole debt; the collateral goes to `to`.
    function _close(address o, address to) internal {
        Vault storage v = vaults[o];
        uint256 coll = v.coll;
        uint256 debt = v.debt;
        if (debt > 0) qusd.burn(msg.sender, debt);
        totalColl -= coll;
        totalDebt -= debt;
        _removeVault(o, v);
        collateral.safeTransfer(to, coll);
        emit VaultUpdated(o, 0, 0, "close");
    }

    /// Classical (ECDSA) outflows: lockdown, daily USD cap, AI screen.
    function _spendClassical(address o, uint256 usd, uint256 rawAmount) internal {
        Guard storage g = guards[o];
        if (g.lockdown) revert LockedDown();
        uint64 today = _today();
        if (g.day != today) {
            g.day = today;
            g.usedTodayUsd = 0;
        }
        uint256 left = g.dailyLimitUsd > g.usedTodayUsd ? g.dailyLimitUsd - g.usedTodayUsd : 0;
        if (usd > left) revert ClassicalLimitExceeded(usd, left);
        if (PQAuth.aiFlagged(o, rawAmount)) revert AIFlagged();
        g.usedTodayUsd += uint128(usd);
    }

    function _icr(uint256 coll, uint256 debt, uint256 p) internal pure returns (uint256) {
        if (debt == 0) return type(uint256).max;
        return (coll * p) / debt;
    }

    function _today() internal view returns (uint64) {
        return uint64(block.timestamp / 1 days);
    }
}
