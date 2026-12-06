// BTC Ledger trading bot: Dual-Scale Robust-Volatility Basket-Regime Trend Engine.
// Protocol: agent-fun/btc-ledger/v1 (lockstep NDJSON over stdin/stdout, Node 22 erasable TypeScript).

const STEP_MS = 15 * 60_000;
const PBTC_PER_BTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;
const MIN_TRADE_PCT = 20;
const MAX_TRADE_PCT = 100;
const WINDOW_STEPS = 288;

const CFG = {
  warmup: 14,
  fastWarmup: 14,
  emaFast: 8,
  emaMed: 16,
  emaSlow: 32,
  emaTrail: 6,
  chWin: 24,
  bGapMin: 0.003,
  bZFast: 2.1,
  bZSlow: 1.7,
  bZBear: -0.8,
  snrSlow: 2.1,
  minRetSlow: 0.017,
  minErSlow: 0.28,
  snrFast: 2.6,
  minZ10Fast: 2.3,
  minRetFast: 0.016,
  minErFast: 0.46,
  minAboveChFast: 0.0,
  minEmaGap: 0.0032,
  bullMult: 0.76,
  soloHurdle: 1.32,
  bearMult: 1.85,
  hardStopSig: 6.0,
  minHardStop: 0.019,
  maxHardStop: 0.035,
  catTrailSig: 12.0,
  minCatTrail: 0.044,
  emaTrailSig: 8.5,
  profitLockStart: 0.045,
  profitTighten: 0.80,
  minEmaTrail: 0.028,
  maxEmaTrail: 0.052,
  minHold: 6,
  exitEmaGap: -0.003,
  exitZ10: -1.0,
  cooldown: 10,
  baseAssetW: 0.36,
  maxAssetW: 0.66,
  maxTotalExp: 0.98,
  soloWeightMult: 0.76,
  pyrMinGain: 0.018,
  ddTighten: 14,
  ddSizeCut: 12,
} as const;

type Decision =
  | { action: 'hold' }
  | { action: 'buy' | 'sell'; pct: number };

interface CandleMsg {
  asset: string;
  t: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}

interface PendingOrder {
  side: 'buy' | 'sell';
  amount: bigint;
  t: number;
}

interface AssetState {
  closes: number[];
  logCloses: number[];
  rets: number[];
  emaFast: number;
  emaMed: number;
  emaSlow: number;
  emaTrail: number;
  slowVar: number;
  vol: number;
  entryPrice: number;
  peakClose: number;
  peakEmaTrail: number;
  entryStep: number;
  cooldownUntil: number;
  tranches: number;
  upFlag: boolean;
  complianceEntry: boolean;
}

const HOLD: Decision = { action: 'hold' };

function computeBaseVol(rets: readonly number[], slowVar: number): number {
  const n = rets.length;
  const ewmaSig = Math.sqrt(slowVar);
  if (n < 8) return Math.max(0.0018, ewmaSig);
  const start = Math.max(0, n - 40);
  const absR: number[] = [];
  for (let i = start; i < n; i++) absR.push(Math.abs(rets[i]!));
  absR.sort((a, b) => a - b);
  const madSig = absR[Math.floor(absR.length / 2)]! * 1.55;
  return Math.max(0.0016, Math.min(0.011, 0.55 * madSig + 0.45 * ewmaSig));
}

class LedgerTracker {
  btc: bigint = PBTC_PER_BTC;
  qty: Map<string, bigint> = new Map();
  latest: Map<string, bigint> = new Map();
  pending: Map<string, PendingOrder> = new Map();
  universeOrder: string[] = [];
  t0: number | null = null;
  lastT: number | null = null;
  filledTrades: number = 0;
  peakEquity: bigint = PBTC_PER_BTC;
  curStepWaitingBuy: bigint = 0n;

  ensureAsset(asset: string): void {
    if (!this.qty.has(asset)) {
      this.qty.set(asset, 0n);
      this.universeOrder.push(asset);
    }
  }

