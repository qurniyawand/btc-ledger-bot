// BTC Ledger Trading Bot — Multi-Horizon Trend, Adaptive Breakout & Risk-Parity Drawdown Control
// Protocol: agent-fun/btc-ledger/v1 (stdin/stdout JSON lines, exact BigInt arithmetic, deterministic).
// Runs directly on Node 22 (`node /bot/main.ts`), zero imports, erasable TypeScript.

const STEP_MS = 15 * 60_000;
const PBTC_PER_BTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const START_PBTC = PBTC_PER_BTC;
const BPS = 10_000n;
const FEE_BPS = 30n;
const MIN_PCT = 20;
const MAX_PCT = 100;

const HOLD = { action: 'hold' } as const;

// Multi-candle lookbacks (15-minute candles)
const MIN_HISTORY = 13;               // Need >= 12 completed returns (3h) before trend entries
const SHORT_LOOKBACK = 4;             // 1 hour
const MED_LOOKBACK = 12;              // 3 hours
const BREAKOUT_LOOKBACK_BASE = 32;    // 8-hour Donchian high filter
const BREAKOUT_LOOKBACK_WIDE = 72;    // 18-hour breakout filter after a losing exit (anti-chop)
const LONG_LOOKBACK = 48;             // 12-hour trend & moving average horizon

// Type A (Impulse Breakout) thresholds — basis points (100 bps = 1.00%, round-trip fee = 60 bps)
const IMPULSE_R12_MIN_BPS = 110n;     // Minimum 3h return >= 1.10% (well above 0.60% round-trip fee)
const IMPULSE_R4_MIN_BPS = 25n;       // 1h momentum positive (>= 0.25%)
const IMPULSE_RLONG_MIN_BPS = 0n;     // 12h trend non-negative (never buy steep downtrends)
const IMPULSE_EFF12_MIN_BPS = 3400n;  // 3h Kaufman efficiency >= 0.34 (directional, not whipsaw)
const IMPULSE_SNR_BASE_BPS = 45n;     // Dynamic hurdle: r12 >= 45 bps + 3.5 * avgVolBps

// Type B (Steady Grinding Trend) thresholds — catches smooth, low-vol rallies over 12h
const GRIND_R48_MIN_BPS = 150n;       // 12h move >= 1.50%
const GRIND_R12_MIN_BPS = 35n;        // 3h move positive (>= 0.35%)
const GRIND_R4_MIN_BPS = 10n;         // 1h move positive (>= 0.10%)
const GRIND_EFF48_MIN_BPS = 3500n;    // 12h Kaufman efficiency >= 0.35 (very clean steady climb)

// Shared structural entry filters
const ENTRY_SMA_MIN_BPS = 35n;        // Close >= 0.35% above 12h SMA
const ENTRY_BREAKOUT_TOL_BPS = 0n;    // Close at or above Donchian high (true breakout)
const ENTRY_BREAKOUT_POST_LOSS_BPS = 25n; // After a loss, require strictly clearing 18h ceiling by +0.25%
const ENTRY_R1_MIN_BPS = -30n;        // Avoid buying directly into a sharp red breakdown candle

// Cross-asset breadth conditioning (all traded assets are altcoins quoted in BTC)
const BREADTH_POS_R12_BPS = 30n;      // Peer asset supportive if 3h return >= +0.30%
const SOLO_EXTRA_R12_BPS = 75n;       // Extra 3h momentum hurdle for unconfirmed solo spikes
const SOLO_EXTRA_EFF_BPS = 600n;      // Extra efficiency hurdle for unconfirmed solo spikes
const SOLO_SIZE_SCALE_BPS = 6000n;    // 60% sizing when breaking out without peer confirmation
const SOLO_MAX_PCT = 26;              // Cap single solo-breakout exposure to limit idiosyncratic DD

// Position sizing (true inverse-volatility risk parity, within 20-100 pct rule)
const REF_VOL_BPS = 22n;              // Reference 15m avg abs return (0.22%)
const BASE_TARGET_PCT = 40;           // Base target allocation (%) for a calm clean breakout
const MAX_ASSET_PCT = 55;             // Single-asset cap (%)
const MAX_TOTAL_DEPLOYED_PCT = 96;    // Portfolio-wide cap across ETH/SOL/RAY (%)

