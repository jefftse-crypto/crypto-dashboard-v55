# Crypto Dashboard v5.5 — Handover Notes

## 版本資訊
- **版本**：v5.5
- **基於**：v5.4 handoff
- **日期**：2026-04-07
- **改良報告**：`R9_IMPROVEMENT_REPORT.md`

## 核心改良
1. **EnsembleVeto v1.2**：正/負因子分離、QuantScorer 分母修正、confidence-space 聚合、共識強度基於標準差
2. **MarketRegimeClassifier v2.0**：Score-based ranking（取代 first-match if/else）、新增 regimeScores 欄位
3. **前端 UI**：新增風險警示、集成評估分數、市場環境競爭分數三個顯示區塊
4. **TypeScript**：修復 34 個編譯錯誤

## 啟動方式
```bash
cd crypto-dashboard
pnpm install
NODE_ENV=development pnpm exec tsx server/_core/index.ts
```

## 環境變數
複製 `.env.example` 為 `.env` 並填入：
- `OPENAI_API_KEY`（或 soxio API key）
- `DATABASE_URL`（MySQL/TiDB）
- `OAUTH_SERVER_URL`（認證伺服器）

## TypeScript 驗證
```bash
npx tsc --noEmit  # 應輸出零錯誤
```