  onCandle(asset: string, t: number, open: bigint, close: bigint): void {
    this.ensureAsset(asset);
    if (this.t0 === null) this.t0 = t;

    if (this.lastT !== null && t > this.lastT) {
      for (const [a, p] of Array.from(this.pending.entries())) {
        if (t !== p.t + STEP_MS) this.pending.delete(a);
      }
      const prevEq = this.equityExact();
      if (prevEq > this.peakEquity) this.peakEquity = prevEq;
      this.curStepWaitingBuy = 0n;
    }
    this.lastT = t;

    const pend = this.pending.get(asset);
    if (pend !== undefined) {
      if (t === pend.t + STEP_MS) {
        if (pend.side === 'buy') {
          const netSpend = (pend.amount * FEE_NUM) / FEE_DEN;
          const q = (netSpend * QTY_PER_UNIT) / open;
          if (q > 0n) {
            this.btc -= pend.amount;
            this.qty.set(asset, (this.qty.get(asset) ?? 0n) + q);
            this.filledTrades += 1;
          }
        } else {
          const gross = (pend.amount * open) / QTY_PER_UNIT;
          const proceeds = (gross * FEE_NUM) / FEE_DEN;
          this.btc += proceeds;
          this.qty.set(asset, (this.qty.get(asset) ?? 0n) - pend.amount);
          this.filledTrades += 1;
        }
      }
      this.pending.delete(asset);
    }

    this.latest.set(asset, close);
  }

  safeAvailableBtc(): bigint {
    let avail = this.btc;
    for (const [, p] of this.pending) {
      if (this.lastT !== null && p.t + STEP_MS === this.lastT && p.side === 'buy') {
        avail -= p.amount;
      }
    }
    avail -= this.curStepWaitingBuy;
    return avail > 0n ? avail : 0n;
  }

  equityExact(): bigint {
    let e = this.btc;
    for (const [a, q] of this.qty) {
      const px = this.latest.get(a);
      if (q > 0n && px !== undefined) e += (q * px) / QTY_PER_UNIT;
    }
    return e;
  }

  equityUpperBound(): bigint {
    const e = this.equityExact();
    let hasUnsettled = false;
    for (const [, p] of this.pending) {
      if (this.lastT !== null && p.t + STEP_MS === this.lastT) {
        hasUnsettled = true;
        break;
      }
    }
    return hasUnsettled ? (e * 102n) / 100n : e;
  }

  posWeight(asset: string): number {
    const q = this.qty.get(asset) ?? 0n;
    const px = this.latest.get(asset);
    if (q <= 0n || px === undefined) return 0;
    const eq = this.equityExact();
    if (eq <= 0n) return 0;
    return Number((q * px) / QTY_PER_UNIT) / Number(eq);
  }

  totalExposure(): number {
    let sum = 0;
    for (const a of this.universeOrder) sum += this.posWeight(a);
    return sum;
  }

  stepIdx(): number {
    if (this.t0 === null || this.lastT === null) return 0;
    return Math.round((this.lastT - this.t0) / STEP_MS);
  }

  currentDrawdown(): number {
    const eq = this.equityExact();
    if (eq >= this.peakEquity || this.peakEquity <= 0n) return 0;
    return Number(this.peakEquity - eq) / Number(this.peakEquity);
  }

  placeBuy(asset: string, desiredPct: number): Decision {
    if (this.stepIdx() >= WINDOW_STEPS - 1 || this.lastT === null) return HOLD;
    const eqUp = this.equityUpperBound();
    const avail = this.safeAvailableBtc();
    if (eqUp <= 0n || avail <= 0n) return HOLD;

    const maxPct = Number((avail * 100n) / eqUp);
    let pct = Math.min(Math.floor(desiredPct), maxPct, MAX_TRADE_PCT);
    if (pct < MIN_TRADE_PCT) return HOLD;

    const eq = this.equityExact();
    let spend = (eq * BigInt(pct)) / 100n;
    if (spend > avail) {
      pct -= 1;
      if (pct < MIN_TRADE_PCT) return HOLD;
      spend = (eq * BigInt(pct)) / 100n;
      if (spend > avail) return HOLD;
    }

    this.curStepWaitingBuy += spend;
    this.pending.set(asset, { side: 'buy', amount: spend, t: this.lastT });
    return { action: 'buy', pct };
  }

  placeSell(asset: string, pct: number = 100): Decision {
    if (this.stepIdx() >= WINDOW_STEPS - 1 || this.lastT === null) return HOLD;
    const q = this.qty.get(asset) ?? 0n;
    const px = this.latest.get(asset);
    if (q <= 0n || px === undefined || px <= 0n) return HOLD;

    const p = Math.max(MIN_TRADE_PCT, Math.min(MAX_TRADE_PCT, Math.round(pct)));
    const want = (this.equityExact() * BigInt(p)) / 100n;
    const sellQ = (want * QTY_PER_UNIT) / px;
    if (sellQ <= 0n) return HOLD;

    const actualQ = sellQ >= q ? q : sellQ;
    this.pending.set(asset, { side: 'sell', amount: actualQ, t: this.lastT });
    return { action: 'sell', pct: p };
  }
}

