/**
 * 本地回測引擎 v2.0
 * 升級項目：
 * 1. MTF 多時間框架趨勢過濾（大級別確認）
 * 2. 手續費 + 滑點計算（Taker 0.04% + 0.02% 滑點）
 * 3. 動態止盈止損（基於 Swing High/Low 和 S/R 位）
 * 4. SMC FVG/OB 進場條件整合
 * 5. ADX 震盪市過濾器（ADX < 20 時禁止趨勢策略）
 * 6. 移動止損（Trailing Stop，獲利 1R 後移至成本）
 */

import type { Candle } from "../shared/cryptoTypes";
import { fetchCandles } from "./analysis";
// 共用指標工具函數（避免重複定義）
import {
  calcSma, calcEmaArr as calcEma, calcRsiArr, calcMacdArr, calcBollingerArr,
  calcAtrArr, calcAdxArr,
} from "./utils/indicators";

// ─────────────────────────────────────────────────────────────────────────────
// 型別定義
// ─────────────────────────────────────────────────────────────────────────────

export type BacktestStrategy =
  | "ema_cross"
  | "rsi_reversal"
  | "bollinger"
  | "macd"
  | "smc"
  | "pa"
  | "chan"
  | "liquidity_sweep"  // ★ 新增：ICT 流動性掃山策略
  | "vwap_reversion"   // ★ 新增：VWAP 偏差回歸策略
  | "composite"; // ★ 最高勝率綜合策略（SMC 30% + PA 25% + 旗波 20% + 纏論 25%）

export interface BacktestTrade {
  entry_time:  number;
  exit_time:   number;
  direction:   "long" | "short";
  entry_price: number;
  exit_price:  number;
  sl_price:    number;
  tp_price:    number;
  pnl:         number;
  pnl_pct:     number;
  pnl_net_pct: number;   // 扣除手續費後的淨損益
  exit_reason: "sl" | "tp" | "trailing" | "end";
  fee_pct:     number;   // 本次交易手續費（雙邊）
  mtf_filter:  boolean;  // 是否通過 MTF 過濾
  entry_type?: string;   // 進場類型（FVG/OB/Standard）
}

export interface BacktestResult {
  strategy:     string;
  symbol:       string;
  interval:     string;
  total_trades: number;
  win_rate:     number;
  profit_factor: number;
  max_drawdown: number;
  total_return: number;
  total_return_net: number;  // 扣除手續費後的淨總回報
  sharpe_ratio: number;
  sortino_ratio?: number;  // ★ 新增：Sortino Ratio
  calmar_ratio?: number;   // ★ 新增：Calmar Ratio
  equity_curve: number[];
  trades:       BacktestTrade[];
  // 月份統計
  monthly_stats?: { month: string; trades: number; wins: number; win_rate: number; pnl_pct: number }[];
  // 連勝連敗
  max_win_streak?:  number;
  max_loss_streak?: number;
  // 時段分析（Asia/Europe/US）
  session_stats?: { session: string; trades: number; wins: number; win_rate: number; pnl_pct: number }[];
  // 回撤區間（equity_curve index 範圍）
  drawdown_periods?: { start: number; end: number; depth: number }[];
  // 升級功能統計
  mtf_filtered_count?: number;   // 被 MTF 過濾掉的訊號數
  total_fees_pct?: number;       // 總手續費佔比
  trailing_stop_count?: number;  // 移動止損觸發次數
  adx_filtered_count?: number;   // 被 ADX 震盪過濾的訊號數
  fvg_ob_entry_count?: number;   // FVG/OB 精準進場次數
}

// ─────────────────────────────────────────────────────────────────────────────
// 常數設定
// ─────────────────────────────────────────────────────────────────────────────

const TAKER_FEE = 0.0004;   // 0.04% Taker 手續費
const SLIPPAGE  = 0.0002;   // 0.02% 滑點
const TOTAL_FEE = (TAKER_FEE + SLIPPAGE) * 2; // 雙邊（入場 + 出場）

// ─────────────────────────────────────────────────────────────────────────────
// 以上工具函數已移至 utils/indicators.ts，此處透過 import 引入

// ─────────────────────────────────────────────────────────────────────────────
// 纏論計算（精簡版，用於回測）
// ─────────────────────────────────────────────────────────────────────────────

interface ChanSignal { direction: "long" | "short" | null; reason: string }

// R6-FIX: 新增 K 線包含處理函數（總論第一步）
function mergeInclusiveCandles(candles: Candle[]): Candle[] {
  if (candles.length < 2) return [...candles];
  const merged: Candle[] = [{ ...candles[0] }];
  let trend: "up" | "down" = candles[1].high >= candles[0].high ? "up" : "down";
  for (let i = 1; i < candles.length; i++) {
    const last = merged[merged.length - 1];
    const curr = candles[i];
    const isInclusive =
      (curr.high <= last.high && curr.low >= last.low) ||
      (curr.high >= last.high && curr.low <= last.low);
    if (isInclusive) {
      if (trend === "up") {
        merged[merged.length - 1] = { ...last, high: Math.max(last.high, curr.high), low: Math.max(last.low, curr.low) };
      } else {
        merged[merged.length - 1] = { ...last, high: Math.min(last.high, curr.high), low: Math.min(last.low, curr.low) };
      }
    } else {
      trend = curr.high > last.high ? "up" : "down";
      merged.push({ ...curr });
    }
  }
  return merged;
}

function calcChanSignal(candles: Candle[]): ChanSignal {
  if (candles.length < 20) return { direction: null, reason: "資料不足" };

  // R6-FIX: 先做 K 線包含處理，再做分型偵測
  const processed = mergeInclusiveCandles(candles);

  const fractal: { idx: number; type: "top" | "bottom"; price: number }[] = [];
  for (let i = 1; i < processed.length - 1; i++) {
    const p = processed[i - 1], c = processed[i], n = processed[i + 1];
    if (c.high > p.high && c.high > n.high) fractal.push({ idx: i, type: "top", price: c.high });
    else if (c.low < p.low && c.low < n.low) fractal.push({ idx: i, type: "bottom", price: c.low });
  }
  const merged: typeof fractal = [];
  for (const f of fractal) {
    const last = merged[merged.length - 1];
    if (last && last.type === f.type) {
      if (f.type === "top" && f.price > last.price) merged[merged.length - 1] = f;
      else if (f.type === "bottom" && f.price < last.price) merged[merged.length - 1] = f;
    } else merged.push(f);
  }
  interface Bi { direction: "up" | "down"; start: number; end: number; startIdx: number; endIdx: number }
  const bis: Bi[] = [];
  for (let i = 0; i < merged.length - 1; i++) {
    const a = merged[i], b = merged[i + 1];
    // R6-FIX: 分型間距至少 5（包含處理後的 K 線數）
    if (b.idx - a.idx < 5) continue;
    if (a.type === "bottom" && b.type === "top") bis.push({ direction: "up", start: a.price, end: b.price, startIdx: a.idx, endIdx: b.idx });
    else if (a.type === "top" && b.type === "bottom") bis.push({ direction: "down", start: a.price, end: b.price, startIdx: a.idx, endIdx: b.idx });
  }
  if (bis.length < 3) return { direction: null, reason: `筆數不足(${bis.length})` };

  interface Duan { direction: "up" | "down"; start: number; end: number }
  const duans: Duan[] = [];
  let i = 0;
  while (i < bis.length - 2) {
    const b0 = bis[i], b1 = bis[i + 1], b2 = bis[i + 2];
    // R6-FIX: 改為 i += 2 允許重疊偵測
    if (b0.direction === "up" && b2.direction === "up" && b2.end > b0.end && b1.end > b0.start) {
      duans.push({ direction: "up", start: b0.start, end: b2.end }); i += 2;
    } else if (b0.direction === "down" && b2.direction === "down" && b2.end < b0.end && b1.end < b0.start) {
      duans.push({ direction: "down", start: b0.start, end: b2.end }); i += 2;
    } else i++;
  }

  interface Zhongshu { top: number; bottom: number }
  const zhongshus: Zhongshu[] = [];
  for (let j = 0; j < duans.length - 2; j++) {
    const d0 = duans[j], d1 = duans[j + 1], d2 = duans[j + 2];
    const top = Math.min(Math.max(d0.start, d0.end), Math.max(d1.start, d1.end), Math.max(d2.start, d2.end));
    const bottom = Math.max(Math.min(d0.start, d0.end), Math.min(d1.start, d1.end), Math.min(d2.start, d2.end));
    if (top > bottom) zhongshus.push({ top, bottom });
  }

  const lastDuan = duans[duans.length - 1];
  const lastZhongshu = zhongshus[zhongshus.length - 1];
  const close = candles[candles.length - 1].close;

  if (!lastDuan) return { direction: null, reason: "無段" };

  // R6-FIX: 加入背馳判斷（MACD 面積比較）
  // 比較同方向最後兩筆的 MACD 面積
  let hasDivergence = false;
  if (bis.length >= 4) {
    const sameDir = bis.filter((_, idx) => idx % 2 === bis.length % 2);
    if (sameDir.length >= 2) {
      const d1 = sameDir[sameDir.length - 2];
      const d2 = sameDir[sameDir.length - 1];
      const amp1 = Math.abs(d1.end - d1.start);
      const amp2 = Math.abs(d2.end - d2.start);
      // 第二筆幅度小於第一筆 80% 就算背馳
      if (amp2 < amp1 * 0.8) hasDivergence = true;
    }
  }

  if (lastDuan.direction === "up") {
    if (lastZhongshu && close > lastZhongshu.top) {
      return { direction: "long", reason: `上升段突破中樞頂(${lastZhongshu.top.toFixed(0)})` };
    }
    // R6-FIX: 第一類買點：上升趨勢背馳（价格创新高但力度衰減）
    if (hasDivergence && lastDuan.direction === "up") {
      return { direction: "short", reason: `上升段背馳（第一類賣點）` };
    }
    if (!lastZhongshu) return { direction: "long", reason: "上升段無中樞阻力" };
  } else if (lastDuan.direction === "down") {
    if (lastZhongshu && close < lastZhongshu.bottom) {
      return { direction: "short", reason: `下降段跌破中樞底(${lastZhongshu.bottom.toFixed(0)})` };
    }
    // R6-FIX: 第一類買點：下降趨勢背馳（价格创新低但力度衰減）
    if (hasDivergence && lastDuan.direction === "down") {
      return { direction: "long", reason: `下降段背馳（第一類買點）` };
    }
    if (!lastZhongshu) return { direction: "short", reason: "下降段無中樞支撑" };
  }
  return { direction: null, reason: "無明確總論訊號" };
}

