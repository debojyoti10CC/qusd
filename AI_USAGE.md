# AI usage

Built with Claude Code (Claude Opus 5.5) as the main engineer.

## Workflow

1. **Research.** Claude compared the winners of Solana Radar, Breakout,
   Cypherpunk and Frontier and ETHGlobal events against the ~205 projects in
   this fest, found that no team was building a stablecoin or lending market,
   and proposed a Liquity-style stablecoin (precedents: Reflect, Hylo, Yumi).
2. **Chain research.** Claude read QoreChain's precompile docs and public fest
   repositories to learn the real `pqcVerify` / `pqcKeyStatus` behaviour,
   including the `possessionProven` requirement and gas costs, before writing
   the contracts.
3. **Implementation.** Contracts, tests, demo server, dashboard, testnet
   tooling.
4. **Verification.** 30 tests with real ML-DSA-87 signatures. The first runs
   failed on environment issues (Windows blocked Hardhat's native binary, so
   Claude moved tests to a pure-JS Ganache chain; Ganache under-estimated gas;
   a timestamp race) and on three test-setup mistakes, which Claude fixed
   without weakening any assertion. Claude then ran the demo in a browser to
   check each step.

## Generated vs. human

| Part | AI | Human |
|---|---|---|
| Idea, track choice | research and proposal | final call _(fill in)_ |
| Contracts and tests | first version | review, testnet deployment _(fill in)_ |
| QCAI audits | — | run both stages, triage findings _(fill in)_ |
| Video | script | recording _(fill in)_ |
