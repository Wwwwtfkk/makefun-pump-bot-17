// Dec 17 pump.fun paper bot: dip entries with flow confirmation,
// scale into winners, hard exits, small probes to meet the activity pace. v2
import {
  LAMPORTS_PER_SOL,
  runBot,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const P = {
  lookback: 1200,
  flowSpan: 240,
  exitSpan: 90,
  youngest: 200,
  oldest: 20000,
  reserveLo: 10,
  reserveHi: 60,
  slice: 0.2,
  cap: 0.9,
  minTicket: 0.02,
  probeTicket: 0.02,
  probeAfter: 2400,
  probeGoal: 34,
  horizon: 54000,
  dipLo: 0.45,
  dipHi: 0.68,
  netInMin: 0.6,
  buysMin: 10,
  buyersMin: 6,
  dominance: 1.4,
  whaleMax: 0.45,
  stop: 0.15,
  target: 0.22,
  trailArm: 0.12,
  trailGive: 0.1,
  holdMax: 3000,
  addGap: 12,
  addFloor: 0.98,
  bleed: -1.2,
  haircut: 0.987,
  slip: 2500,
};

type Tick = { at: number; buy: boolean; sol: number; who: string; px: number };
type Coin = {
  born: number;
  maker: string;
  makerOut: boolean;
  ticks: Tick[];
  tried: boolean;
  probe: boolean;
  since: number;
  best: number;
  lastAdd: number;
};

const coins = new Map<Pubkey, Coin>();
const finished = new Set<string>();
let t0 = -1;

const fresh = (born: number, maker: string): Coin => ({
  born,
  maker,
  makerOut: false,
  ticks: [],
  tried: false,
  probe: false,
  since: -1,
  best: 0,
  lastAdd: -1,
});

const pxOf = (vq: bigint, vt: bigint) => (vt > 0n ? Number(vq) / Number(vt) : 0);

function flow(ticks: Tick[], since: number) {
  let into = 0;
  let outof = 0;
  let nBuys = 0;
  let lastBuy = false;
  const perBuyer = new Map<string, number>();
  for (const t of ticks) {
    if (t.at < since) continue;
    if (t.buy) {
      into += t.sol;
      nBuys += 1;
      perBuyer.set(t.who, (perBuyer.get(t.who) ?? 0) + t.sol);
    } else {
      outof += t.sol;
    }
    lastBuy = t.buy;
  }
  return { into, outof, nBuys, perBuyer, lastBuy };
}

function dipOk(c: Coin, now: number, px: number) {
  const win = c.ticks.filter((t) => t.at >= now - P.lookback);
  if (win.length < 25) return false;
  const hi = Math.max(...win.map((t) => t.px));
  if (!(hi > 0) || !(px > 0)) return false;
  const depth = px / hi;
  const f = flow(win, now - P.flowSpan);
  const whale = f.into > 0 ? Math.max(...f.perBuyer.values()) / f.into : 1;
  return (
    depth >= P.dipLo &&
    depth <= P.dipHi &&
    f.into - f.outof >= P.netInMin &&
    f.nBuys >= P.buysMin &&
    f.perBuyer.size >= P.buyersMin &&
    f.into >= f.outof * P.dominance &&
    whale <= P.whaleMax &&
    f.lastBuy
  );
}

const rankOf = (c: Coin, now: number) => {
  const f = flow(c.ticks, now - P.flowSpan);
  return f.into - f.outof + f.perBuyer.size / 20;
};

await runBot({
  onBatch(state, batch) {
    if (t0 < 0) t0 = batch.slot;
    const now = batch.slot;
    const caps = state.hello.caps;
    const fee = state.txFeeLamports();
    let cash = state.freeCashLamports();
    const orders: OrderInput[] = [];
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        if (!coins.has(ev.mint)) coins.set(ev.mint, fresh(ev.slot, ev.creator));
      } else if (ev.event === 'TradeEvent') {
        let c = coins.get(ev.mint);
        if (!c) {
          c = fresh(ev.slot, ev.creator);
          coins.set(ev.mint, c);
        }
        if (!ev.is_buy && ev.user === c.maker) c.makerOut = true;
        c.ticks.push({
          at: ev.slot,
          buy: ev.is_buy,
          sol: Number(ev.sol_amount) / SOL,
          who: ev.user,
          px: pxOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
        });
        const keepFrom = now - P.lookback * 2;
        while (c.ticks.length > 0 && c.ticks[0].at < keepFrom) c.ticks.shift();
      }
    }
    for (const f of batch.fills) {
      const bigEnough = Number(f.quote_lamports) >= 0.01 * SOL;
      if (f.status === 'filled' && f.side === 'buy' && bigEnough) finished.add(f.mint);
    }
    const cashOut = (mint: string) => {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve) return 0;
      const qty = Number(pos.token_amount);
      const vt = Number(curve.virtual_token_reserves);
      const vq = Number(curve.virtual_quote_reserves);
      if (qty <= 0 || vt <= 0) return 0;
      return ((vq * qty) / (vt + qty)) / SOL;
    };
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingSell.has(mint)) continue;
      const c = coins.get(mint);
      const cost = Number(pos.cost_lamports) / SOL;
      const net = cashOut(mint) * P.haircut;
      if (c && net > c.best) c.best = net;
      const heldFor = c && c.since >= 0 ? now - c.since : 0;
      let bail = false;
      if (c?.probe) bail = true;
      else if (net <= cost * (1 - P.stop)) bail = true;
      else if (net >= cost * (1 + P.target)) bail = true;
      else if (c && c.best >= cost * (1 + P.trailArm) && net <= c.best * (1 - P.trailGive)) bail = true;
      else if (heldFor > P.holdMax) bail = true;
      else if (c) {
        const f = flow(c.ticks, now - P.exitSpan);
        if (f.into - f.outof < P.bleed && net < cost * 0.92) bail = true;
        if (c.makerOut && net < cost * 0.9) bail = true;
      }
      if (bail) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }
    }
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    const elapsed = now - t0;
    const paceWant = Math.floor((elapsed / P.horizon) * P.probeGoal);
    const needProbe = finished.size < paceWant && elapsed > P.probeAfter;
    type Pick = { mint: string; score: number; probe: boolean };
    const picks: Pick[] = [];
    for (const [mint, c] of coins) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      const held = state.positions.has(mint);
      if (held || pendingBuy.has(mint)) {
        const canAdd = held && !c.probe && !pendingSell.has(mint) && now - c.lastAdd >= P.addGap;
        if (canAdd) {
          const cost = Number(state.positions.get(mint)!.cost_lamports) / SOL;
          const gross = cashOut(mint);
          if (cost < P.cap && gross >= cost * P.addFloor) {
            picks.push({ mint, score: 1000 + gross / Math.max(cost, 1e-9), probe: false });
          }
        }
        continue;
      }
      if (c.tried || c.makerOut) continue;
      const age = now - c.born;
      if (age < P.youngest || age > P.oldest) continue;
      const liquid = reserve >= P.reserveLo && reserve <= P.reserveHi;
      const recent = c.ticks.filter((t) => t.at >= now - P.lookback).length;
      const px = pxOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (liquid && dipOk(c, now, px)) {
        picks.push({ mint, score: rankOf(c, now), probe: false });
      } else if (needProbe && liquid && recent >= 25) {
        picks.push({ mint, score: -1, probe: true });
      }
    }
    picks.sort((a, b) => b.score - a.score);
    for (const pick of picks) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const held = state.positions.has(pick.mint);
      if (!held && slotsFree <= 0) continue;
      const ticketSol = pick.probe ? P.probeTicket : P.slice;
      let lamports = BigInt(Math.floor(ticketSol * SOL));
      const ceiling = state.maxBuyLamports(pick.mint);
      if (lamports > ceiling) lamports = ceiling;
      if (lamports < BigInt(Math.floor(P.minTicket * SOL))) continue;
      if (cash < lamports + fee) continue;
      const c = coins.get(pick.mint)!;
      if (!held) {
        c.tried = true;
        c.probe = pick.probe;
        c.since = now;
        c.best = 0;
        slotsFree -= 1;
      }
      c.lastAdd = now;
      orders.push({ side: 'buy', mint: pick.mint, quote_lamports: lamports, max_slippage_bps: P.slip });
      cash -= lamports + fee;
    }
    return orders;
  },
});