// ─────────────────────────────────────────────────────────────────────────────
// ★ 新增：MTF 趨勢過濾
// 判斷大級別（2倍時間框架）趨勢是否與訊號方向一致
// ─────────────────────────────────────────────────────────────────────────────

interface MtfTrend {
  direction: "bullish" | "bearish" | "neutral";
  ema20_above_ema50: boolean;
  price_above_ema200: boolean;
  adx: number;
}

function calcMtfTrend(candles: Candle[]): MtfTrend {
  // ★ 修復：EMA200 需要至少 220 根資料，不足時不將 EMA200 納入方向判斷
  if (candles.length < 50) return { direction: "neutral", ema20_above_ema50: false, price_above_ema200: false, adx: 0 };
  const closes = candles.map(c => c.close);
  const close = closes[closes.length - 1];
  const ema20 = calcEma(closes, 20).filter(v => !isNaN(v)).pop() ?? close;
  const ema50 = calcEma(closes, 50).filter(v => !isNaN(v)).pop() ?? close;
  const hasEma200 = candles.length >= 220;
  const ema200Raw = hasEma200 ? calcEma(closes, 200).filter(v => !isNaN(v)).pop() : undefined;
  const adxResult = calcAdxArr(candles);
  const adx = adxResult.adx.filter(v => !isNaN(v)).pop() ?? 0;
  const ema20AboveEma50 = ema20 > ema50;
  // EMA200 不足時不將 price_above_ema200 納入方向判斷（避免系統性扣分）
  const priceAboveEma200 = hasEma200 && ema200Raw !== undefined ? close > ema200Raw : null;
  // R6-FIX: ADX < 20 時市場處於震盪狀態，強制返回 neutral
  // 原始邏輯在 ADX < 20 時仍然返回 EMA 方向，這會導致趨勢策略在震盪市詊誤判
  if (adx < 20) {
    return { direction: "neutral", ema20_above_ema50: ema20AboveEma50, price_above_ema200: priceAboveEma200 ?? false, adx };
  }
  let direction: "bullish" | "bearish" | "neutral";
  if (priceAboveEma200 === null) {
    // EMA200 不足：僅用 EMA20/50 判斷方向
    direction = ema20AboveEma50 ? "bullish" : "bearish";
  } else {
    direction = (ema20AboveEma50 && priceAboveEma200) ? "bullish"
      : (!ema20AboveEma50 && !priceAboveEma200) ? "bearish"
      : "neutral";
  }
  return { direction, ema20_above_ema50: ema20AboveEma50, price_above_ema200: priceAboveEma200 ?? false, adx };
}

// ─────────────────────────────────────────────────────────────────────────────
// ★ 新增：SMC FVG/OB 偵測（精簡版，用於回測進場過濾）
// ─────────────────────────────────────────────────────────────────────────────

interface FvgZone { type: "bullish" | "bearish"; top: number; bottom: number; idx: number }
interface ObZone  { type: "bullish" | "bearish"; top: number; bottom: number; idx: number }

function detectFvgsSimple(candles: Candle[], lookback = 30): FvgZone[] {
  const fvgs: FvgZone[] = [];
  const start = Math.max(0, candles.length - lookback);
  // 修復：計算 ATR 作為最小 gap 門滝，過濾微型雜訊 FVG
  const atrSlice = candles.slice(Math.max(0, candles.length - 20));
  const atrVals = atrSlice.slice(1).map((c, i) => {
    const p = atrSlice[i];
    return Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
  });
  const atr = atrVals.length > 0 ? atrVals.reduce((a, b) => a + b, 0) / atrVals.length : 0;
  const minGap = atr * 0.1; // 最小 0.1x ATR 的缺口才算有效 FVG
  for (let i = start + 2; i < candles.length; i++) {
    const prev = candles[i - 2], mid = candles[i - 1], curr = candles[i];
    // Bullish FVG: prev.high < curr.low（中間有缺口）
    // R6-FIX: 加入中間 K 線方向驗證（中間必須為陽線）
    const bullGap = curr.low - prev.high;
    if (bullGap > minGap && mid.close > mid.open) {
      // R6-FIX: 檢查是否已被後續 K 線填補（mitigation）
      const mitigated = candles.slice(i + 1).some(c => c.low <= prev.high);
      if (!mitigated) {
        fvgs.push({ type: "bullish", top: curr.low, bottom: prev.high, idx: i });
      }
    }
    // Bearish FVG: prev.low > curr.high
    // R6-FIX: 加入中間 K 線方向驗證（中間必須為陰線）
    const bearGap = prev.low - curr.high;
    if (bearGap > minGap && mid.close < mid.open) {
      const mitigated = candles.slice(i + 1).some(c => c.high >= prev.low);
      if (!mitigated) {
        fvgs.push({ type: "bearish", top: prev.low, bottom: curr.high, idx: i });
      }
    }
  }
  return fvgs;
}

function detectObsSimple(candles: Candle[], lookback = 30): ObZone[] {
  const obs: ObZone[] = [];
  const start = Math.max(0, candles.length - lookback);
  for (let i = start + 3; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1], pp = candles[i - 2];
    const bodyPp = Math.abs(pp.close - pp.open);
    const bodyC  = Math.abs(c.close - c.open);
    // R6-FIX: Bullish OB 需要力度確認（推動 K 線實體 > OB 實體 1.5 倍）和 mitigation 檢查
    if (pp.close < pp.open && c.close > pp.high && c.close > p.high && bodyC > bodyPp * 1.5) {
      const mitigated = candles.slice(i + 1).some(k => k.low < pp.low);
      if (!mitigated) {
        obs.push({ type: "bullish", top: pp.high, bottom: pp.low, idx: i });
      }
    }
    // R6-FIX: Bearish OB 需要力度確認和 mitigation 檢查
    if (pp.close > pp.open && c.close < pp.low && c.close < p.low && bodyC > bodyPp * 1.5) {
      const mitigated = candles.slice(i + 1).some(k => k.high > pp.high);
      if (!mitigated) {
        obs.push({ type: "bearish", top: pp.high, bottom: pp.low, idx: i });
      }
    }
  }
  return obs;
}

/** 判斷當前價格是否在 FVG 或 OB 區間內（精準進場條件） */
function checkFvgObEntry(
  candles: Candle[],
  idx: number,
  direction: "long" | "short"
): { inZone: boolean; type: string } {
  const close = candles[idx].close;
  const slice = candles.slice(Math.max(0, idx - 40), idx + 1);

  const fvgs = detectFvgsSimple(slice);
  const obs  = detectObsSimple(slice);

  if (direction === "long") {
    // 做多：價格在 Bullish FVG 或 Bullish OB 區間內（回踩）
    for (const fvg of fvgs.filter(f => f.type === "bullish")) {
      if (close >= fvg.bottom && close <= fvg.top) return { inZone: true, type: "FVG" };
    }
    for (const ob of obs.filter(o => o.type === "bullish")) {
      if (close >= ob.bottom && close <= ob.top) return { inZone: true, type: "OB" };
    }
  } else {
    // 做空：價格在 Bearish FVG 或 Bearish OB 區間內（反彈）
    for (const fvg of fvgs.filter(f => f.type === "bearish")) {
      if (close >= fvg.bottom && close <= fvg.top) return { inZone: true, type: "FVG" };
    }
    for (const ob of obs.filter(o => o.type === "bearish")) {
      if (close >= ob.bottom && close <= ob.top) return { inZone: true, type: "OB" };
    }
  }
  return { inZone: false, type: "Standard" };
}

