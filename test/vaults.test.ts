import { expect } from "chai";
import { ethers } from "hardhat";

import { E, deployProtocol, loadFixture, pushPrice } from "./helpers";

describe("Vaults, stability pool, liquidation, redemption", () => {
  const fixture = () => deployProtocol();

  it("opens a vault, mints qUSD and charges a 0.5% fee to the treasury", async () => {
    const { manager, qusd, alice, treasury } = await loadFixture(fixture);
    await manager.connect(alice).openVault(E(1), E(1000));
    expect(await qusd.balanceOf(alice.address)).to.equal(E(1000));
    expect(await qusd.balanceOf(treasury.address)).to.equal(E(5));
    const [coll, debt] = await manager.vaultOf(alice.address);
    expect(coll).to.equal(E(1));
    expect(debt).to.equal(E(1005));
    expect(await manager.icrOf(alice.address)).to.be.closeTo(E(1.99), E(0.01));
  });

  it("refuses to open below the 110% minimum ratio", async () => {
    const { manager, alice } = await loadFixture(fixture);
    await expect(manager.connect(alice).openVault(E(0.5), E(950))).to.be.revertedWithCustomError(manager, "BelowMCR");
  });

  it("borrow and withdraw are refused if they would break 110%", async () => {
    const { manager, alice } = await loadFixture(fixture);
    // small vault so the $1,000/day classical cap is not what stops us
    await manager.connect(alice).openVault(E(0.1), E(100)); // $200 vs 100.5 debt
    await expect(manager.connect(alice).withdrawCollateral(E(0.05))).to.be.revertedWithCustomError(manager, "BelowMCR");
    await manager.connect(alice).withdrawCollateral(E(0.01));
    await expect(manager.connect(alice).borrow(E(100))).to.be.revertedWithCustomError(manager, "BelowMCR");
  });

  it("repay and close return the collateral", async () => {
    const { manager, qusd, fETH, alice, bob } = await loadFixture(fixture);
    await manager.connect(alice).openVault(E(0.2), E(100)); // $400 of collateral
    await manager.connect(bob).openVault(E(1), E(100));
    await qusd.connect(bob).transfer(alice.address, E(10)); // cover the fee
    await manager.connect(alice).repay(E(50));
    const before = await fETH.balanceOf(alice.address);
    await manager.connect(alice).closeVault();
    expect(await fETH.balanceOf(alice.address)).to.equal(before + E(0.2));
    expect((await manager.vaultOf(alice.address))[2]).to.equal(false);
  });

  it("liquidates an unhealthy vault into the stability pool; depositors profit", async () => {
    const ctx = await loadFixture(fixture);
    const { manager, pool, qusd, fETH, alice, bob, carol, liquidator } = ctx;
    await manager.connect(alice).openVault(E(1), E(1000)); // ICR ~199%
    await manager.connect(bob).openVault(E(3), E(1000));
    await manager.connect(carol).openVault(E(3), E(1000));
    await pool.connect(bob).provide(E(1000));
    await pool.connect(carol).provide(E(1000));

    await expect(manager.liquidate(alice.address)).to.be.revertedWithCustomError(manager, "Healthy");
    await pushPrice(ctx, E(1050)); // crash: alice at ~104%
    const liqBefore = await fETH.balanceOf(liquidator.address);
    await expect(manager.connect(liquidator).liquidate(alice.address)).to.emit(manager, "Liquidated");

    expect(await fETH.balanceOf(liquidator.address) - liqBefore).to.equal(E(0.005));
    expect(await pool.totalDeposits()).to.equal(E(2000) - E(1005));
    expect(await pool.totalCollateral()).to.equal(E(0.995));
    const [q, c] = await pool.balanceOf(bob.address);
    // bob lost 502.5 qUSD and gained 0.4975 fETH worth 522.4 USD
    expect(q).to.equal(E(497.5));
    expect(c).to.equal(E(0.4975));
    expect((c * E(1050)) / E(1)).to.be.gt(E(502.5));
    expect(await qusd.totalSupply()).to.equal(E(3015) - E(1005) + E(0)); // alice's debt burned (incl fees)
  });

  it("redistributes what the pool cannot absorb to the other vaults (totals conserved)", async () => {
    const ctx = await loadFixture(fixture);
    const { manager, pool, alice, bob, carol } = ctx;
    await manager.connect(alice).openVault(E(1), E(1000));
    await manager.connect(bob).openVault(E(3), E(500));
    await manager.connect(carol).openVault(E(1), E(500));
    await pool.connect(bob).provide(E(201)); // can absorb 200
    const totalCollBefore = await manager.totalColl();
    const totalDebtBefore = await manager.totalDebt();
    await pushPrice(ctx, E(1050));
    await manager.liquidate(alice.address);
    const [bc, bd] = await manager.vaultOf(bob.address);
    const [cc, cd] = await manager.vaultOf(carol.address);
    // 805 of debt redistributed 3:1 by collateral stake
    expect(bd - E(502.5)).to.be.closeTo(E(805) * 3n / 4n, E(0.000001));
    expect(cd - E(502.5)).to.be.closeTo(E(805) / 4n, E(0.000001));
    expect(await manager.totalDebt()).to.equal(totalDebtBefore - E(200));
    const pooledColl = (E(0.995) * E(200)) / E(1005);
    expect(await manager.totalColl()).to.equal(totalCollBefore - E(0.005) - pooledColl);
    expect(bc + cc).to.be.closeTo(E(4) + E(0.995) - pooledColl, 10n);
  });

  it("cannot liquidate the last vault when the pool cannot cover it", async () => {
    const ctx = await loadFixture(fixture);
    await ctx.manager.connect(ctx.alice).openVault(E(1), E(1000));
    await pushPrice(ctx, E(1050));
    await expect(ctx.manager.liquidate(ctx.alice.address)).to.be.revertedWithCustomError(ctx.manager, "CannotLiquidateLast");
  });

  it("redeems qUSD at face value (minus 0.5%): the peg floor", async () => {
    const ctx = await loadFixture(fixture);
    const { manager, qusd, fETH, alice, bob, treasury } = ctx;
    await manager.connect(alice).openVault(E(1), E(1000));
    await manager.connect(bob).openVault(E(2), E(500));
    const before = await fETH.balanceOf(alice.address);
    await manager.connect(alice).redeem(E(200), [alice.address, bob.address]);
    // 200 qUSD at $2000 = 0.1 fETH, minus 0.5%
    expect(await fETH.balanceOf(alice.address) - before).to.equal(E(0.0995));
    expect(await fETH.balanceOf(treasury.address)).to.equal(E(0.0005));
    expect(await qusd.balanceOf(alice.address)).to.equal(E(800));
  });

  it("redemption must walk vaults from the lowest ratio up", async () => {
    const ctx = await loadFixture(fixture);
    const { manager, alice, bob } = ctx;
    await manager.connect(alice).openVault(E(1), E(1000)); // lower ICR
    await manager.connect(bob).openVault(E(2), E(500)); // higher ICR
    // 700 qUSD empties bob's 502.5 debt, then reaches alice, whose ratio is lower
    await expect(manager.connect(alice).redeem(E(700), [bob.address, alice.address])).to.be.revertedWithCustomError(manager, "NotAscending");
  });

  it("keeps the books balanced across a random sequence of operations", async () => {
    const ctx = await loadFixture(fixture);
    const { manager, pool, qusd, fETH, alice, bob, carol } = ctx;
    const users = [alice, bob, carol];
    for (const u of users) await manager.connect(u).openVault(E(2), E(500));
    let seed = 42;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
    for (let i = 0; i < 40; i++) {
      const u = users[rnd(3)];
      const op = rnd(5);
      try {
        if (op === 0) await manager.connect(u).addCollateral(E(rnd(5) / 10 + 0.1));
        if (op === 1) await manager.connect(u).borrow(E(rnd(200) + 10));
        if (op === 2) await manager.connect(u).repay(E(rnd(50) + 1));
        if (op === 3) await manager.connect(u).withdrawCollateral(E(rnd(3) / 10 + 0.05));
        if (op === 4) await pool.connect(u).provide(E(rnd(100) + 1));
      } catch {
        /* refused operations are fine; balances must still hold */
      }
      const held = await fETH.balanceOf(await manager.getAddress());
      expect(held).to.equal(await manager.totalColl());
      let debts = 0n;
      for (const x of users) debts += (await manager.vaultOf(x.address))[1];
      expect(debts).to.equal(await manager.totalDebt());
      const supply = await qusd.totalSupply();
      expect(supply).to.equal(await manager.totalDebt()); // every qUSD is someone's debt
      expect(await qusd.balanceOf(await pool.getAddress())).to.equal(await pool.totalDeposits());
    }
  });
});
