import { ethers, network, artifacts } from "hardhat";
import { mldsa87 } from "@qorechain/pqc";
import { createHash } from "node:crypto";

export const PQC_VERIFY = "0x0000000000000000000000000000000000000A01";
export const PQC_KEY_STATUS = "0x0000000000000000000000000000000000000A02";
export const AI_ANOMALY = "0x0000000000000000000000000000000000000B02";

export const E = (n: number | string) => ethers.parseEther(String(n));
export const Action = { WithdrawCollateral: 0, Borrow: 1, Close: 2, SetClassicalLimit: 3, Unlock: 4, PoolWithdraw: 5 } as const;

/** A real ML-DSA-87 key pair, deterministic per label so tests are reproducible. */
export interface PQKey {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}
export function pqKey(label: string): PQKey {
  const seed = createHash("sha256").update(`qusd-test:${label}`).digest();
  return mldsa87.keygen(new Uint8Array(seed));
}

async function install(addr: string, name: string) {
  const art = await artifacts.readArtifact(name);
  const method = network.name === "hardhat" ? "hardhat_setCode" : "evm_setAccountCode";
  await network.provider.send(method, [addr, art.deployedBytecode]);
  return ethers.getContractAt(name, addr);
}

/** Snapshot-based fixtures that work on any dev chain with evm_snapshot. */
const fixtures = new Map<Function, { snap: string; value: unknown }>();
export async function loadFixture<T>(fn: () => Promise<T>): Promise<T> {
  const hit = fixtures.get(fn);
  if (hit) {
    await network.provider.send("evm_revert", [hit.snap]);
    hit.snap = await network.provider.send("evm_snapshot", []);
    return hit.value as T;
  }
  const value = await fn();
  fixtures.set(fn, { snap: await network.provider.send("evm_snapshot", []), value });
  return value;
}

/** Install the precompile stand-ins at QoreChain's precompile addresses. */
export async function installPrecompiles() {
  const verify = await install(PQC_VERIFY, "MockPQCVerify");
  const keyStatus = await install(PQC_KEY_STATUS, "MockPQCKeyStatus");
  const ai = await install(AI_ANOMALY, "MockAIAnomaly");
  return { verify, keyStatus, ai };
}

export type Precompiles = Awaited<ReturnType<typeof installPrecompiles>>;

/** Register `key` as `who`'s chain key (what MsgRegisterPQCKeyV2 does on QoreChain). */
export async function registerKey(pc: Precompiles, who: string, key: PQKey, proven = true) {
  await pc.keyStatus.setKey(who, key.publicKey, proven);
}

/**
 * Sign a 32-byte digest with ML-DSA-87. The signature is checked here with the
 * real verifier; only a genuinely valid signature is whitelisted in the mock
 * precompile, under the public key `asKey` (the key the contract will look up).
 */
export async function pqSign(pc: Precompiles, key: PQKey, digest: string, asKey: PQKey = key): Promise<string> {
  const msg = ethers.getBytes(digest);
  const sig = mldsa87.sign(key.secretKey, msg);
  if (mldsa87.verify(asKey.publicKey, msg, sig)) {
    const h = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(["bytes", "bytes", "bytes"], [asKey.publicKey, sig, msg]),
    );
    await pc.verify.allow(h);
  }
  return ethers.hexlify(sig);
}

/** Deploy the whole protocol: oracle (2-of-3), pool, manager, qUSD, test fETH. */
export async function deployProtocol(opts: { price?: bigint; maxMoveBps?: number } = {}) {
  const [deployer, alice, bob, carol, liquidator, relayer, attacker, treasury, ...rest] = await ethers.getSigners();
  const pc = await installPrecompiles();

  const oracleSigners = rest.slice(0, 3).sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
  const oracleKeys = oracleSigners.map((s, i) => pqKey(`oracle-${i}`));
  for (let i = 0; i < 3; i++) await registerKey(pc, oracleSigners[i].address, oracleKeys[i]);

  const fETH = await (await ethers.getContractFactory("MockToken")).deploy("Fest ETH", "fETH");
  const oracle = await (await ethers.getContractFactory("PQOracle")).deploy(
    "fETH / USD",
    oracleSigners.map((s) => s.address),
    2,
    3600,
    opts.maxMoveBps ?? 6000,
  );

  // Pool, manager and qUSD reference each other: predict the addresses.
  const nonce = await deployer.getNonce();
  const poolAddr = ethers.getCreateAddress({ from: deployer.address, nonce });
  const managerAddr = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
  const qusdAddr = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 2 });
  const pool = await (await ethers.getContractFactory("StabilityPool")).deploy(qusdAddr, await fETH.getAddress(), managerAddr);
  const manager = await (await ethers.getContractFactory("VaultManager")).deploy(
    await fETH.getAddress(),
    qusdAddr,
    poolAddr,
    await oracle.getAddress(),
    treasury.address,
  );
  const qusd = await (await ethers.getContractFactory("QUSD")).deploy(managerAddr, poolAddr);
  if ((await pool.getAddress()) !== poolAddr || (await manager.getAddress()) !== managerAddr) throw new Error("address prediction failed");

  const users = [alice, bob, carol, liquidator, relayer, attacker];
  for (const u of users) {
    await fETH.mint(u.address, E(1000));
    await fETH.connect(u).approve(managerAddr, ethers.MaxUint256);
  }
  const userKeys = { alice: pqKey("alice"), bob: pqKey("bob"), carol: pqKey("carol"), attacker: pqKey("attacker") };
  await registerKey(pc, alice.address, userKeys.alice);
  await registerKey(pc, bob.address, userKeys.bob);
  await registerKey(pc, carol.address, userKeys.carol);
  await registerKey(pc, attacker.address, userKeys.attacker);

  const ctx = { deployer, alice, bob, carol, liquidator, relayer, attacker, treasury, pc, fETH, oracle, pool, manager, qusd, oracleSigners, oracleKeys, userKeys };
  await pushPrice(ctx, opts.price ?? E(2000));
  return ctx;
}

export type Ctx = Awaited<ReturnType<typeof deployProtocol>>;

/** Publish a price signed by oracle signers `idx` (default first two). */
export async function nextObservation(oracle: Ctx["oracle"]) {
  const latest = BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
  const last = await oracle.updatedAt();
  return (latest > last ? latest : last) + 1n;
}

export async function pushPrice(ctx: Pick<Ctx, "pc" | "oracle" | "oracleSigners" | "oracleKeys">, price: bigint, idx = [0, 1]) {
  const now = await nextObservation(ctx.oracle as Ctx["oracle"]);
  const round = (await ctx.oracle.round()) + 1n;
  const digest = await ctx.oracle.priceDigest(price, now, round);
  const sigs = [];
  for (const i of idx) sigs.push(await pqSign(ctx.pc, ctx.oracleKeys[i], digest));
  return ctx.oracle.submit(price, now, idx.map((i) => ctx.oracleSigners[i].address), sigs);
}

export async function deadline(secs = 3600) {
  return BigInt((await ethers.provider.getBlock("latest"))!.timestamp) + BigInt(secs);
}
