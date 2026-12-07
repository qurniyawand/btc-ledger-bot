# BTC Ledger Trading Bot Strategy

## Core Idea

The competition scores bots by `floor(final_BTC * (1 - worst_drawdown))`, with a **0.3% fee per trade** (0.6% round trip) and a **20%–100% minimum trade size** of total holdings. Because holding BTC has zero volatility and zero drawdown, holding ETH, SOL, or RAY against BTC only pays off during sustained multi-hour uptrends that easily clear the 0.6% round-trip fee.

The momentum baseline lost 0.232 BTC to fees by trading 440 times on single-candle noise. This bot replaces single-candle flipping with **multi-horizon trend and breakout confirmation**, **inverse-volatility position sizing**, **cross-asset breadth conditioning**, and **tiered drawdown control**, all implemented in exact `BigInt` integer arithmetic with zero floating-point price math.

---

## 1. Entry Signals (Multi-Candle Trend & Breakout)

An asset is evaluated once it has at least **13 recorded candles** (12 completed 15-minute returns = 3 hours). Every candidate entry must pass three shared structural filters:

1. **Above long-term average**: Close is at least **0.35% above the 48-candle (12h) simple moving average**, preventing entries into downtrends.
2. **Donchian range breakout**: Close is at or above the highest close over the previous **32 candles (8h)** (widening to **72 candles / 18h** with a strict **+0.25%** breakout requirement after a losing exit on that asset, so oscillating ranges cannot repeatedly trap the bot).
3. **No red-candle breakdown catch**: The latest 1-candle return is at least **-0.30%**.

On top of those guards, the bot accepts either of two trend regimes:

- **Type A — Impulse Breakout (fast multi-hour breakout)**
  - **3-hour return (`r12`)** exceeds both a **1.10%** floor (well above the 0.60% round-trip fee) and a volatility-scaled signal-to-noise hurdle of `0.45% + 3.5 × avgVol12` (where `avgVol12` is the mean absolute 1-candle return over the last 12 candles).
  - **1-hour return (`r4`)** is at least **+0.25%** (short-term momentum still aligned).
  - **12-hour return (`rLong`, up to 48 candles)** is non-negative (`>= 0%`).
  - **3-hour Kaufman efficiency ratio (`|r12| / sum(|r1|)`)** is at least **0.34**, filtering out choppy whipsaws.

- **Type B — Steady Grinding Trend (smooth low-volatility climb)**
  - Requires at least 49 candles.
  - **12-hour return (`rLong`)** exceeds `max(1.50%, 10 × avgVol12) + extraR12` (where `extraR12` includes any solo, drawdown, or consecutive-loss conviction adjustments) with **12-hour efficiency >= 0.35**.
  - **3-hour return (`r12`) >= +0.35%** and **1-hour return (`r4`) >= +0.10%**.

### Cross-Asset Breadth Conditioning
Because ETH, SOL, and RAY are all quoted against BTC, broad altcoin strength against BTC is more durable than a single token spiking alone. If at least one fresh peer asset (updated within the last step) also has a 3-hour return `>= +0.30%`, entries use standard thresholds and sizing. If an asset is spiking alone without peer support, the bot raises the required `r12` (**+0.75%**) and efficiency (**+0.06**) hurdles and scales position size down to **60%** (capped at **26%** of holdings).

The bot only enters when flat on that asset (no top-chasing pyramiding onto already-open positions) and enforces an escalating post-sell cooldown (**4 candles** after a profitable exit, plus **+12 candles per consecutive losing exit** on that asset).

---

## 2. Position Sizing (Trend Strength × Inverse Volatility)

Target position size starts at a **40% base** and adjusts in integer basis points:

- **Trend strength bonuses**: Increases up to +32 percentage points for stronger `r12` (`>= 1.8%`, `>= 3.0%`), `rLong` (`>= 2.0%`, `>= 4.5%`), `r4` (`>= 0.75%`), and high efficiency (`>= 0.50`).
- **Inverse-volatility scaling (risk parity)**: Scales target size by `0.20 + 0.80 × (0.22% / max(0.22%, avgVol12))`. Smooth, lower-volatility trends (e.g., ETH) receive larger allocations while noisier assets (e.g., RAY) receive smaller allocations.
- **Loss & breadth scaling**: Reduced after recent losing exits on the same asset (`75%` after 1 loss, `60%` after 2+) and scaled to `60%` on solo breakouts.
- **Portfolio & protocol caps**: Clamped to the protocol's **20%–100%** whole-number rule, capped at **55%** per asset (**26%** for solo breakouts), capped at **96%** total deployed across all assets (net of pending sells), and never exceeding the exact tracked spendable BTC balance.

