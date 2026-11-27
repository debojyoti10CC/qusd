// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {PQAuth} from "./lib/PQAuth.sol";

/// @title PQOracle: a price feed a quantum computer cannot forge.
/// @notice Every update carries ML-DSA-87 signatures from at least `threshold`
/// distinct signers, each checked on chain with QoreChain's pqcVerify
/// precompile against the key the chain holds for that signer. There is no
/// admin key: the signer set itself changes only with a threshold of
/// post-quantum signatures.
contract PQOracle {
    bytes32 public constant PRICE_TYPEHASH = keccak256("qUSD.PQOracle.price.v1");
    bytes32 public constant SIGNERS_TYPEHASH = keccak256("qUSD.PQOracle.signers.v1");

    string public description;
    address[] public signers;
    mapping(address => bool) public isSigner;
    uint256 public threshold;

    uint256 public price; // USD per collateral unit, 18 decimals
    uint64 public updatedAt; // the signed observation time
    uint64 public round;
    uint64 public signerEpoch;
    uint256 public maxAge; // seconds before the price counts as stale
    uint256 public maxFuture = 120; // clock skew tolerated
    uint16 public maxMoveBps; // largest move one update may make

    event PriceUpdated(uint64 indexed round, uint256 price, uint64 observedAt, address[] signers);
    event SignersChanged(uint64 indexed epoch, address[] signers, uint256 threshold);

    error StalePrice(uint256 age);
    error NotIncreasing();
    error FromTheFuture();
    error TooFewSigners(uint256 got, uint256 need);
    error UnknownOrUnsortedSigner(address who);
    error MoveTooLarge(uint256 bps);
    error BadSignerSet();

    constructor(
        string memory description_,
        address[] memory signers_,
        uint256 threshold_,
        uint256 maxAge_,
        uint16 maxMoveBps_
    ) {
        description = description_;
        maxAge = maxAge_;
        maxMoveBps = maxMoveBps_;
        _setSigners(signers_, threshold_);
    }

    function signerCount() external view returns (uint256) {
        return signers.length;
    }

    function priceDigest(uint256 price_, uint64 observedAt, uint64 round_) public view returns (bytes32) {
        return keccak256(abi.encode(PRICE_TYPEHASH, block.chainid, address(this), signerEpoch, round_, price_, observedAt));
    }

    function signersDigest(address[] calldata newSigners, uint256 newThreshold) public view returns (bytes32) {
        return keccak256(abi.encode(SIGNERS_TYPEHASH, block.chainid, address(this), signerEpoch, newSigners, newThreshold));
    }

    /// Anyone may relay an update; only the signatures matter.
    /// @param who signers, strictly ascending; @param sigs their ML-DSA-87 signatures, same order.
    function submit(uint256 newPrice, uint64 observedAt, address[] calldata who, bytes[] calldata sigs) external {
        if (observedAt <= updatedAt) revert NotIncreasing();
        if (observedAt > block.timestamp + maxFuture) revert FromTheFuture();
        if (who.length < threshold || sigs.length != who.length) revert TooFewSigners(who.length, threshold);
        uint64 nextRound = round + 1;
        bytes32 digest = priceDigest(newPrice, observedAt, nextRound);
        _checkQuorum(digest, who, sigs);
        if (price != 0 && maxMoveBps != 0) {
            uint256 diff = newPrice > price ? newPrice - price : price - newPrice;
            uint256 bps = (diff * 10_000) / price;
            if (bps > maxMoveBps) revert MoveTooLarge(bps);
        }
        require(newPrice > 0, "zero price");
        price = newPrice;
        updatedAt = observedAt;
        round = nextRound;
        emit PriceUpdated(nextRound, newPrice, observedAt, who);
    }

    /// Replace the signer set: needs `threshold` signatures from the CURRENT set.
    function setSigners(address[] calldata newSigners, uint256 newThreshold, address[] calldata who, bytes[] calldata sigs)
        external
    {
        if (who.length < threshold || sigs.length != who.length) revert TooFewSigners(who.length, threshold);
        _checkQuorum(signersDigest(newSigners, newThreshold), who, sigs);
        for (uint256 i = 0; i < signers.length; i++) isSigner[signers[i]] = false;
        delete signers;
        signerEpoch += 1;
        _setSigners(newSigners, newThreshold);
    }

    /// The current price; reverts when stale so no protocol acts on an old one.
    function latestPrice() external view returns (uint256) {
        uint256 age = block.timestamp > updatedAt ? block.timestamp - updatedAt : 0;
        if (price == 0 || age > maxAge) revert StalePrice(age);
        return price;
    }

    function _checkQuorum(bytes32 digest, address[] calldata who, bytes[] calldata sigs) internal view {
        address prev = address(0);
        for (uint256 i = 0; i < who.length; i++) {
            address s = who[i];
            if (!isSigner[s] || s <= prev) revert UnknownOrUnsortedSigner(s);
            prev = s;
            PQAuth.requireSigned(s, digest, sigs[i]);
        }
    }

    function _setSigners(address[] memory s, uint256 t) internal {
        if (t == 0 || t > s.length) revert BadSignerSet();
        for (uint256 i = 0; i < s.length; i++) {
            if (s[i] == address(0) || isSigner[s[i]]) revert BadSignerSet();
            isSigner[s[i]] = true;
            signers.push(s[i]);
        }
        threshold = t;
        emit SignersChanged(signerEpoch, s, t);
    }
}
