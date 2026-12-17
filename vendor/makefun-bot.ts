// Lean agent-fun/replay/v2 wire shim, written for this entry (Node 22+, erasable
// TypeScript only, zero dependencies, so `node main.ts` runs it with type stripping).
//
// Protocol in one paragraph: the harness writes one JSON object per line on stdin —
// first a `hello` (caps, fees, capital), then a `batch` per slot (events, marks,
// fills, account), finally `done`. The bot answers every batch with exactly one
// `reply` line on stdout echoing the batch seq, holding its orders. This file owns
// that loop and keeps a BotState snapshot current (cash, positions, latest curve
// reserves, orders still in flight) so the strategy only decides orders.
// Deterministic: nothing here reads a clock, the environment, or a random source.

export const PROTOCOL = 'agent-fun/replay/v2';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
const BPS_DENOMINATOR = 10_000n;
const MAX_REPLY_BYTES = 65_536;

export type Pubkey = string;
type U64 = string;

export interface Caps {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
  shorts: false;
  leverage: false;
}

export interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: Caps;
  latency_slots: number;
  fees: {
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface TradeEventRecord {
  event: 'TradeEvent';
  slot: number;
  mint: Pubkey;
  sol_amount: U64;
  is_buy: boolean;
  user: Pubkey;
  creator: Pubkey;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
  [key: string]: unknown;
}

export interface CreateEventRecord {
  event: 'CreateEvent';
  slot: number;
  mint: Pubkey;
  creator: Pubkey;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  [key: string]: unknown;
}

export interface CompleteEventRecord {
  event: 'CompleteEvent';
  slot: number;
  mint: Pubkey;
  [key: string]: unknown;
}

export type ChainEvent = TradeEventRecord | CreateEventRecord | CompleteEventRecord;

export interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

export interface Fill {
  client_id: string;
  mint: Pubkey;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  quote_lamports: U64;
  token_amount: U64;
  [key: string]: unknown;
}

export interface Account {
  cash_lamports: U64;
  positions: { mint: Pubkey; token_amount: U64; cost_lamports: U64 }[];
}

export interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

export interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}

export type Amount = bigint | string | number;

export interface BuyInput {
  side: 'buy';
  mint: Pubkey;
  quote_lamports: Amount;
  max_slippage_bps: number;
  client_id?: string;
}

export interface SellInput {
  side: 'sell';
  mint: Pubkey;
  token_amount: Amount;
  max_slippage_bps: number;
  client_id?: string;
}

export type OrderInput = BuyInput | SellInput;

export interface WireOrder {
  side: 'buy' | 'sell';
  client_id: string;
  mint: Pubkey;
  quote_lamports?: U64;
  token_amount?: U64;
  max_slippage_bps: number;
}

export interface Curve {
  mint: Pubkey;
  created_slot: number | null;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  reserves_slot: number;
  trades: number;
  complete: boolean;
}

export interface Holding {
  token_amount: bigint;
  cost_lamports: bigint;
}

export interface PendingOrder {
  order: WireOrder;
  seq: number;
  decided_slot: number;
}

export class ProtocolError extends Error {}
export class OrderError extends Error {}

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;

function amountToU64(value: Amount, what: string): U64 {
  let n: bigint;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) n = BigInt(value);
  else if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) n = BigInt(value);
  else throw new OrderError(`${what} is not a u64 amount`);
  if (n < 0n || n > 18_446_744_073_709_551_615n) throw new OrderError(`${what} out of u64 range`);
  return n.toString();
}

export class BotState {
  readonly hello: Hello;
  seq = -1;
  slot = -1;
  cash: bigint;
  readonly positions = new Map<Pubkey, Holding>();
  readonly curves = new Map<Pubkey, Curve>();
  readonly pending = new Map<string, PendingOrder>();
  #usedIds = new Set<string>();
  #nextId = 1;

