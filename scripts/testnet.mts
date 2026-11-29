/**
 * qUSD on the QoreChain testnet (qorechain-diana, EVM chain id 9800).
 *
 *   npm run testnet -- doctor          check the live precompiles qUSD depends on (no wallet needed)
 *   npm run testnet -- init            create a fresh testnet-only wallet in .env and print the address to fund
 *   npm run testnet -- status          accounts, PQC keys, windows, balances
 *   npm run testnet -- setup           register PQC keys; fund + register the 3 oracle signers
 *   npm run testnet -- open deploy     open a short EVM window for the deployment (contract creation allowed)
 *   npm run testnet -- deploy          deploy collateral, oracle, pool, manager, qUSD
 *   npm run testnet -- open app        open an EVM window scoped to the qUSD contracts only
 *   npm run testnet -- price 2000      publish a 2-of-3 ML-DSA-87 signed price
 *   npm run testnet -- smoke           end-to-end run: vault, classical cap, lockdown, ML-DSA-87 rescue
 *   npm run testnet -- mint 0x.. 10    mint test collateral to an address
 *   npm run testnet -- close           close the deployer's EVM window
 *
 * Accounts come from QORE_MNEMONIC (a FRESH testnet-only wallet): index 0 is
 * the deployer, indices 1..3 are the oracle signers. Each account's ML-DSA-87
 * key is derived from the same mnemonic (@qorechain/sdk deriveUnifiedAccount).
 *
 * The window and registration code follows the create-qorechain-dapp Hardhat
 * template's scripts/window.ts (Apache-2.0, QoreChain).
 */
