/**
 * Live demo on the local chain: deploys qUSD, seeds vaults and the stability
 * pool, and serves a dashboard with the buttons for the video:
 * crash the price, liquidate, leaked-key attack, lockdown, ML-DSA-87 rescue,
 * redeem. Every price and every rescue is a REAL ML-DSA-87 signature
 * (@qorechain/pqc); on the local chain the precompile is the test stand-in.
 *
 *   node scripts/localchain.cjs                 (terminal 1)
 *   npx hardhat run scripts/demo.ts --network local   (terminal 2)
 *   open http://localhost:8600
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ethers } from "hardhat";
import { Action, E, deadline, deployProtocol, pushPrice, pqSign } from "../test/helpers";

const PORT = Number(process.env.DEMO_PORT ?? 8600);

async function main() {
  console.log("deploying qUSD (takes ~30 s: real ML-DSA-87 keys and signatures)...");
  const ctx = await deployProtocol({ price: E(2000), maxMoveBps: 6000 });
  const { manager, pool, qusd, fETH, oracle, alice, bob, carol, liquidator, relayer, attacker, treasury } = ctx;

  // Seed: three vaults and a stability pool.
  await manager.connect(alice).openVault(E(1), E(1000)); // the victim, ~199%
  await manager.connect(bob).openVault(E(3), E(1000));
  await manager.connect(carol).openVault(E(4), E(1000));
  await pool.connect(bob).provide(E(1000));
  await pool.connect(carol).provide(E(800));

  const log: { t: number; kind: string; text: string }[] = [];
  const note = (kind: string, text: string) => {
    log.push({ t: Date.now(), kind, text });
    if (log.length > 100) log.shift();
    console.log(`[${kind}] ${text}`);
  };
  note("info", "Deployed. Alice, Bob and Carol opened vaults; Bob and Carol put 1,800 qUSD in the stability pool.");

  const fmt = (x: bigint, d = 2) => Number(ethers.formatEther(x)).toLocaleString(undefined, { maximumFractionDigits: d });
  const people = { alice, bob, carol };

  async function state() {
    const price = await oracle.price();
    const vaults = [];
    for (const [name, s] of Object.entries(people)) {
      const [coll, debt, active] = await manager.vaultOf(s.address);
      const icr = active && debt > 0n ? (coll * price) / debt : 0n;
      const g = await manager.guards(s.address);
      vaults.push({
        name,
        address: s.address,
        active,
        coll: fmt(coll, 4),
        debt: fmt(debt),
        icr: active ? Number(ethers.formatEther(icr)) * 100 : null,
        lockdown: g.lockdown,
        classicalLeft: fmt(await manager.classicalLeftToday(s.address)),
      });
    }
    return {
      price: fmt(price),
      round: Number(await oracle.round()),
      signers: `${await oracle.threshold()} of ${await oracle.signerCount()} ML-DSA-87 signers`,
      supply: fmt(await qusd.totalSupply()),
      tcr: Number(ethers.formatEther(await manager.tcr())) * 100,
      totalColl: fmt(await manager.totalColl(), 4),
      pool: { qusd: fmt(await pool.totalDeposits()), coll: fmt(await pool.totalCollateral(), 4) },
      vaults,
      attackerStolen: fmt((await fETH.balanceOf(attacker.address)) - E(1000), 4), // it started with 1,000 test fETH
      treasuryQUSD: fmt(await qusd.balanceOf(treasury.address)),
      log: log.slice(-40),
    };
  }

  const reason = (e: any) => {
    const m = String(e?.shortMessage ?? e?.message ?? e);
    const custom = m.match(/custom error '([^']+)'/)?.[1] ?? m.match(/reverted with custom error '([^']+)'/)?.[1];
    if (custom) return custom;
    try {
      const data = e?.data ?? e?.info?.error?.data;
      if (data) return manager.interface.parseError(data)?.name ?? oracle.interface.parseError(data)?.name ?? m;
    } catch {}
    return m.slice(0, 160);
  };

  const actions: Record<string, (body: any) => Promise<void>> = {
    async price(b) {
      const p = E(String(b.price));
      await pushPrice(ctx, p);
      note("oracle", `New price $${b.price}: signed by 2 of 3 oracle keys with ML-DSA-87, each checked on chain by pqcVerify.`);
    },
    async forge() {
      // attacker tries to push a fake price with its own ML-DSA key in a signer's name
      const now = BigInt((await ethers.provider.getBlock("latest"))!.timestamp) + 1n;
      const round = (await oracle.round()) + 1n;
      const digest = await oracle.priceDigest(E(1), now, round);
      const s0 = await pqSign(ctx.pc, ctx.oracleKeys[0], digest);
      const fake = await pqSign(ctx.pc, ctx.userKeys.attacker, digest, ctx.oracleKeys[1]);
      try {
        await oracle.connect(attacker).submit(E(1), now, [ctx.oracleSigners[0].address, ctx.oracleSigners[1].address], [s0, fake]);
        note("bad", "Forged price ACCEPTED (should never happen)");
      } catch (e) {
        note("good", `Forged $1 price refused: ${reason(e)}. One stolen oracle key is not enough, and a fake signature fails pqcVerify.`);
      }
    },
    async liquidate() {
      let any = false;
      for (const [name, s] of Object.entries(people)) {
        const [, , active] = await manager.vaultOf(s.address);
        if (!active) continue;
        try {
          await manager.connect(liquidator).liquidate(s.address);
          note("liq", `Liquidated ${name}: debt absorbed by the stability pool, collateral to depositors, 0.5% to the liquidator.`);
          any = true;
        } catch (e) {
          if (reason(e) !== "Healthy") note("info", `${name}: ${reason(e)}`);
        }
      }
      if (!any) note("info", "No vault below 110%: nothing to liquidate.");
    },
    async attack() {
      // The attacker has Alice's ECDSA key = can send transactions as `alice`.
      try {
        await manager.connect(alice).withdrawCollateral(E(0.9));
        note("bad", "Leaked ECDSA key withdrew collateral!");
      } catch (e) {
        note("good", `Leaked ECDSA key tried to withdraw 0.9 fETH: refused (${reason(e)}).`);
      }
      try {
        await manager.connect(alice).borrow(E(500));
        note("bad", "Leaked ECDSA key borrowed 500 qUSD!");
      } catch (e) {
        note("good", `Leaked ECDSA key tried to borrow 500 qUSD: refused (${reason(e)}).`);
      }
      const { sig, dl } = await sign(ctx.userKeys.attacker, Action.WithdrawCollateral, E(0.9), attacker.address);
      try {
        await manager.connect(attacker).pqExecute(Action.WithdrawCollateral, alice.address, E(0.9), attacker.address, dl, sig);
        note("bad", "Attacker's ML-DSA key moved Alice's collateral!");
      } catch (e) {
        note("good", `Attacker signed with its own ML-DSA-87 key: refused (${reason(e)}).`);
      }
    },
    async lockdown() {
      await manager.connect(alice).lockdown();
      note("info", "Alice pressed Lockdown (one ECDSA tx): every classical outflow from her vault is now off.");
    },
    async rescue() {
      const safe = ethers.Wallet.createRandom().address;
      const [coll, debt] = await manager.vaultOf(alice.address);
      const p = await oracle.price();
      // keep 150% so the vault stays safe; move the rest
      const keep = (debt * E(1.5)) / p;
      const amount = coll > keep ? coll - keep : 0n;
      if (amount === 0n) return note("info", "Nothing spare to rescue at this price.");
      const { sig, dl } = await sign(ctx.userKeys.alice, Action.WithdrawCollateral, amount, safe);
      await manager.connect(relayer).pqExecute(Action.WithdrawCollateral, alice.address, amount, safe, dl, sig);
      note("good", `Alice signed with her ML-DSA-87 key; a relayer paid the gas: ${fmt(amount, 4)} fETH moved to a fresh safe address ${safe.slice(0, 10)}…`);
    },
    async redeem() {
      const order = [];
      for (const [, s] of Object.entries(people)) {
        const [, debt, active] = await manager.vaultOf(s.address);
        if (active && debt > 0n) order.push({ a: s.address, icr: await manager.icrOf(s.address) });
      }
      order.sort((x, y) => (x.icr < y.icr ? -1 : 1));
      const amount = E(100); // Carol kept 200 qUSD out of the stability pool
      const before = await fETH.balanceOf(carol.address);
      await manager.connect(carol).redeem(amount, order.map((o) => o.a));
      note("info", `Carol redeemed 100 qUSD for ${fmt((await fETH.balanceOf(carol.address)) - before, 5)} fETH ($1 per qUSD minus 0.5%): the peg floor.`);
    },
  };

  async function sign(key: (typeof ctx.userKeys)["alice"], a: number, amount: bigint, to: string) {
    const g = await manager.guards(alice.address);
    const dl = await deadline();
    const digest = await manager.actionDigest(a, alice.address, amount, to, g.nonce, dl);
    return { sig: await pqSign(ctx.pc, key, digest, ctx.userKeys.alice), dl };
  }

  const html = readFileSync(join(__dirname, "..", "web", "index.html"));
  let busy = Promise.resolve();
  createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    try {
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(html);
      }
      if (req.method === "GET" && url.pathname === "/state") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(await state()));
      }
      const name = url.pathname.replace(/^\/action\//, "");
      if (req.method === "POST" && actions[name]) {
        let body = "";
        for await (const c of req) body += c;
        const run = busy.then(() => actions[name](body ? JSON.parse(body) : {}));
        busy = run.catch(() => undefined);
        await run.catch((e) => note("bad", `${name}: ${reason(e)}`));
        res.writeHead(200, { "content-type": "application/json" });
        return res.end("{}");
      }
      res.writeHead(404).end();
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: String(e) }));
    }
  }).listen(PORT, () => console.log(`\nqUSD demo on http://localhost:${PORT}`));
  await new Promise(() => {});
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