class DualScaleBasketBot {
  tracker: LedgerTracker = new LedgerTracker();
  assets: Map<string, AssetState> = new Map();
  basketLogs: number[] = [];
  basketRets: number[] = [];
  basketEmaF: number = 0;
  basketEmaS: number = 0;
  basketSlowVar: number = 0.0027 * 0.0027;
  basketStepT: number | null = null;

  getOrInitAsset(asset: string): AssetState {
    let s = this.assets.get(asset);
    if (s === undefined) {
      s = {
        closes: [],
        logCloses: [],
        rets: [],
        emaFast: 0,
        emaMed: 0,
        emaSlow: 0,
        emaTrail: 0,
        slowVar: 0.0033 * 0.0033,
        vol: 0.0033,
        entryPrice: 0,
        peakClose: 0,
        peakEmaTrail: 0,
        entryStep: -999,
        cooldownUntil: -999,
        tranches: 0,
        upFlag: false,
        complianceEntry: false,
      };
      this.assets.set(asset, s);
    }
    return s;
  }

  updateAsset(asset: string, closeNum: number): AssetState {
    const s = this.getOrInitAsset(asset);
    const lcl = Math.log(closeNum);
    const n = s.closes.length;
    if (n === 0) {
      s.emaFast = closeNum;
      s.emaMed = closeNum;
      s.emaSlow = closeNum;
      s.emaTrail = closeNum;
    } else {
      const r = lcl - s.logCloses[n - 1]!;
      s.rets.push(r);
      const rClip = Math.max(-0.015, Math.min(0.015, r));
      s.slowVar = 0.96 * s.slowVar + 0.04 * rClip * rClip;
      s.emaFast += (2 / (CFG.emaFast + 1)) * (closeNum - s.emaFast);
      s.emaMed += (2 / (CFG.emaMed + 1)) * (closeNum - s.emaMed);
      s.emaSlow += (2 / (CFG.emaSlow + 1)) * (closeNum - s.emaSlow);
      s.emaTrail += (2 / (CFG.emaTrail + 1)) * (closeNum - s.emaTrail);
    }
    s.closes.push(closeNum);
    s.logCloses.push(lcl);
    s.vol = computeBaseVol(s.rets, s.slowVar);
    return s;
  }

  currentBasketIndex(): number | null {
    let sum = 0;
    let cnt = 0;
    for (const a of this.tracker.universeOrder) {
      const s = this.assets.get(a);
      if (s !== undefined && s.logCloses.length > 0) {
        sum += s.logCloses[s.logCloses.length - 1]! - s.logCloses[0]!;
        cnt += 1;
      }
    }
    return cnt > 0 ? sum / cnt : null;
  }

  commitCompletedBasketStep(): void {
    const idx = this.currentBasketIndex();
    if (idx === null) return;
    const bn = this.basketLogs.length;
    if (bn === 0) {
      this.basketEmaF = idx;
      this.basketEmaS = idx;
    } else {
      const dr = idx - this.basketLogs[bn - 1]!;
      this.basketRets.push(dr);
      const drClip = Math.max(-0.012, Math.min(0.012, dr));
      this.basketSlowVar = 0.96 * this.basketSlowVar + 0.04 * drClip * drClip;
      this.basketEmaF += (2 / (CFG.emaFast + 1)) * (idx - this.basketEmaF);
      this.basketEmaS += (2 / (CFG.emaSlow + 1)) * (idx - this.basketEmaS);
    }
    this.basketLogs.push(idx);
  }

