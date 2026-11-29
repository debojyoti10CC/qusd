// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {QUSD} from "./QUSD.sol";

interface ILockdown {
    function lockedDown(address who) external view returns (bool);
}

/// @title StabilityPool: qUSD holders who absorb liquidations.
/// @notice Depositors hold shares of a pool of qUSD and collateral. A
/// liquidation burns qUSD from the pool and adds the liquidated collateral,
/// which is worth more than the debt (vaults liquidate below 110%), so
/// depositors earn the difference. At least 1 qUSD always stays in the pool,
/// so shares never lose their meaning.
contract StabilityPool is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MIN_REMAINING = 1e18;

    QUSD public immutable qusd;
    IERC20 public immutable collateral;
    address public immutable vaultManager;

    uint256 public totalShares;
    uint256 public totalDeposits; // qUSD held
    uint256 public totalCollateral; // collateral gained from liquidations
    mapping(address => uint256) public shares;

    event Provided(address indexed who, uint256 amount, uint256 shares);
    event Withdrawn(address indexed who, uint256 shares, uint256 qusdOut, uint256 collOut);
    event Offset(uint256 debtBurned, uint256 collateralAdded);

    error NotManager();
    error ZeroAmount();
    error NotEnoughShares();
    error LockedDown();

    constructor(address qusd_, address collateral_, address vaultManager_) {
        qusd = QUSD(qusd_);
        collateral = IERC20(collateral_);
        vaultManager = vaultManager_;
    }

    function provide(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 s = (totalShares == 0 || totalDeposits == 0) ? amount : (amount * totalShares) / totalDeposits;
        if (s == 0) revert ZeroAmount();
        qusd.protocolTransfer(msg.sender, address(this), amount);
        totalShares += s;
        shares[msg.sender] += s;
        totalDeposits += amount;
        emit Provided(msg.sender, amount, s);
    }

    /// Classical (ECDSA) withdrawal. Refused while the depositor is in
    /// lockdown on the VaultManager: a leaked ECDSA key cannot empty a deposit
    /// its owner has frozen.
    function withdraw(uint256 s) external nonReentrant {
        if (ILockdown(vaultManager).lockedDown(msg.sender)) revert LockedDown();
        _withdraw(msg.sender, s, msg.sender);
    }

    /// Withdrawal authorized by the depositor's ML-DSA-87 signature, which
    /// the VaultManager checks (pqExecute, Action.PoolWithdraw).
    function withdrawFor(address who, uint256 s, address to) external nonReentrant {
        if (msg.sender != vaultManager) revert NotManager();
        _withdraw(who, s, to);
    }

    function _withdraw(address who, uint256 s, address to) internal {
        if (s == 0) revert ZeroAmount();
        if (shares[who] < s) revert NotEnoughShares();
        uint256 qOut = (s * totalDeposits) / totalShares;
        uint256 cOut = (s * totalCollateral) / totalShares;
        shares[who] -= s;
        totalShares -= s;
        totalDeposits -= qOut;
        totalCollateral -= cOut;
        if (qOut > 0) qusd.protocolTransfer(address(this), to, qOut);
        if (cOut > 0) collateral.safeTransfer(to, cOut);
        emit Withdrawn(who, s, qOut, cOut);
    }

    /// What `who` would get by withdrawing everything now.
    function balanceOf(address who) external view returns (uint256 qusdAmount, uint256 collAmount) {
        if (totalShares == 0) return (0, 0);
        uint256 s = shares[who];
        return ((s * totalDeposits) / totalShares, (s * totalCollateral) / totalShares);
    }

    /// Debt the pool can absorb right now.
    function maxOffset() public view returns (uint256) {
        return totalDeposits > MIN_REMAINING ? totalDeposits - MIN_REMAINING : 0;
    }

    /// Called by the VaultManager after it has sent `collAdded` collateral here.
    function offset(uint256 debt, uint256 collAdded) external {
        if (msg.sender != vaultManager) revert NotManager();
        require(debt <= maxOffset(), "pool too small");
        qusd.burn(address(this), debt);
        totalDeposits -= debt;
        totalCollateral += collAdded;
        emit Offset(debt, collAdded);
    }
}