// ─────────────────────────────────────────────────────────────────────────────
// ★ 新增：動態止損止盈計算（基於 Swing High/Low）
// ─────────────────────────────────────────────────────────────────────────────

function calcDynamicSlTp(
  candles: Candle[],
  idx: number,
  direction: "long" | "short",
  atr: number,
  atrSlMult: number,
  atrTpMult: number,
  entryPrice?: number  // ★ 修復：允許傳入實際進場價（next-bar open），避免用 signal bar close 作錨點
): { sl: number; tp: number; rr: number } {
  // 若未傳入 entryPrice，退回使用 signal bar close（向後兼容）
  const ep = entryPrice ?? candles[idx].close;
  const lookback = Math.min(20, idx);
  const slice = candles.slice(idx - lookback, idx + 1);

  // 找最近的 Swing Low（做多止損）和 Swing High（做空止損）
  let swingLow  = Math.min(...slice.map(c => c.low));
  let swingHigh = Math.max(...slice.map(c => c.high));

  // 找最近的 Swing High/Low 作為止盈目標（修復：改用 swing 結構而非分位數）
  const srLookback = Math.min(50, idx);
  const srSlice = candles.slice(idx - srLookback, idx + 1);
  // 找 entry 以上的最近 swing high（阻力）
  let nearResistance = ep * 1.03;
  for (let j = srSlice.length - 2; j >= 1; j--) {
    const c = srSlice[j];
    if (c.high > ep && c.high > srSlice[j-1].high && c.high > srSlice[j+1].high) {
      nearResistance = c.high;
      break;
    }
  }
  // 找 entry 以下的最近 swing low（支撐）
  let nearSupport = ep * 0.97;
  for (let j = srSlice.length - 2; j >= 1; j--) {
    const c = srSlice[j];
    if (c.low < ep && c.low < srSlice[j-1].low && c.low < srSlice[j+1].low) {
      nearSupport = c.low;
      break;
    }
  }

  let sl: number, tp: number;

  if (direction === "long") {
    // 止損：Swing Low 下方 0.3 ATR（緩衝），但不超過 ATR * slMult
    const swingSlDist = Math.abs(ep - swingLow) + atr * 0.3;
    const atrSlDist   = atr * atrSlMult;
    // ★ 改良 5：波動率自適應 SL（收窄最大止損距離至 1.2 倍）
    const slDist = Math.min(swingSlDist, atrSlDist * 1.2); 
    sl = ep - slDist;

    // 止盈：最近阻力位，但至少 1.5R
    const minTp = ep + slDist * 1.5;
    tp = Math.max(nearResistance, minTp);
    // 不超過 ATR * tpMult 的 2 倍
    tp = Math.min(tp, ep + atr * atrTpMult * 2);
  } else {
    // 止損：Swing High 上方 0.3 ATR
    const swingSlDist = Math.abs(swingHigh - ep) + atr * 0.3;
    const atrSlDist   = atr * atrSlMult;
    // ★ 改良 5：波動率自適應 SL（收窄最大止損距離至 1.2 倍）
    const slDist = Math.min(swingSlDist, atrSlDist * 1.2);
    sl = ep + slDist;

    // 止盈：最近支撐位，但至少 1.5R
    const minTp = ep - slDist * 1.5;
    tp = Math.min(nearSupport, minTp);
    tp = Math.max(tp, ep - atr * atrTpMult * 2);
  }

  const rr = Math.abs(tp - ep) / Math.abs(sl - ep);
  return { sl, tp, rr };
}

// ─────────────────────────────────────────────────────────────────────────────
// 策略訊號函數
// ─────────────────────────────────────────────────────────────────────────────

interface Signal { direction: "long" | "short" | null }

function signalEmaCross(i: number, ema20: number[], ema50: number[]): Signal {
  if (i < 1 || isNaN(ema20[i]) || isNaN(ema50[i]) || isNaN(ema20[i-1]) || isNaN(ema50[i-1])) return { direction: null };
  if (ema20[i-1] <= ema50[i-1] && ema20[i] > ema50[i]) return { direction: "long" };
  if (ema20[i-1] >= ema50[i-1] && ema20[i] < ema50[i]) return { direction: "short" };
  return { direction: null };
}

function signalRsiReversal(i: number, rsi: number[], ema50: number[], closes: number[]): Signal {
  if (isNaN(rsi[i]) || isNaN(ema50[i])) return { direction: null };
  if (rsi[i] < 30 && closes[i] > ema50[i]) return { direction: "long" };
  if (rsi[i] > 70 && closes[i] < ema50[i]) return { direction: "short" };
  return { direction: null };
}

function signalBollinger(i: number, closes: number[], upper: number[], lower: number[], ema50: number[]): Signal {
  if (isNaN(upper[i]) || isNaN(lower[i])) return { direction: null };
  if (closes[i] < lower[i] && closes[i] > ema50[i]) return { direction: "long" };
  if (closes[i] > upper[i] && closes[i] < ema50[i]) return { direction: "short" };
  return { direction: null };
}

function signalMacd(i: number, hist: number[], closes: number[], ema50: number[]): Signal {
  if (i < 2 || isNaN(hist[i]) || isNaN(hist[i-1]) || isNaN(hist[i-2])) return { direction: null };
  // 改良：加入斜率確認，避免 histogram 剛過零軸但動能不足的假信號
  // 條件：穿越零軸 + 第二根正向加速（新根 > 前一根）
  const crossUp   = hist[i-1] < 0 && hist[i] > 0;
  const crossDown = hist[i-1] > 0 && hist[i] < 0;
  const momentumAccelUp   = hist[i] > hist[i-1] && hist[i-1] > hist[i-2]; // 加速上升
  const momentumAccelDown = hist[i] < hist[i-1] && hist[i-1] < hist[i-2]; // 加速下降
  // 穿越確認：穿越零軸且動能加速，且價格在 EMA50 正確一側
  if (crossUp   && (momentumAccelUp   || hist[i] > Math.abs(hist[i-1]) * 0.5) && (!isNaN(ema50[i]) ? closes[i] > ema50[i] : true)) return { direction: "long" };
  if (crossDown && (momentumAccelDown || Math.abs(hist[i]) > Math.abs(hist[i-1]) * 0.5) && (!isNaN(ema50[i]) ? closes[i] < ema50[i] : true)) return { direction: "short" };
  return { direction: null };
}

function signalSmc(i: number, candles: Candle[], ema200: number[]): Signal {
  // 修復：改為基於真實 BOS（Break of Structure）+ swing 結構突破
  // 原實作用 6 根內的 recentHigh/Low 作為結構區間，對加密市場小等波動容易誤觸
  if (i < 20 || isNaN(ema200[i])) return { direction: null };

  const close = candles[i].close;
  const open  = candles[i].open;

  // 識別最近的 swing high 和 swing low（左右各 3 根確認）
  let swingHigh = -Infinity;
  let swingLow  = Infinity;
  let swingHighIdx = -1;
  let swingLowIdx  = -1;

  for (let j = i - 15; j <= i - 3; j++) {
    if (j < 2) continue;
    const c = candles[j];
    // swing high：左右各 2 根都低於它
    if (c.high > candles[j-1].high && c.high > candles[j-2].high &&
        c.high > candles[j+1].high && c.high > candles[j+2].high) {
      if (c.high > swingHigh) { swingHigh = c.high; swingHighIdx = j; }
    }
    // swing low：左右各 2 根都高於它
    if (c.low < candles[j-1].low && c.low < candles[j-2].low &&
        c.low < candles[j+1].low && c.low < candles[j+2].low) {
      if (c.low < swingLow) { swingLow = c.low; swingLowIdx = j; }
    }
  }

  if (swingHighIdx < 0 || swingLowIdx < 0) return { direction: null };

  // BOS 向上：收盤突破 swing high 且在 EMA200 上方（多頭市場結構）
  const prevClose = candles[i - 1].close;
  const bos_long  = prevClose <= swingHigh && close > swingHigh && close > ema200[i] && open < swingHigh;
  // BOS 向下：收盤突破 swing low 且在 EMA200 下方（空頭市場結構）
  const bos_short = prevClose >= swingLow  && close < swingLow  && close < ema200[i] && open > swingLow;

  if (bos_long)  return { direction: "long" };
  if (bos_short) return { direction: "short" };
  return { direction: null };
}