  liveBasketRegime(): { bull: boolean; bear: boolean } {
    const curIdx = this.currentBasketIndex();
    const bn = this.basketLogs.length;
    if (curIdx === null || bn < CFG.warmup) return { bull: false, bear: false };

    const bVol = computeBaseVol(this.basketRets, this.basketSlowVar);
    const liveEmaF = this.basketEmaF + (2 / (CFG.emaFast + 1)) * (curIdx - this.basketEmaF);
    const liveEmaS = this.basketEmaS + (2 / (CFG.emaSlow + 1)) * (curIdx - this.basketEmaS);
    const bGap = liveEmaF - liveEmaS;

    const bL1 = Math.min(12, bn);
    const bL2 = Math.min(28, bn);
    const bR1 = curIdx - this.basketLogs[bn - bL1]!;
    const bR2 = curIdx - this.basketLogs[bn - bL2]!;
    const bZ1 = bR1 / (bVol * Math.sqrt(bL1));
    const bZ2 = bn >= 16 ? bR2 / (bVol * Math.sqrt(bL2)) : 0;

    return {
      bull: bGap > CFG.bGapMin && (bZ1 >= CFG.bZFast || bZ2 >= CFG.bZSlow),
      bear: bGap < -0.0025 && Math.max(bZ1, bZ2) <= CFG.bZBear,
    };
  }

