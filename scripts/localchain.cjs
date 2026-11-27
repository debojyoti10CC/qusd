// A local EVM chain in pure JavaScript (Ganache, in process) served over
// JSON-RPC on http://127.0.0.1:8545. Used for tests and the local demo on
// machines where Hardhat's native node binary is not allowed to run.
// Chain id 9800 like the QoreChain testnet EVM.
const http = require("node:http");
const ganache = require("ganache");

const port = Number(process.env.LOCALCHAIN_PORT || 8545);
const provider = ganache.provider({
  logging: { quiet: true },
  chain: { chainId: 9800, hardfork: "shanghai", allowUnlimitedContractSize: false, vmErrorsOnRPCResponse: true },
  miner: { blockGasLimit: 30_000_000, defaultGasPrice: 1_000_000_000, defaultTransactionGasLimit: "estimate" },
  wallet: { totalAccounts: 20, defaultBalance: 100_000, mnemonic: "test test test test test test test test test test test junk" },
});

async function handle(msg) {
  try {
    let result = await provider.request({ method: msg.method, params: msg.params ?? [] });
    // Ganache under-estimates calls that cross into the precompile stand-ins
    // (63/64 gas forwarding): pad the estimate generously.
    if (msg.method === "eth_estimateGas") {
      const est = BigInt(result);
      const padded = est * 2n + 200_000n;
      result = "0x" + (padded > 15_000_000n ? 15_000_000n : padded).toString(16);
    }
    return { jsonrpc: "2.0", id: msg.id, result };
  } catch (e) {
    // Hand revert data back as a hex string, the way clients expect it.
    let data = e.data;
    if (data && typeof data === "object") data = data.result ?? data.data ?? undefined;
    return { jsonrpc: "2.0", id: msg.id, error: { code: e.code ?? -32000, message: e.message, data } };
  }
}

http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      res.setHeader("content-type", "application/json");
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("access-control-allow-headers", "content-type");
      if (req.method === "OPTIONS") return res.end();
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
      }
      const out = Array.isArray(msg) ? await Promise.all(msg.map(handle)) : await handle(msg);
      res.end(JSON.stringify(out));
    });
  })
  .listen(port, "127.0.0.1", () => console.log(`local chain (ganache, chain id 9800) on http://127.0.0.1:${port}`));