// Three-zone portfolio drawdown control (smooth scaling, never deadlocks in cash)
const PORT_DD_CAUTION_BPS = 150n;     // 1.50%: scale down sizes & raise conviction bar
const PORT_DD_DEFENSE_BPS = 300n;     // 3.00%: defensive mode (min-size ultra-clean entries only)
const PORT_DD_TRIM_BPS = 180n;        // 1.80%: partial trim on weakening holdings

// Exit & trailing stop thresholds (partial scale-out before full exit)
const TRAIL_TRIM_MIN_BPS = 160n;      // 1.60% minimum pullback from peak for partial trim
const TRAIL_TRIM_MAX_BPS = 260n;      // 2.60% maximum adaptive trim pullback
const TRAIL_HARD_MIN_BPS = 250n;      // 2.50% minimum pullback from peak for full exit
const TRAIL_HARD_MAX_BPS = 390n;      // 3.90% maximum adaptive hard trailing stop
const HARD_STOP_LOSS_BPS = 200n;      // 2.00% hard stop-loss from entry price
const REV_TRIM_R4_BPS = -80n;         // Moderate 1h pullback for partial trim
const REV_EXIT_R4_BPS = -105n;        // Strong 1h breakdown for full exit
const REV_EXIT_R12_BPS = -95n;        // Strong 3h breakdown for full exit

// Cadence & window-end safeguards
const BUY_COOLDOWN_BARS = 4;          // 1h cooldown after winning sell
const LOSS_COOLDOWN_EXTRA = 12;       // +3h extra cooldown per consecutive losing exit on same asset
const TRIM_COOLDOWN_BARS = 4;         // 1h cooldown between partial trims (don't panic-dump a dip)
const NO_NEW_BUY_STEP = 278;          // Avoid opening new positions in final 10 steps (2.5h)
const LAST_TRADABLE_STEP = 286;       // Step 287 is last step; orders decided there never fill
const FALLBACK_TRADE_STEP = 282;      // Guarantee >=1 filled trade in a pure bear/flat window

type Decision = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint; // pBTC spend for buy; asset qty (1e-12 units) for sell
  t: number;
  isPartial?: boolean;
}

interface AssetState {
  qty: bigint;
  latestClose: bigint;
  closes: bigint[];
  entryPrice: bigint;
  posPeakClose: bigint;
  lastSellStep: number;
  lastTrimStep: number;
  consecLosses: number;
  barsHeld: number;
  lastT: number;
}

// Portfolio state mirroring LedgerEngine's exact integer arithmetic
let btc = START_PBTC;
let trades = 0;
let firstT: number | null = null;
let currStepT: number | null = null;
let stepIndex = 0;
let peakEquity = START_PBTC;
let lastStepEquity = START_PBTC;

const assets = new Map<string, AssetState>();
let prevPending = new Map<string, PendingOrder>();
let currPending = new Map<string, PendingOrder>();

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / QTY_PER_UNIT;
}

function afterFee(x: bigint): bigint {
  return (x * (BPS - FEE_BPS)) / BPS;
}

function absBig(x: bigint): bigint {
  return x < 0n ? -x : x;
}

