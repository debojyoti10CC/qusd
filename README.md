# qUSD: the stablecoin a quantum computer can't drain

[![Built on QoreChain](https://build.qorechain.io/badge/qusd.svg)](https://build.qorechain.io/p/qusd)
[![CI](https://github.com/debojyoti10CC/qusd/actions/workflows/ci.yml/badge.svg)](https://github.com/debojyoti10CC/qusd/actions/workflows/ci.yml)

qUSD is a collateralized stablecoin for **QoreChain**, built like Liquity, with
post-quantum protection in the three places DeFi actually gets robbed:

1. **The price oracle.** Prices need ML-DSA-87 signatures that a quantum computer can't forge.
2. **The owner's key.** A leaked ECDSA key can't drain a vault.
3. **The admin key.** There isn't one.

Built for **Build Before Q-Day** (the QoreChain Developer Fest), category **Post-Quantum dApp**.

---

## Contents

- [The problem](#the-problem)
- [What qUSD does](#what-qusd-does)
- [How it works](#how-it-works)
- [Q-Day protection](#q-day-protection)
- [Proof: tests and live demo](#proof-tests-and-live-demo)
- [Run it](#run-it)
- [Deploy to the QoreChain testnet](#deploy-to-the-qorechain-testnet)
- [Project status](#project-status)
- [Repository layout](#repository-layout)
- [Known limits](#known-limits)
- [Credits and license](#credits-and-license)

---

## The problem

Every chain needs a native stablecoin before lending, DEXes or payments make
sense. On a post-quantum chain, that stablecoin has to survive **Q-Day**, the
day a quantum computer can recover classical (ECDSA) private keys from public
keys:

- **Oracles** are the top cause of DeFi losses. A feed signed with classical keys can be forged once those keys fall.
- **User keys:** on QoreChain, an EVM account's ECDSA key works inside an open EVM window. If that key leaks, a normal DeFi vault is drained in one transaction.
- **Admin keys:** whoever holds them can mint, pause or upgrade. One key, one point of failure.

**Why a stablecoin?** It is the money primitive that wins DeFi tracks at the
biggest hackathons:

| Project | Event and result | What it is |
|---|---|---|
| Reflect | Solana Radar, **Grand Champion** | stablecoin |
| Hylo | Radar Payments, 2nd | LST-backed stablecoin |
| Yumi | Cypherpunk DeFi, 1st | on-chain credit |

None of the roughly 200 projects in this fest builds a stablecoin or a lending market.

## What qUSD does

| Feature | What it means |
|---|---|
| **Vaults** | Lock collateral and borrow qUSD, down to a 110% collateral ratio. 0.5% borrow fee. Minimum debt is 10 qUSD. |
| **Stability pool** | qUSD holders absorb liquidations. They receive the liquidated collateral, which is worth more than the debt it repays. |
| **Redistribution** | Debt the pool can't absorb is spread over the other vaults in proportion to their collateral (Liquity's `L_COLL` / `L_DEBT`). |
| **Redemptions** | Anyone can swap 1 qUSD for $1 of collateral (minus 0.5%), taken from the lowest-ratio vaults first. This is the peg floor. |
| **Liquidator reward** | 0.5% of the liquidated collateral. |
| **PQ oracle** | Each price needs 2 of 3 ML-DSA-87 signatures, checked on chain. It has a 60% circuit breaker, a staleness check and no admin. |
| **Q-Day vault guard** | Classical (ECDSA) outflows are capped per day, screened by QoreChain's AI and can be locked down. Anything beyond that needs an ML-DSA-87 signature. |

## How it works

```mermaid
flowchart LR
  subgraph Oracle["PQOracle (no admin)"]
    S1[Signer 1<br/>ML-DSA-87] --> O
    S2[Signer 2<br/>ML-DSA-87] --> O
    S3[Signer 3<br/>ML-DSA-87] --> O
    O[2-of-3 quorum<br/>pqcVerify 0x0A01<br/>pqcKeyStatus 0x0A02]
  end
  U[Vault owner] -- "ECDSA: capped, AI-screened, lockable" --> VM
  R[Anyone / relayer] -- "owner's ML-DSA-87 signature" --> VM
  O -- price --> VM[VaultManager<br/>vaults · liquidation · redemption]
  VM -- mint / burn --> Q[QUSD token]
  VM -- liquidated debt + collateral --> SP[StabilityPool]
  D[qUSD depositors] --> SP
  VM -- "aiAnomalyCheck 0x0B02" --> AI[QoreChain AI precompile]
```

**Contracts:**

| Contract | Role |
|---|---|
| `PQOracle.sol` | ML-DSA-87 quorum price feed. Each signature is bound to the chain id, the contract, the signer epoch, the round, the price and the time. Changing the signers needs a post-quantum quorum. |
| `VaultManager.sol` | Vaults, the 110% ratio, liquidation into the pool, redistribution, redemptions, and the Q-Day guard. |
| `StabilityPool.sol` | A share-based pool of qUSD and the collateral it earns. At least 1 qUSD always stays in it. |
| `QUSD.sol` | The ERC-20. Only the protocol can mint and burn, and that is fixed at deployment. |
| `lib/PQAuth.sol` | Helpers for `pqcKeyStatus` (which requires `possessionProven`), `pqcVerify` and the AI anomaly check. |

**QoreChain precompiles used:**

| Address | Precompile | Used for |
|---|---|---|
| `0x0A01` | `pqcVerify` | checking ML-DSA-87 signatures from oracle signers and vault owners |
| `0x0A02` | `pqcKeyStatus` | finding the key the chain holds for an address; it only counts if possession is proven |
| `0x0B02` | `aiAnomalyCheck` | AI screening of classical outflows |

## Q-Day protection

On QoreChain, an EVM transaction needs an open EVM window, and opening one
needs the account's ML-DSA-87 key. While a window is open, though, the
classical ECDSA key alone can sign. qUSD assumes that key may leak.

| What a leaked ECDSA key tries | Result |
|---|---|
| Withdraw collateral, borrow or close above **$1,000 per day** | refused: `ClassicalLimitExceeded` |
| Any outflow after the owner pressed **Lockdown**, from the vault or the owner's stability-pool deposit | refused: `LockedDown`. Only an ML-DSA-87 signature can unlock it. |
| An outflow that QoreChain's AI flags | refused: `AIFlagged` (only where the AI precompile is active, see the note below) |
| Raise its own daily limit | refused. Lowering is allowed; raising needs ML-DSA-87. |
| Sign with the attacker's own ML-DSA key | refused: `BadPQSignature` |
| Replay, alter, delay or cross-deploy a signed action | refused: the signature binds chain, contract, action, owner, amount, recipient, nonce and deadline |
| Present a copied public key with no proof of possession | refused: `PQKeyNotProven` |

**AI screen status:** `aiAnomalyCheck` (`0x0B02`) is not active on the testnet
or mainnet today (checked 29 November 2026; `VaultManager.aiScreenActive()`
reports it). Until governance activates it, the daily cap and lockdown are the
protection for classical outflows, and the AI check is skipped.

**Rescue:** the owner signs "withdraw X to safe address Y" with ML-DSA-87, and
**anyone can submit it** (gasless for the owner). The collateral moves even
while the ECDSA key is compromised.

## Proof: tests and live demo

### 32 tests, using real ML-DSA-87 signatures

`npm test` → **32 passing**:

| Suite | What it covers |
|---|---|
| Oracle (10) | valid quorum; below threshold; forged signature; tampered price; replay; copied key; duplicate or unsorted signers; circuit breaker; stale price; signer rotation |
| Q-Day (12) | daily cap; lockdown; rescue by relayer; the attacker's own key; altered, replayed, expired or cross-contract actions; copied key; AI screen; raising the limit; PQ close; PQ borrow; lockdown of the stability-pool deposit and its PQ withdrawal; out-of-range inputs |
| Vaults (10) | open with fee; below 110%; borrow and withdraw limits; repay and close; liquidation into the pool (depositors profit); redistribution with totals conserved; last-vault guard; redemption at $1; redemption ordering; a randomized run that checks the books after every step |

The randomized run checks after every step that:
- collateral held equals the collateral the system owes,
- the sum of vault debts equals the total debt, which equals the qUSD supply,
- the pool's qUSD balance equals its recorded deposits.

**How the precompiles are tested locally:** Solidity can't run ML-DSA-87.
Each test signature is made and verified in JavaScript with the real
verifier (`@qorechain/pqc`). Only then is it accepted by a stand-in installed
at `0x0A01` (`contracts/test/Mocks.sol`). A forged signature is never
accepted, so it fails exactly as it would on chain. On the testnet, the real
precompiles run.

### Live demo

![qUSD demo](docs/demo.jpg)

`npm run demo` serves a dashboard at http://localhost:8600 with these buttons:

| Button | What happens |
|---|---|
| Publish price | a 2-of-3 ML-DSA-87 signed price moves the market |
| Liquidate | vaults below 110% go into the stability pool |
| Redeem | 100 qUSD becomes $99.50 of collateral |
| Attacker forges a $1 price | refused: `BadPQSignature` |
| Attacker uses Alice's leaked key | the withdraw and borrow are refused, and so is the attacker's own signature |
| Lockdown, then ML-DSA-87 rescue | Alice's spare collateral moves to a fresh address, with a relayer paying the gas |

In the recorded run, the attacker stole **0**, Alice rescued 0.2463 fETH, and
her vault was liquidated cleanly after a crash to $1,100.

## Run it

You need Node.js 20 or newer.

```bash
npm install --ignore-scripts
npm run compile
npm run chain        # terminal 1: local EVM chain (pure-JS Ganache, chain id 9800)
npm test             # terminal 2: 30 tests, about 3 minutes
npm run demo         # then open http://localhost:8600
npm run typecheck
```

> The local chain is pure JavaScript because some Windows machines block
> Hardhat's native node binary. Where that binary is allowed,
> `npx hardhat test --network hardhat` also works.

## Deploy to the QoreChain testnet

Network: `qorechain-diana`, EVM chain id `9800`, RPC `https://evm-testnet.qore.host`.

```bash
cp .env.example .env          # QORE_MNEMONIC = a FRESH testnet-only wallet, funded from the faucet
npm run testnet -- doctor      # read-only check of the live precompiles (no wallet needed)
npm run testnet -- status      # accounts, PQC keys, windows, balances
npm run testnet -- setup       # register ML-DSA-87 keys; fund and register the 3 oracle signers
npm run testnet -- open deploy # short EVM window for the deployment (a hybrid-signed native tx)
npm run testnet -- deploy      # collateral, oracle, pool, manager, qUSD -> deployments/testnet.json
npm run testnet -- close       # close the deployment window
npm run testnet -- open app    # EVM window scoped to the qUSD contracts only
npm run testnet -- price 2000  # publish a 2-of-3 ML-DSA-87 signed price
npm run testnet -- smoke       # vault, classical cap, lockdown, ML-DSA-87 rescue on chain
npm run testnet -- mint 0x... 10
```

Account 0 of the mnemonic deploys, and accounts 1 to 3 are the oracle signers.
Every account's ML-DSA-87 key is derived from the same mnemonic.

**Testnet addresses** (deployed 29 November 2026, also in `deployments/testnet.json`):

| Contract | Address |
|---|---|
| Collateral (tfETH) | `0x7e97bb00Ed4574aa6D48b0793d62DB4846916dA6` |
| PQOracle | `0x763bb710c80edE3Abc4C17a38E56D35fff997c9c` |
| StabilityPool | `0x7576d983C82F7E3c3eF729189A77E854DAc2d6d0` |
| VaultManager | `0x154eF0198A1C5900510D32e95ECbba786119e255` |
| QUSD | `0x5d1687555DE01eBD5254fA72F71c4eB5cB331dCb` |

Deployer and vault owner: `qor1hnftnp7p3vnwns55r3z48wnxm0ddjh46xvvyzr` (`0xbCd2B987C18b26E9C2941c4553BA66dbDAd95ebA`).

### Proof on the live testnet

`npm run testnet -- smoke` ran the Q-Day story against the real precompiles.
The transaction hashes are in `deployments/testnet-smoke.json`:

| Step | Result on chain |
|---|---|
| Publish a price signed by 2 of 3 ML-DSA-87 oracle keys | accepted by `pqcVerify` |
| Open a vault: 2 tfETH, borrow 500 qUSD | done |
| ECDSA key alone withdraws 1 tfETH | refused: `ClassicalLimitExceeded` |
| Owner presses lockdown | done |
| ECDSA key alone withdraws or borrows | refused: `LockedDown` |
| Owner's ML-DSA-87 signature moves 0.5 tfETH to a fresh address | done |
| ML-DSA-87 unlock | done |

The EVM window used for this run lists only the five qUSD contracts as
allowed targets (`open app`), with a cap on transactions, blocks and value.

**Live view:** open `web/live.html` in a browser. It is a static, read-only
page (no server, no wallet) that reads the deployment above straight from the
testnet: oracle price and round, supply, the vault, its lockdown state and
which precompiles are active.

`npm run testnet -- doctor` needs no wallet. It checks that `pqcVerify` and
`pqcKeyStatus` are active on the testnet and accept a real ML-DSA-87 signature.

## Project status

As of 29 November 2026. Submission deadline: **2 December 2026, 23:59 UTC**.

| Item | Status |
|---|---|
| Contracts (oracle, vaults, pool, token, PQ guard) | ✅ done |
| Tests (32, real ML-DSA-87) | ✅ all passing |
| Local live demo and dashboard | ✅ working, screenshot in `docs/demo.jpg` |
| Testnet tooling (`scripts/testnet.mts`) | ✅ run end to end on the live testnet |
| README, threat model, AI usage, Apache-2.0 licence | ✅ done |
| Public GitHub repository | ✅ this repo |
| Testnet deployment and addresses | ✅ deployed, addresses above, smoke run recorded |
| Two-stage QCAI audit (reports in `docs/audit/`) | ⏳ run on QoreChain's dashboard |
| Demo video (up to 3 minutes) | ⏳ to record |
| Fest project page (category, kits, testnet address) | ⏳ to fill in |
| Frontend wallet connection (QoreX) for testnet | ⏳ the demo dashboard currently drives the local chain |

## Repository layout

```
contracts/
  PQOracle.sol         ML-DSA-87 quorum price feed, no admin
  VaultManager.sol     vaults, liquidation, redistribution, redemption, Q-Day guard
  StabilityPool.sol    share-based pool that absorbs liquidations
  QUSD.sol             the stablecoin (protocol-only mint and burn)
  lib/PQAuth.sol       pqcKeyStatus + pqcVerify + AI anomaly helpers
  interfaces/IQore.sol QoreChain precompile interfaces
  test/Mocks.sol       local precompile stand-ins and test collateral
test/                  oracle, vaults and Q-Day suites, plus helpers
scripts/
  localchain.cjs       pure-JS local EVM (Ganache) on :8545
  demo.ts              deploys, seeds and serves the demo dashboard
  testnet.mts          testnet setup, window, deploy, price, mint
web/index.html         demo dashboard
docs/demo.jpg          demo screenshot
THREAT_MODEL.md        threats, mitigations and the tests that cover them
AI_USAGE.md            how AI was used to build this
```

## Known limits

- There is no recovery mode (Liquity's system-wide 150% rule) and no interest rate on qUSD.
- Redemptions take a caller-supplied list that must be in ascending ratio order, not a global sorted list. This affects fairness, not solvency.
- There is a single collateral type. On the testnet it is a test token standing in for fETH.
- Stability-pool shares can be front-run, as in Liquity v1.
- The AI precompile check fails open when the precompile is absent. It is absent on the testnet and mainnet today.
- qUSD or collateral held directly in a wallet (not in a vault or the pool) is an ordinary ERC-20 balance and has no guard.
- A stability-pool deposit has the lockdown switch but no daily cap.
- It is not audited. The QCAI audit reports will go in `docs/audit/`.

Details: [THREAT_MODEL.md](THREAT_MODEL.md).

## Credits and license

- The design follows [Liquity v1](https://github.com/liquity/dev): vaults, stability pool, redistribution and redemptions.
- Built with OpenZeppelin Contracts, Hardhat, ethers, Ganache, and the QoreChain kits `@qorechain/pqc`, `@qorechain/sdk` and `@qorechain/evm`.
- `scripts/testnet.mts` follows the create-qorechain-dapp Hardhat template (Apache-2.0, QoreChain).
- AI use is documented in [AI_USAGE.md](AI_USAGE.md).

Licensed under **Apache-2.0**. See [LICENSE](LICENSE).
