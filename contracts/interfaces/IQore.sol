// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// QoreChain EVM precompiles (docs.qorechain.io/developer-guide/evm-precompiles).
interface IQorePQC {
    /// ML-DSA-87: 2592-byte key, 4627-byte signature, message verified as given.
    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        view
        returns (bool valid);

    /// From chain v3.2.4 the fourth output says whether the key holder proved possession.
    function pqcKeyStatus(address account)
        external
        view
        returns (bool registered, uint8 algorithmId, bytes memory pubkey, bool possessionProven);
}

interface IQoreAI {
    function aiAnomalyCheck(address sender, uint256 amount) external view returns (uint256 anomalyScore, bool flagged);
}
