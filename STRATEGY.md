# Strategy: Dual-Scale Robust-Volatility Basket-Regime Trend Engine

## Objective Alignment

The `btc-ledger/v1` harness scores each bot on:

$$\text{Score} = F \times (1 - D)$$

where $F$ is the final BTC balance in pBTC after a 0.30% per-side trading fee (0.60% round-trip) and $D$ is the worst peak-to-trough equity drawdown across the 72-hour window (288 15-minute candles), with a minimum requirement of at least 1 filled trade. Because losses penalize both $F$ and $(1 - D)$ and round-trip friction is 60 bps, high-turnover trading on 15-minute noise destroys capital. Holding BTC is the zero-drawdown baseline during downtrends and chop.

## Signal Architecture

1. **Robust Baseline Volatility (No Breakout Self-Sabotage)**
   - Standard EWMA variance spikes immediately on a breakout bar, suppressing the signal-to-noise ratio right when a genuine trend starts.
   - Each asset maintains a blended volatility estimator combining a winsorized slow EWMA standard deviation with a rolling Median Absolute Deviation (MAD) over the last 40 bars. This remains smooth and immune to single-bar outliers while still adapting to persistent high-volatility regimes.

2. **Macro Alt/BTC Basket Regime Filter**
   - Because ETH/BTC, SOL/BTC, and RAY/BTC share a strong common altcoin-versus-BTC factor, the bot constructs a live equal-weighted log-index across all observed assets (committing finalized step values cleanly at step boundaries so missing candles never skew the index).
   - **Broad Bull Regime** (positive basket EMA spread and stationary basket drift Z-score, or at least two assets in confirmed uptrends): lowers individual entry hurdles to participate decisively in macro alt-vs-BTC rotations.
   - **Neutral / Solo Regime**: raises entry hurdles and reduces initial single-asset sizing to avoid chasing isolated DEX spikes.
   - **Bear Regime**: raises hurdles sharply so capital stays in BTC during BTC-dominance drawdowns, while permitting only exceptional high-SNR solo breakouts.

3. **Dual-Scale Stationary Entry Triggers**
   - **Steady Trend Path**: captures persistent multi-hour grinds using multi-horizon stationary drift Z-scores (24-bar and 44-bar returns normalized by $\sigma\sqrt{L}$), directional Kaufman Efficiency Ratio, positive EMA alignment (`EMA8 > EMA16 > EMA32`), and proximity to the 24-bar high.
   - **Sharp Inflection Path**: captures abrupt trend transitions and V-bottom reversals early using 10-bar and 24-bar drift Z-scores, high 12-bar directional efficiency, and a breakout above the rolling channel high.

## Position Sizing, Risk Control, and Exits

- **Inverse-Volatility Sizing & Drawdown Governor**: Target asset weights scale inversely with realized baseline volatility (favoring lower-volatility pairs over noisier ones) and scale down dynamically while equity is below its running high-water mark, while also tightening entry Z-score hurdles during drawdowns.
- **Winner-Only Pyramiding**: Positions start with a controlled initial tranche and may add a second tranche only after moving at least +1.8% into profit with strong continuing trend confirmation and low portfolio drawdown.
- **Layered Exits**:
  1. Hard initial stop-loss scaled to baseline volatility (tightened after pyramiding) to cap false-breakout drawdowns quickly.
  2. Wide raw-close catastrophe stop for flash crashes.
  3. Smoothed 6-bar EMA trailing stop (with profit-lock tightening above +4.5% unrealized gain) so normal 15-minute noise dips do not shake the bot out of sustained rallies while real V-top reversals are exited cleanly.
  4. Structural EMA trend reversal exit and macro basket bear-reversal exit.
  5. Post-exit cooldown to prevent whipsaw re-entries.

## Execution Accuracy and Minimum-Trade Compliance

- **Exact Integer Accounting**: The bot mirrors the harness `BigInt` pBTC and quantity arithmetic (`10^12` scale, `9970/10000` fee factor), safely handles unsettled cross-asset orders and missing candles, clamps every buy percent to `[20, 100]` within available BTC, and never emits orders on the final bar, avoiding rejected decisions.
- **End-of-Window Compliance Guard**: If a pure bear or sideways window yields zero trend entries by step 282 of 288, the bot takes a single minimal 20% trade on the lowest-volatility asset (rotating assets across steps 282–286 if any candle is missing) and exits on the following bar, guaranteeing at least one filled trade with minimal (~12 bps) friction.
- **Determinism**: Strictly deterministic with zero randomness, wall-clock calls, or external dependencies.