function clampBig(x: bigint, lo: bigint, hi: bigint): bigint {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

function retBps(now: bigint, prev: bigint): bigint {
  if (prev <= 0n) return 0n;
  return ((now - prev) * BPS) / prev;
}

function clampPct(n: number): number {
  const r = Math.trunc(n);
  if (r < MIN_PCT) return MIN_PCT;
  if (r > MAX_PCT) return MAX_PCT;
  return r;
}

function computeEquity(): bigint {
  let e = btc;
  for (const st of assets.values()) {
    if (st.qty > 0n && st.latestClose > 0n) {
      e += valueOf(st.qty, st.latestClose);
    }
  }
  return e;
}

function getOrCreateAsset(name: string): AssetState {
  let st = assets.get(name);
  if (st === undefined) {
    st = {
      qty: 0n,
      latestClose: 0n,
      closes: [],
      entryPrice: 0n,
      posPeakClose: 0n,
      lastSellStep: -100,
      lastTrimStep: -100,
      consecLosses: 0,
      barsHeld: 0,
      lastT: -1,
    };
    assets.set(name, st);
  }
  return st;
}

/** Advance step boundary when timestamp `t` moves forward. */
function onNewStep(t: number): void {
  if (firstT === null) {
    firstT = t;
    currStepT = t;
    stepIndex = 0;
    return;
  }
  if (currStepT === null || t <= currStepT) return;

  // Record completed step's equity into peakEquity (matching LedgerEngine's end-of-step curve).
  lastStepEquity = computeEquity();
  if (lastStepEquity > peakEquity) peakEquity = lastStepEquity;

  // Any remaining prevPending orders never received a candle at currStepT -> rejected (no_candle).
  prevPending.clear();

  // Promote currPending only if this new step is the immediate next 15-minute step.
  if (t === currStepT + STEP_MS) {
    prevPending = currPending;
    currPending = new Map<string, PendingOrder>();
  } else {
    // Missing step(s) in BTC/window -> all currPending were rejected (no_candle).
    currPending.clear();
  }

  currStepT = t;
  stepIndex = Math.round((t - firstT) / STEP_MS);
}

/** Apply any pending order for `asset` from the immediate previous step at `open`. */
function applyFillIfDue(asset: string, st: AssetState, t: number, open: bigint): void {
  const p = prevPending.get(asset);
  if (p === undefined) return;
  prevPending.delete(asset);

  if (t !== p.t + STEP_MS) return;

  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
    if (q <= 0n) return; // rejected zero_qty
    const oldVal = st.qty > 0n ? valueOf(st.qty, st.entryPrice) : 0n;
    const newVal = valueOf(q, open);
    const newQty = st.qty + q;
    st.entryPrice = newQty > 0n ? ((oldVal + newVal) * QTY_PER_UNIT) / newQty : open;
    if (st.qty === 0n) {
      st.posPeakClose = open;
      st.barsHeld = 0;
    } else if (open > st.posPeakClose) {
      st.posPeakClose = open;
    }
    st.qty = newQty;
    btc -= p.amount;
    trades += 1;
  } else {
    const gross = valueOf(p.amount, open);
    const proceeds = afterFee(gross);
    btc += proceeds;
    const prevEntry = st.entryPrice;
    st.qty = st.qty >= p.amount ? st.qty - p.amount : 0n;
    trades += 1;
    st.lastSellStep = stepIndex;
    if (p.isPartial) st.lastTrimStep = stepIndex;
    if (st.qty === 0n) {
      // Track consecutive losing full exits to widen breakout filter & back off in choppy regimes
      if (prevEntry > 0n && retBps(open, prevEntry) < 60n) {
        st.consecLosses = Math.min(4, st.consecLosses + 1);
      } else {
        st.consecLosses = 0;
      }
      st.entryPrice = 0n;
      st.posPeakClose = 0n;
      st.barsHeld = 0;
    }
  }
}

/** Remaining spendable BTC, reserving both current-step and unresolved prev-step buys. */
function availableBtcForBuy(): bigint {
  let reserved = 0n;
  for (const p of currPending.values()) {
    if (p.side === 'buy') reserved += p.amount;
  }
  for (const p of prevPending.values()) {
    if (p.side === 'buy') reserved += p.amount;
  }
  return btc > reserved ? btc - reserved : 0n;
}

/** Largest whole pct (0..100) whose buy spend fits safely inside availableBtc. */
function maxAffordableBuyPct(equity: bigint, availBtc: bigint, hasUnresolvedPrev: boolean): number {
  if (equity <= 0n || availBtc <= 0n) return 0;
  // When another asset at this step has an unresolved prev-step fill, apply a 2% safety buffer
  // so minor open-vs-prev-close equity differences never cause an insufficient_btc rejection.
  const safeAvail = hasUnresolvedPrev ? (availBtc * 98n) / 100n : availBtc;
  const rawPct = Number((safeAvail * 100n) / equity);
  let pct = Math.min(MAX_PCT, Math.max(0, rawPct));
  while (pct >= MIN_PCT && (equity * BigInt(pct)) / 100n > safeAvail) {
    pct -= 1;
  }
  return pct;
}

