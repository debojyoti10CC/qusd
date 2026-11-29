import { expect } from "chai";
import { ethers } from "hardhat";

import { Action, E, deadline, deployProtocol, loadFixture, pqKey, pqSign } from "./helpers";

/**
 * Q-Day drill for vaults: the attacker holds Alice's classical ECDSA key (we
 * act as `alice` with the attacker's intent). Everything a classical key alone
 * can do must be capped; everything beyond needs Alice's ML-DSA-87 key.
 */
describe("Q-Day: a leaked ECDSA key cannot drain a vault", () => {
  async function fixture() {
    const ctx = await deployProtocol();
    // Alice: 10 fETH ($20,000) vault, 1,000 qUSD debt
    await ctx.manager.connect(ctx.alice).openVault(E(10), E(1000));
    return ctx;
  }

  async function signAction(ctx: Awaited<ReturnType<typeof fixture>>, key = ctx.userKeys.alice, a: number, amount: bigint, to: string, dl?: bigint, owner = ctx.alice.address, contract?: string) {
    const g = await ctx.manager.guards(owner);
    const d = dl ?? (await deadline());
    const digest = contract
      ? ethers.keccak256(
          ethers.AbiCoder.defaultAbiCoder().encode(
            ["bytes32", "uint256", "address", "uint8", "address", "uint256", "address", "uint64", "uint256"],
            [await ctx.manager.PQ_ACTION_TYPEHASH(), 9800n, contract, a, owner, amount, to, g.nonce, d],
          ),
        )
      : await ctx.manager.actionDigest(a, owner, amount, to, g.nonce, d);
    return { sig: await pqSign(ctx.pc, key, digest, ctx.userKeys.alice), dl: d };
  }

  it("the leaked key is capped at $1,000/day of outflows", async () => {
    const ctx = await loadFixture(fixture);
    // opening already used $1,000 of today's classical allowance
    await expect(ctx.manager.connect(ctx.alice).withdrawCollateral(E(1))).to.be.revertedWithCustomError(ctx.manager, "ClassicalLimitExceeded");
    await expect(ctx.manager.connect(ctx.alice).borrow(E(500))).to.be.revertedWithCustomError(ctx.manager, "ClassicalLimitExceeded");
    await expect(ctx.manager.connect(ctx.alice).closeVault()).to.be.revertedWithCustomError(ctx.manager, "ClassicalLimitExceeded");
  });

  it("lockdown: one ECDSA tx freezes every classical outflow; ECDSA cannot undo it", async () => {
    const ctx = await loadFixture(fixture);
    await ctx.manager.connect(ctx.alice).lockdown();
    await ctx.manager.connect(ctx.alice).addCollateral(E(1)); // inflows still fine
    await expect(ctx.manager.connect(ctx.alice).withdrawCollateral(E(0.01))).to.be.revertedWithCustomError(ctx.manager, "LockedDown");
    expect(await ctx.manager.classicalLeftToday(ctx.alice.address)).to.equal(0);
    // only Alice's ML-DSA-87 key unlocks
    const { sig, dl } = await signAction(ctx, ctx.userKeys.alice, Action.Unlock, 0n, ethers.ZeroAddress);
    await ctx.manager.connect(ctx.relayer).pqExecute(Action.Unlock, ctx.alice.address, 0n, ethers.ZeroAddress, dl, sig);
    expect((await ctx.manager.guards(ctx.alice.address)).lockdown).to.equal(false);
  });

  it("rescue: Alice's ML-DSA-87 signature moves the collateral to a safe address, relayed by anyone", async () => {
    const ctx = await loadFixture(fixture);
    const safe = ethers.Wallet.createRandom().address;
    const { sig, dl } = await signAction(ctx, ctx.userKeys.alice, Action.WithdrawCollateral, E(5), safe);
    await expect(ctx.manager.connect(ctx.relayer).pqExecute(Action.WithdrawCollateral, ctx.alice.address, E(5), safe, dl, sig))
      .to.emit(ctx.manager, "PQAction");
    expect(await ctx.fETH.balanceOf(safe)).to.equal(E(5));
  });

  it("the attacker's own ML-DSA key cannot authorize Alice's vault", async () => {
    const ctx = await loadFixture(fixture);
    const { sig, dl } = await signAction(ctx, ctx.userKeys.attacker, Action.WithdrawCollateral, E(9), ctx.attacker.address);
    await expect(ctx.manager.connect(ctx.attacker).pqExecute(Action.WithdrawCollateral, ctx.alice.address, E(9), ctx.attacker.address, dl, sig))
      .to.be.revertedWithCustomError(ctx.manager, "BadPQSignature");
  });

  it("a signed action cannot be changed, replayed, used late, or used on another deployment", async () => {
    const ctx = await loadFixture(fixture);
    const safe = ethers.Wallet.createRandom().address;
    const { sig, dl } = await signAction(ctx, ctx.userKeys.alice, Action.WithdrawCollateral, E(1), safe);
    // changed recipient
    await expect(ctx.manager.pqExecute(Action.WithdrawCollateral, ctx.alice.address, E(1), ctx.attacker.address, dl, sig)).to.be.revertedWithCustomError(ctx.manager, "BadPQSignature");
    // changed amount
    await expect(ctx.manager.pqExecute(Action.WithdrawCollateral, ctx.alice.address, E(9), safe, dl, sig)).to.be.revertedWithCustomError(ctx.manager, "BadPQSignature");
    await ctx.manager.pqExecute(Action.WithdrawCollateral, ctx.alice.address, E(1), safe, dl, sig);
    // replay
    await expect(ctx.manager.pqExecute(Action.WithdrawCollateral, ctx.alice.address, E(1), safe, dl, sig)).to.be.revertedWithCustomError(ctx.manager, "BadPQSignature");
    // expired
    const old = await signAction(ctx, ctx.userKeys.alice, Action.WithdrawCollateral, E(1), safe, 1n);
    await expect(ctx.manager.pqExecute(Action.WithdrawCollateral, ctx.alice.address, E(1), safe, 1n, old.sig)).to.be.revertedWithCustomError(ctx.manager, "Expired");
    // signed for another contract / chain
    const other = await signAction(ctx, ctx.userKeys.alice, Action.WithdrawCollateral, E(1), safe, undefined, ctx.alice.address, ethers.Wallet.createRandom().address);
    await expect(ctx.manager.pqExecute(Action.WithdrawCollateral, ctx.alice.address, E(1), safe, other.dl, other.sig)).to.be.revertedWithCustomError(ctx.manager, "BadPQSignature");
  });

  it("a copied public key without proof of possession is useless", async () => {
    const ctx = await loadFixture(fixture);
    await ctx.pc.keyStatus.setKey(ctx.alice.address, ctx.userKeys.alice.publicKey, false);
    const { sig, dl } = await signAction(ctx, ctx.userKeys.alice, Action.WithdrawCollateral, E(1), ctx.alice.address);
    await expect(ctx.manager.pqExecute(Action.WithdrawCollateral, ctx.alice.address, E(1), ctx.alice.address, dl, sig)).to.be.revertedWithCustomError(ctx.manager, "PQKeyNotProven");
  });

  it("QoreChain's AI anomaly screen blocks a flagged classical outflow; the PQ path still works", async () => {
    const ctx = await loadFixture(fixture);
    await ctx.manager.connect(ctx.alice).repay(E(500)); // nothing to do with the limit
    await ethers.provider.send("evm_increaseTime", [86_400]);
    await ethers.provider.send("evm_mine", []);
    const { pushPrice } = await import("./helpers");
    await pushPrice(ctx, E(2000));
    await ctx.pc.ai.setFlagged(ctx.alice.address, true);
    await expect(ctx.manager.connect(ctx.alice).withdrawCollateral(E(0.1))).to.be.revertedWithCustomError(ctx.manager, "AIFlagged");
    const { sig, dl } = await signAction(ctx, ctx.userKeys.alice, Action.WithdrawCollateral, E(0.1), ctx.alice.address);
    await ctx.manager.pqExecute(Action.WithdrawCollateral, ctx.alice.address, E(0.1), ctx.alice.address, dl, sig);
  });

  it("raising the classical limit needs ML-DSA-87; lowering does not", async () => {
    const ctx = await loadFixture(fixture);
    await ctx.manager.connect(ctx.alice).lowerClassicalLimit(E(100));
    await expect(ctx.manager.connect(ctx.alice).lowerClassicalLimit(E(5000))).to.be.revertedWith("only lower");
    const { sig, dl } = await signAction(ctx, ctx.userKeys.alice, Action.SetClassicalLimit, E(5000), ethers.ZeroAddress);
    await ctx.manager.pqExecute(Action.SetClassicalLimit, ctx.alice.address, E(5000), ethers.ZeroAddress, dl, sig);
    expect((await ctx.manager.guards(ctx.alice.address)).dailyLimitUsd).to.equal(E(5000));
  });

  it("PQ close: a relayer repays the debt and the collateral goes where Alice signed", async () => {
    const ctx = await loadFixture(fixture);
    await ctx.manager.connect(ctx.bob).openVault(E(5), E(1000));
    await ctx.qusd.connect(ctx.bob).transfer(ctx.relayer.address, E(1000));
    await ctx.qusd.connect(ctx.alice).transfer(ctx.relayer.address, E(5)); // fee part
    const safe = ethers.Wallet.createRandom().address;
    const { sig, dl } = await signAction(ctx, ctx.userKeys.alice, Action.Close, 0n, safe);
    await ctx.manager.connect(ctx.relayer).pqExecute(Action.Close, ctx.alice.address, 0n, safe, dl, sig);
    expect(await ctx.fETH.balanceOf(safe)).to.equal(E(10));
    expect(await ctx.qusd.balanceOf(ctx.relayer.address)).to.equal(0);
  });

  it("borrowing through the PQ path sends qUSD to the signed recipient", async () => {
    const ctx = await loadFixture(fixture);
    const to = ethers.Wallet.createRandom().address;
    const { sig, dl } = await signAction(ctx, ctx.userKeys.alice, Action.Borrow, E(3000), to);
    await ctx.manager.pqExecute(Action.Borrow, ctx.alice.address, E(3000), to, dl, sig);
    expect(await ctx.qusd.balanceOf(to)).to.equal(E(3000));
    void pqKey;
  });

  it("lockdown also freezes the stability-pool deposit; only ML-DSA-87 moves it out", async () => {
    const ctx = await loadFixture(fixture);
    await ctx.pool.connect(ctx.alice).provide(E(500));
    const shares = await ctx.pool.shares(ctx.alice.address);
    await ctx.manager.connect(ctx.alice).lockdown();
    await expect(ctx.pool.connect(ctx.alice).withdraw(shares)).to.be.revertedWithCustomError(ctx.pool, "LockedDown");
    // nobody but the manager can use the signed path
    await expect(ctx.pool.connect(ctx.attacker).withdrawFor(ctx.alice.address, shares, ctx.attacker.address)).to.be.revertedWithCustomError(ctx.pool, "NotManager");
    const safe = ethers.Wallet.createRandom().address;
    const { sig, dl } = await signAction(ctx, ctx.userKeys.alice, Action.PoolWithdraw, shares, safe);
    await ctx.manager.connect(ctx.relayer).pqExecute(Action.PoolWithdraw, ctx.alice.address, shares, safe, dl, sig);
    expect(await ctx.qusd.balanceOf(safe)).to.equal(E(500));
    expect(await ctx.pool.shares(ctx.alice.address)).to.equal(0);
  });

  it("reports the AI screen status and refuses out-of-range inputs cleanly", async () => {
    const ctx = await loadFixture(fixture);
    expect(await ctx.manager.aiScreenActive()).to.equal(true); // the local stand-in answers
    await expect(ctx.manager.connect(ctx.alice).repay(E(5000))).to.be.revertedWithCustomError(ctx.manager, "DebtTooSmall");
    const huge = 2n ** 128n;
    const { sig, dl } = await signAction(ctx, ctx.userKeys.alice, Action.SetClassicalLimit, huge, ethers.ZeroAddress);
    await expect(ctx.manager.pqExecute(Action.SetClassicalLimit, ctx.alice.address, huge, ethers.ZeroAddress, dl, sig)).to.be.revertedWithCustomError(ctx.manager, "LimitTooLarge");
  });
});