  constructor(hello: Hello) {
    this.hello = hello;
    this.cash = BigInt(hello.capital.lamports);
  }

  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  /** Per-mint buy size cap for this reply: caps bps of the real SOL reserve. */
  maxBuyLamports(mint: Pubkey): bigint {
    const curve = this.curves.get(mint);
    if (!curve || curve.complete) return 0n;
    return (curve.real_quote_reserves * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS_DENOMINATOR;
  }

  committedPositionCount(): number {
    const mints = new Set<Pubkey>(this.positions.keys());
    for (const p of this.pending.values()) if (p.order.side === 'buy') mints.add(p.order.mint);
    return mints.size;
  }

  freeCashLamports(): bigint {
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= this.txFeeLamports();
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports ?? '0');
    }
    return free;
  }

  #curveFor(mint: Pubkey, createdSlot: number | null, slot: number): Curve {
    let curve = this.curves.get(mint);
    if (!curve) {
      curve = {
        mint, created_slot: createdSlot,
        virtual_token_reserves: 0n, virtual_quote_reserves: 0n,
        real_token_reserves: 0n, real_quote_reserves: 0n,
        reserves_slot: slot, trades: 0, complete: false,
      };
      this.curves.set(mint, curve);
    }
    return curve;
  }

  #setReserves(curve: Curve, src: Mark | TradeEventRecord, slot: number): void {
    curve.virtual_token_reserves = BigInt(src.virtual_token_reserves);
    curve.virtual_quote_reserves = BigInt(src.virtual_quote_reserves);
    curve.real_token_reserves = BigInt(src.real_token_reserves);
    curve.real_quote_reserves = BigInt(src.real_quote_reserves);
    curve.reserves_slot = slot;
  }

  #setAccount(account: Account): void {
    this.cash = BigInt(account.cash_lamports);
    this.positions.clear();
    for (const p of account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) {
        this.positions.set(p.mint, { token_amount: tokens, cost_lamports: BigInt(p.cost_lamports) });
      }
    }
  }

  /** Fold a batch in harness order: fills resolve pending, then account, marks, events. */
  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const fill of batch.fills) this.pending.delete(fill.client_id);
    this.#setAccount(batch.account);
    for (const mark of batch.marks) {
      const existing = this.curves.get(mark.mint);
      if (existing && mark.slot < existing.reserves_slot) continue;
      this.#setReserves(this.#curveFor(mark.mint, null, mark.slot), mark, mark.slot);
    }
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const curve = this.#curveFor(event.mint, event.slot, event.slot);
        curve.virtual_token_reserves = BigInt(event.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(event.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(event.real_token_reserves);
        curve.real_quote_reserves = 0n;
        curve.reserves_slot = event.slot;
      } else if (event.event === 'TradeEvent') {
        const curve = this.#curveFor(event.mint, null, event.slot);
        this.#setReserves(curve, event, event.slot);
        curve.trades += 1;
      } else {
        this.#curveFor(event.mint, null, event.slot).complete = true;
      }
    }
  }

  applyDone(done: Done): void {
    this.seq = done.seq;
    this.#setAccount(done.account);
  }

  #freshId(taken: Set<string>): string {
    for (;;) {
      const id = `o${this.#nextId++}`;
      if (!this.#usedIds.has(id) && !taken.has(id)) return id;
    }
  }

  /** Validate strategy orders and turn them into wire orders with client_ids. */
  toWireOrders(result: readonly OrderInput[] | void | null | undefined): WireOrder[] {
    if (!result) return [];
    const cap = this.hello.caps.max_orders_per_batch;
    if (result.length > cap) throw new OrderError(`${result.length} orders over cap ${cap}`);
    const taken = new Set<string>();
    for (const o of result) if (o.client_id !== undefined) taken.add(o.client_id);
    return result.map((o) => {
      if (!MINT_RE.test(o.mint)) throw new OrderError(`bad mint ${o.mint}`);
      if (!Number.isInteger(o.max_slippage_bps) || o.max_slippage_bps < 0 || o.max_slippage_bps > 10_000) {
        throw new OrderError('max_slippage_bps must be an integer 0..10000');
      }
      if (o.client_id !== undefined && !CLIENT_ID_RE.test(o.client_id)) {
        throw new OrderError(`bad client_id ${o.client_id}`);
      }
      const client_id = o.client_id ?? this.#freshId(taken);
      taken.add(client_id);
      return o.side === 'buy'
        ? { side: 'buy', client_id, mint: o.mint, quote_lamports: amountToU64(o.quote_lamports, 'quote_lamports'), max_slippage_bps: o.max_slippage_bps }
        : { side: 'sell', client_id, mint: o.mint, token_amount: amountToU64(o.token_amount, 'token_amount'), max_slippage_bps: o.max_slippage_bps };
    });
  }

  recordOrders(orders: readonly WireOrder[]): void {
    for (const order of orders) {
      this.#usedIds.add(order.client_id);
      this.pending.set(order.client_id, { order, seq: this.seq, decided_slot: this.slot });
    }
  }
}

export interface Bot {
  onHello?(state: BotState): void | Promise<void>;
  onBatch(state: BotState, batch: Batch): readonly OrderInput[] | void | Promise<readonly OrderInput[] | void>;
  onDone?(state: BotState, done: Done): void | Promise<void>;
}

async function* stdinLines(): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffered = '';
  for await (const chunk of process.stdin) {
    buffered += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffered.indexOf('\n');
    while (nl !== -1) {
      yield buffered.slice(0, nl).replace(/\r$/, '');
      buffered = buffered.slice(nl + 1);
      nl = buffered.indexOf('\n');
    }
  }
  buffered += decoder.decode();
  if (buffered.trim() !== '') yield buffered.replace(/\r$/, '');
}

export async function runBot(bot: Bot): Promise<{ batches: number }> {
  let state: BotState | null = null;
  let batches = 0;
  for await (const line of stdinLines()) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      if (state) throw new ProtocolError('second hello');
      const hello = msg as unknown as Hello;
      if (hello.protocol !== PROTOCOL) throw new ProtocolError(`protocol ${hello.protocol} != ${PROTOCOL}`);
      state = new BotState(hello);
      await bot.onHello?.(state);
    } else if (msg.type === 'batch') {
      if (!state) throw new ProtocolError('batch before hello');
      const batch = msg as unknown as Batch;
      state.applyBatch(batch);
      const orders = state.toWireOrders(await bot.onBatch(state, batch));
      const text = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
      if (new TextEncoder().encode(text).byteLength > MAX_REPLY_BYTES) {
        throw new OrderError(`reply over ${MAX_REPLY_BYTES} bytes`);
      }
      state.recordOrders(orders);
      const flushed = process.stdout.write(`${text}\n`);
      if (!flushed) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
      batches++;
    } else if (msg.type === 'done') {
      if (!state) throw new ProtocolError('done before hello');
      const done = msg as unknown as Done;
      state.applyDone(done);
      await bot.onDone?.(state, done);
      return { batches };
    } else {
      throw new ProtocolError(`unknown message type ${String(msg.type)}`);
    }
  }
  throw new ProtocolError(state ? 'input ended before done' : 'input ended before hello');
}