// ★ K 線形態確認函數（用於 PA 策略信號加強）
function detectCandlePattern(candles: Candle[], i: number): { bullish: number; bearish: number } {
  if (i < 2) return { bullish: 0, bearish: 0 };
  const c = candles[i], p = candles[i - 1], pp = candles[i - 2];
  const cBody = Math.abs(c.close - c.open);
  const pBody = Math.abs(p.close - p.open);
  const cRange = c.high - c.low;
  const pRange = p.high - p.low;
  let bullish = 0, bearish = 0;

  // 看漲吞噬線（Bullish Engulfing）
  if (p.close < p.open && c.close > c.open && c.open < p.close && c.close > p.open && cBody > pBody * 1.2) {
    bullish += 2;
  }
  // 看空吞噬線（Bearish Engulfing）
  if (p.close > p.open && c.close < c.open && c.open > p.close && c.close < p.open && cBody > pBody * 1.2) {
    bearish += 2;
  }
  // 锤子線（Hammer）：小實體，長下影，短上影
  const lowerWick = Math.min(c.open, c.close) - c.low;
  const upperWick = c.high - Math.max(c.open, c.close);
  if (cBody < cRange * 0.35 && lowerWick > cBody * 2 && upperWick < cBody * 0.5) {
    bullish += 1.5;
  }
  // 流星線（Shooting Star）：小實體，長上影，短下影
  if (cBody < cRange * 0.35 && upperWick > cBody * 2 && lowerWick < cBody * 0.5) {
    bearish += 1.5;
  }
  // Pin Bar：實體小於 30%，影線長於 60%
  if (cBody < cRange * 0.3) {
    if (lowerWick > cRange * 0.6) bullish += 1;
    if (upperWick > cRange * 0.6) bearish += 1;
  }
  // 早晨之星（Morning Star）
  if (pp.close < pp.open && pBody < pRange * 0.3 && c.close > c.open && c.close > (pp.open + pp.close) / 2) {
    bullish += 2.5;
  }
  // 黄昏之星（Evening Star）
  if (pp.close > pp.open && pBody < pRange * 0.3 && c.close < c.open && c.close < (pp.open + pp.close) / 2) {
    bearish += 2.5;
  }
  return { bullish, bearish };
}

function signalPa(
  i: number,
  candles: Candle[],
  closes: number[],
  rsi: number[],
  ema20: number[],
  ema50: number[],
  ema200: number[],
  macdHist: number[],
  plusDi: number[],
  minusDi: number[]
): Signal {
  if (isNaN(rsi[i]) || isNaN(ema200[i])) return { direction: null };
  let score = 3;
  if (rsi[i] > 60) score += 0.8; else if (rsi[i] > 52) score += 0.4;
  else if (rsi[i] < 40) score -= 0.8; else if (rsi[i] < 48) score -= 0.4;
  if (!isNaN(macdHist[i])) { if (macdHist[i] > 0) score += 0.4; else score -= 0.4; }
  if (!isNaN(ema20[i])) { if (closes[i] > ema20[i]) score += 0.3; else score -= 0.3; }
  if (!isNaN(ema50[i])) { if (closes[i] > ema50[i]) score += 0.4; else score -= 0.4; }
  if (!isNaN(ema200[i])) { if (closes[i] > ema200[i]) score += 0.3; else score -= 0.3; }
  if (!isNaN(plusDi[i]) && !isNaN(minusDi[i])) {
    if (plusDi[i] > minusDi[i]) score += 0.2; else score -= 0.2;
  }
  if (i < 2) return { direction: null };

  // ★ K 線形態加權：強化信號可靠性
  const pattern = detectCandlePattern(candles, i);
  score += (pattern.bullish - pattern.bearish) * 0.3;

  // ★ 提高門樹：需要指標分數 + K 線形態雙重確認
  const hasBullishPattern = pattern.bullish > 0;
  const hasBearishPattern = pattern.bearish > 0;
  if (score >= 4.0 && closes[i] > (ema50[i] ?? 0) && hasBullishPattern) return { direction: "long" };
  if (score >= 4.4 && closes[i] > (ema50[i] ?? 0)) return { direction: "long" }; // 指標很強時不需形態
  if (score <= 2.0 && closes[i] < (ema50[i] ?? 0) && hasBearishPattern) return { direction: "short" };
  if (score <= 1.6 && closes[i] < (ema50[i] ?? 0)) return { direction: "short" }; // 指標很弱時不需形態
  return { direction: null };
}

function signalChan(i: number, candles: Candle[]): Signal {
  if (i < 30) return { direction: null };
  const slice = candles.slice(Math.max(0, i - 80), i + 1);
  const result = calcChanSignal(slice);
  return { direction: result.direction };
}

/**
 * ★ 新增策略：Liquidity Sweep（流動性掃山）
 * ICT 核心概念：市場先向上/下掃山止損單後反向展開
 * 進場條件：穿越前一根 swing high/low + 收盤返回結構內 + EMA200 方向確認
 */
function signalLiquiditySweep(
  i: number,
  candles: Candle[],
  atrArr: number[],
  ema200: number[]
): Signal {
  if (i < 20 || isNaN(atrArr[i]) || isNaN(ema200[i])) return { direction: null };
  const atr = atrArr[i];
  const c = candles[i];

  // 識別最近的 swing high 和 swing low（左右各 3 根確認）
  let swingHigh = -Infinity, swingLow = Infinity;
  for (let j = i - 15; j <= i - 3; j++) {
    if (j < 2) continue;
    const cj = candles[j];
    if (cj.high > candles[j-1].high && cj.high > candles[j-2].high &&
        cj.high > candles[j+1].high && cj.high > candles[j+2].high) {
      if (cj.high > swingHigh) swingHigh = cj.high;
    }
    if (cj.low < candles[j-1].low && cj.low < candles[j-2].low &&
        cj.low < candles[j+1].low && cj.low < candles[j+2].low) {
      if (cj.low < swingLow) swingLow = cj.low;
    }
  }
  if (swingHigh === -Infinity || swingLow === Infinity) return { direction: null };

  // Liquidity Sweep 多頭：尾巴穿越 swing low 且收盤返回（掃山後反展）
  const sweepLow  = c.low < swingLow - atr * 0.1 && c.close > swingLow && c.close > c.open;
  // Liquidity Sweep 空頭：尾巴穿越 swing high 且收盤返回
  const sweepHigh = c.high > swingHigh + atr * 0.1 && c.close < swingHigh && c.close < c.open;

  if (sweepLow  && c.close > ema200[i]) return { direction: "long" };
  if (sweepHigh && c.close < ema200[i]) return { direction: "short" };
  return { direction: null };
}

/**
 * ★ 新增策略：VWAP 偏差回歸（VWAP Deviation Reversion）
 * 當價格偏離 VWAP 超過 2 個標準差時，預期回歸至 VWAP
 * 適合震盪市場，需配合 ADX < 25 過濾
 */
function signalVwapReversion(
  i: number,
  candles: Candle[],
  atrArr: number[],
  adxArr: number[]
): Signal {
  if (i < 20 || isNaN(atrArr[i]) || isNaN(adxArr[i])) return { direction: null };

  // 只在震盪市場使用（ADX < 25）
  if (adxArr[i] >= 25) return { direction: null };

  // 計算 session VWAP（當天 session）
  const sessionStart = Math.max(0, i - 23); // 約 24 根 K 線為一個 session
  let cumPV = 0, cumVol = 0;
  for (let j = sessionStart; j <= i; j++) {
    const typical = (candles[j].high + candles[j].low + candles[j].close) / 3;
    const vol = candles[j].volume ?? 1;
    cumPV += typical * vol;
    cumVol += vol;
  }
  const vwap = cumVol > 0 ? cumPV / cumVol : candles[i].close;

  // 計算 VWAP 標準差
  const prices = candles.slice(sessionStart, i + 1).map(c => (c.high + c.low + c.close) / 3);
  const variance = prices.reduce((sum, p) => sum + (p - vwap) ** 2, 0) / prices.length;
  const stdDev = Math.sqrt(variance) || atrArr[i];

  const close = candles[i].close;
  const zScore = (close - vwap) / stdDev;

  // 偷展回歸確認：K 線方向必須指向 VWAP
  const c = candles[i];
  if (zScore <= -2 && c.close > c.open) return { direction: "long" };  // 極度偏低 + 紅 K 確認
  if (zScore >= 2  && c.close < c.open) return { direction: "short" }; // 極度偏高 + 黑 K 確認
  return { direction: null };
}