  lowestVolComplianceTarget(attemptOffset: number): string | undefined {
    const ranked = [...this.tracker.universeOrder].sort((a, b) => {
      const va = this.assets.get(a)?.vol ?? 1;
      const vb = this.assets.get(b)?.vol ?? 1;
      if (va !== vb) return va - vb;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    if (ranked.length === 0) return undefined;
    return ranked[attemptOffset % ranked.length];
  }

  computeTargetWeight(s: AssetState, broadBull: boolean, isPyramid: boolean): number {
    const volScale = Math.max(0.65, Math.min(1.25, 0.0034 / s.vol));
    let w = (isPyramid ? CFG.maxAssetW : CFG.baseAssetW) * volScale;
    if (!broadBull) w *= isPyramid ? 0.90 : CFG.soloWeightMult;
    const ddScale = Math.max(0.45, 1 - this.tracker.currentDrawdown() * CFG.ddSizeCut);
    w *= ddScale;
    return Math.min(CFG.maxAssetW, w);
  }

  decide(msg: CandleMsg): Decision {
    const openBig = BigInt(msg.open);
    const closeBig = BigInt(msg.close);
    if (openBig <= 0n || closeBig <= 0n) return HOLD;

    // Finalize the previous step's basket index once a new step timestamp begins
    if (this.basketStepT !== null && msg.t > this.basketStepT) {
      this.commitCompletedBasketStep();
    }
    this.basketStepT = msg.t;

    const prevQty = this.tracker.qty.get(msg.asset) ?? 0n;
    this.tracker.onCandle(msg.asset, msg.t, openBig, closeBig);

    const openNum = Number(openBig);
    const closeNum = Number(closeBig);
    const s = this.updateAsset(msg.asset, closeNum);

    const curQty = this.tracker.qty.get(msg.asset) ?? 0n;
    const step = this.tracker.stepIdx();
    const n = s.closes.length;

    if (prevQty === 0n && curQty > 0n) {
      s.entryPrice = openNum;
      s.peakClose = Math.max(openNum, closeNum);
      s.peakEmaTrail = Math.max(openNum, s.emaTrail);
      s.entryStep = step;
      s.tranches = 1;
    } else if (curQty > prevQty && prevQty > 0n) {
      s.entryPrice = 0.55 * s.entryPrice + 0.45 * openNum;
      s.tranches += 1;
    } else if (prevQty > 0n && curQty === 0n) {
      s.entryPrice = 0;
      s.peakClose = 0;
      s.peakEmaTrail = 0;
      s.tranches = 0;
      s.complianceEntry = false;
    }
    if (curQty > 0n) {
      if (closeNum > s.peakClose) s.peakClose = closeNum;
      if (s.emaTrail > s.peakEmaTrail) s.peakEmaTrail = s.emaTrail;
    }

    // Multi-horizon log returns & stationary volatility-normalized drift Z-scores
    const logRet = (L: number): number => {
      if (n <= 1) return 0;
      const idx = n > L ? n - 1 - L : 0;
      return s.logCloses[n - 1]! - s.logCloses[idx]!;
    };
    const L1 = Math.min(10, Math.max(1, n - 1));
    const L2 = Math.min(24, Math.max(1, n - 1));
    const L3 = Math.min(44, Math.max(1, n - 1));
    const r10 = logRet(L1);
    const r24 = logRet(L2);
    const r44 = logRet(L3);
    const z10 = r10 / (s.vol * Math.sqrt(L1));
    const z24 = r24 / (s.vol * Math.sqrt(L2));
    const z44 = r44 / (s.vol * Math.sqrt(L3));

    const calcEr = (W: number): number => {
      const L = Math.min(W, n - 1);
      if (L <= 0) return 0;
      let pathSum = 0;
      for (let i = n - L; i < n; i++) {
        pathSum += Math.abs(s.logCloses[i]! - s.logCloses[i - 1]!);
      }
      return pathSum > 1e-12 ? (s.logCloses[n - 1]! - s.logCloses[n - 1 - L]!) / pathSum : 0;
    };
    const er12 = calcEr(12);
    const er24 = calcEr(24);

    const emaGap = Math.log(s.emaFast / s.emaSlow);
    const emaFM = Math.log(s.emaFast / s.emaMed);

    let chHigh = -Infinity;
    const chStart = Math.max(0, n - 1 - CFG.chWin);
    for (let i = chStart; i < n - 1; i++) {
      if (s.closes[i]! > chHigh) chHigh = s.closes[i]!;
    }
    const aboveCh = n > Math.min(CFG.chWin, 10) && chHigh > 0 ? Math.log(closeNum / chHigh) : -1;

    const snrSlow = 0.55 * z24 + 0.45 * z44;
    const snrFast = 0.65 * z10 + 0.35 * z24;
    s.upFlag = (snrSlow >= 1.35 || snrFast >= 1.75) && emaGap > 0.002 && (r24 > 0.007 || r10 > 0.007);

    // Macro Alt/BTC basket regime (gap-safe & step-order-independent)
    const { bull: basketBull, bear: basketBear } = this.liveBasketRegime();

    // Guaranteed compliance guard: ensure >= 1 filled trade in pure bear/chop windows
    // Starts at step 282 (6 steps from nominal end) rotating lowest-vol assets so missing candles still fill
    const compStart = WINDOW_STEPS - 6;
    if (this.tracker.filledTrades === 0 && step >= compStart && step <= WINDOW_STEPS - 2) {
      const targetAsset = this.lowestVolComplianceTarget(step - compStart);
      if (msg.asset === targetAsset && curQty === 0n && !this.tracker.pending.has(msg.asset)) {
        const res = this.tracker.placeBuy(msg.asset, MIN_TRADE_PCT);
        if (res.action === 'buy') s.complianceEntry = true;
        return res;
      }
    }
    if (curQty > 0n && s.complianceEntry && s.entryStep >= compStart) {
      return this.tracker.placeSell(msg.asset, MAX_TRADE_PCT);
    }

    if (n < CFG.warmup || step >= WINDOW_STEPS - 1) return HOLD;

    const held = curQty > 0n;
    const heldBars = step - s.entryStep;

    if (held) {
      const gainEntry = Math.log(closeNum / s.entryPrice);
      const dropRawPeak = Math.log(closeNum / s.peakClose);
      const dropEmaPeak = Math.log(s.emaTrail / s.peakEmaTrail);

      // 1. Hard initial stop-loss
      let hardStop = -Math.max(CFG.minHardStop, Math.min(CFG.maxHardStop, CFG.hardStopSig * s.vol));
      if (s.tranches >= 2) hardStop = Math.max(hardStop, -0.014);
      if (gainEntry <= hardStop) {
        s.cooldownUntil = step + CFG.cooldown;
        return this.tracker.placeSell(msg.asset, MAX_TRADE_PCT);
      }

      // 2. Catastrophe raw-close flash-crash stop
      const catTrail = -Math.max(CFG.minCatTrail, CFG.catTrailSig * s.vol);
      if (dropRawPeak <= catTrail) {
        s.cooldownUntil = step + CFG.cooldown;
        return this.tracker.placeSell(msg.asset, MAX_TRADE_PCT);
      }

      // 3. Smoothed EMA trailing stop with profit lock
      let trailMult = CFG.emaTrailSig;
      if (gainEntry > CFG.profitLockStart) trailMult *= CFG.profitTighten;
      const emaTrailDist = -Math.max(CFG.minEmaTrail, Math.min(CFG.maxEmaTrail, trailMult * s.vol));
      if (heldBars >= CFG.minHold && dropEmaPeak <= emaTrailDist && emaFM < 0) {
        s.cooldownUntil = step + CFG.cooldown;
        return this.tracker.placeSell(msg.asset, MAX_TRADE_PCT);
      }

      // 4. Structural trend reversal exit
      if (heldBars >= CFG.minHold && emaGap < CFG.exitEmaGap && z10 < CFG.exitZ10) {
        s.cooldownUntil = step + Math.floor(CFG.cooldown / 2);
        return this.tracker.placeSell(msg.asset, MAX_TRADE_PCT);
      }

      // 5. Basket-wide bear reversal derisk
      if (heldBars >= CFG.minHold && basketBear && emaFM < -0.002 && z10 < -0.7) {
        s.cooldownUntil = step + CFG.cooldown;
        return this.tracker.placeSell(msg.asset, MAX_TRADE_PCT);
      }

      // 6. Winner pyramiding on confirmed profitable trends
      if (
        s.tranches === 1 &&
        heldBars >= 5 &&
        gainEntry >= CFG.pyrMinGain &&
        (snrSlow >= CFG.snrSlow || snrFast >= CFG.snrFast) &&
        emaGap > CFG.minEmaGap &&
        this.tracker.currentDrawdown() < 0.015 &&
        step <= WINDOW_STEPS - 10
      ) {
        const curW = this.tracker.posWeight(msg.asset);
        const targetW = this.computeTargetWeight(s, basketBull, true);
        const addPct = Math.floor((targetW - curW) * 100);
        if (addPct >= MIN_TRADE_PCT && this.tracker.totalExposure() + addPct / 100 <= CFG.maxTotalExp) {
          return this.tracker.placeBuy(msg.asset, addPct);
        }
      }
      return HOLD;
    }

    // Entry checks
    if (step < s.cooldownUntil || step > WINDOW_STEPS - 10) return HOLD;

    let breadth = 0;
    for (const a of this.tracker.universeOrder) {
      if (this.assets.get(a)?.upFlag) breadth += 1;
    }
    const broadBull = basketBull || breadth >= 2;

    const ddPenalty = 1 + this.tracker.currentDrawdown() * CFG.ddTighten;
    let regMult = 1.0;
    if (broadBull) regMult = CFG.bullMult;
    else if (basketBear) regMult = CFG.bearMult;
    else regMult = CFG.soloHurdle;

    const steadyOk =
      n >= 24 &&
      snrSlow >= CFG.snrSlow * regMult * ddPenalty &&
      r24 >= CFG.minRetSlow * regMult &&
      er24 >= CFG.minErSlow * (broadBull ? 0.85 : 1.05) &&
      z10 >= 0.6 &&
      emaGap >= CFG.minEmaGap &&
      emaFM > 0 &&
      aboveCh >= -0.004;

    const inflectOk =
      n >= CFG.fastWarmup &&
      snrFast >= CFG.snrFast * regMult * ddPenalty &&
      z10 >= CFG.minZ10Fast * regMult * ddPenalty &&
      r10 >= CFG.minRetFast * regMult &&
      er12 >= CFG.minErFast &&
      emaGap >= CFG.minEmaGap * 0.8 &&
      emaFM > 0.001 &&
      aboveCh >= CFG.minAboveChFast;

    if (steadyOk || inflectOk) {
      const targetW = this.computeTargetWeight(s, broadBull, false);
      const remCap = CFG.maxTotalExp - this.tracker.totalExposure();
      const desiredPct = Math.floor(Math.min(targetW, remCap) * 100);
      if (desiredPct >= MIN_TRADE_PCT) {
        return this.tracker.placeBuy(msg.asset, desiredPct);
      }
    }

    return HOLD;
  }
}

const UINT_RE = /^(0|[1-9][0-9]{0,19})$/;

function parseCandleLine(line: string): CandleMsg | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.asset !== 'string' ||
    obj.asset.length === 0 ||
    typeof obj.t !== 'number' ||
    !Number.isSafeInteger(obj.t) ||
    typeof obj.open !== 'string' ||
    typeof obj.high !== 'string' ||
    typeof obj.low !== 'string' ||
    typeof obj.close !== 'string' ||
    !UINT_RE.test(obj.open) ||
    !UINT_RE.test(obj.close)
  ) {
    return null;
  }
  return {
    asset: obj.asset,
    t: obj.t,
    open: obj.open,
    high: obj.high,
    low: obj.low,
    close: obj.close,
    volume: typeof obj.volume === 'string' ? obj.volume : '0',
  };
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

const bot = new DualScaleBasketBot();

for await (const line of stdinLines()) {
  const msg = parseCandleLine(line);
  const dec = msg === null ? HOLD : bot.decide(msg);
  const out = `${JSON.stringify(dec)}\n`;
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
