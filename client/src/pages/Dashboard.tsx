import { useState, useEffect, useCallback, useMemo, lazy, Suspense, useRef } from "react";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/_core/hooks/useAuth";
import { useKlineWebSocket } from "@/hooks/useKlineWebSocket";
import { useLiveTicker } from "@/hooks/useDashboardWebSocket";
import { useIsMobile } from "@/hooks/useMobile";
import { WidgetManager } from "@/components/WidgetManager";
// 懶加載所有面板元件，減少首屏 bundle 大小
const IndicatorsPanel   = lazy(() => import("@/components/panels/IndicatorsPanel").then(m => ({ default: m.IndicatorsPanel })));
const SmcPanel          = lazy(() => import("@/components/panels/SmcPanel").then(m => ({ default: m.SmcPanel })));
const PaPanel           = lazy(() => import("@/components/panels/PaPanel").then(m => ({ default: m.PaPanel })));
const ChanPanel         = lazy(() => import("@/components/panels/ChanPanel").then(m => ({ default: m.ChanPanel })));
const StrategyPanel     = lazy(() => import("@/components/panels/StrategyPanel").then(m => ({ default: m.StrategyPanel })));
const ForecastPanel     = lazy(() => import("@/components/panels/ForecastPanel").then(m => ({ default: m.ForecastPanel })));
const OnchainPanel      = lazy(() => import("@/components/panels/OnchainPanel").then(m => ({ default: m.OnchainPanel })));
const NewsPanel         = lazy(() => import("@/components/panels/NewsPanel").then(m => ({ default: m.NewsPanel })));
const TweetPanel        = lazy(() => import("@/components/panels/TweetPanel").then(m => ({ default: m.TweetPanel })));
const BacktestPanel     = lazy(() => import("@/components/panels/BacktestPanel").then(m => ({ default: m.BacktestPanel })));
const HighWinRatePanel  = lazy(() => import("@/components/panels/HighWinRatePanel"));
const KlinePanel        = lazy(() => import("@/components/panels/KlinePanel").then(m => ({ default: m.KlinePanel })));
const ScreenerPanel     = lazy(() => import("@/components/panels/ScreenerPanel"));
const HeatmapPanel      = lazy(() => import("@/components/panels/HeatmapPanel"));
const AlertsPanel       = lazy(() => import("@/components/panels/AlertsPanel"));
const CompositeAlertsPanel = lazy(() => import("@/components/panels/CompositeAlertsPanel"));
const VolumeProfilePanel = lazy(() => import("@/components/panels/VolumeProfilePanel"));
const DivergencePanel   = lazy(() => import("@/components/panels/DivergencePanel").then(m => ({ default: m.DivergencePanel })));
const PaLevelPanel      = lazy(() => import("@/components/panels/PaLevelPanel").then(m => ({ default: m.PaLevelPanel })));
const ChanEnhancedPanel = lazy(() => import("@/components/panels/ChanEnhancedPanel").then(m => ({ default: m.ChanEnhancedPanel })));
const SmcUltimatePanel  = lazy(() => import("@/components/panels/SmcUltimatePanel").then(m => ({ default: m.SmcUltimatePanel })));
const SmcConfirmPanel   = lazy(() => import("@/components/panels/SmcConfirmPanel").then(m => ({ default: m.SmcConfirmPanel })));
const ConsensusPanel    = lazy(() => import("@/components/panels/ConsensusPanel").then(m => ({ default: m.ConsensusPanel })));
const PandaPanel        = lazy(() => import("@/components/panels/PandaPanel"));
const SmcLearningPanel  = lazy(() => import("@/components/panels/SmcLearningPanel").then(m => ({ default: m.SmcLearningPanel })));
const IctAnalysisPanel  = lazy(() => import("@/components/panels/IctAnalysisPanel").then(m => ({ default: m.IctAnalysisPanel })));
const PaLouiePanel      = lazy(() => import("@/components/panels/PaLouiePanel").then(m => ({ default: m.PaLouiePanel })));
const SnrPanel          = lazy(() => import("@/components/panels/SnrPanel").then(m => ({ default: m.SnrPanel })));
import { toast } from "sonner";
import {
  RefreshCw, Wifi, WifiOff, Star, Settings,
  TrendingUp, TrendingDown, Minus, Zap, ChevronDown, ChevronUp,
  BarChart2, Activity, Brain, Link, Bell, Search, MessageSquare,
  AlertTriangle, CheckCircle, XCircle, Info, Clock, Target,
  DollarSign, Shield, Layers, Eye, EyeOff,
} from "lucide-react";
import {
  SUPPORTED_SYMBOLS,
  DEFAULT_WIDGET_IDS,
  type Timeframe,
  type CryptoSnapshot,
} from "@shared/cryptoTypes";

// ─────────────────────────────────────────────────────────────────────────────
// 兩層導航結構（改良 1-1：Tab 導航重構）
// ─────────────────────────────────────────────────────────────────────────────
const NAV_CATEGORIES = [
  {
    id: "overview",
    label: "市場總覽",
    icon: "📊",
    tabs: [
      { id: "screener",    label: "篩選器",    icon: "🔍" },
      { id: "heatmap",     label: "熱力圖",    icon: "🌡️" },
      { id: "vpvr",        label: "成交量分佈", icon: "📊" },
    ],
  },
  {
    id: "technical",
    label: "技術分析",
    icon: "📈",
    tabs: [
      { id: "indicators",   label: "技術指標",   icon: "📈" },
      { id: "smc",          label: "SMC 結構",   icon: "🎯" },
      { id: "smc_ultimate", label: "SMC 終極",   icon: "🎯" },
      { id: "smc_confirm",  label: "SMC 確認",   icon: "✅" },
      { id: "pa",           label: "PA 分析",    icon: "📊" },
      { id: "pa_level",     label: "PA 水位",    icon: "📊" },
      { id: "divergence",   label: "背離偵測",   icon: "📉" },
      { id: "chan",         label: "纏論",       icon: "🌀" },
      { id: "chan_enhanced", label: "纏論強化",  icon: "🌀" },
    ],
  },
  {
    id: "strategy",
    label: "智能策略",
    icon: "💡",
    tabs: [
      { id: "strategy",    label: "策略建議",   icon: "💡" },
      { id: "forecast",    label: "預測情境",   icon: "🔮" },
      { id: "highwinrate", label: "高勝率",     icon: "🏆" },
      { id: "history",     label: "回測記錄",   icon: "📜" },
      { id: "consensus",   label: "共識評分",   icon: "⚖️" },
      { id: "panda",       label: "🐼 熊貓策略", icon: "🐼" },
    ],
  },
  {
    id: "intel",
    label: "鏈上情報",
    icon: "⛓️",
    tabs: [
      { id: "onchain",     label: "鏈上數據",   icon: "⛓️" },
      { id: "alerts",      label: "警報",       icon: "🔔" },
      { id: "news",        label: "新聞推文",   icon: "📰" },
    ],
  },
  {
    id: "settings",
    label: "設定",
    icon: "⚙️",
    tabs: [
      { id: "settings",    label: "設定",       icon: "⚙️" },
    ],
  },
  {
    id: "learning",
    label: "SMC 學習",
    icon: "🎓",
    tabs: [
      { id: "smc_learning", label: "學習資源", icon: "🎓" },
    ],
  },
  {
    id: "ict",
    label: "ICT 分析",
    icon: "🧠",
    tabs: [
      { id: "ict_analysis", label: "ICT 框架", icon: "🧠" },
    ],
  },
  {
    id: "pa_louie",
    label: "PA 分析",
    icon: "📊",
    tabs: [
      { id: "pa_louie", label: "方方土 PA", icon: "📊" },
    ],
  },
  {
    id: "snr_analysis",
    label: "SNR 分析",
    icon: "📐",
    tabs: [
      { id: "snr_analysis", label: "支撐阻力", icon: "📐" },
    ],
  },
];

function getCategoryForTab(tabId: string): string {
  for (const cat of NAV_CATEGORIES) {
    if (cat.tabs.some(t => t.id === tabId)) return cat.id;
  }
  return "technical";
}

const EMA_PERIODS = [9, 20, 50, 100, 200];

function formatPrice(price: number): string {
  if (price >= 10000) return price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (price >= 100)   return price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  return price.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 6 });
}

// ─────────────────────────────────────────────────────────────────────────────
// 改良 1-4：共識評分輔助函數（含 bgColor）
// ─────────────────────────────────────────────────────────────────────────────
function getConsensusLabel(score: number | null): { label: string; color: string; bgColor: string } {
  if (score === null) return { label: "—", color: "text-[#888]", bgColor: "#888" };
  if (score >= 70) return { label: "強烈看多", color: "text-[#00e676]", bgColor: "#00e676" };
  if (score >= 55) return { label: "看多", color: "text-[#4caf50]", bgColor: "#4caf50" };
  if (score >= 45) return { label: "分歧", color: "text-[#ffd740]", bgColor: "#ffd740" };
  if (score >= 30) return { label: "看空", color: "text-[#ef5350]", bgColor: "#ef5350" };
  return { label: "強烈看空", color: "text-[#f44336]", bgColor: "#f44336" };
}

