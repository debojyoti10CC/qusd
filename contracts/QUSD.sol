// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title qUSD: the stablecoin minted against collateral in VaultManager.
/// @notice Only the VaultManager mints, and only the VaultManager and the
/// StabilityPool burn. Set once at deployment; there is no owner.
contract QUSD is ERC20 {
    address public immutable vaultManager;
    address public immutable stabilityPool;

    error NotProtocol();

    constructor(address vaultManager_, address stabilityPool_) ERC20("Q-Day USD", "qUSD") {
        vaultManager = vaultManager_;
        stabilityPool = stabilityPool_;
    }

    function mint(address to, uint256 amount) external {
        if (msg.sender != vaultManager) revert NotProtocol();
        _mint(to, amount);
    }

    function burn(address from, uint256 amount) external {
        if (msg.sender != vaultManager && msg.sender != stabilityPool) revert NotProtocol();
        _burn(from, amount);
    }

    /// The pool and manager move qUSD they are owed without an allowance.
    function protocolTransfer(address from, address to, uint256 amount) external {
        if (msg.sender != vaultManager && msg.sender != stabilityPool) revert NotProtocol();
        _transfer(from, to, amount);
    }
}
