# qUSD threat model

Attacker capabilities considered: a quantum computer that recovers secp256k1
(ECDSA) keys from public keys; ordinary DeFi attackers (price manipulation,
front-running, replay); a malicious relayer.

| # | Threat | Mitigation | Test |
|---|---|---|---|
| T1 | **Forged oracle price** (the #1 DeFi loss vector) | 2-of-3 ML-DSA-87 signatures verified on chain by `pqcVerify` against `pqcKeyStatus` keys with possession proven; no single key can move the price | oracle: forged, tampered, below threshold |
| T2 | Oracle replay or reordering | Digest binds chain id, contract, signer epoch, round, price, time; `observedAt` must increase | oracle: replay |
| T3 | Copied public key (register someone's key as yours) | Only keys with `possessionProven` count | oracle + qday: copied key |
| T4 | Compromised or stale oracle | 60% per-update circuit breaker; 1 h staleness revert (protocol halts instead of using an old price) | oracle: move, stale |
| T5 | Admin key compromise | There is no admin. qUSD mint/burn rights are fixed at deployment; oracle signers rotate only with a PQ quorum | oracle: rotation |
| T6 | **Q-Day: leaked ECDSA key of a vault owner** | Classical outflows capped at $1,000/day (USD at oracle price); Lockdown switch that only ML-DSA-87 can undo, covering the vault and the owner's stability-pool deposit; AI anomaly screen where the precompile is active (not on the testnet today) | qday: cap, lockdown, pool lockdown, AI |
| T7 | Attacker signs with its own PQ key | Signature must verify against the OWNER's registered key | qday: attacker key |
| T8 | Replay / modification of an owner's PQ action | Digest binds chain, contract, action, owner, amount, recipient, nonce, deadline; nonce increments | qday: changed, replayed, expired, other contract |
| T9 | Malicious relayer | Relayer can only submit what the owner signed; for Close the relayer pays the debt | qday: PQ close |
| T10 | Undercollateralized vaults | 110% MCR on every action; liquidation into the pool; redistribution when the pool is short; last vault cannot be liquidated into nothing | vaults |
| T11 | Peg loss | Redemptions at $1 of collateral from the lowest-ratio vaults | vaults: redeem |
| T12 | Accounting drift | Randomized run: collateral held == totalColl, Σ debt == totalDebt == qUSD supply, pool qUSD == totalDeposits | vaults: books |
| T13 | Reentrancy | `nonReentrant` on every state-changing entry point; OZ SafeERC20 | (design) |
| T14 | A leaked deployer key used against other contracts through the EVM window | The app window lists only the five qUSD contracts as allowed targets and caps transactions, blocks and value; the deployment window is closed after use | testnet: `open app`, `close` |

## Known limits

- Redemptions take a caller-supplied ascending list, not a global sorted list:
  a redeemer could skip a lower vault (fairness, not solvency).
- No recovery mode (system-wide 150% rule) and no qUSD interest rate.
- Stability-pool shares are not front-running-proof (same as Liquity v1).
- The $1,000/day classical cap is per vault and in USD at the oracle price.
- Local tests mock the precompiles (see README). The live `pqcVerify` and
  `pqcKeyStatus` were exercised on the testnet (`deployments/testnet-smoke.json`).
- `aiAnomalyCheck` (`0x0B02`) is not active on the testnet or mainnet (checked
  29 November 2026). The check fails open, so today it adds no protection;
  `VaultManager.aiScreenActive()` reports the status.
- A stability-pool deposit has the lockdown switch but no daily cap, and qUSD
  or collateral held in a wallet is an unguarded ERC-20 balance.
- Not audited. The two-stage QCAI audit reports go in `docs/audit/`.
