// Pump.fun 6H paper sprint bot (Dec 17 edition): buy confirmed dips only,
// pyramid only into strength, exit on hard rules, probe for guardrail.
// Paper money only; deterministic. (traceability rewrite)
import { LAMPORTS_PER_SOL, runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = Number(LAMPORTS_PER_SOL);
const CFG = {
  dipWindowSlots: 1200, flowWindowSlots: 240, outflowWindowSlots: 90,
  minAgeSlots: 200, maxAgeSlots: 20000,
  minReserveSol: 10, maxReserveSol: 60,
  trancheSol: 0.2, stakeCapSol: 0.9, minBuySol: 0.02, probeSol: 0.02,
  probeMinReserveSol: 2, probeStartSlot: 2400, probePaceCoins: 34,
  runSlots: 54000, dipRatioLow: 0.45, dipRatioHigh: 0.68,
  minNetInflowSol: 0.6, minBuys: 10, minBuyers: 6,
  inflowDominance: 1.4, maxBuyerShare: 0.45,
  stopLossFrac: 0.15, takeProfitFrac: 0.22,
  trailArmFrac: 0.12, trailDropFrac: 0.1, maxHoldSlots: 3000,
  addSpacingSlots: 12, addMinValueRatio: 0.98,
  outflowExitSol: -1.2, feeHaircut: 0.987, buySlippageBps: 2500,
} as const;

interface TapeTrade { slot: number; isBuy: boolean; sol: number; wallet: string; price: number; }
interface CoinTrack {
  bornSlot: number; creator: string; creatorSold: boolean; tape: TapeTrade[];
  entered: boolean; probe: boolean; entrySlot: number; peakNetSol: number; lastAddSlot: number;
}
const tracks = new Map<Pubkey, CoinTrack>();
const roundTripped = new Set<string>();
let firstSlot = -1;

function newTrack(bornSlot: number, creator: string): CoinTrack {
  return { bornSlot, creator, creatorSold: false, tape: [], entered: false,
    probe: false, entrySlot: -1, peakNetSol: 0, lastAddSlot: -1 };
}
function curvePrice(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}
function flowStats(tape: TapeTrade[], fromSlot: number) {
  let inflowSol = 0, outflowSol = 0, buyCount = 0, latestIsBuy = false;
  const buyers = new Map<string, number>();
  for (const t of tape) {
    if (t.slot < fromSlot) continue;
    if (t.isBuy) {
      inflowSol += t.sol; buyCount++;
      buyers.set(t.wallet, (buyers.get(t.wallet) ?? 0) + t.sol);
    } else outflowSol += t.sol;
    latestIsBuy = t.isBuy;
  }
  return { inflowSol, outflowSol, buyCount, buyers, latestIsBuy };
}
function dipConfirmed(track: CoinTrack, slot: number, nowPrice: number): boolean {
  const dipTape = track.tape.filter((t) => t.slot >= slot - CFG.dipWindowSlots);
  if (dipTape.length < 25) return false;
  let high = 0;
  for (const t of dipTape) if (t.price > high) high = t.price;
  if (high <= 0 || nowPrice <= 0) return false;
  const ratio = nowPrice / high;
  const flow = flowStats(dipTape, slot - CFG.flowWindowSlots);
  const share = flow.inflowSol > 0
    ? Math.max(...flow.buyers.values()) / flow.inflowSol : 1;
  return ratio >= CFG.dipRatioLow && ratio <= CFG.dipRatioHigh
    && flow.inflowSol - flow.outflowSol >= CFG.minNetInflowSol
    && flow.buyCount >= CFG.minBuys && flow.buyers.size >= CFG.minBuyers
    && flow.inflowSol >= flow.outflowSol * CFG.inflowDominance
    && share <= CFG.maxBuyerShare && flow.latestIsBuy;
}
function dipScore(track: CoinTrack, slot: number): number {
  const f = flowStats(track.tape, slot - CFG.flowWindowSlots);
  return (f.inflowSol - f.outflowSol) + f.buyers.size * 0.05;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    const sellPending = new Set<string>();
    const buyPending = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'sell' ? sellPending : buyPending).add(p.order.mint);
    }
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!tracks.has(event.mint)) tracks.set(event.mint, newTrack(event.slot, event.creator));
      } else if (event.event === 'TradeEvent') {
        let track = tracks.get(event.mint);
        if (!track) { track = newTrack(event.slot, event.creator); tracks.set(event.mint, track); }
        if (!event.is_buy && event.user === track.creator) track.creatorSold = true;
        track.tape.push({
          slot: event.slot, isBuy: event.is_buy,
          sol: Number(event.sol_amount) / LAMPORTS, wallet: event.user,
          price: curvePrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
        });
        const cutoff = batch.slot - CFG.dipWindowSlots * 2;
        while (track.tape.length && track.tape[0].slot < cutoff) track.tape.shift();
      }
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy'
        && Number(fill.quote_lamports) >= 0.01 * LAMPORTS) roundTripped.add(fill.mint);
    }
    const liquidationSol = (mint: string): number => {
      const position = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!position || !curve) return 0;
      const tokens = Number(position.token_amount);
      const vt = Number(curve.virtual_token_reserves);
      const vq = Number(curve.virtual_quote_reserves);
      if (tokens <= 0 || vt <= 0) return 0;
      return (vq * tokens) / (vt + tokens) / LAMPORTS;
    };
    for (const [mint, position] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (sellPending.has(mint)) continue;
      const track = tracks.get(mint);
      const costSol = Number(position.cost_lamports) / LAMPORTS;
      const netSol = liquidationSol(mint) * CFG.feeHaircut;
      if (track && netSol > track.peakNetSol) track.peakNetSol = netSol;
      const heldSlots = track && track.entrySlot >= 0 ? batch.slot - track.entrySlot : 0;
      let exit = false;
      if (track?.probe) exit = true;
      else if (netSol <= costSol * (1 - CFG.stopLossFrac)) exit = true;
      else if (netSol >= costSol * (1 + CFG.takeProfitFrac)) exit = true;
      else if (track && track.peakNetSol >= costSol * (1 + CFG.trailArmFrac)
        && netSol <= track.peakNetSol * (1 - CFG.trailDropFrac)) exit = true;
      else if (heldSlots > CFG.maxHoldSlots) exit = true;
      else if (track) {
        const flow = flowStats(track.tape, batch.slot - CFG.outflowWindowSlots);
        if (flow.inflowSol - flow.outflowSol < CFG.outflowExitSol && netSol < costSol * 0.92) exit = true;
        if (track.creatorSold && netSol < costSol * 0.9) exit = true;
      }
      if (exit) orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10000 });
    }
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    const elapsed = batch.slot - firstSlot;
    const paceTarget = Math.floor((elapsed / CFG.runSlots) * CFG.probePaceCoins);
    const probeNeeded = roundTripped.size < paceTarget && elapsed > CFG.probeStartSlot;
    const picks: { mint: string; score: number; probe: boolean }[] = [];
    for (const [mint, track] of tracks) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const held = state.positions.has(mint);
      if (held || buyPending.has(mint)) {
        if (held && !track.probe && !sellPending.has(mint)
          && batch.slot - track.lastAddSlot >= CFG.addSpacingSlots) {
          const costSol = Number(state.positions.get(mint)!.cost_lamports) / LAMPORTS;
          const grossSol = liquidationSol(mint);
          if (costSol < CFG.stakeCapSol && grossSol >= costSol * CFG.addMinValueRatio) {
            picks.push({ mint, score: 1000 + grossSol / Math.max(costSol, 1e-9), probe: false });
          }
        }
        continue;
      }
      if (track.entered || track.creatorSold) continue;
      const age = batch.slot - track.bornSlot;
      if (age < CFG.minAgeSlots || age > CFG.maxAgeSlots) continue;
      const nowPrice = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const liquid = reserveSol >= CFG.minReserveSol && reserveSol <= CFG.maxReserveSol;
      const activeTape = track.tape.filter((t) => t.slot >= batch.slot - CFG.dipWindowSlots).length;
      if (liquid && dipConfirmed(track, batch.slot, nowPrice)) {
        picks.push({ mint, score: dipScore(track, batch.slot), probe: false });
      } else if (probeNeeded && liquid && activeTape >= 25) {
        picks.push({ mint, score: -1, probe: true });
      }
    }
    picks.sort((a, b) => b.score - a.score);
    for (const pick of picks) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const held = state.positions.has(pick.mint);
      if (!held && openSlots <= 0) continue;
      const replyCap = state.maxBuyLamports(pick.mint);
      let lamports = BigInt(Math.floor((pick.probe ? CFG.probeSol : CFG.trancheSol) * LAMPORTS));
      if (lamports > replyCap) lamports = replyCap;
      if (lamports < BigInt(Math.floor(CFG.minBuySol * LAMPORTS))) continue;
      if (freeCash < lamports + txFee) continue;
      const track = tracks.get(pick.mint)!;
      if (!held) {
        track.entered = true; track.probe = pick.probe;
        track.entrySlot = batch.slot; track.peakNetSol = 0; openSlots -= 1;
      }
      track.lastAddSlot = batch.slot;
      orders.push({ side: 'buy', mint: pick.mint, quote_lamports: lamports, max_slippage_bps: CFG.buySlippageBps });
      freeCash -= lamports + txFee;
    }
    return orders;
  },
});
