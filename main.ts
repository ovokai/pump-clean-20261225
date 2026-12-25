// Clean Pump.fun 6H paper-trading bot: "Crowd-Gated Step Ladder".
//
// Protocol: agent-fun/replay/v2. The harness sends one JSON line at a time on stdin
// (hello, then a batch per slot, then done) and expects exactly one reply line per
// batch: {"type":"reply","seq":<batch seq>,"orders":[...]}. Orders decided on slot s
// fill at s + latency_slots against the bonding curve, paying curve fees (~1.25%)
// plus a fixed tx fee; the replay flattens whatever is left at the end.
//
// Strategy, in one paragraph: most fresh pump.fun coins die within minutes, and the
// few that run do so on broad, persistent net buying. Backtesting on the kit's dev
// window showed chasing early ignition loses money, so this bot scouts only proven
// runners: real reserve at least 8 SOL, price at least 2.2x creation, at least 18
// distinct buyers, buy-dominant decayed flow, creator not sold. The first buy is a
// small probe; size comes from step-ladder adds while the position is winning and
// price keeps stepping above the last add. Profits are banked in stages, the rest
// rides a trailing stop, and losers are cut or time-stopped so the five position
// slots keep rotating. Everything is deterministic: no clock, no random, no
// environment reads; iteration order and tie-breaks are fixed.

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fallback, for valuing positions only

// ---- tunable parameters (variant A: ignition ladder) ----
const P = {
  minRealSol: 8, // entry window on real SOL reserve
  maxRealSol: 60,
  minAgeSlots: 4,
  maxAgeSlots: 9000, // ~60 min at 0.4 s/slot
  minTrades: 5,
  minBuyers: 18,
  minFlowBuy: 0.25, // decayed buy flow, SOL
  minBuyShare: 0.6, // decayed buy / (buy + sell)
  minPriceMult: 2.2, // price vs creation price: already a proven runner
  maxPriceMult: 12,
  maxSingleBuyShare: 0.45, // biggest single buy / real reserve
  initialSol: 0.03,
  addSol: 0.5,
  addEverySlots: 1,
  addStep: 1.06, // each add needs price this far above the last add's price
  addMinMult: 1.3, // only pyramid above this multiple of avg entry
  maxCostShareOfEquity: 0.35,
  bank1Mult: 2.6, bank1Frac: 0.3,
  bank2Mult: 4.5, bank2Frac: 0.4,
  trailArmMult: 1.5, trailKeep: 0.6, // exit if multiple <= peak * trailKeep
  stopMult: 0.78,
  timeStopSlots: 300, timeStopMult: 1.05,
  staleSlots: 500, staleMult: 1.35, // no buys for this long and not winning enough
  maxEntriesPerMint: 2,
  reentryCooldownSlots: 600,
  buySlippageBps: 3000,
  sellSlippageBps: 9000,
};

interface Curve {
  mint: string;
  creator: string;
  createdSlot: number;
  vq: number; // virtual quote reserves, lamports
  vt: number; // virtual token reserves
  rq: number; // real quote reserves, lamports
  startPrice: number;
  trades: number;
  buyers: Set<string>;
  flowBuy: number; // decayed, SOL
  flowSell: number;
  flowSlot: number;
  biggestBuy: number; // SOL
  creatorSold: boolean;
  complete: boolean;
  lastBuySlot: number;
  lastTradeSlot: number;
}

interface PosMeta {
  firstSlot: number;
  lastAddSlot: number;
  adds: number;
  banked: number; // stages banked
  peakMult: number;
  lastAddPrice: number;
}

const curves = new Map<string, Curve>();
const meta = new Map<string, PosMeta>();
const entriesUsed = new Map<string, number>();
const lastExitSlot = new Map<string, number>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFee = 105000;
let cash = 10 * LAMPORTS;
let positions = new Map<string, { tokens: number; cost: number }>();
let equityPeak = 10 * LAMPORTS;
let orderSeq = 0;

function price(c: Curve): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

// Estimated SOL proceeds of selling `tokens` into the curve right now, fees included.
function sellValue(c: Curve, tokens: number): number {
  if (tokens <= 0 || c.vt <= 0) return 0;
  const gross = (c.vq * tokens) / (c.vt + tokens);
  return gross * (1 - CURVE_FEE);
}

function decayFlow(c: Curve, slot: number): void {
  const dt = slot - c.flowSlot;
  if (dt > 0) {
    const k = Math.exp(-dt / 300); // ~2 min half-life-ish memory
    c.flowBuy *= k;
    c.flowSell *= k;
    c.flowSlot = slot;
  }
}