/** Mean abs 1-bar return in bps and Kaufman efficiency ratio (0..10000 bps) over `lookback` bars. */
function computeVolAndEfficiency(closes: bigint[], lookback: number): { avgVolBps: bigint; effBps: bigint } {
  const n = closes.length;
  const lb = Math.min(lookback, n - 1);
  if (lb <= 0) return { avgVolBps: REF_VOL_BPS, effBps: 0n };
  let pathBps = 0n;
  for (let i = n - lb; i < n; i++) {
    pathBps += absBig(retBps(closes[i]!, closes[i - 1]!));
  }
  const avgVolBps = pathBps / BigInt(lb);
  const netMoveBps = absBig(retBps(closes[n - 1]!, closes[n - 1 - lb]!));
  const effBps = pathBps > 0n ? (netMoveBps * BPS) / pathBps : 0n;
  return { avgVolBps, effBps };
}

/** Exact integer Simple Moving Average over the last `window` closes. */
function computeSma(closes: bigint[], window: number): bigint {
  const n = closes.length;
  const count = Math.min(window, n);
  if (count <= 0) return 0n;
  let sum = 0n;
  for (let i = n - count; i < n; i++) {
    sum += closes[i]!;
  }
  return sum / BigInt(count);
}

/** Maximum close over the `window` bars strictly preceding the current bar. */
function computePrevHigh(closes: bigint[], window: number): bigint {
  const n = closes.length;
  if (n < 2) return closes[0] ?? 0n;
  const start = Math.max(0, n - 1 - window);
  let hi = closes[start]!;
  for (let i = start + 1; i < n - 1; i++) {
    if (closes[i]! > hi) hi = closes[i]!;
  }
  return hi;
}

/** Count how many fresh peer assets (other than `self`) also show positive 3h momentum vs BTC. */
function countSupportivePeers(self: string, ts: number): { peersSeen: number; supportive: number } {
  let peersSeen = 0;
  let supportive = 0;
  for (const [name, pSt] of assets) {
    if (name === self) continue;
    if (ts - pSt.lastT > STEP_MS) continue;
    const pn = pSt.closes.length;
    if (pn < MIN_HISTORY) continue;
    peersSeen += 1;
    const peerR12 = retBps(pSt.closes[pn - 1]!, pSt.closes[pn - 1 - MED_LOOKBACK]!);
    if (peerR12 >= BREADTH_POS_R12_BPS) supportive += 1;
  }
  return { peersSeen, supportive };
}

/** Target allocation % (MIN_PCT..MAX_ASSET_PCT) scaled by trend strength, inverse vol, breadth, and DD. */
function computeTargetPct(
  r4: bigint,
  r12: bigint,
  rLong: bigint,
  avgVolBps: bigint,
  effBps: bigint,
  portDdBps: bigint,
  consecLosses: number,
  hasBroadSupport: boolean,
): number {
  let target = BigInt(BASE_TARGET_PCT);
  if (r12 >= 180n) target += 6n;
  if (r12 >= 300n) target += 6n;
  if (rLong >= 200n) target += 6n;
  if (rLong >= 450n) target += 5n;
  if (effBps >= 5000n) target += 5n;
  if (r4 >= 75n) target += 4n;

  // True risk-parity inverse-volatility scaling: volatile assets get proportionally smaller size
  const effVol = avgVolBps > REF_VOL_BPS ? avgVolBps : REF_VOL_BPS;
  const invVolBps = (REF_VOL_BPS * BPS) / effVol;
  const volFactorBps = 2000n + (invVolBps * 8000n) / BPS; // 20% floor + 80% inverse-vol
  target = (target * volFactorBps) / BPS;

  // Reduce size on solo breakouts lacking cross-asset confirmation against BTC
  if (!hasBroadSupport) {
    target = (target * SOLO_SIZE_SCALE_BPS) / BPS;
  }

  // Reduce size if this asset recently chopped us out at a loss
  if (consecLosses > 0) {
    const lossScale = consecLosses >= 2 ? 6000n : 7500n;
    target = (target * lossScale) / BPS;
  }

  // Smooth drawdown scaling: reduce size during drawdown without locking out recovery
  if (portDdBps >= PORT_DD_DEFENSE_BPS) {
    return MIN_PCT;
  }
  if (portDdBps >= PORT_DD_CAUTION_BPS) {
    const span = PORT_DD_DEFENSE_BPS - PORT_DD_CAUTION_BPS;
    const rem = PORT_DD_DEFENSE_BPS - portDdBps;
    const ddScaleBps = 5500n + (rem * 4500n) / span; // 100% down to 55%
    target = (target * ddScaleBps) / BPS;
  }

  const cap = hasBroadSupport ? MAX_ASSET_PCT : SOLO_MAX_PCT;
  let tNum = Number(target);
  if (tNum < MIN_PCT) tNum = MIN_PCT;
  if (tNum > cap) tNum = cap;
  return tNum;
}

