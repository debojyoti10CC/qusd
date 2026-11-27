/**
 * qUSD on the QoreChain testnet (qorechain-diana, EVM chain id 9800).
 *
 *   npm run testnet -- status          accounts, PQC keys, windows, balances
 *   npm run testnet -- setup           register PQC keys; fund + register the 3 oracle signers
 *   npm run testnet -- open            open the deployer's EVM window (30 txs)
 *   npm run testnet -- deploy          deploy collateral, oracle, pool, manager, qUSD
 *   npm run testnet -- price 2000      publish a 2-of-3 ML-DSA-87 signed price
 *   npm run testnet -- mint 0x.. 10    mint test collateral to an address
 *
 * Accounts come from QORE_MNEMONIC (a FRESH testnet-only wallet): index 0 is
 * the deployer, indices 1..3 are the oracle signers. Each account's ML-DSA-87
 * key is derived from the same mnemonic (@qorechain/sdk deriveUnifiedAccount).
 *
 * The window and registration code follows the create-qorechain-dapp Hardhat
 * template's scripts/window.ts (Apache-2.0, QoreChain).
 *
 * STATUS: written against SDK 0.14 / chain v3.2.8; not yet run on testnet.
 */
import "dotenv/config";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { StargateClient } from "@cosmjs/stargate";
import {
  EthNativeSigner,
  buildRegisterPqcKeyMsg,
  deriveUnifiedAccount,
  fetchPqcStatus,
  openEvmWindowMsg,
  signProofOfPossession,
  type UnifiedAccount,
} from "@qorechain/sdk";
import { evmWindowCost, evmWindowStatus } from "@qorechain/evm";
import { mldsa87 } from "@qorechain/pqc";
import { ethers } from "ethers";

const NET = { chainId: "qorechain-diana", rest: "https://api-testnet.qore.host", rpc: "https://rpc-testnet.qore.host", evm: "https://evm-testnet.qore.host" };
const FEE = { amount: [{ denom: "uqor", amount: "100000" }], gas: "800000" };
const OUT = "deployments/testnet.json";

const mnemonic = process.env.QORE_MNEMONIC?.trim();
if (!mnemonic) throw new Error("Set QORE_MNEMONIC in .env (a fresh, testnet-only wallet).");
const deployer = await deriveUnifiedAccount(mnemonic, 0);
const oracles = (await Promise.all([1, 2, 3].map((i) => deriveUnifiedAccount(mnemonic, i)))).sort((a, b) => (BigInt(a.evm) < BigInt(b.evm) ? -1 : 1));
const provider = new ethers.JsonRpcProvider(NET.evm, 9800);
const wallet = new ethers.Wallet(deployer.privateKey, provider);

const art = (name: string) => {
  const dir = name === "MockToken" ? "test/Mocks.sol" : `${name}.sol`;
  return JSON.parse(readFileSync(`artifacts/contracts/${dir}/${name}.json`, "utf8"));
};

async function seq(address: string) {
  const r = await fetch(`${NET.rest}/cosmos/auth/v1beta1/accounts/${address}`);
  if (r.status === 404) throw new Error(`${address} has no QOR yet: fund it from the faucet first`);
  const b: any = await r.json();
  const a = b.account?.base_account ?? b.account ?? {};
  return { accountNumber: BigInt(a.account_number ?? 0), sequence: BigInt(a.sequence ?? 0) };
}

async function broadcast(acc: UnifiedAccount, mode: "hybrid" | "classical", messages: any[]) {
  const { accountNumber, sequence } = await seq(acc.cosmos);
  const signer = new EthNativeSigner(acc, { signMode: mode, rest: NET.rest });
  const t = await StargateClient.connect(NET.rpc);
  try {
    return (await signer.signAndBroadcast(t, { chainId: NET.chainId, accountNumber, sequence, fee: FEE, messages })).transactionHash;
  } finally {
    t.disconnect();
  }
}

async function qorBalance(addr: string) {
  const r: any = await (await fetch(`${NET.rest}/cosmos/bank/v1beta1/balances/${addr}/by_denom?denom=uqor`)).json();
  return BigInt(r?.balance?.amount ?? 0);
}

async function ensureKey(acc: UnifiedAccount) {
  const s = await fetchPqcStatus({ rest: NET.rest, address: acc.cosmos });
  if (s.registered) return "already registered";
  const pop = signProofOfPossession({ chainId: NET.chainId, account: acc.cosmos, keypair: acc.pqc });
  return broadcast(acc, "classical", [buildRegisterPqcKeyMsg(acc.cosmos, { pqcKeypair: acc.pqc, proofOfPossession: pop })]);
}