import "dotenv/config";
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from "node:fs";
import { StargateClient } from "@cosmjs/stargate";
import {
  EthNativeSigner,
  buildRegisterPqcKeyMsg,
  closeEvmWindowMsg,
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
const SMOKE_OUT = "deployments/testnet-smoke.json";
const PRECOMPILE = { pqcVerify: "0x0000000000000000000000000000000000000a01", pqcKeyStatus: "0x0000000000000000000000000000000000000a02", aiAnomaly: "0x0000000000000000000000000000000000000b02" };
// Window budgets: the chain counts value plus the maximum fee of every admitted transaction.
const FEE_CAP = 250_000_000_000n; // wei per gas
const WINDOWS = {
  deploy: { blocks: 600n, maxTxs: 10n, gas: 16_000_000n },
  app: { blocks: 1200n, maxTxs: 25n, gas: 12_000_000n },
};

const provider = new ethers.JsonRpcProvider(NET.evm, 9800);
const mnemonic = process.env.QORE_MNEMONIC?.trim();
const deployer = mnemonic ? await deriveUnifiedAccount(mnemonic, 0) : undefined;
const oracleAccounts = mnemonic
  ? (await Promise.all([1, 2, 3].map((i) => deriveUnifiedAccount(mnemonic, i)))).sort((a, b) => (BigInt(a.evm) < BigInt(b.evm) ? -1 : 1))
  : [];

function keys() {
  if (!deployer) throw new Error("Set QORE_MNEMONIC in .env (a fresh, testnet-only wallet), or run: npm run testnet -- init");
  return { deployer, oracles: oracleAccounts, wallet: new ethers.Wallet(deployer.privateKey, provider) };
}

const art = (name: string) => {
  const dir = name === "MockToken" ? "test/Mocks.sol" : `${name}.sol`;
  return JSON.parse(readFileSync(`artifacts/contracts/${dir}/${name}.json`, "utf8"));
};

function deployment() {
  if (!existsSync(OUT)) throw new Error("deploy first: npm run testnet -- deploy");
  return JSON.parse(readFileSync(OUT, "utf8"));
}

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

/** Send a contract transaction with an estimated gas limit and wait for it. */
async function send(c: ethers.Contract, method: string, args: unknown[]) {
  const gas = ((await c[method].estimateGas(...args)) * 13n) / 10n;
  const tx = await c[method](...args, { gasLimit: gas });
  const r = await tx.wait();
  if (!r || r.status !== 1) throw new Error(`${method} failed: ${tx.hash}`);
  return tx.hash as string;
}

/** The custom error a call would revert with, or "ok" when it would succeed. */
async function wouldRevert(c: ethers.Contract, method: string, args: unknown[]) {
  try {
    await c[method].staticCall(...args);
    return "ok";
  } catch (e: any) {
    return e?.revert?.name ?? c.interface.parseError(e?.data ?? "0x")?.name ?? String(e?.shortMessage ?? e?.message ?? e).slice(0, 120);
  }
}

async function publishPrice(usd: string) {
  const { oracles, wallet } = keys();
  const oracle = new ethers.Contract(deployment().oracle, art("PQOracle").abi, wallet);
  const block = await provider.getBlock("latest");
  const last: bigint = await oracle.updatedAt();
  const now = BigInt(block!.timestamp) > last ? BigInt(block!.timestamp) : last + 1n;
  const round: bigint = (await oracle.round()) + 1n;
  const p = ethers.parseEther(usd);
  const digest = ethers.getBytes(await oracle.priceDigest(p, now, round));
  const who = oracles.slice(0, 2);
  const sigs = who.map((o) => ethers.hexlify(mldsa87.sign(o.pqc.secretKey, digest)));
  return send(oracle, "submit", [p, now, who.map((o) => o.evm), sigs]);
}

const cmds: Record<string, (...a: string[]) => Promise<void>> = {
  /** Read-only: prove the live precompiles behave the way the contracts assume. */
  async doctor() {
    let failed = 0;
    const check = (ok: boolean, text: string) => {
      console.log(`${ok ? "PASS" : "FAIL"}  ${text}`);
      if (!ok) failed++;
    };
    const iface = new ethers.Interface([
      "function pqcVerify(bytes pubkey, bytes signature, bytes message) view returns (bool)",
      "function pqcKeyStatus(address account) view returns (bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven)",
    ]);
    const call = (to: string, data: string) => provider.call({ to, data }).catch(() => "0x");

    check((await provider.getNetwork()).chainId === 9800n, "EVM chain id is 9800");
    const params: any = await (await fetch(`${NET.rest}/cosmos/evm/vm/v1/params`)).json();
    const active: string[] = (params?.params?.active_static_precompiles ?? []).map((a: string) => a.toLowerCase());
    check(active.includes(PRECOMPILE.pqcVerify), "pqcVerify (0x0A01) is active");
    check(active.includes(PRECOMPILE.pqcKeyStatus), "pqcKeyStatus (0x0A02) is active");

    const status = await call(PRECOMPILE.pqcKeyStatus, iface.encodeFunctionData("pqcKeyStatus", ["0x0000000000000000000000000000000000000001"]));
    let four = false;
    try {
      four = iface.decodeFunctionResult("pqcKeyStatus", status).length === 4;
    } catch {}
    check(four, "pqcKeyStatus returns (registered, algorithmId, pubkey, possessionProven)");

    // A real ML-DSA-87 signature over a 32-byte digest, the way PQAuth.requireSigned passes it.
    const key = mldsa87.keygen(ethers.getBytes(ethers.id("qusd-doctor")));
    const other = mldsa87.keygen(ethers.getBytes(ethers.id("qusd-doctor-other")));
    const digest = ethers.getBytes(ethers.id("qUSD doctor message"));
    const sig = mldsa87.sign(key.secretKey, digest);
    const verify = async (pub: Uint8Array, s: Uint8Array, m: Uint8Array) => {
      const ret = await call(PRECOMPILE.pqcVerify, iface.encodeFunctionData("pqcVerify", [pub, s, m]));
      return ret.length === 66 && BigInt(ret) === 1n;
    };
    check(await verify(key.publicKey, sig, digest), "pqcVerify accepts a real ML-DSA-87 signature made with @qorechain/pqc");
    const tampered = digest.slice();
    tampered[0] ^= 1;
    check(!(await verify(key.publicKey, sig, tampered)), "pqcVerify rejects a changed message");
    check(!(await verify(other.publicKey, sig, digest)), "pqcVerify rejects another key");

    const ai = await call(PRECOMPILE.aiAnomaly, "0x");
    const aiActive = active.includes(PRECOMPILE.aiAnomaly) || ai !== "0x";
    console.log(`INFO  aiAnomalyCheck (0x0B02) is ${aiActive ? "active" : "not active on this network: the classical-outflow AI screen is skipped (cap and lockdown still apply)"}`);
    if (failed) throw new Error(`${failed} check(s) failed`);
    console.log("All checks passed: the contracts' assumptions hold on the live testnet.");
  },
  async init() {
    if (mnemonic) throw new Error(".env already has QORE_MNEMONIC; run status to see the addresses");
    const phrase = ethers.Wallet.createRandom().mnemonic!.phrase;
    appendFileSync(".env", `${existsSync(".env") ? "\n" : ""}QORE_MNEMONIC=${phrase}\n`);
    const acc = await deriveUnifiedAccount(phrase, 0);
    console.log(`Fresh testnet-only wallet saved in .env (never commit it).\nFund this address from the faucet (https://dashboard.qorechain.io/faucet):\n  ${acc.cosmos}\n  ${acc.evm}`);
  },
  async status() {
    const { deployer, oracles } = keys();
    for (const [label, a] of [["deployer", deployer], ...oracles.map((o, i) => [`oracle ${i}`, o] as const)] as const) {
      const k = await fetchPqcStatus({ rest: NET.rest, address: a.cosmos });
      const w: any = await evmWindowStatus({ rest: NET.rest, address: a.cosmos });
      const scope = w.found && w.live ? `${w.remainingTxs} txs${w.allowedTargets?.length ? `, ${w.allowedTargets.length} targets` : ", any target"}` : "none";
      console.log(`${label.padEnd(9)} ${a.evm} ${a.cosmos}  ${(Number(await qorBalance(a.cosmos)) / 1e6).toFixed(3)} QOR  key:${k.registered ? "yes" : "no"}  window:${scope}`);
    }
    if (existsSync(OUT)) console.log("deployment:", readFileSync(OUT, "utf8"));
  },
  async setup() {
    const { deployer, oracles } = keys();
    console.log("deployer key:", await ensureKey(deployer));
    for (const o of oracles) {
      if ((await qorBalance(o.cosmos)) < 500_000n) {
        const msg = { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: deployer.cosmos, toAddress: o.cosmos, amount: [{ denom: "uqor", amount: "2000000" }] } };
        console.log(`fund ${o.cosmos}:`, await broadcast(deployer, "hybrid", [msg]));
        await new Promise((r) => setTimeout(r, 7000));
      }
      console.log(`oracle key ${o.evm}:`, await ensureKey(o));
    }
  },
  /** `deploy`: any target, few transactions. `app`: only the qUSD contracts. */
  async open(kind = "deploy") {
    const { deployer } = keys();
    if (kind !== "deploy" && kind !== "app") throw new Error("open deploy | open app");
    const w = WINDOWS[kind];
    const d = kind === "app" ? deployment() : undefined;
    const allowedTargets = d ? [d.collateral, d.oracle, d.stabilityPool, d.vaultManager, d.qusd] : undefined;
    const msg = openEvmWindowMsg({ sender: deployer.cosmos, blocks: w.blocks, maxTxs: w.maxTxs, maxValue: evmWindowCost({ gas: w.gas, maxFeePerGas: FEE_CAP }), allowedTargets });
    console.log(`${kind} window (${w.maxTxs} txs, ${w.blocks} blocks, ${allowedTargets ? "qUSD contracts only" : "any target"}):`, await broadcast(deployer, "hybrid", [msg]));
  },
  async close() {
    const { deployer } = keys();
    console.log("window closed:", await broadcast(deployer, "hybrid", [closeEvmWindowMsg(deployer.cosmos)]));
  },
  async deploy() {
    const { oracles, wallet } = keys();
    const create = async (name: string, args: unknown[]) => {
      const a = art(name);
      const f = new ethers.ContractFactory(a.abi, a.bytecode, wallet);
      const tx = await f.getDeployTransaction(...args);
      const gas = ((await provider.estimateGas({ ...tx, from: wallet.address })) * 12n) / 10n;
      const c = await f.deploy(...args, { gasLimit: gas });
      await c.waitForDeployment();
      console.log(`${name.padEnd(14)} ${await c.getAddress()}`);
      return c;
    };
    const coll = await create("MockToken", ["qUSD test collateral (fETH stand-in)", "tfETH"]);
    const oracle = await create("PQOracle", ["tfETH / USD", oracles.map((o) => o.evm), 2, 86_400, 6000]);
    const nonce = await wallet.getNonce();
    const poolAddr = ethers.getCreateAddress({ from: wallet.address, nonce });
    const mgrAddr = ethers.getCreateAddress({ from: wallet.address, nonce: nonce + 1 });
    const qusdAddr = ethers.getCreateAddress({ from: wallet.address, nonce: nonce + 2 });
    await create("StabilityPool", [qusdAddr, await coll.getAddress(), mgrAddr]);
    await create("VaultManager", [await coll.getAddress(), qusdAddr, poolAddr, await oracle.getAddress(), wallet.address]);
    await create("QUSD", [mgrAddr, poolAddr]);
    mkdirSync("deployments", { recursive: true });
    const out = { chainId: 9800, collateral: await coll.getAddress(), oracle: await oracle.getAddress(), stabilityPool: poolAddr, vaultManager: mgrAddr, qusd: qusdAddr, deployer: wallet.address, oracleSigners: oracles.map((o) => o.evm), deployedAt: new Date().toISOString() };
    writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");
    console.log(`saved ${OUT}`);
  },
  async price(usd = "2000") {
    console.log(`price $${usd} published: ${await publishPrice(usd)}`);
  },
  async mint(to: string, amount = "10") {
    const t = new ethers.Contract(deployment().collateral, art("MockToken").abi, keys().wallet);
    console.log(`minted ${amount} tfETH to ${to}: ${await send(t, "mint", [to, ethers.parseEther(amount)])}`);
  },
  /**
   * The Q-Day story on the live chain, with the deployer as the vault owner:
   * open a vault, hit the classical cap, lock down, then move collateral out
   * with an ML-DSA-87 signature checked by the real pqcVerify precompile.
   */
  async smoke() {
    const { deployer, wallet } = keys();
    const d = deployment();
    const E = ethers.parseEther;
    const token = new ethers.Contract(d.collateral, art("MockToken").abi, wallet);
    const manager = new ethers.Contract(d.vaultManager, art("VaultManager").abi, wallet);
    const steps: { step: string; result: string }[] = [];
    const note = (step: string, result: string) => {
      steps.push({ step, result });
      console.log(`${step.padEnd(52)} ${result}`);
    };
    const pqExecute = async (action: number, amount: bigint, to: string) => {
      const nonce = (await manager.guards(wallet.address)).nonce;
      const deadline = BigInt((await provider.getBlock("latest"))!.timestamp) + 3600n;
      const digest = ethers.getBytes(await manager.actionDigest(action, wallet.address, amount, to, nonce, deadline));
      const sig = ethers.hexlify(mldsa87.sign(deployer.pqc.secretKey, digest));
      return send(manager, "pqExecute", [action, wallet.address, amount, to, deadline, sig]);
    };

    if ((await wouldRevert(manager, "price", [])) !== "ok") note("publish a 2-of-3 ML-DSA-87 signed price ($2000)", await publishPrice("2000"));
    if (!(await manager.vaults(wallet.address)).active) {
      note("mint 2 tfETH test collateral", await send(token, "mint", [wallet.address, E("2")]));
      note("approve the vault manager", await send(token, "approve", [d.vaultManager, ethers.MaxUint256]));
      note("open a vault: 2 tfETH, borrow 500 qUSD", await send(manager, "openVault", [E("2"), E("500")]));
    }
    if ((await manager.guards(wallet.address)).lockdown) note("ML-DSA-87 unlock (left over from an earlier run)", await pqExecute(4, 0n, ethers.ZeroAddress));
    note("ECDSA key alone: withdraw 1 tfETH (over the daily cap)", `refused: ${await wouldRevert(manager, "withdrawCollateral", [E("1")])}`);
    note("owner presses lockdown (one ECDSA tx)", await send(manager, "lockdown", []));
    note("ECDSA key alone: withdraw 0.01 tfETH", `refused: ${await wouldRevert(manager, "withdrawCollateral", [E("0.01")])}`);
    note("ECDSA key alone: borrow 10 qUSD", `refused: ${await wouldRevert(manager, "borrow", [E("10")])}`);
    const safe = ethers.Wallet.createRandom().address;
    note(`ML-DSA-87 rescue: 0.5 tfETH to ${safe.slice(0, 10)}…`, await pqExecute(0, E("0.5"), safe));
    note("safe address balance", `${ethers.formatEther(await token.balanceOf(safe))} tfETH`);
    note("ML-DSA-87 unlock", await pqExecute(4, 0n, ethers.ZeroAddress));
    writeFileSync(SMOKE_OUT, JSON.stringify({ ranAt: new Date().toISOString(), owner: wallet.address, steps }, null, 2) + "\n");
    console.log(`saved ${SMOKE_OUT}`);
  },
};

const [cmd = "status", ...args] = process.argv.slice(2);
if (!cmds[cmd]) throw new Error(`unknown command ${cmd}`);
cmds[cmd](...args).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
