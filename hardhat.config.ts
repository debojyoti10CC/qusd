import "dotenv/config";
import "@nomicfoundation/hardhat-toolbox";
import type { HardhatUserConfig } from "hardhat/config";

const key = process.env.QUSD_DEPLOYER_PRIVATE_KEY;

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.24",
    // shanghai: runs on QoreChain's EVM and on the pure-JS local chain
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "shanghai" },
  },
  defaultNetwork: "local",
  networks: {
    hardhat: { allowUnlimitedContractSize: false },
    // scripts/localchain.cjs (Ganache in pure JS, chain id 9800)
    // Ganache's gas estimator under-counts calls into precompile stand-ins: use a fixed limit.
    local: { url: "http://127.0.0.1:8545", chainId: 9800, timeout: 120_000, gas: 3_000_000 },
    qorechainTestnet: {
      url: process.env.QORE_EVM_RPC ?? "https://evm-testnet.qore.host",
      chainId: 9800,
      accounts: key ? [key] : [],
    },
  },
  mocha: { timeout: 120_000 },
};

export default config;