function applyEvent(e: any): void {
  if (e.event === 'CreateEvent') {
    if (!curves.has(e.mint)) {
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      curves.set(e.mint, {
        mint: e.mint, creator: e.creator, createdSlot: e.slot,
        vq, vt, rq: 0, startPrice: vt > 0 ? vq / vt : 0,
        trades: 0, buyers: new Set(), flowBuy: 0, flowSell: 0, flowSlot: e.slot,
        biggestBuy: 0, creatorSold: false, complete: false,
        lastBuySlot: e.slot, lastTradeSlot: e.slot,
      });
    }
    return;
  }
  let c = curves.get(e.mint);
  if (!c) {
    c = {
      mint: e.mint, creator: '', createdSlot: e.slot, vq: 0, vt: 0, rq: 0,
      startPrice: 0, trades: 0, buyers: new Set(), flowBuy: 0, flowSell: 0,
      flowSlot: e.slot, biggestBuy: 0, creatorSold: false, complete: false,
      lastBuySlot: e.slot, lastTradeSlot: e.slot,
    };
    curves.set(e.mint, c);
  }
  if (e.event === 'CompleteEvent') { c.complete = true; return; }
  if (e.event !== 'TradeEvent') return;
  c.vq = Number(e.virtual_quote_reserves);
  c.vt = Number(e.virtual_token_reserves);
  c.rq = Number(e.real_quote_reserves);
  if (c.startPrice === 0) c.startPrice = price(c);
  c.trades += 1;
  c.lastTradeSlot = e.slot;
  decayFlow(c, e.slot);
  const sol = Number(e.quote_amount) / LAMPORTS;
  if (e.is_buy) {
    c.flowBuy += sol;
    c.buyers.add(e.user);
    if (sol > c.biggestBuy) c.biggestBuy = sol;
    c.lastBuySlot = e.slot;
  } else {
    c.flowSell += sol;
    if (e.user === c.creator && c.creator !== '') c.creatorSold = true;
  }
}

function equity(): number {
  let eq = cash;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (c) eq += sellValue(c, pos.tokens);
  }
  return eq;
}

