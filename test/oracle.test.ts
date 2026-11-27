import { expect } from "chai";
import { ethers, network } from "hardhat";

import { E, deployProtocol, loadFixture, nextObservation, pqKey, pqSign, pushPrice, registerKey } from "./helpers";

describe("PQOracle: ML-DSA-87 signed prices", () => {
  const fixture = () => deployProtocol();

  async function signed(ctx: Awaited<ReturnType<typeof fixture>>, price: bigint, idx: number[], keyOverride?: Record<number, ReturnType<typeof pqKey>>) {
    const now = await nextObservation(ctx.oracle);
    const round = (await ctx.oracle.round()) + 1n;
    const digest = await ctx.oracle.priceDigest(price, now, round);
    const sigs = [];
    for (const i of idx) sigs.push(await pqSign(ctx.pc, keyOverride?.[i] ?? ctx.oracleKeys[i], digest, ctx.oracleKeys[i]));
    return { now, sigs, who: idx.map((i) => ctx.oracleSigners[i].address) };
  }

  it("accepts a 2-of-3 quorum of real ML-DSA-87 signatures", async () => {
    const ctx = await loadFixture(fixture);
    await expect(pushPrice(ctx, E(2100), [0, 2])).to.emit(ctx.oracle, "PriceUpdated");
    expect(await ctx.oracle.latestPrice()).to.equal(E(2100));
  });

  it("rejects a single signature (below threshold)", async () => {
    const ctx = await loadFixture(fixture);
    const s = await signed(ctx, E(2100), [0]);
    await expect(ctx.oracle.submit(E(2100), s.now, s.who, s.sigs)).to.be.revertedWithCustomError(ctx.oracle, "TooFewSigners");
  });

  it("rejects a forged signature (attacker key, signer's name)", async () => {
    const ctx = await loadFixture(fixture);
    const s = await signed(ctx, E(1), [0, 1], { 1: pqKey("attacker") });
    await expect(ctx.oracle.submit(E(1), s.now, s.who, s.sigs)).to.be.revertedWithCustomError(ctx.oracle, "BadPQSignature");
  });

  it("rejects a price that differs from what was signed", async () => {
    const ctx = await loadFixture(fixture);
    const s = await signed(ctx, E(2100), [0, 1]);
    await expect(ctx.oracle.submit(E(1500), s.now, s.who, s.sigs)).to.be.revertedWithCustomError(ctx.oracle, "BadPQSignature");
  });

  it("rejects a replayed update", async () => {
    const ctx = await loadFixture(fixture);
    const s = await signed(ctx, E(2100), [0, 1]);
    await ctx.oracle.submit(E(2100), s.now, s.who, s.sigs);
    await expect(ctx.oracle.submit(E(2100), s.now, s.who, s.sigs)).to.be.revertedWithCustomError(ctx.oracle, "NotIncreasing");
  });

  it("rejects a signer whose key possession is not proven (copied public key)", async () => {
    const ctx = await loadFixture(fixture);
    await registerKey(ctx.pc, ctx.oracleSigners[1].address, ctx.oracleKeys[1], false);
    const s = await signed(ctx, E(2100), [0, 1]);
    await expect(ctx.oracle.submit(E(2100), s.now, s.who, s.sigs)).to.be.revertedWithCustomError(ctx.oracle, "PQKeyNotProven");
  });

  it("rejects duplicate or unsorted signers", async () => {
    const ctx = await loadFixture(fixture);
    const s = await signed(ctx, E(2100), [1, 0]);
    await expect(ctx.oracle.submit(E(2100), s.now, s.who, s.sigs)).to.be.revertedWithCustomError(ctx.oracle, "UnknownOrUnsortedSigner");
    const d = await signed(ctx, E(2100), [0, 0]);
    await expect(ctx.oracle.submit(E(2100), d.now, d.who, d.sigs)).to.be.revertedWithCustomError(ctx.oracle, "UnknownOrUnsortedSigner");
  });

  it("rejects a move larger than the circuit breaker allows", async () => {
    const ctx = await loadFixture(fixture);
    const s = await signed(ctx, E(100), [0, 1]); // -95%
    await expect(ctx.oracle.submit(E(100), s.now, s.who, s.sigs)).to.be.revertedWithCustomError(ctx.oracle, "MoveTooLarge");
  });

  it("refuses to serve a stale price", async () => {
    const ctx = await loadFixture(fixture);
    await network.provider.send("evm_increaseTime", [3601]);
    await network.provider.send("evm_mine");
    await expect(ctx.oracle.latestPrice()).to.be.revertedWithCustomError(ctx.oracle, "StalePrice");
  });

  it("rotates its signer set only with a post-quantum quorum, and old signers lose power", async () => {
    const ctx = await loadFixture(fixture);
    const newSigners = [ctx.oracleSigners[0].address, ctx.oracleSigners[1].address];
    const digest = await ctx.oracle.signersDigest(newSigners, 2);
    const sigs = [await pqSign(ctx.pc, ctx.oracleKeys[0], digest), await pqSign(ctx.pc, ctx.oracleKeys[2], digest)];
    await ctx.oracle.setSigners(newSigners, 2, [ctx.oracleSigners[0].address, ctx.oracleSigners[2].address], sigs);
    expect(await ctx.oracle.isSigner(ctx.oracleSigners[2].address)).to.equal(false);
    await expect(pushPrice(ctx, E(2050), [0, 2])).to.be.revertedWithCustomError(ctx.oracle, "UnknownOrUnsortedSigner");
    await expect(pushPrice(ctx, E(2050), [0, 1])).to.emit(ctx.oracle, "PriceUpdated");
  });
});