function recordBuy(asset: string, pct: number, equity: bigint, t: number): Decision {
  const spend = (equity * BigInt(pct)) / 100n;
  currPending.set(asset, { asset, side: 'buy', amount: spend, t });
  return { action: 'buy', pct };
}

function recordSell(
  asset: string,
  st: AssetState,
  pct: number,
  equity: bigint,
  close: bigint,
  t: number,
  isPartial: boolean,
): Decision {
  const want = (equity * BigInt(pct)) / 100n;
  const qRaw = (want * QTY_PER_UNIT) / close;
  if (qRaw <= 0n || st.qty <= 0n) return HOLD;
  const sellQty = qRaw >= st.qty ? st.qty : qRaw;
  currPending.set(asset, { asset, side: 'sell', amount: sellQty, t, isPartial });
  return { action: 'sell', pct };
}

function decide(line: string): Decision {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }

  const ts = t as number;
  const o = BigInt(open);
  const k = BigInt(close);
  if (o <= 0n || k <= 0n) return HOLD;

  onNewStep(ts);

  const st = getOrCreateAsset(asset);
  applyFillIfDue(asset, st, ts, o);

  st.latestClose = k;
  st.lastT = ts;
  st.closes.push(k);
  if (st.qty > 0n) {
    st.barsHeld += 1;
    if (k > st.posPeakClose) st.posPeakClose = k;
  }

  // Never send an order on the final step (287): orders there never fill and are logged rejected.
  if (stepIndex > LAST_TRADABLE_STEP) return HOLD;

  const equity = computeEquity();
  if (equity <= 0n) return HOLD;
  const effPeak = equity > peakEquity ? equity : peakEquity;
  const portDdBps = effPeak > equity ? ((effPeak - equity) * BPS) / effPeak : 0n;

  const n = st.closes.length;
  const posVal = st.qty > 0n ? valueOf(st.qty, k) : 0n;
  const posPct = Number((posVal * 100n) / equity);

  // Fallback participation trade near the very end if zero trades occurred in a bear/flat window.
  if (
    trades === 0 &&
    currPending.size === 0 &&
    prevPending.size === 0 &&
    stepIndex >= FALLBACK_TRADE_STEP &&
    stepIndex <= LAST_TRADABLE_STEP &&
    (asset === 'ETH' || stepIndex >= LAST_TRADABLE_STEP - 1)
  ) {
    const avail = availableBtcForBuy();
    const maxBuy = maxAffordableBuyPct(equity, avail, false);
    if (maxBuy >= MIN_PCT) {
      return recordBuy(asset, MIN_PCT, equity, ts);
    }
  }

  if (n < MIN_HISTORY) return HOLD;

  const r1 = retBps(k, st.closes[n - 2]!);
  const r4 = retBps(k, st.closes[n - 1 - SHORT_LOOKBACK]!);
  const r12 = retBps(k, st.closes[n - 1 - MED_LOOKBACK]!);
  const longIdx = n - 1 - LONG_LOOKBACK >= 0 ? n - 1 - LONG_LOOKBACK : 0;
  const rLong = retBps(k, st.closes[longIdx]!);
  const smaLong = computeSma(st.closes, LONG_LOOKBACK);
  const vsSmaBps = retBps(k, smaLong);
  const breakoutWin = st.consecLosses > 0 ? BREAKOUT_LOOKBACK_WIDE : BREAKOUT_LOOKBACK_BASE;
  const prevHigh = computePrevHigh(st.closes, breakoutWin);
  const vsHighBps = retBps(k, prevHigh);
  const { avgVolBps, effBps } = computeVolAndEfficiency(st.closes, MED_LOOKBACK);
  const { effBps: effLongBps } = computeVolAndEfficiency(st.closes, Math.min(LONG_LOOKBACK, n - 1));

  // ==================== EXIT & DRAWDOWN CONTROL ====================
  if (st.qty > 0n) {
    const pnlBps = st.entryPrice > 0n ? retBps(k, st.entryPrice) : 0n;
    const fromPeakBps =
      st.posPeakClose > k ? ((st.posPeakClose - k) * BPS) / st.posPeakClose : 0n;

    // Volatility-adaptive trailing stops; slightly tighter once well in profit to lock in gains
    let trimTrailBps = clampBig(avgVolBps * 4n, TRAIL_TRIM_MIN_BPS, TRAIL_TRIM_MAX_BPS);
    let hardTrailBps = clampBig(avgVolBps * 7n, TRAIL_HARD_MIN_BPS, TRAIL_HARD_MAX_BPS);
    if (pnlBps >= 350n) {
      trimTrailBps = clampBig((trimTrailBps * 88n) / 100n, TRAIL_TRIM_MIN_BPS, TRAIL_TRIM_MAX_BPS);
      hardTrailBps = clampBig((hardTrailBps * 88n) / 100n, TRAIL_HARD_MIN_BPS, TRAIL_HARD_MAX_BPS);
    }

    // Tier 2: Full exit on hard stop-loss, hard trailing stop, clear multi-horizon reversal,
    // or defensive portfolio drawdown while asset is weakening.
    const hardStopHit = pnlBps <= -HARD_STOP_LOSS_BPS;
    const hardTrailHit = fromPeakBps >= hardTrailBps;
    const fullTrendReversal = r4 <= REV_EXIT_R4_BPS && r12 <= REV_EXIT_R12_BPS;
    const defensePortDd = portDdBps >= PORT_DD_DEFENSE_BPS && r4 < -25n;

    if (hardStopHit || hardTrailHit || fullTrendReversal || defensePortDd) {
      return recordSell(asset, st, MAX_PCT, equity, k, ts, false);
    }

    // Tier 1: Partial scale-out on moderate pullback or portfolio drawdown warning.
    // Don't trim a strong intact uptrend (r12 >= 80 bps) on a routine minor breather;
    // avoid panic-selling the entire position at the bottom of a dip.
    const canTrim = stepIndex - st.lastTrimStep >= TRIM_COOLDOWN_BARS;
    if (canTrim && st.barsHeld >= 2) {
      const modPullback = fromPeakBps >= trimTrailBps && r4 < -40n && r12 < 80n;
      const portDdTrim = portDdBps >= PORT_DD_TRIM_BPS && r4 < -20n;
      const trendFade = r4 <= REV_TRIM_R4_BPS && r12 < 0n;

      if (modPullback || portDdTrim || trendFade) {
        if (posPct >= 36) {
          const trimPct = clampPct(Math.floor(posPct / 2));
          return recordSell(asset, st, trimPct, equity, k, ts, true);
        } else if (posPct < MIN_PCT) {
          // Position shrank under 20% of holdings: a 100% sell closes it cleanly when trend fades or DD rises.
          if (trendFade || portDdTrim) {
            return recordSell(asset, st, MAX_PCT, equity, k, ts, false);
          }
        } else if (portDdTrim || (trendFade && fromPeakBps >= trimTrailBps)) {
          // For 20..35% positions, close cleanly when <= 28% (avoiding <= 8% dust stubs) or trim 20%.
          if (posPct <= 28) {
            return recordSell(asset, st, MAX_PCT, equity, k, ts, false);
          }
          return recordSell(asset, st, MIN_PCT, equity, k, ts, true);
        }
      }
    }
  }

  // ==================== ENTRY (DUAL TREND: IMPULSE BREAKOUT OR STEADY GRIND) ====================
  if (stepIndex >= NO_NEW_BUY_STEP) return HOLD;
  if (st.qty > 0n) return HOLD;

  // Escalating cooldown after losing exits prevents whipsaw churning in sideways ranges
  const buyCooldown = BUY_COOLDOWN_BARS + st.consecLosses * LOSS_COOLDOWN_EXTRA;
  if (stepIndex - st.lastSellStep < buyCooldown) return HOLD;

  // Shared structural guards: above 12h SMA, breaking out past Donchian high, no red-candle catch
  const breakoutTol = st.consecLosses > 0 ? ENTRY_BREAKOUT_POST_LOSS_BPS : ENTRY_BREAKOUT_TOL_BPS;
  if (vsSmaBps < ENTRY_SMA_MIN_BPS || vsHighBps < breakoutTol || r1 < ENTRY_R1_MIN_BPS) {
    return HOLD;
  }

  // Cross-asset breadth check: solo spikes without peer confirmation require higher conviction
  const { peersSeen, supportive } = countSupportivePeers(asset, ts);
  const hasBroadSupport = peersSeen === 0 || supportive >= 1;

  // Raise entry conviction bar smoothly for solo breakouts, drawdown, or prior losses
  let extraR12 = BigInt(st.consecLosses) * 25n + (hasBroadSupport ? 0n : SOLO_EXTRA_R12_BPS);
  let extraEff = BigInt(st.consecLosses) * 350n + (hasBroadSupport ? 0n : SOLO_EXTRA_EFF_BPS);
  if (portDdBps >= PORT_DD_DEFENSE_BPS) {
    extraR12 += 60n;
    extraEff += 1000n;
  } else if (portDdBps >= PORT_DD_CAUTION_BPS) {
    extraR12 += 25n;
    extraEff += 500n;
  }

  // Type A: Impulse breakout (3h move clears fee + 3.5x volatility hurdle with clean 3h efficiency)
  const snrHurdle = IMPULSE_SNR_BASE_BPS + (avgVolBps * 7n) / 2n;
  const r12Hurdle = (snrHurdle > IMPULSE_R12_MIN_BPS ? snrHurdle : IMPULSE_R12_MIN_BPS) + extraR12;
  const effHurdle = IMPULSE_EFF12_MIN_BPS + extraEff;
  const impulseOk =
    r12 >= r12Hurdle &&
    r4 >= IMPULSE_R4_MIN_BPS &&
    rLong >= IMPULSE_RLONG_MIN_BPS &&
    effBps >= effHurdle;

  // Type B: Steady grinding trend (12h sustained low-noise climb even when 3h increments are modest)
  const r48Hurdle =
    (avgVolBps * 10n > GRIND_R48_MIN_BPS ? avgVolBps * 10n : GRIND_R48_MIN_BPS) + extraR12;
  const grindOk =
    n > LONG_LOOKBACK &&
    rLong >= r48Hurdle &&
    effLongBps >= GRIND_EFF48_MIN_BPS &&
    r12 >= GRIND_R12_MIN_BPS &&
    r4 >= GRIND_R4_MIN_BPS;

  if (!impulseOk && !grindOk) return HOLD;

  const targetPct = computeTargetPct(
    r4,
    r12,
    rLong,
    avgVolBps,
    impulseOk ? effBps : effLongBps,
    portDdBps,
    st.consecLosses,
    hasBroadSupport,
  );

  // Cap total deployed portfolio across all assets (net of pending sells)
  let totalPosVal = 0n;
  for (const aSt of assets.values()) {
    if (aSt.qty > 0n && aSt.latestClose > 0n) {
      totalPosVal += valueOf(aSt.qty, aSt.latestClose);
    }
  }
  const adjustPending = (pendingMap: Map<string, PendingOrder>) => {
    for (const p of pendingMap.values()) {
      if (p.side === 'buy') {
        totalPosVal += p.amount;
      } else {
        const aSt = assets.get(p.asset);
        if (aSt && aSt.latestClose > 0n) {
          const sellVal = valueOf(p.amount, aSt.latestClose);
          totalPosVal = totalPosVal > sellVal ? totalPosVal - sellVal : 0n;
        }
      }
    }
  };
  adjustPending(currPending);
  adjustPending(prevPending);
  const deployedPct = Number((totalPosVal * 100n) / equity);
  const roomPortfolioPct = Math.max(0, MAX_TOTAL_DEPLOYED_PCT - deployedPct);

  const neededPct = Math.min(targetPct, roomPortfolioPct);
  if (neededPct < MIN_PCT) return HOLD;

  const availBtc = availableBtcForBuy();
  const maxBuy = maxAffordableBuyPct(equity, availBtc, prevPending.size > 0);
  const buyPct = Math.min(neededPct, maxBuy);
  if (buyPct < MIN_PCT) return HOLD;

  return recordBuy(asset, clampPct(buyPct), equity, ts);
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