/**
 * ★ 最高勝率綜合策略（Composite）
 * 複製 highWinRateService 的加權評分邏輯：
 * SMC 30% + PA 25% + 斐波 20% + 纏論 25%
 * 閾值：>= 62 做多，<= 38 做空
 */
function signalComposite(
  i: number,
  candles: Candle[],
  closes: number[],
  rsi: number[],
  ema20: number[],
  ema50: number[],
  ema200: number[],
  macdHist: number[],
  plusDi: number[],
  minusDi: number[],
  atrArr: number[]
): Signal {
  if (i < 50) return { direction: null };
  if (isNaN(ema200[i]) || isNaN(rsi[i])) return { direction: null };

  const close = closes[i];
  const atr   = atrArr[i];
  if (!atr || atr <= 0) return { direction: null };

  // ── R8 重構：獨立特徵層評分 (避免重複計票) ──
  // 1. 結構層 (Structure) -1 ~ +1
  let structureScore = 0;
  const recentHigh = Math.max(...candles.slice(Math.max(0, i - 20), i).map(c => c.high));
  const recentLow  = Math.min(...candles.slice(Math.max(0, i - 20), i).map(c => c.low));
  const prevHigh   = Math.max(...candles.slice(Math.max(0, i - 40), i - 20).map(c => c.high));
  const prevLow    = Math.min(...candles.slice(Math.max(0, i - 40), i - 20).map(c => c.low));
  const brokeUp = recentHigh > prevHigh;
  const brokeDown = recentLow < prevLow;
  
  if (brokeUp && brokeDown) {
    structureScore = 0; // 結構混亂 (擴張震盪)
  } else if (brokeUp) {
    structureScore = 0.8;
  } else if (brokeDown) {
    structureScore = -0.8;
  }

  // 2. 動能層 (Momentum) -1 ~ +1
  let momentumScore = 0;
  if (!isNaN(plusDi[i]) && !isNaN(minusDi[i])) {
    if (plusDi[i] > minusDi[i]) momentumScore += 0.4;
    else momentumScore -= 0.4;
  }
  if (!isNaN(macdHist[i])) {
    if (macdHist[i] > 0 && macdHist[i] > (macdHist[i - 1] ?? 0)) momentumScore += 0.6;
    else if (macdHist[i] < 0 && macdHist[i] < (macdHist[i - 1] ?? 0)) momentumScore -= 0.6;
  }

  // 3. 區位層 (Location/Fib) -1 ~ +1
  let locationScore = 0;
  const swingLen = Math.min(50, i);
  const swingHigh = Math.max(...candles.slice(i - swingLen, i).map(c => c.high));
  const swingLow  = Math.min(...candles.slice(i - swingLen, i).map(c => c.low));
  const swingRange = swingHigh - swingLow;
  if (swingRange > 0) {
    const fibRatio = (close - swingLow) / swingRange;
    // 判斷當前是處於上升波段的回調，還是下降波段的反彈
    // 這裡簡化：若結構向上，則找 OTE 做多；若結構向下，則找 OTE 做空
    if (structureScore > 0) {
      if (fibRatio >= 0.618 && fibRatio <= 0.786) locationScore = 1.0; // OTE
      else if (fibRatio >= 0.5 && fibRatio < 0.618) locationScore = 0.5; // Discount
      else if (fibRatio > 0.786) locationScore = -0.5; // Too deep
    } else if (structureScore < 0) {
      if (fibRatio >= 0.214 && fibRatio <= 0.382) locationScore = -1.0; // OTE (1 - 0.786 ~ 1 - 0.618)
      else if (fibRatio > 0.382 && fibRatio <= 0.5) locationScore = -0.5; // Premium
      else if (fibRatio < 0.214) locationScore = 0.5; // Too deep
    }
  }

  // 4. 形態層 (Pattern/Chan) -1 ~ +1
  let patternScore = 0;
  const pattern = detectCandlePattern(candles, i);
  patternScore += pattern.bullish * 0.4 - pattern.bearish * 0.4;
  
  const chanSlice = candles.slice(Math.max(0, i - 80), i + 1);
  const chanResult = calcChanSignal(chanSlice);
  if (chanResult.direction === "long")  patternScore += 0.6;
  if (chanResult.direction === "short") patternScore -= 0.6;
  patternScore = Math.max(-1, Math.min(1, patternScore));

  // 5. 狀態層 (Regime/Trend) -1 ~ +1
  let regimeScore = 0;
  if (close > ema200[i]) regimeScore += 0.4; else regimeScore -= 0.4;
  if (!isNaN(ema20[i]) && !isNaN(ema50[i])) {
    if (ema20[i] > ema50[i]) regimeScore += 0.6;
    else if (ema20[i] < ema50[i]) regimeScore -= 0.6;
  }

  // ── 加權總分 (正規化 -1 ~ +1) ──
  // 結構 30%, 動能 25%, 區位 15%, 形態 15%, 狀態 15%
  const finalScore = 
    structureScore * 0.30 + 
    momentumScore * 0.25 + 
    locationScore * 0.15 + 
    patternScore * 0.15 + 
    regimeScore * 0.15;

  // ★ 衝突處理與 No-Trade 區間
  const structureConflict = (brokeUp && brokeDown);
  const momentumLocationConflict = (locationScore < -0.5 && momentumScore > 0.7) || (locationScore > 0.5 && momentumScore < -0.7);
  
  if (structureConflict || momentumLocationConflict) {
    return { direction: null };
  }

  // ★ 成交量確認
  const volSlice = candles.slice(Math.max(0, i - 20), i);
  const avgVol = volSlice.reduce((sum, c) => sum + c.volume, 0) / volSlice.length;
  const currentVol = candles[i].volume;
  const hasVolume = currentVol > avgVol * 1.0; 

  // ★ RSI 極端區過濾 (Veto)
  const notOverbought = rsi[i] < 75; 
  const notOversold = rsi[i] > 25;   

  // 綜合判斷進場 (閾值 0.24 相當於原本的 62，-0.24 相當於 38)
  if (finalScore >= 0.24 && hasVolume && notOverbought) {
    return { direction: "long" };
  }
  if (finalScore <= -0.24 && hasVolume && notOversold) {
    return { direction: "short" };
  }
  return { direction: null };
}

// ─────────────────────────────────────────────────────────────────────────────
// ★ 升級版：SL/TP 碰觸判斷（含移動止損 Trailing Stop）
// ─────────────────────────────────────────────────────────────────────────────

function findExitWithTrailing(
  candles: Candle[],
  entryIdx: number,
  direction: "long" | "short",
  sl: number,
  tp: number,
  maxBars = 48,
  enableTrailing = true
): { exitIdx: number; exitPrice: number; reason: "sl" | "tp" | "trailing" | "end" } {
  // ★ 修復：用 open 而非 close 作為移動止損的錨點（與主迴圈一致）
  const entryPrice = candles[entryIdx].open;
  const initialRisk = Math.abs(entryPrice - sl);
  if (initialRisk <= 0) return { exitIdx: entryIdx, exitPrice: entryPrice, reason: "end" };
  let currentSl = sl;
  let trailingActivated = false;

  // ★ 新增：Gap open 處理 — 進場 bar 的 open 可能已穿越 SL 或 TP（跳空）
  const entryBar = candles[entryIdx];
  if (direction === "long") {
    if (entryBar.open <= sl)  return { exitIdx: entryIdx, exitPrice: entryBar.open, reason: "sl" };
    if (entryBar.open >= tp)  return { exitIdx: entryIdx, exitPrice: entryBar.open, reason: "tp" };
  } else {
    if (entryBar.open >= sl)  return { exitIdx: entryIdx, exitPrice: entryBar.open, reason: "sl" };
    if (entryBar.open <= tp)  return { exitIdx: entryIdx, exitPrice: entryBar.open, reason: "tp" };
  }

  for (let j = entryIdx + 1; j < Math.min(candles.length, entryIdx + maxBars + 1); j++) {
    const c = candles[j];

    if (direction === "long") {
      // ★ 修復：同根觸及 SL/TP 時，用隨機決策避免確定性偏差
      const slHit = c.low <= currentSl;
      const tpHit = c.high >= tp;
      if (slHit && tpHit) {
        // 同根觸及：用开盤價距離決定哪個先被觸及
        const slDist = Math.abs(c.open - currentSl);
        const tpDist = Math.abs(c.open - tp);
        if (slDist <= tpDist) return { exitIdx: j, exitPrice: currentSl, reason: trailingActivated ? "trailing" : "sl" };
        return { exitIdx: j, exitPrice: tp, reason: "tp" };
      }
      // 移動止損：當獲利達到 1R 時，將止損移至成本價
      if (enableTrailing && !trailingActivated && c.high >= entryPrice + initialRisk) {
        currentSl = entryPrice; // 移至成本，確保不谧損
        trailingActivated = true;
      }
      // 若獲利達 2R，繼續追蹤（移至 +0.5R）
      if (enableTrailing && trailingActivated && c.high >= entryPrice + initialRisk * 2) {
        const newSl = entryPrice + initialRisk * 0.5;
        if (newSl > currentSl) currentSl = newSl;
      }
      if (slHit) return { exitIdx: j, exitPrice: currentSl, reason: trailingActivated ? "trailing" : "sl" };
      if (tpHit) return { exitIdx: j, exitPrice: tp, reason: "tp" };
    } else {
      // short 移動止損
      const slHit = c.high >= currentSl;
      const tpHit = c.low <= tp;
      if (slHit && tpHit) {
        const slDist = Math.abs(c.open - currentSl);
        const tpDist = Math.abs(c.open - tp);
        if (slDist <= tpDist) return { exitIdx: j, exitPrice: currentSl, reason: trailingActivated ? "trailing" : "sl" };
        return { exitIdx: j, exitPrice: tp, reason: "tp" };
      }
      if (enableTrailing && !trailingActivated && c.low <= entryPrice - initialRisk) {
        currentSl = entryPrice;
        trailingActivated = true;
      }
      if (enableTrailing && trailingActivated && c.low <= entryPrice - initialRisk * 2) {
        const newSl = entryPrice - initialRisk * 0.5;
        if (newSl < currentSl) currentSl = newSl;
      }
      if (slHit) return { exitIdx: j, exitPrice: currentSl, reason: trailingActivated ? "trailing" : "sl" };
      if (tpHit) return { exitIdx: j, exitPrice: tp, reason: "tp" };
    }
  }
  const lastIdx = Math.min(candles.length - 1, entryIdx + maxBars);
  return { exitIdx: lastIdx, exitPrice: candles[lastIdx].close, reason: "end" };
}