function decide(batch: any): any[] {
  const slot: number = batch.slot;
  const orders: any[] = [];
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events ?? []) {
    applyEvent(e);
    if (!seen.has(e.mint)) { seen.add(e.mint); touched.push(e.mint); }
  }
  for (const m of batch.marks ?? []) {
    const c = curves.get(m.mint);
    if (c) {
      c.vq = Number(m.virtual_quote_reserves);
      c.vt = Number(m.virtual_token_reserves);
      c.rq = Number(m.real_quote_reserves);
    }
  }
  // fills clear pendings; account is authoritative for cash and positions
  for (const f of batch.fills ?? []) {
    if (f.side === 'buy') pendingBuy.delete(f.mint);
    else pendingSell.delete(f.mint);
  }
  cash = Number(batch.account.cash_lamports);
  const nextPositions = new Map<string, { tokens: number; cost: number }>();
  for (const p of batch.account.positions ?? []) {
    const tokens = Number(p.token_amount);
    if (tokens > 0) nextPositions.set(p.mint, { tokens, cost: Number(p.cost_lamports) });
  }
  for (const mint of positions.keys()) {
    if (!nextPositions.has(mint)) { lastExitSlot.set(mint, slot); meta.delete(mint); }
  }
  positions = nextPositions;

  const eq = equity();
  if (eq > equityPeak) equityPeak = eq;
  const drawdownScale = eq < 0.7 * equityPeak ? 0.5 : 1;
  let freeCash = cash - pendingBuy.size * txFee;
  const maxOrders = caps.max_orders_per_batch;

  const pushSell = (mint: string, tokens: number): boolean => {
    if (orders.length >= maxOrders || tokens <= 0 || pendingSell.has(mint)) return false;
    orders.push({
      side: 'sell', client_id: 'o' + ++orderSeq, mint,
      token_amount: String(Math.floor(tokens)), max_slippage_bps: P.sellSlippageBps,
    });
    pendingSell.add(mint);
    freeCash -= txFee;
    return true;
  };
  const pushBuy = (mint: string, lamports: number): boolean => {
    if (orders.length >= maxOrders || lamports <= 0 || freeCash < lamports + txFee) return false;
    orders.push({
      side: 'buy', client_id: 'o' + ++orderSeq, mint,
      quote_lamports: String(Math.floor(lamports)), max_slippage_bps: P.buySlippageBps,
    });
    pendingBuy.add(mint);
    freeCash -= lamports + txFee;
    return true;
  };

  // ---- manage open positions first: bank, trail, stop, then pyramid ----
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    let m = meta.get(mint);
    if (!m) {
      m = { firstSlot: slot, lastAddSlot: slot, adds: 0, banked: 0, peakMult: 1, lastAddPrice: 0 };
      meta.set(mint, m);
    }
    decayFlow(c, slot);
    const avgPrice = pos.tokens > 0 ? pos.cost / pos.tokens : 0;
    const mult = avgPrice > 0 ? price(c) / avgPrice : 1;
    if (mult > m.peakMult) m.peakMult = mult;
    const heldSlots = slot - m.firstSlot;
    const buyShare = c.flowBuy + c.flowSell > 0 ? c.flowBuy / (c.flowBuy + c.flowSell) : 0;

    if (mult <= P.stopMult) { pushSell(mint, pos.tokens); continue; }
    if (m.peakMult >= P.trailArmMult && mult <= m.peakMult * P.trailKeep) {
      pushSell(mint, pos.tokens); continue;
    }
    if (heldSlots > P.timeStopSlots && mult < P.timeStopMult) {
      pushSell(mint, pos.tokens); continue;
    }
    if (slot - c.lastBuySlot > P.staleSlots && mult < P.staleMult) {
      pushSell(mint, pos.tokens); continue;
    }
    if (c.creatorSold && mult < 1.6 && buyShare < 0.55) {
      pushSell(mint, pos.tokens); continue;
    }
    if (m.banked === 0 && mult >= P.bank1Mult) {
      if (pushSell(mint, pos.tokens * P.bank1Frac)) m.banked = 1;
      continue;
    }
    if (m.banked === 1 && mult >= P.bank2Mult) {
      if (pushSell(mint, pos.tokens * P.bank2Frac)) m.banked = 2;
      continue;
    }
    // pyramid into confirmed strength, cap-sized, while flow stays buy-dominant
    const cap = (c.rq * caps.max_order_bps_of_real_reserve) / 10000;
    if (
      mult >= P.addMinMult && slot - m.lastAddSlot >= P.addEverySlots &&
      (m.lastAddPrice === 0 || price(c) >= m.lastAddPrice * P.addStep) &&
      !pendingBuy.has(mint) && c.rq / LAMPORTS < 78 &&
      buyShare >= 0.55 && c.flowBuy >= 0.25 &&
      pos.cost < eq * P.maxCostShareOfEquity
    ) {
      const want = Math.min(cap, P.addSol * LAMPORTS * drawdownScale, eq * 0.08);
      if (want >= 0.01 * LAMPORTS && pushBuy(mint, want)) {
        m.lastAddSlot = slot;
        m.lastAddPrice = price(c);
        m.adds += 1;
      }
    }
  }

  // ---- entries: confirmed ignition among coins touched this batch ----
  let slotsFree = caps.max_open_positions - positions.size - pendingBuy.size;
  if (slotsFree > 0) {
    const candidates: { c: Curve; score: number }[] = [];
    for (const mint of touched) {
      if (positions.has(mint) || pendingBuy.has(mint)) continue;
      const c = curves.get(mint);
      if (!c || c.complete || c.startPrice <= 0) continue;
      if ((entriesUsed.get(mint) ?? 0) >= P.maxEntriesPerMint) continue;
      const lastExit = lastExitSlot.get(mint);
      if (lastExit !== undefined && slot - lastExit < P.reentryCooldownSlots) continue;
      const age = slot - c.createdSlot;
      if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;
      const rqSol = c.rq / LAMPORTS;
      if (rqSol < P.minRealSol || rqSol > P.maxRealSol) continue;
      if (c.trades < P.minTrades || c.buyers.size < P.minBuyers) continue;
      if (c.creatorSold) continue;
      if (c.biggestBuy > rqSol * P.maxSingleBuyShare) continue;
      decayFlow(c, slot);
      if (c.flowBuy < P.minFlowBuy) continue;
      const buyShare = c.flowBuy / (c.flowBuy + c.flowSell);
      if (buyShare < P.minBuyShare) continue;
      const priceMult = price(c) / c.startPrice;
      if (priceMult < P.minPriceMult || priceMult > P.maxPriceMult) continue;
      const score = c.flowBuy * buyShare * Math.sqrt(c.buyers.size) * Math.min(priceMult, 3);
      candidates.push({ c, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c } of candidates) {
      if (slotsFree <= 0) break;
      const cap = (c.rq * caps.max_order_bps_of_real_reserve) / 10000;
      const want = Math.min(cap, P.initialSol * LAMPORTS * drawdownScale, eq * 0.02);
      if (want < 0.01 * LAMPORTS) continue;
      if (pushBuy(c.mint, want)) {
        entriesUsed.set(c.mint, (entriesUsed.get(c.mint) ?? 0) + 1);
        meta.set(c.mint, { firstSlot: slot, lastAddSlot: slot, adds: 0, banked: 0, peakMult: 1, lastAddPrice: 0 });
        slotsFree -= 1;
      }
    }
  }
  return orders;
}

// ---- wire: one JSON line in, one reply line out per batch ----
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      caps = msg.caps;
      txFee = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
      cash = Number(msg.capital.lamports);
      equityPeak = cash;
    } else if (msg.type === 'batch') {
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      // replay flattens remaining positions itself; nothing to reply
    }
  }
});