---

## 3. Drawdown Control & Tiered Exits

The bot tracks the portfolio's peak end-of-step equity and each open position's weighted average entry price and peak close since entry:

### Three-Zone Portfolio Drawdown Scaling
- **Normal (`< 1.50%` drawdown)**: Standard thresholds and sizing.
- **Caution (`1.50%–3.00%` drawdown)**: Smoothly scales new position sizes down from `100%` to `55%` and raises entry conviction hurdles (`+0.25%` on `r12`, `+0.05` on efficiency). Weakening holdings (`r4 < -0.20%`) trigger partial trims once drawdown reaches `1.80%`.
- **Defensive (`>= 3.00%` drawdown)**: Exits weakening holdings (`r4 < -0.25%`), caps any new entry to minimum size (**20%**), and requires substantially higher breakout conviction (`+0.60%` on `r12`, `+0.10` on efficiency). Unlike a hard permanent halt, this avoids deadlocking in cash while tightly bounding downside.

### Two-Tier Asset Exits (Partial Scale-Out Before Full Exit)
- **Tier 1 — Partial Scale-Out (sell half, or close cleanly for small positions)**: Triggered after at least 2 bars held (with a 4-bar trim cooldown counted from actual fill so dips are not repeatedly dumped) when:
  - Price pulls back from its position peak by a volatility-adaptive trim stop (`4 × avgVol12`, clamped to **1.60%–2.60%**) while `r4 < -0.40%` and `r12 < +0.80%` (leaving intact strong uptrends untouched on minor breathers; applies to positions `>= 36%` of holdings, or `20%–35%` when paired with `r4 <= -0.80%` and `r12 < 0%`), OR
  - Short-term momentum breaks (`r4 <= -0.80%`) with negative 3-hour trend (`r12 < 0%`) and pullback reaching `trimTrailBps` (for `20%–35%` positions) or on positions `< 20%`, OR
  - Portfolio drawdown reaches **1.80%** while `r4 < -0.20%`.
  - When a Tier-1 trim triggers on a position `>= 36%`, it sells half (`floor(posPct / 2)`, clamped to `>= 20%`). On positions `<= 28%` (where a 20% sell would leave `<= 8%` dust, or when already `< 20%`), it sends `sell 100%` to close cleanly in one trade; on `29%–35%` positions, it trims `20%`.
- **Tier 2 — Full Exit (`sell 100%`)**: Triggered on a hard risk breach or clear multi-horizon reversal:
  - **Hard stop-loss**: Unrealized loss reaches **-2.00%** from entry.
  - **Adaptive hard trailing stop**: Pullback from position peak reaches `7 × avgVol12` (clamped to **2.50%–3.90%**, tightened by 12% once unrealized profit reaches `+3.50%`).
  - **Full trend reversal**: Both `r4 <= -1.05%` and `r12 <= -0.95%`.
  - **Defensive drawdown exit**: Portfolio drawdown `>= 3.00%` and `r4 < -0.25%`.

---

## 4. Exact Ledger Tracking & Edge Cases

- **Exact `BigInt` accounting**: Tracks `btc` balance, per-asset `qty` (`10^-12` units), `latestClose`, and separate `prevPending` / `currPending` order maps using the exact integer division and `9970 / 10000` fee arithmetic of the ledger rules.
- **Missing candles & rejected fills**: A pending order fills at the next candle's `open` **only** when that asset's next line arrives at exactly `pending.t + 15 minutes`. If the asset (or BTC) misses a step, the order is treated as rejected (`no_candle`) and discarded.
- **Affordable buys**: Reserves both current-step pending buys and any unresolved previous-step pending buys (plus a 2% safety buffer when another asset has an unresolved simultaneous fill), guaranteeing zero `insufficient_btc` rejections. Pending sell proceeds are never spent before they fill.
- **Small positions (`< 20%` of holdings)**: Sending `sell` with `pct: 20` or `pct: 100` closes the entire remaining position cleanly per the ledger rules.
- **Final steps & minimum-trade bar**: Stops opening new positions at step 278 (final 2.5 hours, where little time remains to clear the 0.6% round-trip fee) and emits `hold` on the final step (step 287, where orders never fill). If zero trades have occurred by step 282 in an unrelenting bear/flat window, places a single 20% participation buy so the bot always meets the `>= 1` trade eligibility bar.
- **Protocol resilience & determinism**: Splits stdin strictly on `\n`, answers malformed lines with `{"action":"hold"}`, uses no randomness, wall clock, external imports, or network, and writes nothing to stderr.