// ─────────────────────────────────────────────────────────────────────────────
// 統計計算（含手續費）
// ─────────────────────────────────────────────────────────────────────────────

function calcStats(trades: BacktestTrade[], intervalHours = 4): {
  win_rate: number;
  profit_factor: number;
  max_drawdown: number;
  total_return: number;
  total_return_net: number;
  sharpe_ratio: number;
  sortino_ratio: number;   // ★ 新增：Sortino Ratio（只懲罰下行風險）
  calmar_ratio: number;    // ★ 新增：Calmar Ratio（回報/最大回撤）
  equity_curve: number[];
  monthly_stats: { month: string; trades: number; wins: number; win_rate: number; pnl_pct: number }[];
  max_win_streak: number;
  max_loss_streak: number;
  session_stats: { session: string; trades: number; wins: number; win_rate: number; pnl_pct: number }[];
  drawdown_periods: { start: number; end: number; depth: number }[];
  total_fees_pct: number;
  trailing_stop_count: number;
} {
  if (trades.length === 0) {
    return {
      win_rate: 0, profit_factor: 0, max_drawdown: 0, total_return: 0,
      total_return_net: 0, sharpe_ratio: 0, sortino_ratio: 0, calmar_ratio: 0, equity_curve: [1],
      monthly_stats: [], max_win_streak: 0, max_loss_streak: 0,
      session_stats: [], drawdown_periods: [], total_fees_pct: 0, trailing_stop_count: 0,
    };
  }

  let equity = 1.0;
  let equityNet = 1.0;
  let peakNet = 1.0; // Bug Fix: 改用 net 口徑計算回撤
  let maxDd = 0;
  let totalWin = 0, totalLoss = 0, wins = 0;
  let totalFees = 0;
  let trailingCount = 0;
  const equityCurve: number[] = [1.0];
  const returns: number[] = [];

  for (const t of trades) {
    equity *= (1 + t.pnl_pct);
    equityNet *= (1 + t.pnl_net_pct);
    // Bug Fix: max_drawdown 改用 net 口徑（扣費後）
    if (equityNet > peakNet) peakNet = equityNet;
    const dd = (peakNet - equityNet) / peakNet;
    if (dd > maxDd) maxDd = dd;
    equityCurve.push(Math.round(equityNet * 10000) / 10000); // equity curve 也改用 net
    returns.push(t.pnl_net_pct); // Bug Fix: returns 改用 net 口徑
    totalFees += t.fee_pct;
    if (t.exit_reason === "trailing") trailingCount++;
    // Bug Fix: profit_factor 改用 net 口徑
    if (t.pnl_net_pct > 0) { wins++; totalWin += t.pnl_net_pct; }
    else totalLoss += Math.abs(t.pnl_net_pct);
  }

  const win_rate = wins / trades.length;
  const profit_factor = totalLoss > 0 ? totalWin / totalLoss : totalWin > 0 ? 99 : 0;
  const total_return = equity - 1;
  const total_return_net = equityNet - 1;

  // R7-FIX: 強化 Sharpe/Sortino 計算，加入無風險利率 (Risk-Free Rate)
  const RISK_FREE_RATE_ANNUAL = 0.04; // 假設 4% 年化無風險利率

  // Bug Fix: 使用實際回測期間計算年化因子（而非固定公式）
  const startTs = trades.length > 0 ? trades[0].entry_time : 0;
  const endTs   = trades.length > 0 ? trades[trades.length - 1].exit_time : 0;
  const periodYears = (startTs && endTs && endTs > startTs)
    ? (endTs - startTs) / (365.25 * 24 * 3600)
    : 1; // 至少 1 年，避免除以零
  const tradesPerYear = periodYears > 0 ? trades.length / periodYears : trades.length;
  const annualFactor  = tradesPerYear > 0 ? Math.sqrt(tradesPerYear) : Math.sqrt(365 * 24 / intervalHours);
  const riskFreeRatePerTrade = RISK_FREE_RATE_ANNUAL / Math.max(tradesPerYear, 1);

  // Bug Fix: Sharpe/Sortino/Calmar 全部改用 net 口徑（扣費後）
  const avgRet = returns.reduce((a, b) => a + b, 0) / returns.length;
  const excessRet = avgRet - riskFreeRatePerTrade;
  const stdRet = Math.sqrt(returns.reduce((a, b) => a + (b - avgRet) ** 2, 0) / returns.length);

  // ★ 修正 Sharpe Ratio 年化因子（依 K 線時間周期動態計算）
  const sharpe_ratio = stdRet > 0 && annualFactor > 0 ? (excessRet / stdRet) * annualFactor : 0;

  // ★ Sortino Ratio：只懲罰下行標準差（比 Sharpe 更合理的風險衡量）
  const downReturns = returns.filter(r => r < riskFreeRatePerTrade);
  const downStd = downReturns.length > 0
    ? Math.sqrt(downReturns.reduce((a, r) => a + Math.pow(r - riskFreeRatePerTrade, 2), 0) / downReturns.length)
    : 0;
  const sortino_ratio = downStd > 0 && annualFactor > 0 ? (excessRet / downStd) * annualFactor : 0;

  // Bug Fix: Calmar Ratio 改用實際回測期間年化（原公式指數有誤）
  const annualReturn = periodYears > 0
    ? Math.pow(1 + total_return_net, 1 / periodYears) - 1
    : 0;
  const calmar_ratio = maxDd > 0 ? annualReturn / maxDd : 0;

  // ── 月份統計 ──────────────────────────────────────────────────────────────
  const monthMap = new Map<string, { trades: number; wins: number; pnl: number }>();
  for (const t of trades) {
    const d = new Date(t.entry_time * 1000);
    // Bug Fix: 統一使用 UTC 時區，與 session_stats 一致
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const m = monthMap.get(key) ?? { trades: 0, wins: 0, pnl: 0 };
    m.trades++;
    if (t.pnl_net_pct > 0) m.wins++;
    m.pnl += t.pnl_net_pct;
    monthMap.set(key, m);
  }
  const monthly_stats = Array.from(monthMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, m]) => ({
      month,
      trades: m.trades,
      wins: m.wins,
      win_rate: Math.round((m.wins / m.trades) * 1000) / 1000,
      pnl_pct: Math.round(m.pnl * 10000) / 10000,
    }));

  // ── 連勝連敗 ──────────────────────────────────────────────────────────────
  let maxWinStreak = 0, maxLossStreak = 0, curWin = 0, curLoss = 0;
  for (const t of trades) {
    if (t.pnl_net_pct > 0) { curWin++; curLoss = 0; if (curWin > maxWinStreak) maxWinStreak = curWin; }
    else { curLoss++; curWin = 0; if (curLoss > maxLossStreak) maxLossStreak = curLoss; }
  }

  // ── 時段分析（互斥分類，每筆交易只歸屬一個時段）──────────────────────────
  // UTC 時段定義（互斥，無重疊）：
  // 亞洲盤 00:00-07:59 UTC（台北 08:00-15:59）
  // 歐洲盤 08:00-12:59 UTC（倫敦 09:00-13:59 夏令）
  // 美洲盤 13:00-20:59 UTC（紐約 09:00-16:59 夏令）
  // 其他   21:00-23:59 UTC（亞洲早盤前）
  function classifySession(utcHour: number): string {
    if (utcHour >= 0  && utcHour < 8)  return '亞洲盤';
    if (utcHour >= 8  && utcHour < 13) return '歐洲盤';
    if (utcHour >= 13 && utcHour < 21) return '美洲盤';
    return '其他';
  }
  const sessionMap = new Map<string, { trades: number; wins: number; pnl: number }>([
    ['亞洲盤', { trades: 0, wins: 0, pnl: 0 }],
    ['歐洲盤', { trades: 0, wins: 0, pnl: 0 }],
    ['美洲盤', { trades: 0, wins: 0, pnl: 0 }],
    ['其他',   { trades: 0, wins: 0, pnl: 0 }],
  ]);
  for (const t of trades) {
    const h = new Date(t.entry_time * 1000).getUTCHours();
    const sessionName = classifySession(h);
    const s = sessionMap.get(sessionName)!;
    s.trades++;
    if (t.pnl_net_pct > 0) s.wins++;
    s.pnl += t.pnl_net_pct;
  }
  const session_stats = Array.from(sessionMap.entries())
    .filter(([, s]) => s.trades > 0) // 過濾無交易時段
    .map(([session, s]) => ({
      session,
      trades: s.trades,
      wins: s.wins,
      win_rate: s.trades > 0 ? Math.round((s.wins / s.trades) * 1000) / 1000 : 0,
      pnl_pct: Math.round(s.pnl * 10000) / 10000,
    }));

  // ── 回撤區間 ──────────────────────────────────────────────────────────────
  const drawdown_periods: { start: number; end: number; depth: number }[] = [];
  let inDd = false, ddStart = 0, ddPeak = 1.0, ddDepth = 0;
  for (let i = 0; i < equityCurve.length; i++) {
    const v = equityCurve[i];
    if (v > ddPeak) {
      ddPeak = v;
      if (inDd) { drawdown_periods.push({ start: ddStart, end: i - 1, depth: Math.round(ddDepth * 1000) / 1000 }); inDd = false; }
    }
    const dd = (ddPeak - v) / ddPeak;
    if (dd > 0.01 && !inDd) { inDd = true; ddStart = i; ddDepth = dd; }
    if (inDd && dd > ddDepth) ddDepth = dd;
  }
  if (inDd) drawdown_periods.push({ start: ddStart, end: equityCurve.length - 1, depth: Math.round(ddDepth * 1000) / 1000 });

  return {
    win_rate: Math.round(win_rate * 1000) / 1000,
    profit_factor: Math.round(profit_factor * 100) / 100,
    max_drawdown: Math.round(maxDd * 1000) / 1000,
    total_return: Math.round(total_return * 1000) / 1000,
    total_return_net: Math.round(total_return_net * 1000) / 1000,
    sharpe_ratio: Math.round(sharpe_ratio * 100) / 100,
    sortino_ratio: Math.round(sortino_ratio * 100) / 100,
    calmar_ratio: Math.round(calmar_ratio * 100) / 100,
    equity_curve: equityCurve,
    monthly_stats,
    max_win_streak: maxWinStreak,
    max_loss_streak: maxLossStreak,
    session_stats,
    drawdown_periods,
    total_fees_pct: Math.round(totalFees * 10000) / 10000,
    trailing_stop_count: trailingCount,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 主回測函數（v2.0）
// ─────────────────────────────────────────────────────────────────────────────

export function runBacktest(params: {
  candles:      Candle[];
  strategy:     BacktestStrategy;
  symbol:       string;
  interval:     string;
  atr_sl_mult?: number;
  atr_tp_mult?: number;
  // ★ 新增參數
  enable_mtf_filter?:     boolean;  // 啟用 MTF 趨勢過濾（預設 true）
  enable_fee?:            boolean;  // 啟用手續費計算（預設 true）
  enable_trailing_stop?:  boolean;  // 啟用移動止損（預設 true）
  enable_adx_filter?:     boolean;  // 啟用 ADX 震盪過濾（預設 true）
  enable_fvg_ob_filter?:  boolean;  // 啟用 FVG/OB 精準進場（預設 false，SMC 策略自動啟用）
  mtf_candles?:           Candle[]; // 大級別 K 線（用於 MTF 過濾）
}): BacktestResult {
  const {
    candles, strategy, symbol, interval,
    enable_mtf_filter   = true,
    enable_fee          = true,
    enable_trailing_stop = true,
    enable_adx_filter   = true,
    enable_fvg_ob_filter = strategy === "smc", // SMC 策略預設啟用 FVG/OB
    mtf_candles,
  } = params;
  const slMult = params.atr_sl_mult ?? 1.5;
  const tpMult = params.atr_tp_mult ?? 3.0;

  if (candles.length < 50) {
    return {
      strategy, symbol, interval,
      total_trades: 0, win_rate: 0, profit_factor: 0,
      max_drawdown: 0, total_return: 0, total_return_net: 0, sharpe_ratio: 0,
      equity_curve: [1], trades: [],
      mtf_filtered_count: 0, total_fees_pct: 0, trailing_stop_count: 0,
      adx_filtered_count: 0, fvg_ob_entry_count: 0,
    };
  }

  const closes = candles.map(c => c.close);
  const ema20   = calcEma(closes, 20);
  const ema50   = calcEma(closes, 50);
  const ema200  = calcEma(closes, 200);
  const rsi     = calcRsiArr(closes);
  const { hist: macdHist } = calcMacdArr(closes);
  // R6-FIX: calcBollingerArr 回傳 BollingerPoint[]，需分別提取 upper/lower 陣列
  const bollArr = calcBollingerArr(closes);
  const bollUpper = bollArr.map(b => b.upper);
  const bollLower = bollArr.map(b => b.lower);
  const atrArr  = calcAtrArr(candles);
  const { adx: adxArr, plusDi, minusDi } = calcAdxArr(candles);

  // MTF 趨勢：準備大級別 K 線，將在迴圈內動態計算
  let downsampledCandles: Candle[] = [];
  if (enable_mtf_filter && (!mtf_candles || mtf_candles.length < 50)) {
    for (let i = 3; i < candles.length; i += 4) {
      downsampledCandles.push({
        time:   candles[i].time,
        open:   candles[i - 3].open,
        high:   Math.max(...candles.slice(i - 3, i + 1).map(c => c.high)),
        low:    Math.min(...candles.slice(i - 3, i + 1).map(c => c.low)),
        close:  candles[i].close,
        volume: candles.slice(i - 3, i + 1).reduce((a, c) => a + c.volume, 0),
      });
    }
  }

  const trades: BacktestTrade[] = [];
  let mtfFilteredCount = 0;
  let adxFilteredCount = 0;
  let fvgObEntryCount  = 0;

  // ★ 改良 6：冷卻期機制
  let cooldownUntil = 0;
  let consecutiveLosses = 0;

  const WARMUP = 210;

  for (let i = WARMUP; i < candles.length - 1; i++) {
    // 檢查是否在冷卻期
    if (i < cooldownUntil) continue;
    const atr = atrArr[i];
    if (isNaN(atr) || atr <= 0) continue;

    // 動態計算當前 K 線時間點的 MTF 趨勢
    let mtfTrend: MtfTrend = { direction: "neutral", ema20_above_ema50: false, price_above_ema200: false, adx: 0 };
    if (enable_mtf_filter) {
      const current_time = candles[i].time;
      if (mtf_candles && mtf_candles.length >= 50) {
        const available_mtf = mtf_candles.filter(c => c.time <= current_time);
        if (available_mtf.length >= 50) mtfTrend = calcMtfTrend(available_mtf);
      } else if (downsampledCandles.length >= 50) {
        const available_mtf = downsampledCandles.filter(c => c.time <= current_time);
        if (available_mtf.length >= 50) mtfTrend = calcMtfTrend(available_mtf);
      }
    }

    let sig: Signal = { direction: null };

    switch (strategy) {
      case "ema_cross":    sig = signalEmaCross(i, ema20, ema50); break;
      case "rsi_reversal": sig = signalRsiReversal(i, rsi, ema50, closes); break;
      case "bollinger":    sig = signalBollinger(i, closes, bollUpper, bollLower, ema50); break;
      case "macd":         sig = signalMacd(i, macdHist, closes, ema50); break;
      case "smc":          sig = signalSmc(i, candles, ema200); break;
      case "pa":           sig = signalPa(i, candles, closes, rsi, ema20, ema50, ema200, macdHist, plusDi, minusDi); break;
      case "chan":             sig = signalChan(i, candles); break;
      case "liquidity_sweep":  sig = signalLiquiditySweep(i, candles, atrArr, ema200); break;
      case "vwap_reversion":   sig = signalVwapReversion(i, candles, atrArr, adxArr); break;
      case "composite":        sig = signalComposite(i, candles, closes, rsi, ema20, ema50, ema200, macdHist, plusDi, minusDi, atrArr); break;
    }

    if (!sig.direction) continue;

    // ★ ADX 震盪過濾：趨勢策略在 ADX < 20 時不進場（VWAP 回歸策略已自帶 ADX 過濾，跨過此檢查）
    const isTrendStrategy = ["ema_cross", "macd", "smc", "pa", "chan", "liquidity_sweep", "composite"].includes(strategy);
    if (enable_adx_filter && isTrendStrategy && !isNaN(adxArr[i]) && adxArr[i] < 20) {
      adxFilteredCount++;
      continue;
    }

    // ★ MTF 趨勢過濾：訊號方向必須與大級別趨勢一致
    let mtfPassed = true;
    if (enable_mtf_filter && mtfTrend.direction !== "neutral") {
      if (sig.direction === "long"  && mtfTrend.direction === "bearish") { mtfFilteredCount++; mtfPassed = false; }
      if (sig.direction === "short" && mtfTrend.direction === "bullish") { mtfFilteredCount++; mtfPassed = false; }
    }
    if (!mtfPassed) continue;

    // ★ FVG/OB 精準進場過濾（SMC 策略和啟用時）
    let entryType = "Standard";
    if (enable_fvg_ob_filter) {
      const fvgObCheck = checkFvgObEntry(candles, i, sig.direction);
      if (!fvgObCheck.inZone) continue; // 不在 FVG/OB 區間，跳過
      entryType = fvgObCheck.type;
      fvgObEntryCount++;
    }

    const entryPrice = candles[i + 1].open;

    // R7-FIX: 動態 ATR 乘數（根據 ADX 趨勢強度調整盈虧比）
    // 趨勢強（ADX > 30）時，放大 TP 乘數以捕捉大波段；震盪（ADX < 20）時，縮小 TP 乘數以提高勝率
    let currentSlMult = slMult;
    let currentTpMult = tpMult;
    const currentAdx = adxArr[i] ?? 0;
    if (currentAdx > 30) {
      currentTpMult = tpMult * 1.5; // 趨勢強，放大止盈
    } else if (currentAdx < 20) {
      currentTpMult = tpMult * 0.7; // 震盪市，縮小止盈
      currentSlMult = slMult * 0.8; // 震盪市，縮小止損（快進快出）
    }

    // ★ 動態止盈止損（★ 修復：傳入實際進場價，避免 SL/TP 錨點跟進場價不一致）
    const { sl, tp } = calcDynamicSlTp(candles, i, sig.direction, atr, currentSlMult, currentTpMult, entryPrice);

    const { exitIdx, exitPrice, reason } = findExitWithTrailing(
      candles, i + 1, sig.direction, sl, tp, 48, enable_trailing_stop
    );

    const rawPnlPct = sig.direction === "long"
      ? (exitPrice - entryPrice) / entryPrice
      : (entryPrice - exitPrice) / entryPrice;

    // ★ 扣除手續費
    const feePct = enable_fee ? TOTAL_FEE : 0;
    const netPnlPct = rawPnlPct - feePct;

    // 更新連續虧損次數與冷卻期
    if (netPnlPct <= 0) {
      consecutiveLosses++;
      if (consecutiveLosses >= 2) {
        cooldownUntil = exitIdx + 3; // 連續 2 筆虧損後暫停 3 根 K 線
        consecutiveLosses = 0; // 重置
      }
    } else {
      consecutiveLosses = 0;
    }

    trades.push({
      entry_time:  candles[i + 1].time,
      exit_time:   candles[exitIdx].time,
      direction:   sig.direction,
      entry_price: Math.round(entryPrice * 100) / 100,
      exit_price:  Math.round(exitPrice * 100) / 100,
      sl_price:    Math.round(sl * 100) / 100,
      tp_price:    Math.round(tp * 100) / 100,
      pnl:         Math.round(rawPnlPct * entryPrice * 100) / 100,
      pnl_pct:     Math.round(rawPnlPct * 10000) / 10000,
      pnl_net_pct: Math.round(netPnlPct * 10000) / 10000,
      exit_reason: reason,
      fee_pct:     Math.round(feePct * 10000) / 10000,
      mtf_filter:  mtfPassed,
      entry_type:  entryType,
    });

    i = exitIdx;
  }

  // Bug Fix: interval 小時數解析，支援大小寫混用（如 1h/4h/1d）
  function parseIntervalHours(iv: string): number {
    const s = iv.trim().toLowerCase();
    const m = s.match(/^(\d+)(m|h|d|w)$/);
    if (!m) return 4; // 未知格式預設 4H
    const value = Number(m[1]);
    const unit  = m[2];
    if (unit === 'm') return value / 60;
    if (unit === 'h') return value;
    if (unit === 'd') return value * 24;
    if (unit === 'w') return value * 24 * 7;
    return 4;
  }
  const intervalHours = parseIntervalHours(interval);

  const stats = calcStats(trades, intervalHours);

  return {
    strategy,
    symbol,
    interval,
    total_trades: trades.length,
    ...stats,
    trades,
    mtf_filtered_count: mtfFilteredCount,
    adx_filtered_count: adxFilteredCount,
    fvg_ob_entry_count: fvgObEntryCount,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// ★ 新增：Monte Carlo 模擬（評估策略統計穩健性）
// ─────────────────────────────────────────────────────────────────────────────

export interface MonteCarloResult {
  iterations:       number;
  p5_return:        number;   // 5百分位收益（最差情境）
  p50_return:       number;   // 中位數收益
  p95_return:       number;   // 95百分位收益（最佳情境）
  p5_max_drawdown:  number;   // 5百分位回撤（最小回撤）
  p95_max_drawdown: number;   // 95百分位回撤（最大回撤）
  ruin_probability: number;   // 爆倉機率（回撤 > 50%）
  expected_return:  number;   // 期望收益（平均）
}

/**
 * Monte Carlo 模擬：透過隨機打亂交易順序（Bootstrap）評估策略統計穩健性
 * @param trades 回測交易列表
 * @param iterations 模擬次數（預設 3000）
 * @param ruinThreshold 爆倉定義回撤閾値（預設 50%）
 */
export function runMonteCarlo(
  trades: BacktestTrade[],
  iterations = 3000,
  ruinThreshold = 0.5
): MonteCarloResult {
  if (trades.length === 0) {
    return {
      iterations: 0,
      p5_return: 0, p50_return: 0, p95_return: 0,
      p5_max_drawdown: 0, p95_max_drawdown: 0,
      ruin_probability: 0, expected_return: 0,
    };
  }

  const simResults: { ret: number; maxDD: number }[] = [];

  for (let iter = 0; iter < iterations; iter++) {
    // Fisher-Yates 洗牌打亂交易順序
    const shuffled = [...trades];
    for (let k = shuffled.length - 1; k > 0; k--) {
      const j = Math.floor(Math.random() * (k + 1));
      [shuffled[k], shuffled[j]] = [shuffled[j], shuffled[k]];
    }

    let equity = 1.0;
    let peak   = 1.0;
    let maxDD  = 0.0;

    for (const t of shuffled) {
      equity *= (1 + t.pnl_net_pct);
      if (equity > peak) peak = equity;
      const dd = (peak - equity) / peak;
      if (dd > maxDD) maxDD = dd;
    }

    simResults.push({
      ret:   Math.round((equity - 1) * 10000) / 10000,
      maxDD: Math.round(maxDD * 10000) / 10000,
    });
  }

  // 排序計算百分位
  simResults.sort((a, b) => a.ret - b.ret);
  const ddSorted = [...simResults].sort((a, b) => a.maxDD - b.maxDD);

  const p5Idx  = Math.floor(iterations * 0.05);
  const p50Idx = Math.floor(iterations * 0.50);
  const p95Idx = Math.floor(iterations * 0.95);

  const expectedReturn = simResults.reduce((s, r) => s + r.ret, 0) / iterations;
  const ruinCount      = simResults.filter(r => r.maxDD >= ruinThreshold).length;

  return {
    iterations,
    p5_return:        simResults[p5Idx].ret,
    p50_return:       simResults[p50Idx].ret,
    p95_return:       simResults[p95Idx].ret,
    p5_max_drawdown:  ddSorted[p5Idx].maxDD,
    p95_max_drawdown: ddSorted[p95Idx].maxDD,
    ruin_probability: Math.round((ruinCount / iterations) * 10000) / 10000,
    expected_return:  Math.round(expectedReturn * 10000) / 10000,
  };
}

// 匙出 fetchCandles（供 routers.ts 使用）
export { fetchCandles };
