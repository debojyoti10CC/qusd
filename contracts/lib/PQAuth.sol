// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IQorePQC, IQoreAI} from "../interfaces/IQore.sol";

/// @notice Post-quantum authorization on the QoreChain EVM.
/// A signature counts only if it is a valid ML-DSA-87 signature by the key the
/// chain holds for `who`, and `who` proved possession of that key (otherwise a
/// copied public key would let one address pass as another).
library PQAuth {
    address internal constant PQC_VERIFY = address(0x0A01);
    address internal constant PQC_KEY_STATUS = address(0x0A02);
    address internal constant AI_ANOMALY = address(0x0B02);

    error NoPQKey(address who);
    error PQKeyNotProven(address who);
    error BadPQSignature(address who);

    /// The key `who` registered with the chain (reverts if unusable).
    function keyOf(address who) internal view returns (bytes memory pub) {
        (bool registered, uint8 algo, bytes memory key, bool proven) = IQorePQC(PQC_KEY_STATUS).pqcKeyStatus(who);
        if (!registered || algo != 1) revert NoPQKey(who);
        if (!proven) revert PQKeyNotProven(who);
        return key;
    }

    /// Reverts unless `signature` is `who`'s ML-DSA-87 signature over `digest`.
    function requireSigned(address who, bytes32 digest, bytes calldata signature) internal view {
        bytes memory pub = keyOf(who);
        bool ok = IQorePQC(PQC_VERIFY).pqcVerify(pub, signature, abi.encodePacked(digest));
        if (!ok) revert BadPQSignature(who);
    }

    /// Whether the AI anomaly precompile answers on this network. An inactive
    /// precompile address returns success with no data.
    function aiActive() internal view returns (bool) {
        (bool success, bytes memory ret) =
            AI_ANOMALY.staticcall(abi.encodeWithSelector(IQoreAI.aiAnomalyCheck.selector, address(0), uint256(0)));
        return success && ret.length >= 64;
    }

    /// QoreChain's AI anomaly screen for an outflow. Fails open when the
    /// precompile is absent (local chains) and never reverts.
    function aiFlagged(address sender, uint256 amount) internal view returns (bool) {
        (bool success, bytes memory ret) =
            AI_ANOMALY.staticcall(abi.encodeWithSelector(IQoreAI.aiAnomalyCheck.selector, sender, amount));
        if (!success || ret.length < 64) return false;
        (, bool flagged) = abi.decode(ret, (uint256, bool));
        return flagged;
    }
}
