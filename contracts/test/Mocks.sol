// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// Local stand-ins for QoreChain precompiles, installed with hardhat_setCode
/// at 0x0A01 / 0x0A02 / 0x0B02. TEST ONLY.
///
/// MockPQCVerify cannot run ML-DSA-87 in Solidity, so the test harness first
/// verifies each real ML-DSA-87 signature in JavaScript with qorechain-pqc
/// and only then whitelists hash(pubkey, signature, message). Forged,
/// tampered or replayed signatures are never whitelisted, so they fail here
/// exactly as they would on chain.
contract MockPQCVerify {
    mapping(bytes32 => bool) public ok;

    function allow(bytes32 h) external {
        ok[h] = true;
    }

    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        view
        returns (bool)
    {
        if (pubkey.length != 2592 || signature.length != 4627 || message.length == 0) return false;
        return ok[keccak256(abi.encode(pubkey, signature, message))];
    }
}

contract MockPQCKeyStatus {
    struct K {
        bool registered;
        bytes pubkey;
        bool proven;
    }

    mapping(address => K) internal keys;

    function setKey(address who, bytes calldata pubkey, bool proven) external {
        keys[who] = K(true, pubkey, proven);
    }

    function pqcKeyStatus(address account) external view returns (bool, uint8, bytes memory, bool) {
        K storage k = keys[account];
        if (!k.registered) return (false, 0, "", false);
        return (true, 1, k.pubkey, k.proven);
    }
}

contract MockAIAnomaly {
    mapping(address => bool) public flagged;

    function setFlagged(address who, bool f) external {
        flagged[who] = f;
    }

    function aiAnomalyCheck(address sender, uint256) external view returns (uint256, bool) {
        return (flagged[sender] ? 9_000 : 100, flagged[sender]);
    }
}

/// Test collateral (stands in for the fest's fETH).
contract MockToken is ERC20 {
    constructor(string memory n, string memory s) ERC20(n, s) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