// ─────────────────────────────────────────────────────────────────────────────
// 改良 1-4：環形儀表盤元件
// ─────────────────────────────────────────────────────────────────────────────
function ConsensusGauge({ score, size = 80 }: { score: number | null; size?: number }) {
  const { label, bgColor } = getConsensusLabel(score);
  const radius = (size - 10) / 2;
  const circumference = Math.PI * radius;
  const pct = score !== null ? Math.max(0, Math.min(100, score)) / 100 : 0;
  const strokeDashoffset = circumference * (1 - pct);
  return (
    <div className="flex flex-col items-center" style={{ width: size }}>
      <svg width={size} height={size / 2 + 10} viewBox={`0 0 ${size} ${size / 2 + 10}`}>
        <path d={`M 5 ${size / 2 + 5} A ${radius} ${radius} 0 0 1 ${size - 5} ${size / 2 + 5}`}
          fill="none" stroke="#1e1e1e" strokeWidth="8" strokeLinecap="round" />
        {score !== null && (
          <path d={`M 5 ${size / 2 + 5} A ${radius} ${radius} 0 0 1 ${size - 5} ${size / 2 + 5}`}
            fill="none" stroke={bgColor} strokeWidth="8" strokeLinecap="round"
            strokeDasharray={circumference} strokeDashoffset={strokeDashoffset}
            style={{ transition: "stroke-dashoffset 0.5s ease" }} />
        )}
        <text x={size / 2} y={size / 2 + 2} textAnchor="middle" fill="#fff" fontSize="14" fontWeight="bold" fontFamily="monospace">
          {score !== null ? score.toFixed(0) : "—"}
        </text>
      </svg>
      <div className="text-[10px] mt-0.5" style={{ color: bgColor }}>{label}</div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 改良 1-3：可折疊區塊（資訊密度分層）
// ─────────────────────────────────────────────────────────────────────────────
function CollapsibleSection({ title, children, defaultOpen = false, storageKey }: {
  title: React.ReactNode; children: React.ReactNode; defaultOpen?: boolean; storageKey?: string;
}) {
  const [open, setOpen] = useState(() => {
    if (storageKey) {
      const saved = localStorage.getItem(`section_${storageKey}`);
      if (saved !== null) return saved === "true";
    }
    return defaultOpen;
  });
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (storageKey) localStorage.setItem(`section_${storageKey}`, String(next));
  };
  return (
    <div>
      <button onClick={toggle} className="w-full flex items-center justify-between px-3 py-2 text-xs text-[#888] hover:text-[#ccc] transition-colors"
        style={{ background: "#0d0d0d", borderBottom: "1px solid #1e1e1e" }}>
        <span className="font-medium">{title}</span>
        {open ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
      </button>
      {open && children}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 改良 4-3：AI 可解釋性面板
// ─────────────────────────────────────────────────────────────────────────────
function AIExplainPanel({ snapshot }: { snapshot: CryptoSnapshot | null }) {
  if (!snapshot) return null;
  const consensus = snapshot.consensus as unknown as {
    bullish_factors?: string[]; bearish_factors?: string[];
  };
  const bullFactors = consensus.bullish_factors ?? [];
  const bearFactors = consensus.bearish_factors ?? [];

  const derivedSubsystems: Array<{ name: string; score: number; direction: string; color: string }> = [];
  const smcTrend = (snapshot.smc as unknown as { trend?: string })?.trend;
  if (smcTrend) derivedSubsystems.push({
    name: "SMC 結構", score: smcTrend === "bullish" ? 75 : smcTrend === "bearish" ? 25 : 50,
    direction: smcTrend === "bullish" ? "看多" : smcTrend === "bearish" ? "看空" : "中性",
    color: smcTrend === "bullish" ? "#4caf50" : smcTrend === "bearish" ? "#ef5350" : "#ffd740",
  });
  const paTrend = (snapshot.pa as unknown as { trend?: string })?.trend;
  if (paTrend) derivedSubsystems.push({
    name: "PA 分析", score: paTrend === "bullish" ? 70 : paTrend === "bearish" ? 30 : 50,
    direction: paTrend === "bullish" ? "看多" : paTrend === "bearish" ? "看空" : "中性",
    color: paTrend === "bullish" ? "#4caf50" : paTrend === "bearish" ? "#ef5350" : "#ffd740",
  });
  const chanTrend = snapshot.chan_mtf?.summary?.overall_trend;
  if (chanTrend) derivedSubsystems.push({
    name: "纏論", score: chanTrend === "bullish" ? 72 : chanTrend === "bearish" ? 28 : 50,
    direction: chanTrend === "bullish" ? "看多" : chanTrend === "bearish" ? "看空" : "中性",
    color: chanTrend === "bullish" ? "#4caf50" : chanTrend === "bearish" ? "#ef5350" : "#ffd740",
  });
  const rsi = snapshot.indicators?.rsi;
  if (rsi !== undefined) {
    const rsiNum = typeof rsi === "number" ? rsi : (rsi as unknown as { value?: number })?.value ?? 50;
    derivedSubsystems.push({
      name: "RSI 指標", score: rsiNum > 70 ? 80 : rsiNum < 30 ? 20 : rsiNum,
      direction: rsiNum > 60 ? "偏多" : rsiNum < 40 ? "偏空" : "中性",
      color: rsiNum > 60 ? "#4caf50" : rsiNum < 40 ? "#ef5350" : "#ffd740",
    });
  }
  const fundingRate = (snapshot.onchain as unknown as { funding_rate?: { rate?: number } })?.funding_rate?.rate;
  if (fundingRate !== undefined) derivedSubsystems.push({
    name: "鏈上數據", score: fundingRate > 0.001 ? 65 : fundingRate < -0.001 ? 35 : 50,
    direction: fundingRate > 0.001 ? "偏多" : fundingRate < -0.001 ? "偏空" : "中性",
    color: fundingRate > 0.001 ? "#4caf50" : fundingRate < -0.001 ? "#ef5350" : "#ffd740",
  });

  const bullCount = derivedSubsystems.filter(s => s.score >= 55).length;
  const bearCount = derivedSubsystems.filter(s => s.score <= 45).length;

  return (
    <div className="space-y-3">
      <div className="rounded-lg overflow-hidden" style={{ border: "1px solid #1e1e1e" }}>
        <div className="px-3 py-2 text-xs font-semibold text-[#ccc] flex items-center justify-between"
          style={{ background: "#0d0d0d", borderBottom: "1px solid #1e1e1e" }}>
          <span>子系統評分</span>
          <span className="text-[10px] font-normal text-[#888]">{bullCount} 看多 / {bearCount} 看空</span>
        </div>
        <div className="p-2 space-y-1.5" style={{ background: "#111" }}>
          {derivedSubsystems.map((sys, i) => (
            <div key={i} className="flex items-center gap-2">
              <div className="text-[11px] text-[#888] w-16 shrink-0">{sys.name}</div>
              <div className="flex-1 h-1.5 rounded-full overflow-hidden" style={{ background: "#1e1e1e" }}>
                <div className="h-full rounded-full transition-all" style={{ width: `${sys.score}%`, background: sys.color }} />
              </div>
              <div className="text-[10px] w-8 text-right shrink-0" style={{ color: sys.color }}>{sys.direction}</div>
            </div>
          ))}
        </div>
      </div>
      {(bullFactors.length > 0 || bearFactors.length > 0) && (
        <div className="grid grid-cols-2 gap-2">
          <div className="rounded p-2" style={{ background: "#0d1a0d", border: "1px solid #1a3a1a" }}>
            <div className="text-[10px] text-[#4caf50] font-semibold mb-1.5 flex items-center gap-1">
              <TrendingUp className="w-3 h-3" /> 看多因素
            </div>
            {bullFactors.slice(0, 4).map((f, i) => (
              <div key={i} className="text-[10px] text-[#aaa] mb-0.5">· {f}</div>
            ))}
          </div>
          <div className="rounded p-2" style={{ background: "#1a0d0d", border: "1px solid #3a1a1a" }}>
            <div className="text-[10px] text-[#ef5350] font-semibold mb-1.5 flex items-center gap-1">
              <TrendingDown className="w-3 h-3" /> 看空因素
            </div>
            {bearFactors.slice(0, 4).map((f, i) => (
              <div key={i} className="text-[10px] text-[#aaa] mb-0.5">· {f}</div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 改良 2-3：交易日誌
// ─────────────────────────────────────────────────────────────────────────────
function TradeJournalPanel({ symbol, snapshot }: { symbol: string; snapshot: CryptoSnapshot | null }) {
  type Trade = {
    id: string; symbol: string; direction: "long" | "short";
    entryPrice: number; exitPrice?: number; stopLoss?: number; takeProfit?: number;
    status: "open" | "closed"; aiScore?: number; createdAt: Date; note?: string;
  };
  const [trades, setTrades] = useState<Trade[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("trade_journal") ?? "[]").map((t: unknown) => ({
        ...(t as object), createdAt: new Date((t as { createdAt: string }).createdAt),
      }));
    } catch { return []; }
  });
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    direction: "long" as "long" | "short",
    entryPrice: "", stopLoss: "", takeProfit: "", note: "",
  });

  useEffect(() => {
    if (snapshot?.strategy) {
      setForm(prev => ({
        ...prev,
        entryPrice: String(snapshot.strategy.entry ?? prev.entryPrice),
        stopLoss: String(snapshot.strategy.sl ?? prev.stopLoss),
        takeProfit: String(snapshot.strategy.tp1 ?? prev.takeProfit),
        direction: snapshot.strategy.direction === "long" ? "long" : "short",
      }));
    }
  }, [snapshot]);

  const saveTrade = () => {
    // ★ 修復：加入輸入驗證，防止無效資料寫入
    const entryPrice = parseFloat(form.entryPrice);
    const stopLoss   = form.stopLoss   ? parseFloat(form.stopLoss)   : undefined;
    const takeProfit = form.takeProfit ? parseFloat(form.takeProfit) : undefined;

    if (!form.entryPrice || isNaN(entryPrice) || entryPrice <= 0) {
      toast.error("請輸入有效的進場價格（必須大於 0）");
      return;
    }
    if (entryPrice > 10_000_000) {
      toast.error("進場價格超出合理範圍");
      return;
    }
    if (stopLoss !== undefined && (isNaN(stopLoss) || stopLoss <= 0)) {
      toast.error("止損價格必須大於 0");
      return;
    }
    if (takeProfit !== undefined && (isNaN(takeProfit) || takeProfit <= 0)) {
      toast.error("止盈價格必須大於 0");
      return;
    }
    // 方向邏輯驗證
    if (stopLoss !== undefined) {
      if (form.direction === "long"  && stopLoss >= entryPrice) { toast.error("做多時止損必須低於進場價"); return; }
      if (form.direction === "short" && stopLoss <= entryPrice) { toast.error("做空時止損必須高於進場價"); return; }
    }
    if (takeProfit !== undefined) {
      if (form.direction === "long"  && takeProfit <= entryPrice) { toast.error("做多時止盈必須高於進場價"); return; }
      if (form.direction === "short" && takeProfit >= entryPrice) { toast.error("做空時止盈必須低於進場價"); return; }
    }
    // note 長度限制
    const note = form.note.slice(0, 500);

    const newTrade: Trade = {
      id: Date.now().toString(), symbol, direction: form.direction,
      entryPrice, stopLoss, takeProfit,
      status: "open",
      aiScore: (snapshot?.consensus as unknown as { score?: number })?.score ?? undefined,
      createdAt: new Date(), note,
    };
    const updated = [newTrade, ...trades].slice(0, 500); // 最多保留 500 筆
    setTrades(updated);
    try {
      localStorage.setItem("trade_journal", JSON.stringify(updated));
    } catch (e) {
      // localStorage 可能已滿
      toast.error("儲存失敗：本地儲存空間不足，請清理舊記錄");
      return;
    }
    setShowForm(false);
    toast.success("交易記錄已新增！");
  };

  const closedTrades = trades.filter(t => t.status === "closed" && t.exitPrice);
  const winTrades = closedTrades.filter(t => {
    const pnl = t.direction === "long" ? (t.exitPrice! - t.entryPrice) : (t.entryPrice - t.exitPrice!);
    return pnl > 0;
  });
  const winRate = closedTrades.length > 0 ? (winTrades.length / closedTrades.length * 100).toFixed(1) : "—";
  const totalPnl = closedTrades.reduce((sum, t) => {
    const pnl = t.direction === "long"
      ? (t.exitPrice! - t.entryPrice) / t.entryPrice * 100
      : (t.entryPrice - t.exitPrice!) / t.entryPrice * 100;
    return sum + pnl;
  }, 0);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-2">
        {[
          { label: "勝率", value: winRate === "—" ? "—" : `${winRate}%`, color: "#4caf50" },
          { label: "已結算", value: String(closedTrades.length), color: "#ccc" },
          { label: "總盈虧", value: closedTrades.length > 0 ? `${totalPnl >= 0 ? "+" : ""}${totalPnl.toFixed(2)}%` : "—", color: totalPnl >= 0 ? "#4caf50" : "#ef5350" },
        ].map((stat, i) => (
          <div key={i} className="rounded p-2 text-center" style={{ background: "#161616", border: "1px solid #2a2a2a" }}>
            <div className="text-[10px] text-[#555] mb-0.5">{stat.label}</div>
            <div className="text-sm font-bold font-mono" style={{ color: stat.color }}>{stat.value}</div>
          </div>
        ))}
      </div>
      <button onClick={() => setShowForm(!showForm)} className="w-full py-2 rounded text-xs font-medium transition-colors"
        style={{ background: "#1a3a1a", border: "1px solid #2a5a2a", color: "#4caf50" }}>
        + 新增交易記錄
      </button>
      {showForm && (
        <div className="rounded-lg p-3 space-y-2" style={{ background: "#111", border: "1px solid #2a2a2a" }}>
          <div className="grid grid-cols-2 gap-2">
            {(["long", "short"] as const).map(dir => (
              <button key={dir} onClick={() => setForm(f => ({ ...f, direction: dir }))}
                className="py-1.5 rounded text-xs font-medium transition-colors"
                style={{
                  background: form.direction === dir ? (dir === "long" ? "#1a3a1a" : "#3a1a1a") : "#161616",
                  border: `1px solid ${form.direction === dir ? (dir === "long" ? "#4caf50" : "#ef5350") : "#2a2a2a"}`,
                  color: form.direction === dir ? (dir === "long" ? "#4caf50" : "#ef5350") : "#888",
                }}>
                {dir === "long" ? "做多 Long" : "做空 Short"}
              </button>
            ))}
          </div>
          {[{ key: "entryPrice", label: "進場價" }, { key: "stopLoss", label: "止損價" }, { key: "takeProfit", label: "止盈價" }].map(({ key, label }) => (
            <div key={key} className="flex items-center gap-2">
              <label className="text-[10px] text-[#888] w-12 shrink-0">{label}</label>
              <input value={form[key as keyof typeof form]} onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))}
                className="flex-1 text-xs px-2 py-1 rounded border bg-[#0d0d0d] text-[#ccc] focus:outline-none"
                style={{ borderColor: "#2a2a2a" }} placeholder="0.00" />
            </div>
          ))}
          <div className="flex gap-2">
            <button onClick={saveTrade} className="flex-1 py-1.5 rounded text-xs font-medium" style={{ background: "#4caf50", color: "#000" }}>確認新增</button>
            <button onClick={() => setShowForm(false)} className="flex-1 py-1.5 rounded text-xs" style={{ background: "#1e1e1e", color: "#888", border: "1px solid #2a2a2a" }}>取消</button>
          </div>
        </div>
      )}
      <div className="space-y-2">
        {trades.length === 0 && <div className="text-center text-[#555] text-xs py-6">尚無交易記錄</div>}
        {trades.slice(0, 8).map(trade => {
          const pnl = trade.exitPrice
            ? (trade.direction === "long" ? (trade.exitPrice - trade.entryPrice) / trade.entryPrice * 100 : (trade.entryPrice - trade.exitPrice) / trade.entryPrice * 100)
            : null;
          return (
            <div key={trade.id} className="rounded p-2.5" style={{ background: "#161616", border: "1px solid #2a2a2a" }}>
              <div className="flex items-center justify-between mb-1">
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-bold" style={{ color: trade.direction === "long" ? "#4caf50" : "#ef5350" }}>
                    {trade.direction === "long" ? "▲ 做多" : "▼ 做空"}
                  </span>
                  {trade.aiScore !== undefined && (
                    <span className="text-[9px] px-1 rounded" style={{ background: "#1e1e1e", color: "#ffd740" }}>AI {trade.aiScore.toFixed(0)}</span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {pnl !== null && <span className="text-xs font-mono font-bold" style={{ color: pnl >= 0 ? "#4caf50" : "#ef5350" }}>{pnl >= 0 ? "+" : ""}{pnl.toFixed(2)}%</span>}
                  <span className="text-[9px] px-1.5 py-0.5 rounded" style={{ background: trade.status === "open" ? "#1a3a1a" : "#1e1e1e", color: trade.status === "open" ? "#4caf50" : "#888" }}>
                    {trade.status === "open" ? "持倉中" : "已結算"}
                  </span>
                </div>
              </div>
              <div className="flex gap-3 text-[10px] text-[#888]">
                <span>進場 <span className="text-[#ccc] font-mono">{formatPrice(trade.entryPrice)}</span></span>
                {trade.stopLoss && <span>止損 <span className="text-[#ef5350] font-mono">{formatPrice(trade.stopLoss)}</span></span>}
                {trade.takeProfit && <span>止盈 <span className="text-[#4caf50] font-mono">{formatPrice(trade.takeProfit)}</span></span>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 改良 2-5：智能警報
// ─────────────────────────────────────────────────────────────────────────────
function SmartAlertsPanel({ symbol, snapshot, currentPrice }: {
  symbol: string; snapshot: CryptoSnapshot | null; currentPrice: number | null;
}) {
  type Alert = {
    id: string; symbol: string; type: "price" | "consensus" | "rsi";
    condition: "above" | "below"; value: number; label: string; triggered: boolean; createdAt: Date;
  };
  const [alerts, setAlerts] = useState<Alert[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("smart_alerts") ?? "[]").map((a: unknown) => ({
        ...(a as object), createdAt: new Date((a as { createdAt: string }).createdAt),
      }));
    } catch { return []; }
  });
  const [form, setForm] = useState({ type: "price", condition: "above", value: "", label: "" });

  useEffect(() => {
    if (!currentPrice) return;
    const consensusScore = (snapshot?.consensus as unknown as { score?: number })?.score;
    const rsiVal = typeof snapshot?.indicators?.rsi === "number" ? snapshot.indicators.rsi : undefined;
    const updated = alerts.map(alert => {
      if (alert.triggered) return alert;
      let currentVal: number | undefined;
      if (alert.type === "price") currentVal = currentPrice;
      else if (alert.type === "consensus") currentVal = consensusScore;
      else if (alert.type === "rsi") currentVal = rsiVal;
      if (currentVal === undefined) return alert;
      const triggered = (alert.condition === "above" && currentVal >= alert.value) || (alert.condition === "below" && currentVal <= alert.value);
      if (triggered) {
        toast.success(`🔔 警報觸發：${alert.label || `${alert.type} ${alert.condition} ${alert.value}`}`);
        if ("Notification" in window && Notification.permission === "granted") {
          new Notification(`Crypto Alert: ${symbol}`, { body: alert.label || `${alert.type} ${alert.condition} ${alert.value}` });
        }
      }
      return triggered ? { ...alert, triggered } : alert;
    });
    if (JSON.stringify(updated) !== JSON.stringify(alerts)) {
      setAlerts(updated);
      localStorage.setItem("smart_alerts", JSON.stringify(updated));
    }
  }, [currentPrice, snapshot, alerts, symbol]);

  const addAlert = () => {
    if (!form.value) return;
    const newAlert: Alert = {
      id: Date.now().toString(), symbol, type: form.type as "price" | "consensus" | "rsi",
      condition: form.condition as "above" | "below", value: parseFloat(form.value),
      label: form.label, triggered: false, createdAt: new Date(),
    };
    const updated = [newAlert, ...alerts];
    setAlerts(updated);
    localStorage.setItem("smart_alerts", JSON.stringify(updated));
    setForm({ type: "price", condition: "above", value: "", label: "" });
    if ("Notification" in window && Notification.permission === "default") Notification.requestPermission();
    toast.success("警報已設定！");
  };

  const removeAlert = (id: string) => {
    const updated = alerts.filter(a => a.id !== id);
    setAlerts(updated);
    localStorage.setItem("smart_alerts", JSON.stringify(updated));
  };

  return (
    <div className="space-y-3">
      <div className="rounded-lg p-3 space-y-2" style={{ background: "#111", border: "1px solid #2a2a2a" }}>
        <div className="text-xs font-semibold text-[#ccc]">新增智能警報</div>
        <div className="grid grid-cols-2 gap-2">
          <select value={form.type} onChange={e => setForm(f => ({ ...f, type: e.target.value }))}
            className="text-xs px-2 py-1.5 rounded border bg-[#0d0d0d] text-[#ccc] focus:outline-none" style={{ borderColor: "#2a2a2a" }}>
            <option value="price">價格</option>
            <option value="consensus">共識評分</option>
            <option value="rsi">RSI</option>
          </select>
          <select value={form.condition} onChange={e => setForm(f => ({ ...f, condition: e.target.value }))}
            className="text-xs px-2 py-1.5 rounded border bg-[#0d0d0d] text-[#ccc] focus:outline-none" style={{ borderColor: "#2a2a2a" }}>
            <option value="above">高於</option>
            <option value="below">低於</option>
          </select>
        </div>
        <input value={form.value} onChange={e => setForm(f => ({ ...f, value: e.target.value }))}
          placeholder="數值" className="w-full text-xs px-2 py-1.5 rounded border bg-[#0d0d0d] text-[#ccc] focus:outline-none" style={{ borderColor: "#2a2a2a" }} />
        <input value={form.label} onChange={e => setForm(f => ({ ...f, label: e.target.value }))}
          placeholder="警報說明（可選）" className="w-full text-xs px-2 py-1.5 rounded border bg-[#0d0d0d] text-[#ccc] focus:outline-none" style={{ borderColor: "#2a2a2a" }} />
        <button onClick={addAlert} disabled={!form.value} className="w-full py-1.5 rounded text-xs font-medium disabled:opacity-40" style={{ background: "#ffd740", color: "#000" }}>
          設定警報
        </button>
      </div>
      <div className="space-y-2">
        {alerts.filter(a => a.symbol === symbol).length === 0 && <div className="text-center text-[#555] text-xs py-4">尚無警報</div>}
        {alerts.filter(a => a.symbol === symbol).map(alert => (
          <div key={alert.id} className="flex items-center justify-between rounded p-2.5"
            style={{ background: alert.triggered ? "#1a2a1a" : "#161616", border: `1px solid ${alert.triggered ? "#2a5a2a" : "#2a2a2a"}` }}>
            <div>
              <div className="text-xs text-[#ccc]">{alert.label || `${alert.type} ${alert.condition === "above" ? "高於" : "低於"} ${alert.value}`}</div>
              <div className="text-[10px] text-[#555]">{alert.type} · {alert.condition === "above" ? ">" : "<"} {alert.value}</div>
            </div>
            <div className="flex items-center gap-2">
              {alert.triggered && <span className="text-[10px] text-[#4caf50]">已觸發</span>}
              <button onClick={() => removeAlert(alert.id)} className="text-[#555] hover:text-[#ef5350] transition-colors">
                <XCircle className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Dashboard
// ─────────────────────────────────────────────────────────────────────────────
export default function Dashboard() {
  const { user } = useAuth();
  const [symbol, setSymbol]           = useState("BTCUSDT");
  const [symbolInput, setSymbolInput] = useState("");
  const [showSymbolSearch, setShowSymbolSearch] = useState(false);
  const [activeCategory, setActiveCategory] = useState("technical");
  const [activeTab, setActiveTab]     = useState("indicators");
  const [newsSubTab, setNewsSubTab]   = useState<"news" | "tweets">("news");
  const [activeEmas, setActiveEmas]   = useState<number[]>([20, 50]);
  const [showWidgetMgr, setShowWidgetMgr] = useState(false);
  const [widgetIds, setWidgetIds]     = useState<string[]>(DEFAULT_WIDGET_IDS);
  const [snapshot, setSnapshot]       = useState<CryptoSnapshot | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [watchlist, setWatchlist]     = useState<string[]>([]);
  const [showExplain, setShowExplain] = useState(false);
  const [nextRefreshSecs, setNextRefreshSecs] = useState<number | null>(null);
  const isMobile = useIsMobile();
  const [mobileKlineTf, setMobileKlineTf] = useState<Timeframe>("1h");
  const lastAnalyzedPriceRef = useRef<number | null>(null);
  const autoRefreshTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const countdownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Phase 7：使用新的後端 WebSocket（/ws），自動回退到 Binance 直連
  const {
    livePrice,
    change24h,
    isLive,
    status: wsStatus,
    latency: wsLatency,
    provider: wsProvider,
    lastUpdateTs: wsLastUpdateTs,
    message: wsMessage,
  } = useLiveTicker(symbol, true);
  // 保留舊 hook 作為備用（若新 hook 無資料時使用）
  const { livePrice: fallbackPrice } = useKlineWebSocket({
    symbol, timeframe: "1h", enabled: !isLive, mode: "ticker",
  });
  const effectiveLivePrice = livePrice ?? fallbackPrice;

  const widgetPrefsQuery = trpc.widgets.getPrefs.useQuery(
    { openId: user?.openId ?? undefined }, { enabled: !!user?.openId }
  );
  const saveWidgetPrefsMutation = trpc.widgets.savePrefs.useMutation();
  useEffect(() => {
    if (widgetPrefsQuery.data) setWidgetIds(widgetPrefsQuery.data);
  }, [widgetPrefsQuery.data]);

  const utils = trpc.useUtils();

  // 改良 1-5：智能刷新（ATR 驅動）
  const setupAutoRefresh = useCallback((atr: number | null) => {
    if (autoRefreshTimerRef.current) clearInterval(autoRefreshTimerRef.current);
    if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
    const REFRESH_INTERVAL = 300;
    setNextRefreshSecs(REFRESH_INTERVAL);
    countdownTimerRef.current = setInterval(() => {
      setNextRefreshSecs(prev => {
        if (prev === null || prev <= 1) return REFRESH_INTERVAL;
        if (atr && effectiveLivePrice && lastAnalyzedPriceRef.current) {
          const deviation = Math.abs(effectiveLivePrice - lastAnalyzedPriceRef.current);
          if (deviation > atr * 0.5) return 1;
        }
        return prev - 1;
      });
    }, 1000);
    autoRefreshTimerRef.current = setInterval(() => { handleAnalyze(); }, REFRESH_INTERVAL * 1000);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveLivePrice]);

  useEffect(() => {
    return () => {
      if (autoRefreshTimerRef.current) clearInterval(autoRefreshTimerRef.current);
      if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
    };
  }, []);

  const handleAnalyze = useCallback(async () => {
    setIsAnalyzing(true);
    toast.info(`正在分析 ${symbol}，請稍候...`);
    try {
      const result = await utils.crypto.getSnapshot.fetch({ symbol }, { staleTime: 0 });
      if (result) {
        setSnapshot(result as CryptoSnapshot);
        setLastUpdated(new Date());
        lastAnalyzedPriceRef.current = (result as CryptoSnapshot).live_price;
        const atr = (result as CryptoSnapshot).indicators?.atr ?? null;
        setupAutoRefresh(atr);
        toast.success("分析完成！");
      } else {
        toast.error("分析返回空結果，請重試");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(`分析失敗：${msg}`);
    } finally {
      setIsAnalyzing(false);
    }
  }, [symbol, utils, setupAutoRefresh]);

  useEffect(() => {
    if (snapshot) handleAnalyze();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol]);

  const handleWidgetSave = (ids: string[]) => {
    setWidgetIds(ids);
    if (user?.openId) saveWidgetPrefsMutation.mutate({ openId: user.openId, widgetIds: ids });
  };

  const toggleWatchlist = () => {
    setWatchlist(prev => prev.includes(symbol) ? prev.filter(s => s !== symbol) : [...prev, symbol]);
  };

  const toggleEma = (period: number) => {
    setActiveEmas(prev => prev.includes(period) ? prev.filter(p => p !== period) : [...prev, period]);
  };

  const handleTabChange = (tabId: string) => {
    setActiveTab(tabId);
    setActiveCategory(getCategoryForTab(tabId));
  };

  const handleCategoryChange = (catId: string) => {
    setActiveCategory(catId);
    const cat = NAV_CATEGORIES.find(c => c.id === catId);
    if (cat && cat.tabs.length > 0) setActiveTab(cat.tabs[0].id);
  };

  // Derived
  const displayPrice = effectiveLivePrice ?? snapshot?.live_price ?? null;
  const symbolInfo = SUPPORTED_SYMBOLS.find(s => s.value === symbol);
  const symbolBase = symbol.replace("USDT", "");
  const consensusScore = (snapshot?.consensus as unknown as { score?: number })?.score ?? null;
  const { label: consensusLabel, color: consensusColor, bgColor: consensusBgColor } = getConsensusLabel(consensusScore);
  const direction = snapshot?.strategy?.direction ?? null;
  const bullPct = consensusScore !== null ? Math.max(5, Math.min(90, consensusScore)) : null;
  const bearPct = bullPct !== null ? Math.max(5, Math.min(85, 100 - bullPct - 10)) : null;
  const sidePct = (bullPct !== null && bearPct !== null) ? Math.max(5, 100 - bullPct - bearPct) : null;

  const chanData = useMemo(() => {
    const pa = snapshot?.pa;
    if (!pa) return undefined;
    const tfData = pa.timeframes["4h"];
    if (!tfData) return undefined;
    return (tfData as { chan?: unknown }).chan as import("@shared/cryptoTypes").ChanData | undefined;
  }, [snapshot]);
  const chanMtfData = useMemo(() => {
    return snapshot?.chan_mtf as import("@shared/cryptoTypes").ChanMtfData | undefined;
  }, [snapshot]);

  const isWatchlisted = watchlist.includes(symbol);
  const filteredSymbols = symbolInput
    ? SUPPORTED_SYMBOLS.filter(s => s.value.toLowerCase().includes(symbolInput.toLowerCase()) || s.label.toLowerCase().includes(symbolInput.toLowerCase()))
    : SUPPORTED_SYMBOLS;
  const currentCategoryTabs = NAV_CATEGORIES.find(c => c.id === activeCategory)?.tabs ?? [];
  const klineTimeframes: Timeframe[] = ["4h", "1h", "15m", "5m"];
  const visibleKlineTimeframes = isMobile ? [mobileKlineTf] : klineTimeframes;
  const getCompactTabLabel = (tabId: string, label: string) => {
    if (!isMobile) return label;
    const compactLabels: Record<string, string> = {
      indicators: "技術",
      smc: "SMC",
      smc_ultimate: "終極",
      smc_confirm: "確認",
      pa: "PA",
      pa_level: "水位",
      divergence: "背離",
      chan: "纏論",
      chan_enhanced: "強化",
      strategy: "策略",
      forecast: "預測",
      onchain: "鏈上",
      consensus: "共識",
      news: "新聞",
      tweets: "推文",
      alerts: "警報",
      heatmap: "熱力",
      screener: "掃描",
      vpvr: "成交",
      history: "歷史",
      highwinrate: "高勝率",
      panda: "Panda",
      settings: "設定",
    };
    return compactLabels[tabId] ?? label;
  };

  const marketDataAgeSecs = wsLastUpdateTs ? Math.floor((Date.now() - wsLastUpdateTs) / 1000) : null;
  const marketFreshnessLabel = marketDataAgeSecs === null
    ? "尚無即時資料"
    : marketDataAgeSecs < 20
      ? "即時正常"
      : marketDataAgeSecs < 45
        ? `${marketDataAgeSecs}s 前更新`
        : "即時延遲";
  const marketStatusConfig = wsStatus === "connected" && isLive
    ? { label: "即時正常", color: "#4caf50", bg: "rgba(76,175,80,0.14)", border: "#245b2a" }
    : wsStatus === "fallback"
      ? { label: "資料降級", color: "#ffd740", bg: "rgba(255,215,64,0.12)", border: "#6b5a1b" }
      : wsStatus === "connecting"
        ? { label: "連線中", color: "#3b82f6", bg: "rgba(59,130,246,0.12)", border: "#1d3d6b" }
        : { label: "已中斷", color: "#ef5350", bg: "rgba(239,83,80,0.12)", border: "#6b1d1d" };
  const providerLabel = wsProvider === "kraken_polling" ? "Kraken 輪詢" : "未提供";
  const mobileStatusCards = [
    {
      key: "stream",
      label: "即時狀態",
      value: marketStatusConfig.label,
      tone: marketStatusConfig.color,
      detail: wsMessage ?? providerLabel,
    },
    {
      key: "freshness",
      label: "資料新鮮度",
      value: marketFreshnessLabel,
      tone: marketDataAgeSecs !== null && marketDataAgeSecs >= 45 ? "#ffd740" : "#ccc",
      detail: lastUpdated ? `分析 ${lastUpdated.toLocaleTimeString("zh-TW")}` : "尚未分析",
    },
    {
      key: "refresh",
      label: "下次刷新",
      value: nextRefreshSecs !== null && snapshot ? `${nextRefreshSecs}s` : "待分析",
      tone: "#3b82f6",
      detail: isAnalyzing ? "分析進行中" : "ATR 智能刷新",
    },
  ];

  // ─────────────────────────────────────────────────────────────────────────
  // Render
  // ─────────────────────────────────────────────────────────────────────────
  return (
    <div className="min-h-screen flex flex-col" style={{ background: "#0a0a0a", color: "#e0e0e0" }}>

      {/* ══ TOP NAV ══ */}
      <header className="sticky top-0 z-40 border-b" style={{ background: "#111", borderColor: "#1e1e1e" }}>
        <div className="flex flex-wrap items-center gap-2 px-3 py-2 sm:gap-3 sm:px-4">
          {/* Logo */}
          <div className="flex items-center gap-2 shrink-0 mr-1">
            <Zap className="w-4 h-4 text-[#ffd740]" />
            <span className="text-sm font-bold tracking-wide text-[#ffd740] hidden sm:block">CRYPTO ANALYST</span>
          </div>

          {/* 改良 2-2：動態幣種搜索 */}
          <div className="relative order-1 w-full sm:order-none sm:w-auto">
            <button onClick={() => setShowSymbolSearch(!showSymbolSearch)}
              className="flex w-full items-center justify-between gap-2 rounded border border-[#2a2a2a] bg-[#1a1a1a] px-3 py-2 text-sm font-semibold text-white transition-colors hover:border-[#ffd740] sm:w-auto sm:justify-start sm:py-1">
              <span>{symbolInfo?.icon ?? "₿"}</span>
              <span>{symbol}</span>
              <ChevronDown className="w-3 h-3 text-[#888]" />
            </button>
            {showSymbolSearch && (
              <div className="absolute top-full left-0 mt-1 z-50 w-full overflow-hidden rounded-lg shadow-xl sm:w-auto" style={{ background: "#161616", border: "1px solid #2a2a2a", minWidth: 200 }}>
                <div className="p-2 border-b" style={{ borderColor: "#2a2a2a" }}>
                  <div className="flex items-center gap-2 rounded px-2 py-1" style={{ background: "#0d0d0d", border: "1px solid #2a2a2a" }}>
                    <Search className="w-3 h-3 text-[#555]" />
                    <input value={symbolInput} onChange={e => setSymbolInput(e.target.value)}
                      placeholder="搜索幣種..." className="flex-1 text-xs bg-transparent text-[#ccc] focus:outline-none" autoFocus />
                  </div>
                </div>
                <div className="max-h-48 overflow-y-auto">
                  {filteredSymbols.map(s => (
                    <button key={s.value} onClick={() => { setSymbol(s.value); setSnapshot(null); setShowSymbolSearch(false); setSymbolInput(""); }}
                      className="w-full flex items-center gap-2 px-3 py-2 text-xs hover:bg-[#1e1e1e] transition-colors"
                      style={{ color: s.value === symbol ? "#ffd740" : "#ccc" }}>
                      <span className="w-4">{s.icon}</span>
                      <span className="font-medium">{s.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Live Price */}
          {displayPrice && (
            <div className="flex items-center gap-2 rounded border border-[#1e1e1e] bg-[#0d0d0d] px-2 py-1 sm:border-0 sm:bg-transparent sm:px-0 sm:py-0">
              <span className="text-sm font-mono font-bold text-white">${formatPrice(displayPrice)}</span>
              {isLive && <span className="w-1.5 h-1.5 rounded-full bg-[#4caf50] animate-pulse" />}
              {change24h !== null && (
                <span className={`text-xs font-mono ${change24h >= 0 ? "text-[#4caf50]" : "text-[#ef5350]"}`}>
                  {change24h >= 0 ? "+" : ""}{change24h.toFixed(2)}%
                </span>
              )}
            </div>
          )}

          <div className="flex-1" />

          {/* 改良 1-5：刷新倒數 */}
          {nextRefreshSecs !== null && snapshot && !isMobile && (
            <div className="flex items-center gap-1 text-[10px] text-[#555]">
              <Clock className="w-3 h-3" />
              <span>{nextRefreshSecs}s</span>
            </div>
          )}

          {/* WS indicator */}
          {isLive ? <Wifi className="w-3.5 h-3.5 text-[#4caf50]" /> : <WifiOff className="w-3.5 h-3.5 text-[#555]" />}

          {/* Watchlist */}
          <button onClick={toggleWatchlist}
            className={`p-1.5 rounded transition-colors ${isWatchlisted ? "text-[#ffd740]" : "text-[#555] hover:text-[#888]"}`}>
            <Star className="w-4 h-4" fill={isWatchlisted ? "#ffd740" : "none"} />
          </button>

          {/* Analyze Button */}
          <button onClick={handleAnalyze} disabled={isAnalyzing}
            className="order-last flex w-full items-center justify-center gap-1.5 rounded px-3 py-2 text-xs font-semibold transition-all disabled:opacity-60 sm:order-none sm:w-auto sm:py-1.5"
            style={{ background: isAnalyzing ? "#1a1a1a" : "#ffd740", color: isAnalyzing ? "#888" : "#000", border: isAnalyzing ? "1px solid #2a2a2a" : "none" }}>
            <RefreshCw className={`w-3.5 h-3.5 ${isAnalyzing ? "animate-spin" : ""}`} />
            {isAnalyzing ? "分析中..." : `分析 ${symbolBase}`}
          </button>
        </div>

        {/* 改良 1-1：兩層導航 - 第一層（主分類）*/}
        <div className="flex items-center overflow-x-auto border-t" style={{ borderColor: "#1e1e1e", background: "#0d0d0d" }}>
          {NAV_CATEGORIES.map(cat => (
            <button key={cat.id} onClick={() => handleCategoryChange(cat.id)}
              className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium transition-colors border-b-2"
              style={{
                color: activeCategory === cat.id ? "#ffd740" : "#666",
                borderBottomColor: activeCategory === cat.id ? "#ffd740" : "transparent",
                background: activeCategory === cat.id ? "#111" : "transparent",
              }}>
              <span>{cat.icon}</span>
              <span className="hidden sm:block">{cat.label}</span>
            </button>
          ))}
        </div>
      </header>

      {/* ══ 改良 1-4：概覽橫幅重設計 ══ */}
      <div className="px-3 py-3 border-b sm:px-4" style={{ background: "#0f0f0f", borderColor: "#1e1e1e" }}>
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:gap-4">
          {/* 環形儀表盤 */}
          <div className="flex items-center gap-3 shrink-0">
            <ConsensusGauge score={consensusScore} size={90} />
            <div>
              <div className="text-[10px] text-[#555] mb-0.5">{symbolBase} 即時概覽</div>
              {displayPrice ? (
                <div className="text-xl font-bold font-mono text-white">${formatPrice(displayPrice)}</div>
              ) : (
                <div className="text-lg font-mono text-[#555]">—</div>
              )}
              {lastUpdated && (
                <div className="text-[10px] text-[#555] mt-0.5">
                  {Math.floor((Date.now() - lastUpdated.getTime()) / 60000)} 分鐘前更新
                </div>
              )}
            </div>
          </div>

          {/* 信心度 + 方向機率 */}
          <div className="w-full flex-1 min-w-0">
            {snapshot && (
              <div className="mb-2">
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-[10px] text-[#888]">系統信心度</span>
                  <span className={`text-xs font-bold ${consensusColor}`}>{consensusLabel}</span>
                  {consensusScore !== null && (
                    <button onClick={() => setShowExplain(!showExplain)}
                      className="text-[10px] text-[#555] hover:text-[#888] flex items-center gap-0.5">
                      <Info className="w-3 h-3" />
                      {showExplain ? "收起" : "詳情"}
                    </button>
                  )}
                </div>
                {bullPct !== null && bearPct !== null && sidePct !== null && (
                  <div>
                    <div className="flex rounded overflow-hidden h-2 mb-1">
                      <div style={{ width: `${bullPct}%`, background: "#4caf50" }} />
                      <div style={{ width: `${sidePct}%`, background: "#ffd740" }} />
                      <div style={{ width: `${bearPct}%`, background: "#ef5350" }} />
                    </div>
                    <div className="flex justify-between text-[10px]">
                      <span className="text-[#4caf50]">看多 {bullPct.toFixed(0)}%</span>
                      <span className="text-[#ffd740]">震盪 {sidePct.toFixed(0)}%</span>
                      <span className="text-[#ef5350]">看空 {bearPct.toFixed(0)}%</span>
                    </div>
                  </div>
                )}
              </div>
            )}
            {!snapshot && <div className="text-xs text-[#555]">請點擊「分析」按鈕以取得市場概覽。</div>}
          </div>

          {/* 三欄資訊卡 */}
          {snapshot && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 lg:w-[340px] lg:shrink-0">
              <div className="rounded p-2" style={{ background: "#161616", border: "1px solid #2a2a2a" }}>
                <div className="text-[10px] font-semibold mb-1" style={{ color: direction === "long" ? "#4caf50" : direction === "short" ? "#ef5350" : "#ffd740" }}>
                  進場信號
                </div>
                <div className="text-[10px] text-[#aaa]">
                  {direction === "long" ? "看多確認，尋找回調做多機會" : direction === "short" ? "看空確認，尋找反彈做空機會" : "方向分歧，等待突破確認"}
                </div>
              </div>
              <div className="rounded p-2" style={{ background: "#161616", border: "1px solid #2a2a2a" }}>
                <div className="text-[10px] text-[#3b82f6] font-semibold mb-1">關鍵價位</div>
                <div className="text-[10px] text-[#aaa] space-y-0.5">
                  {snapshot.strategy?.entry && <div>進場 <span className="font-mono text-[#ccc]">{formatPrice(snapshot.strategy.entry)}</span></div>}
                  {snapshot.strategy?.sl && <div>止損 <span className="font-mono text-[#ef5350]">{formatPrice(snapshot.strategy.sl)}</span></div>}
                  {snapshot.strategy?.tp1 && <div>止盈 <span className="font-mono text-[#4caf50]">{formatPrice(snapshot.strategy.tp1)}</span></div>}
                </div>
              </div>
              <div className="rounded p-2" style={{ background: "#161616", border: "1px solid #2a2a2a" }}>
                <div className="text-[10px] text-[#ef5350] font-semibold mb-1">風險警示</div>
                <div className="text-[10px] text-[#aaa]">
                  {snapshot.strategy?.rr_ratio ? `RR 比 ${snapshot.strategy.rr_ratio.toFixed(2)}` : ""}
                  {snapshot.indicators?.atr ? ` · ATR ${snapshot.indicators.atr.toFixed(2)}` : ""}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* AI 可解釋性展開（改良 4-3）*/}
        {showExplain && snapshot && (
          <div className="mt-3 pt-3 border-t" style={{ borderColor: "#1e1e1e" }}>
            <AIExplainPanel snapshot={snapshot} />
          </div>
        )}

        {/* AI 分析摘要 */}
        {(snapshot?.consensus as unknown as { summary?: string })?.summary && (
          <div className="mt-2 text-xs text-[#aaa] leading-relaxed border-t pt-2" style={{ borderColor: "#1e1e1e" }}>
            {(snapshot?.consensus as unknown as { summary: string })?.summary}
          </div>
        )}

        {isMobile && (
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
            {mobileStatusCards.map(card => (
              <div
                key={card.key}
                className="rounded-xl px-3 py-2.5"
                style={{ background: "#121212", border: `1px solid ${card.key === "stream" ? marketStatusConfig.border : "#252525"}` }}
              >
                <div className="text-[10px] text-[#666] mb-1">{card.label}</div>
                <div className="text-sm font-semibold" style={{ color: card.tone }}>{card.value}</div>
                <div className="mt-1 text-[10px] leading-relaxed text-[#7a7a7a]">{card.detail}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ══ INDICATOR CARDS ══ */}
      <div className="grid grid-cols-2 border-b sm:flex sm:items-stretch sm:gap-0 sm:overflow-x-auto" style={{ background: "#0f0f0f", borderColor: "#1e1e1e" }}>
        <div className="min-w-0 px-3 py-2.5 border-r border-b sm:flex-1 sm:min-w-[120px] sm:px-4 sm:border-b-0" style={{ borderColor: "#1e1e1e" }}>

          <div className="flex items-center gap-1.5 text-[10px] text-[#888] mb-1"><TrendingUp className="w-3 h-3" />當前價格</div>
          <div className="text-sm font-mono font-bold text-white">{displayPrice ? `$${formatPrice(displayPrice)}` : "—"}</div>
          <div className="text-[10px] text-[#555] mt-0.5">{change24h !== null ? `24H ${change24h >= 0 ? "+" : ""}${change24h.toFixed(2)}%` : "即時"}</div>
        </div>
        <div className="min-w-0 px-3 py-2.5 border-r border-b sm:flex-1 sm:min-w-[120px] sm:px-4 sm:border-b-0" style={{ borderColor: "#1e1e1e" }}>

          <div className="flex items-center gap-1.5 text-[10px] text-[#888] mb-1"><Activity className="w-3 h-3" />RSI (14)</div>
          <div className={`text-sm font-mono font-bold ${(() => {
            const rsiVal = typeof snapshot?.indicators?.rsi === "number" ? snapshot.indicators.rsi : (snapshot?.indicators?.rsi as unknown as { value?: number })?.value;
            return rsiVal !== undefined ? (rsiVal > 70 ? "text-[#ef5350]" : rsiVal < 30 ? "text-[#4caf50]" : "text-white") : "text-white";
          })()}`}>
            {(() => {
              const rsiVal = typeof snapshot?.indicators?.rsi === "number" ? snapshot.indicators.rsi : (snapshot?.indicators?.rsi as unknown as { value?: number })?.value;
              return rsiVal !== undefined ? rsiVal.toFixed(2) : "—";
            })()}
          </div>
          <div className="text-[10px] text-[#555] mt-0.5">
            {(() => {
              const rsiVal = typeof snapshot?.indicators?.rsi === "number" ? snapshot.indicators.rsi : (snapshot?.indicators?.rsi as unknown as { value?: number })?.value;
              return rsiVal !== undefined ? (rsiVal > 70 ? "超買" : rsiVal < 30 ? "超賣" : "中性") : "技術指標";
            })()}
          </div>
        </div>
        <div className="min-w-0 px-3 py-2.5 border-r border-b sm:flex-1 sm:min-w-[120px] sm:px-4 sm:border-b-0" style={{ borderColor: "#1e1e1e" }}>

          <div className="flex items-center gap-1.5 text-[10px] text-[#888] mb-1"><DollarSign className="w-3 h-3" />資金費率</div>
          <div className={`text-sm font-mono font-bold ${snapshot?.onchain?.funding_rate != null ? ((snapshot.onchain.funding_rate as { rate: number }).rate > 0 ? "text-[#4caf50]" : "text-[#ef5350]") : "text-white"}`}>
            {snapshot?.onchain?.funding_rate != null ? `${((snapshot.onchain.funding_rate as { rate: number }).rate * 100).toFixed(4)}%` : "—"}
          </div>
          <div className="text-[10px] text-[#555] mt-0.5">永續合約</div>
        </div>
        <div className="min-w-0 px-3 py-2.5 border-r border-b sm:flex-1 sm:min-w-[120px] sm:px-4 sm:border-b-0" style={{ borderColor: "#1e1e1e" }}>

          <div className="flex items-center gap-1.5 text-[10px] text-[#888] mb-1"><TrendingDown className="w-3 h-3" />多空比</div>
          <div className="text-sm font-mono font-bold text-white">
            {snapshot?.onchain?.long_short_ratio != null ? (snapshot.onchain.long_short_ratio as { ls_ratio: number }).ls_ratio.toFixed(3) : "—"}
          </div>
          <div className="text-[10px] text-[#555] mt-0.5">散戶多空比</div>
        </div>
        <div className="min-w-0 px-3 py-2.5 border-r border-b sm:flex-1 sm:min-w-[120px] sm:px-4 sm:border-b-0" style={{ borderColor: "#1e1e1e" }}>

          <div className="flex items-center gap-1.5 text-[10px] text-[#888] mb-1"><Shield className="w-3 h-3" />4H ATR</div>
          <div className="text-sm font-mono font-bold text-white">{snapshot?.indicators?.atr?.toFixed(2) ?? "—"}</div>
          <div className="text-[10px] text-[#555] mt-0.5">波動率指標</div>
        </div>
        <div className="col-span-2 px-3 py-2.5 flex items-center justify-center sm:col-span-1">
          <button onClick={() => setShowWidgetMgr(true)} className="flex flex-row items-center gap-1 text-[#555] hover:text-[#888] transition-colors sm:flex-col" title="管理指標卡片">
            <Settings className="w-3.5 h-3.5" />
            <span className="text-[10px]">管理</span>
          </button>
        </div>
      </div>

      {/* ══ KLINE SECTION ══ */}
      <div className="border-b" style={{ background: "#0a0a0a", borderColor: "#1e1e1e" }}>
        <div className="flex flex-col gap-2 border-b px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:px-4" style={{ borderColor: "#1e1e1e" }}>
          <div className="flex items-center gap-2 text-xs text-[#888]">
            <TrendingUp className="w-3.5 h-3.5" />
            <span className="font-medium text-[#ccc]">多時間框架 K 線圖</span>
          </div>
          <div className="flex items-center gap-2 overflow-x-auto pb-1 sm:pb-0">
            <span className="whitespace-nowrap text-[10px] text-[#555]">均線：</span>
            {EMA_PERIODS.map(p => (
              <button key={p} onClick={() => toggleEma(p)}
                className={`text-[10px] px-2 py-0.5 rounded border transition-colors ${activeEmas.includes(p) ? "border-[#3b82f6] text-[#3b82f6] bg-[#3b82f6]/10" : "border-[#2a2a2a] text-[#555] hover:border-[#444]"}`}>
                EMA{p}
              </button>
            ))}
            <button onClick={() => setActiveEmas([])} className="text-[10px] px-2 py-0.5 rounded border border-[#2a2a2a] text-[#555] hover:border-[#444] hover:text-[#888] transition-colors">清除</button>
          </div>
          {isMobile && (
            <div className="flex items-center gap-1 overflow-x-auto pb-1">
              <span className="whitespace-nowrap text-[10px] text-[#555]">週期：</span>
              {klineTimeframes.map(tf => (
                <button
                  key={tf}
                  onClick={() => setMobileKlineTf(tf)}
                  className={`whitespace-nowrap rounded border px-2 py-0.5 text-[10px] transition-colors ${mobileKlineTf === tf ? "border-[#ffd740] bg-[#ffd740]/10 text-[#ffd740]" : "border-[#2a2a2a] text-[#666] hover:border-[#444]"}`}
                >
                  {tf}
                </button>
              ))}
            </div>
          )}
        </div>
        <Suspense fallback={
          <div className="grid grid-cols-1 gap-px md:grid-cols-2" style={{ background: "#1e1e1e" }}>
            {(isMobile ? [0] : [0,1,2,3]).map(i => (
              <div key={i} className="animate-pulse" style={{ height: isMobile ? 220 : 260, background: "#111" }}>
                <div className="h-6 w-24 m-3 rounded" style={{ background: "#1e1e1e" }} />
                <div className="mx-3 rounded" style={{ height: 200, background: "#161616" }} />
              </div>
            ))}
          </div>
        }>
          <div className="grid grid-cols-1 gap-px md:grid-cols-2" style={{ background: "#1e1e1e" }}>
            {visibleKlineTimeframes.map(tf => (
              <KlinePanel key={tf} symbol={symbol} timeframe={tf} activeEmas={activeEmas}
                height={isMobile ? 260 : 280}
                showVolume={!isMobile}
                snapshot={snapshot} />
            ))}
          </div>
        </Suspense>
      </div>

      {/* ══ 改良 1-1：兩層導航 - 第二層（子 Tab）══ */}
      <div className="border-b z-30 md:sticky md:top-[88px]" style={{ background: "#0f0f0f", borderColor: "#1e1e1e" }}>
        <div className="flex items-center gap-2 overflow-x-auto px-2 py-2 scrollbar-thin snap-x snap-mandatory sm:gap-0 sm:px-0 sm:py-0">
          {currentCategoryTabs.map(tab => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => handleTabChange(tab.id)}
                className="snap-start shrink-0 whitespace-nowrap rounded-full border px-3 py-2 text-[11px] font-semibold transition-colors sm:flex sm:items-center sm:gap-1.5 sm:rounded-none sm:border-0 sm:px-4 sm:py-2.5 sm:text-xs sm:font-medium"
                style={{
                  color: isActive ? "#ffd740" : "#8a8a8a",
                  borderColor: isMobile ? (isActive ? "#ffd740" : "#2a2a2a") : "transparent",
                  borderBottomColor: !isMobile ? (isActive ? "#ffd740" : "transparent") : undefined,
                  background: isMobile ? (isActive ? "rgba(255,215,64,0.12)" : "#151515") : (isActive ? "#111" : "transparent"),
                  boxShadow: isMobile && isActive ? "inset 0 0 0 1px rgba(255,215,64,0.15)" : "none",
                }}
              >
                {!isMobile && <span>{tab.icon}</span>}
                <span>{getCompactTabLabel(tab.id, tab.label)}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* ══ PANEL CONTENT ══ */}
      <div className="flex-1">
        <div className="p-3 sm:p-4">
          {!snapshot && !isAnalyzing && !["news", "settings", "history", "highwinrate", "screener", "heatmap", "alerts", "vpvr", "panda", "smc_learning", "ict_analysis", "pa_louie", "snr_analysis"].includes(activeTab) && (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <Zap className="w-12 h-12 text-[#ffd740] mb-4 opacity-50" />
              <div className="text-[#888] text-sm mb-2">尚未執行分析</div>
              <div className="text-[#555] text-xs mb-4">點擊右上角「分析 {symbolBase}」按鈕開始</div>
              <button onClick={handleAnalyze} className="px-6 py-2.5 rounded text-sm font-semibold" style={{ background: "#ffd740", color: "#000" }}>
                立即分析 {symbolBase}
              </button>
            </div>
          )}

          {(snapshot || ["news", "settings", "history", "highwinrate", "screener", "heatmap", "alerts", "vpvr", "panda", "smc_learning", "ict_analysis", "pa_louie", "snr_analysis"].includes(activeTab)) && (
            <Suspense fallback={<div className="flex items-center justify-center h-40 text-[#555] text-sm">載入中...</div>}>
              {activeTab === "screener"     && <ScreenerPanel onSelectSymbol={(sym) => { setSymbol(sym); setSnapshot(null); handleTabChange("indicators"); }} />}
              {activeTab === "vpvr"         && <VolumeProfilePanel symbol={symbol} />}
              {activeTab === "heatmap"      && <HeatmapPanel onSelectSymbol={(sym) => { setSymbol(sym); setSnapshot(null); handleTabChange("indicators"); }} />}
              {activeTab === "alerts"       && (
                <div className="space-y-4">
                  {/* Phase 4：多條件組合警報（主要） */}
                  <CompositeAlertsPanel />
                  {/* 智能警報（快速設定） */}
                  <div className="border-t pt-4" style={{ borderColor: "#1e1e1e" }}>
                    <div className="text-xs text-[#888] mb-3">快速智能警報</div>
                    <SmartAlertsPanel symbol={symbol} snapshot={snapshot} currentPrice={displayPrice} />
                  </div>
                  <div className="border-t pt-4" style={{ borderColor: "#1e1e1e" }}>
                    <div className="text-xs text-[#888] mb-3">基本價格警報</div>
                    <AlertsPanel />
                  </div>
                </div>
              )}
              {activeTab === "indicators"   && (
                <CollapsibleSection title="技術指標詳情" defaultOpen={true} storageKey="indicators">
                  <IndicatorsPanel snap={snapshot} isAnalyzing={isAnalyzing} />
                </CollapsibleSection>
              )}
              {activeTab === "smc"          && <SmcPanel smc={snapshot?.smc} isLoading={isAnalyzing} currentPrice={displayPrice} />}
              {activeTab === "smc_ultimate" && <SmcUltimatePanel advanced={snapshot?.advanced as any} isLoading={isAnalyzing} />}
              {activeTab === "smc_confirm"  && <SmcConfirmPanel smc={snapshot?.smc} currentPrice={displayPrice} isLoading={isAnalyzing} />}
              {activeTab === "pa"           && <PaPanel pa={snapshot?.pa} isLoading={isAnalyzing} />}
              {activeTab === "pa_level"     && <PaLevelPanel advanced={snapshot?.advanced as any} isLoading={isAnalyzing} />}
              {activeTab === "divergence"   && <DivergencePanel advanced={snapshot?.advanced as any} isLoading={isAnalyzing} />}
              {activeTab === "chan"          && <ChanPanel chanMtf={chanMtfData} chan={chanData} timeframe="4h" isLoading={isAnalyzing} />}
              {activeTab === "chan_enhanced" && <ChanEnhancedPanel advanced={snapshot?.advanced as any} isLoading={isAnalyzing} />}
              {activeTab === "strategy"     && (
                <div className="space-y-4">
                  <StrategyPanel
                    strategy={snapshot?.strategy}
                    symbol={symbol}
                    isLoading={isAnalyzing}
                    currentPrice={displayPrice ?? null}
                    lastPriceUpdateTs={wsLastUpdateTs ?? null}
                    wsStatus={wsStatus}
                  />
                  <CollapsibleSection title="📒 交易日誌" defaultOpen={false} storageKey="trade_journal">
                    <div className="p-3">
                      <TradeJournalPanel symbol={symbol} snapshot={snapshot} />
                    </div>
                  </CollapsibleSection>
                </div>
              )}
              {activeTab === "forecast"     && <ForecastPanel forecast={snapshot?.forecast_4h} isLoading={isAnalyzing} />}
              {activeTab === "onchain"      && <OnchainPanel onchain={snapshot?.onchain ?? null} isLoading={isAnalyzing} />}
              {activeTab === "consensus"    && (
                <div className="space-y-4">
                  <ConsensusPanel consensus={snapshot?.consensus as never} isLoading={isAnalyzing} />
                  <CollapsibleSection title="🔍 AI 可解釋性分析" defaultOpen={true} storageKey="ai_explain">
                    <div className="p-3">
                      <AIExplainPanel snapshot={snapshot} />
                    </div>
                  </CollapsibleSection>
                </div>
              )}
              {activeTab === "news"         && (
                <div className="space-y-3">
                  <div className="flex rounded overflow-hidden border border-[#2a2a2a]">
                    <button onClick={() => setNewsSubTab("news")}
                      className={`flex-1 text-xs py-2 transition-colors ${newsSubTab === "news" ? "bg-[#1e1e1e] text-foreground font-medium" : "bg-[#111] text-muted-foreground hover:text-foreground"}`}>
                      📰 最新新聞
                    </button>
                    <button onClick={() => setNewsSubTab("tweets")}
                      className={`flex-1 text-xs py-2 transition-colors border-l border-[#2a2a2a] ${newsSubTab === "tweets" ? "bg-[#1e1e1e] text-foreground font-medium" : "bg-[#111] text-muted-foreground hover:text-foreground"}`}>
                      🐦 Twitter 動態
                    </button>
                  </div>
                  {newsSubTab === "news"   && <NewsPanel symbol={symbol} />}
                  {newsSubTab === "tweets" && <TweetPanel symbol={symbol} />}
                </div>
              )}
              {activeTab === "highwinrate"  && <HighWinRatePanel symbol={symbol} />}
              {activeTab === "history"      && <BacktestPanel symbol={symbol} />}
              {activeTab === "panda"        && <PandaPanel symbol={symbol} />}
              {activeTab === "smc_learning"  && <SmcLearningPanel />}
              {activeTab === "ict_analysis"  && <IctAnalysisPanel snapshot={snapshot} currentPrice={displayPrice} isLoading={isAnalyzing} timeframe="1h" />}
              {activeTab === "pa_louie"      && <PaLouiePanel snapshot={snapshot} currentPrice={displayPrice} isLoading={isAnalyzing} />}
              {activeTab === "snr_analysis"   && <SnrPanel snapshot={snapshot} currentPrice={displayPrice} isLoading={isAnalyzing} />}
              {activeTab === "settings"     && (
                <div className="space-y-4">
                  <div className="text-sm font-semibold text-[#ccc]">⚙️ 系統設定</div>
                  <div className="rounded p-4" style={{ background: "#161616", border: "1px solid #2a2a2a" }}>
                    <div className="text-xs text-[#888] mb-3">指標卡片管理</div>
                    <button onClick={() => setShowWidgetMgr(true)} className="px-4 py-2 rounded text-xs text-[#ccc] border border-[#2a2a2a] hover:border-[#444] transition-colors">
                      管理顯示卡片
                    </button>
                  </div>
                  <div className="rounded p-4" style={{ background: "#161616", border: "1px solid #2a2a2a" }}>
                    <div className="text-xs text-[#888] mb-3">AI 模型設定</div>
                    <div className="text-xs text-[#555]">目前使用模型：<span className="text-[#ffd740]">claude-opus-4-6</span></div>
                    <div className="text-[10px] text-[#444] mt-1">複雜分析使用 claude-opus，簡單任務自動降級至 claude-haiku 以節省費用</div>
                  </div>
                  <div className="rounded p-4" style={{ background: "#161616", border: "1px solid #2a2a2a" }}>
                    <div className="text-xs text-[#888] mb-3">智能刷新設定</div>
                    <div className="text-xs text-[#555]">當前策略：ATR 驅動智能刷新（偏離 0.5 ATR 時自動重新分析）</div>
                    <div className="text-[10px] text-[#444] mt-1">基礎間隔：5 分鐘 · 下次刷新：{nextRefreshSecs !== null ? `${nextRefreshSecs}s` : "—"}</div>
                  </div>
                </div>
              )}
            </Suspense>
          )}
        </div>
      </div>

      {/* ══ STATUS BAR ══ */}
      {(() => {
        // ★ 修復：資料新鮮度計算
        const dataAgeSecs = lastUpdated ? Math.floor((Date.now() - lastUpdated.getTime()) / 1000) : null;
        const dataAgeMin  = dataAgeSecs !== null ? Math.floor(dataAgeSecs / 60) : null;
        const isStale     = dataAgeSecs !== null && dataAgeSecs > 300; // 超過 5 分鐘為過期
        const isCritical  = dataAgeSecs !== null && dataAgeSecs > 900; // 超過 15 分鐘為嚴重過期
        const freshnessColor = isCritical ? "#ef5350" : isStale ? "#ffd740" : "#555";
        const freshnessLabel = dataAgeMin !== null
          ? dataAgeMin === 0 ? "剛剛更新" : `${dataAgeMin} 分鐘前`
          : "尚未分析";
        return (
          <div
            className={`border-t ${isMobile ? "px-3 py-2" : "flex items-center justify-between px-4 py-1.5 text-[10px]"}`}
            style={{ background: "#0f0f0f", borderColor: "#1e1e1e" }}
          >
            {isMobile ? (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[10px] text-[#666]">系統狀態</span>
                  <span
                    className="inline-flex items-center rounded-full px-2 py-1 text-[10px] font-semibold"
                    style={{ color: marketStatusConfig.color, background: marketStatusConfig.bg, border: `1px solid ${marketStatusConfig.border}` }}
                  >
                    {marketStatusConfig.label}
                  </span>
                  <span className="inline-flex items-center rounded-full border border-[#2a2a2a] px-2 py-1 text-[10px] text-[#8a8a8a]">
                    {providerLabel}
                  </span>
                  {wsLatency !== null && isLive && wsStatus === "connected" && (
                    <span className="inline-flex items-center rounded-full border border-[#1d3d6b] bg-[rgba(59,130,246,0.12)] px-2 py-1 text-[10px] text-[#60a5fa]">
                      {wsLatency}ms
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-2 text-[10px] sm:grid-cols-3">
                  <div className="rounded-lg border border-[#202020] bg-[#121212] px-2.5 py-2 text-[#8a8a8a]">
                    <div className="text-[#666] mb-1">即時資料</div>
                    <div className="text-[#d0d0d0]">{marketFreshnessLabel}</div>
                    {wsMessage && <div className="mt-1 text-[#777] leading-relaxed">{wsMessage}</div>}
                  </div>
                  <div className="rounded-lg border border-[#202020] bg-[#121212] px-2.5 py-2 text-[#8a8a8a]">
                    <div className="text-[#666] mb-1">分析資料</div>
                    <div style={{ color: freshnessColor }}>資料：{freshnessLabel}</div>
                    {lastUpdated && <div className="mt-1 text-[#777]">{lastUpdated.toLocaleTimeString("zh-TW")}</div>}
                  </div>
                  <div className="rounded-lg border border-[#202020] bg-[#121212] px-2.5 py-2 text-[#8a8a8a]">
                    <div className="text-[#666] mb-1">刷新節奏</div>
                    <div className="text-[#d0d0d0]">{nextRefreshSecs !== null && snapshot ? `下次 ${nextRefreshSecs}s` : "等待分析啟動"}</div>
                    <div className="mt-1 text-[#777]">{isAnalyzing ? "分析中..." : isCritical ? "建議立即重跑" : "ATR 智能刷新"}</div>
                  </div>
                </div>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2 text-[#555]">
                  <span>系統狀態</span>
                  <span className={isLive ? "text-[#4caf50]" : "text-[#ef5350]"}>●</span>
                  <span className={isLive ? "text-[#4caf50]" : "text-[#ef5350]"}>WS {wsStatus === "connected" ? "Kraken 輪詢正常" : wsStatus === "fallback" ? "資料降級" : wsStatus === "connecting" ? "連接中" : "斷開"}</span>
                  {wsLatency !== null && isLive && wsStatus === "connected" && (
                    <span className="text-[#3b82f6]">{wsLatency}ms</span>
                  )}
                  {isAnalyzing && <span className="text-[#ffd740]">· 分析中...</span>}
                  <span className="text-[#444]">來源: {providerLabel}</span>
                  {wsMessage && <span className="text-[#666]">· {wsMessage}</span>}
                </div>
                <div className="flex items-center gap-3 text-[#555]">
                  {nextRefreshSecs !== null && snapshot && (
                    <span className="flex items-center gap-1"><Clock className="w-2.5 h-2.5" />下次刷新 {nextRefreshSecs}s</span>
                  )}
                  {lastUpdated && (
                    <span className="flex items-center gap-1" style={{ color: freshnessColor }}>
                      {isStale && <span>⚠️</span>}
                      資料：{freshnessLabel}
                      {isCritical && <span>(請重新分析)</span>}
                    </span>
                  )}
                  {lastUpdated && <span>最後分析：{lastUpdated.toLocaleTimeString("zh-TW")}</span>}
                </div>
              </>
            )}
          </div>
        );
      })()}

      {/* Widget Manager Modal */}
      {showWidgetMgr && (
        <WidgetManager currentIds={widgetIds} onSave={handleWidgetSave} onClose={() => setShowWidgetMgr(false)} />
      )}

      {/* 點擊外部關閉幣種搜索 */}
      {showSymbolSearch && <div className="fixed inset-0 z-40" onClick={() => setShowSymbolSearch(false)} />}
    </div>
  );
}