const cmds: Record<string, (...a: string[]) => Promise<void>> = {
  async status() {
    for (const [label, a] of [["deployer", deployer], ...oracles.map((o, i) => [`oracle ${i}`, o] as const)] as const) {
      const k = await fetchPqcStatus({ rest: NET.rest, address: a.cosmos });
      const w = await evmWindowStatus({ rest: NET.rest, address: a.cosmos });
      console.log(`${label.padEnd(9)} ${a.evm} ${a.cosmos}  ${(Number(await qorBalance(a.cosmos)) / 1e6).toFixed(3)} QOR  key:${k.registered ? "yes" : "no"}  window:${w.found && w.live ? `${w.remainingTxs} txs` : "none"}`);
    }
  },
  async setup() {
    console.log("deployer key:", await ensureKey(deployer));
    for (const o of oracles) {
      if ((await qorBalance(o.cosmos)) < 500_000n) {
        const send = { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: deployer.cosmos, toAddress: o.cosmos, amount: [{ denom: "uqor", amount: "2000000" }] } };
        console.log(`fund ${o.cosmos}:`, await broadcast(deployer, "hybrid", [send]));
        await new Promise((r) => setTimeout(r, 7000));
      }
      console.log(`oracle key ${o.evm}:`, await ensureKey(o));
    }
  },
  async open() {
    const maxTxs = 30n;
    const msg = openEvmWindowMsg({ sender: deployer.cosmos, blocks: 3000n, maxTxs, maxValue: evmWindowCost({ gas: 6_000_000n, maxFeePerGas: 250_000_000_000n }) * maxTxs });
    console.log("window opened:", await broadcast(deployer, "hybrid", [msg]));
  },
  async deploy() {
    const send = async (name: string, args: unknown[]) => {
      const a = art(name);
      const f = new ethers.ContractFactory(a.abi, a.bytecode, wallet);
      const tx = await f.getDeployTransaction(...args);
      const gas = ((await provider.estimateGas({ ...tx, from: wallet.address })) * 12n) / 10n;
      const c = await f.deploy(...args, { gasLimit: gas });
      await c.waitForDeployment();
      console.log(`${name.padEnd(14)} ${await c.getAddress()}`);
      return c;
    };
    const coll = await send("MockToken", ["qUSD test collateral (fETH stand-in)", "tfETH"]);
    const oracle = await send("PQOracle", ["tfETH / USD", oracles.map((o) => o.evm), 2, 86_400, 6000]);
    const nonce = await wallet.getNonce();
    const poolAddr = ethers.getCreateAddress({ from: wallet.address, nonce });
    const mgrAddr = ethers.getCreateAddress({ from: wallet.address, nonce: nonce + 1 });
    const qusdAddr = ethers.getCreateAddress({ from: wallet.address, nonce: nonce + 2 });
    await send("StabilityPool", [qusdAddr, await coll.getAddress(), mgrAddr]);
    await send("VaultManager", [await coll.getAddress(), qusdAddr, poolAddr, await oracle.getAddress(), wallet.address]);
    await send("QUSD", [mgrAddr, poolAddr]);
    mkdirSync("deployments", { recursive: true });
    const out = { chainId: 9800, collateral: await coll.getAddress(), oracle: await oracle.getAddress(), stabilityPool: poolAddr, vaultManager: mgrAddr, qusd: qusdAddr, deployer: wallet.address, oracleSigners: oracles.map((o) => o.evm), deployedAt: new Date().toISOString() };
    writeFileSync(OUT, JSON.stringify(out, null, 2));
    console.log(`saved ${OUT}`);
  },
  async price(usd = "2000") {
    if (!existsSync(OUT)) throw new Error("deploy first");
    const d = JSON.parse(readFileSync(OUT, "utf8"));
    const oracle = new ethers.Contract(d.oracle, art("PQOracle").abi, wallet);
    const block = await provider.getBlock("latest");
    const last: bigint = await oracle.updatedAt();
    const now = BigInt(block!.timestamp) > last ? BigInt(block!.timestamp) : last + 1n;
    const round: bigint = (await oracle.round()) + 1n;
    const p = ethers.parseEther(usd);
    const digest = ethers.getBytes(await oracle.priceDigest(p, now, round));
    const who = oracles.slice(0, 2);
    const sigs = who.map((o) => ethers.hexlify(mldsa87.sign(o.pqc.secretKey, digest)));
    const tx = await oracle.submit(p, now, who.map((o) => o.evm), sigs, { gasLimit: 900_000n });
    console.log(`price $${usd} published: ${tx.hash}`);
    await tx.wait();
  },
  async mint(to: string, amount = "10") {
    const d = JSON.parse(readFileSync(OUT, "utf8"));
    const t = new ethers.Contract(d.collateral, art("MockToken").abi, wallet);
    const tx = await t.mint(to, ethers.parseEther(amount), { gasLimit: 120_000n });
    console.log(`minted ${amount} tfETH to ${to}: ${tx.hash}`);
  },
};

const [cmd = "status", ...args] = process.argv.slice(2);
if (!cmds[cmd]) throw new Error(`unknown command ${cmd}`);
cmds[cmd](...args).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
