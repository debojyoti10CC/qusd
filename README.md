# qUSD: the stablecoin a quantum computer can't drain

A collateralized stablecoin for QoreChain, in the style of Liquity, with
post-quantum protection where DeFi actually gets robbed: the **price oracle**,
the **owner's key**, and the **admin key** (there is none).

Built for **Build Before Q-Day**, category **Post-Quantum dApp**.

## Why a stablecoin

The strongest DeFi entries at the biggest recent hackathons were money
primitives: **Reflect** (Solana Radar Grand Champion, a stablecoin), **Hylo**
(Radar Payments 2nd, an LST-backed stablecoin), **Yumi** (Cypherpunk DeFi 1st,
on-chain credit). Every new chain needs a native stablecoin before lending,
DEXes or payments make sense. None of the fest's ~200 projects builds one.

## What it does

| | |
|---|---|
| **Vaults** | Lock collateral, borrow qUSD down to a 110% collateral ratio. 0.5% borrow fee. |
| **Stability pool** | qUSD holders absorb liquidations and earn the liquidated collateral (bought at a ~9% discount). |
| **Redistribution** | Debt the pool can't absorb is spread over the other vaults by stake (Liquity's L_COLL / L_DEBT). |
| **Redemptions** | Anyone swaps 1 qUSD for $1 of collateral (minus 0.5%), lowest-ratio vaults first: the peg floor. |
| **PQ oracle** | Every price needs ML-DSA-87 signatures from 2 of 3 signers, each checked on chain with `pqcVerify` (`0x0A01`) against the key the chain holds for that signer (`pqcKeyStatus`, `0x0A02`, possession proven). Replay-bound to chain, contract, signer epoch and round. 60% move circuit breaker, staleness check. Signer rotation needs a PQ quorum. **No admin key.** |
| **Q-Day vault guard** | A leaked ECDSA key can move at most $1,000/day out of a vault (withdraw, borrow, close), is screened by QoreChain's AI anomaly precompile (`0x0B02`), and can be switched off entirely with **Lockdown**. Beyond that, an action needs the owner's **ML-DSA-87 signature**, which anyone can relay (gasless rescue to a fresh address). |

## Proof

- **30 tests pass** (`npm test`), with **real ML-DSA-87 keys and signatures** from `@qorechain/pqc`:
  forged / tampered / replayed / expired / cross-contract signatures, a copied
  public key without proof of possession, the attacker's own key, the AI screen,
  lockdown, rescue, liquidation into the pool, redistribution with conserved
  totals, the last-vault guard, redemptions, and a randomized run checking that
  collateral held = collateral owed and qUSD supply = total debt after every step.
- **Live demo** (`npm run demo`): crash the price, liquidate, forge a price, use
  a leaked key, lock down, rescue. Screenshot: `docs/demo.jpg`.

How the precompiles are tested locally: Solidity can't run ML-DSA-87, so the
tests verify every signature in JavaScript with the real verifier first and
only then whitelist it in a stand-in installed at `0x0A01`
(`contracts/test/Mocks.sol`). Forged signatures are never whitelisted, so they
fail exactly as on chain. On the testnet the real precompiles run.

## Run it

Node.js 20+.

```bash
npm install --ignore-scripts
npm run compile
npm run chain          # terminal 1: local EVM (pure-JS Ganache, chain id 9800)
npm test               # terminal 2: 30 tests, ~3 min
npm run demo           # then open http://localhost:8600
```

(The local chain is pure JavaScript because some Windows machines block
Hardhat's native node binary. `npx hardhat test --network hardhat` works where
it is allowed.)

## Testnet

```bash
cp .env.example .env   # QORE_MNEMONIC = a FRESH testnet-only wallet, funded from the faucet
npm run testnet -- status
npm run testnet -- setup     # registers ML-DSA-87 keys; funds + registers 3 oracle signers
npm run testnet -- open      # opens the deployer's EVM window (PQ-signed)
npm run testnet -- deploy
npm run testnet -- price 2000
```

Status: **not yet deployed**. Addresses go here after deployment.

## Layout

```
contracts/PQOracle.sol      ML-DSA-87 quorum price feed, no admin
contracts/VaultManager.sol  vaults, liquidation, redistribution, redemption, Q-Day guard
contracts/StabilityPool.sol share-based pool absorbing liquidations
contracts/QUSD.sol          the token (mint/burn by the protocol only)
contracts/lib/PQAuth.sol    pqcKeyStatus + pqcVerify + AI anomaly helper
contracts/test/Mocks.sol    local precompile stand-ins, test collateral
test/                       30 tests (oracle, vaults, Q-Day)
scripts/                    local chain, demo server, testnet tooling
web/index.html              demo dashboard
```

## Known limits

No recovery mode (Liquity's 150% system mode), no sorted-vault list (redemption
takes a caller-supplied list that must be ascending), single collateral, test
collateral token on testnet. See [THREAT_MODEL.md](THREAT_MODEL.md).

## Credits

Design follows [Liquity v1](https://github.com/liquity/dev) (vaults, stability
pool, redistribution, redemptions). Built with OpenZeppelin Contracts,
Hardhat, ethers, Ganache, and the QoreChain kits `@qorechain/pqc`,
`@qorechain/sdk`, `@qorechain/evm`. `scripts/testnet.mts` follows the
create-qorechain-dapp Hardhat template (Apache-2.0). AI use: [AI_USAGE.md](AI_USAGE.md).

## License

Apache-2.0
