/**
 * routers.ts — tRPC 路由
 * 加密貨幣技術分析儀表板後端路由
 */

import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, router } from "./_core/trpc";
import { getWidgetPrefs, saveWidgetPrefs } from "./db";
import { runAnalysis, fetchCandles, fetchCandlesPaged } from "./analysis";
import { runBacktest, runMonteCarlo, type BacktestStrategy } from "./backtest";
import { runWalkForwardBacktest } from "./walkforward";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { parseStringPromise } from "xml2js";
import {
  SnapshotSchema,
  SnapshotSummarySchema,
  CandleArraySchema,
  AnalysisStatusSchema,
  NewsArraySchema,
  TweetArraySchema,
  WidgetPrefsSchema,
  safeParseSnapshot,
  safeParseCandles,
  safeParseNews,
  safeParseTweets,
  type Snapshot,
  type SnapshotSummary,
  type Candle,
  type NewsItem,
  type TweetItem,
} from "@shared/schemas";
import { COOKIE_NAME } from "@shared/const";
import { invokeLLM } from "./_core/llm";
import { serverCache, tweetSentimentKey, snapshotKey } from "./utils/cache";

// ─────────────────────────────────────────────
// 內建分析引擎（無需 FastAPI）
// ─────────────────────────────────────────────

// ─────────────────────────────────────────────
// [F-ROUTER] gpt-5.4 修復：快取安全強化
// ─────────────────────────────────────────────

// Symbol 嚴格白名單驗證（防止注入與資源濫用）
const SYMBOL_REGEX = /^[A-Z0-9]{2,20}(USDT|BTC|ETH|BNB|USDC)?$/;
function normalizeSymbol(raw: string): string {
  const s = raw.toUpperCase().trim();
  if (!SYMBOL_REGEX.test(s)) throw new TRPCError({ code: "BAD_REQUEST", message: `無效的交易對格式：${s}` });
  return s;
}

// 快取容量上限（LRU-like：超過上限時清除最舊的項目）
const MAX_CACHE_SIZE = 50;
function setCacheWithLimit<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.size >= MAX_CACHE_SIZE) {
    // 刪除最早插入的 key
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) cache.delete(firstKey);
  }
  cache.set(key, value);
}

// 快取最近一次分析結果，避免重複計算
const snapshotCache = new Map<string, { data: unknown; ts: number }>();
const CACHE_TTL = 60_000; // 60 秒

// 新聞快取（5 分鐘 TTL，避免每次都抓 RSS + LLM）
const newsCache = new Map<string, { data: unknown; ts: number }>();
const NEWS_CACHE_TTL = 5 * 60_000; // 5 分鐘

// 推文快取（10 分鐘 TTL）
const tweetCache = new Map<string, { data: unknown; ts: number }>();
const TWEET_CACHE_TTL = 10 * 60_000; // 10 分鐘

// In-flight dedup：防止同一 symbol 重複觸發分析（cache stampede 防護）
const analysisInFlight = new Map<string, Promise<unknown>>();

/**
 * 呼叫 FastAPI 服務的通用函數（可選，若有部署 FastAPI 則使用）。
 * 若未設定 ANALYSIS_API_URL 或連線失敗，fallback 到內建引擎。
 */
async function callAnalysisApi<T>(
  path: string,
  options?: RequestInit
): Promise<T> {
  const base = process.env.ANALYSIS_API_URL;
  if (!base) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "ANALYSIS_API_URL 未設定" });
  const url = `${base}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/json", ...(options?.headers ?? {}) },
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `無法連線至分析服務：${msg}` });
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `分析服務回應錯誤 ${res.status}：${body.slice(0, 200)}` });
  }
  return res.json() as Promise<T>;
}

// ─────────────────────────────────────────────
// 路由定義
// ─────────────────────────────────────────────

export const appRouter = router({
  system: systemRouter,

  auth: router({
    me: publicProcedure.query((opts) => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true } as const;
    }),
  }),

  crypto: router({
    // ── 觸發分析（使用內建引擎，直接計算並快取）──
    triggerAnalysis: publicProcedure
      .input(z.object({ symbol: z.string().min(1).max(20).optional() }))
      .mutation(async ({ input }) => {
        const symbol = normalizeSymbol(input.symbol ?? "BTCUSDT");
        // In-flight dedup：若同一 symbol 已在分析中，直接回傳等待中
        if (!analysisInFlight.has(symbol)) {
          const p = (async () => {
            try {
              const result = await runAnalysis(symbol);
              setCacheWithLimit(snapshotCache, symbol, { data: result, ts: Date.now() });
              return result;
            } catch (e) {
              console.error(`[analysis] ${symbol} 分析失敗:`, e);
            } finally {
              analysisInFlight.delete(symbol);
            }
          })();
          analysisInFlight.set(symbol, p);
        }
        return { success: true, message: "分析已啟動，約 10 秒後完成", symbol };
      }),

    // ── 查詢分析狀態（快取命中即完成）──
    getAnalysisStatus: publicProcedure
      .input(z.object({ symbol: z.string().default("BTCUSDT") }))
      .query(async ({ input }) => {
        const symbol = input.symbol.toUpperCase();
        const cached = snapshotCache.get(symbol);
        const isReady = !!cached && (Date.now() - cached.ts < CACHE_TTL * 5);
        return { symbol, status: isReady ? "ready" : "pending", progress: isReady ? 100 : 0 };
      }),

    // ── 讀取最新快照（優先快取，快取過期則重新計算）──
    getSnapshot: publicProcedure
      .input(z.object({ symbol: z.string() }))
      .query(async ({ input }) => {
        const symbol = normalizeSymbol(input.symbol);
        const cached = snapshotCache.get(symbol);
        if (cached && Date.now() - cached.ts < CACHE_TTL) {
          return cached.data;
        }
        // 快取不存在或過期：利用 in-flight dedup 避免重複計算
        if (analysisInFlight.has(symbol)) {
          await analysisInFlight.get(symbol);
          const fresh = snapshotCache.get(symbol);
          if (fresh) return fresh.data;
        }
        try {
          const result = await runAnalysis(symbol);
          setCacheWithLimit(snapshotCache, symbol, { data: result, ts: Date.now() });
          return result;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `分析計算失敗：${msg}` });
        }
      }),

    // ── 抓取 K 線資料（Kraken API，含分頁抓取）──
    getKlines: publicProcedure
      .input(
        z.object({
          symbol:    z.string(),
          timeframe: z.enum(["4h", "1h", "15m", "5m"]),
          limit:     z.number().int().min(1).max(500).default(150),
        })
      )
      .query(async ({ input }): Promise<Candle[]> => {
        // 使用 fetchCandles（已內建速率限制和快取）取代直接呼叫 Kraken API
        // 將 timeframe 對應到 fetchCandles 的 bar 格式
        const barMap: Record<string, string> = {
          "5m": "5m", "15m": "15m", "1h": "1H", "4h": "4H",
        };
        const bar = barMap[input.timeframe] ?? input.timeframe;
        try {
          const raw = await fetchCandles(input.symbol.toUpperCase(), bar, input.limit);
          const { data, error } = safeParseCandles(raw);
          if (error || !data) {
            console.warn(`[getKlines] K 線 Schema 驗證警告：${error}`);
            return raw as Candle[];
          }
          return data;
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `K 線數據獲取失敗：${msg}` });
        }
      }),

    // ── 鏈上數據（HTTP GET → FastAPI /onchain/{symbol}）──
    getOnchain: publicProcedure
      .input(z.object({ symbol: z.string().default("BTCUSDT") }))
      .query(async ({ input }) => {
        const symbol = input.symbol.toUpperCase();
        try {
          return await callAnalysisApi<Record<string, unknown>>(`/onchain/${symbol}`);
        } catch (e) {
          console.warn(`[getOnchain] 無法取得 ${symbol} 鏈上數據：`, e);
          return {
            symbol,
            funding_rate:     { rate: 0, time: 0 },
            long_short_ratio: null,
            fear_greed:       null,
            open_interest:    null,
            coingecko:        null,
          };
        }
      }),

  }),

  // ── 新聞（RSS 抓取 + 情緒分析）──
  news: router({
    getLatestNews: publicProcedure
      .input(z.object({
        symbol: z.string().default("BTCUSDT"),
        hours:  z.number().int().min(1).max(72).default(6),
      }))
      .query(async ({ input }): Promise<NewsItem[]> => {
        const currency = input.symbol.replace("USDT", "").replace("BUSD", "");
        const cacheKey = `${currency}_${input.hours}`;
        const cachedNews = newsCache.get(cacheKey);
        if (cachedNews && Date.now() - cachedNews.ts < NEWS_CACHE_TTL) {
          return cachedNews.data as NewsItem[];
        }
        const since    = Date.now() - input.hours * 60 * 60 * 1000;

        const RSS_SOURCES = [
          { url: "https://cointelegraph.com/rss",              name: "CoinTelegraph" },
          { url: "https://decrypt.co/feed",                    name: "Decrypt" },
          { url: "https://feeds.feedburner.com/CoinDesk",      name: "CoinDesk" },
          { url: "https://bitcoinmagazine.com/.rss/full/",     name: "Bitcoin Magazine" },
          { url: "https://www.theblock.co/rss.xml",            name: "The Block" },
          { url: "https://cryptobriefing.com/feed/",           name: "Crypto Briefing" },
          { url: "https://ambcrypto.com/feed/",                name: "AMBCrypto" },
          { url: "https://cryptoslate.com/feed/",              name: "CryptoSlate" },
          { url: "https://beincrypto.com/feed/",               name: "BeInCrypto" },
          { url: "https://www.newsbtc.com/feed/",              name: "NewsBTC" },
        ];

        const symbolKeywords = [currency.toLowerCase()];
        if (currency === "BTC") symbolKeywords.push("bitcoin");
        if (currency === "ETH") symbolKeywords.push("ethereum", "ether");
        const generalKeywords = ["crypto", "blockchain", "bitcoin", "btc", "ethereum", "eth"];

        const fetchRss = async (source: { url: string; name: string }) => {
          try {
            const res = await fetch(source.url, {
              signal: AbortSignal.timeout(8_000),
              headers: { "User-Agent": "Mozilla/5.0 CryptoDashboard/2.0" },
            });
            if (!res.ok) return [];
            const xml    = await res.text();
            const parsed = await parseStringPromise(xml, { explicitArray: false });
            const items  = parsed?.rss?.channel?.item ?? [];
            const arr    = Array.isArray(items) ? items : [items];

            return arr
              .map((item: Record<string, unknown>) => {
                const title      = String(
                  (item.title as Record<string, string>)?._ ?? item.title ?? ""
                ).trim();
                const link       = String(
                  (item.link as string)?.trim() ??
                  (item.guid as Record<string, string>)?._ ??
                  item.guid ?? ""
                );
                const desc       = String(
                  (item.description as Record<string, string>)?._ ??
                  item.description ?? ""
                ).trim();
                const pubDateStr = String(
                  item.pubDate ?? (item as Record<string, string>)["dc:date"] ?? ""
                );
                const pubDate    = pubDateStr ? new Date(pubDateStr).getTime() : 0;
                return {
                  title,
                  link,
                  description: desc.replace(/<[^>]+>/g, "").slice(0, 200),
                  pubDate,
                  source: source.name,
                };
              })
              .filter((item) => {
                if (!item.title || !item.pubDate || item.pubDate < since) return false;
                const text = (item.title + " " + item.description).toLowerCase();
                return symbolKeywords.some((k) => text.includes(k)) ||
                       generalKeywords.some((k) => text.includes(k));
              });
          } catch {
            return [];
          }
        };

        const results = await Promise.allSettled(RSS_SOURCES.map(fetchRss));
        const allNews = results
          .flatMap((r) => (r.status === "fulfilled" ? r.value : []))
          .sort((a, b) => b.pubDate - a.pubDate)
          .slice(0, 40);

        // ★ 升級：用 LLM 批次分析新聞情緒（取代關鍵字比對）
        let withSentiment: NewsItem[];
        try {
          const titlesForLLM = allNews.slice(0, 20).map((item, idx) =>
            `${idx + 1}. ${item.title}`
          ).join("\n");

          const sentimentPrompt = `You are a crypto market sentiment analyst. Analyze the sentiment of each news headline below.
For each headline, respond with ONLY the index number and sentiment label (bullish/bearish/neutral), one per line.
Format: "1: bullish" or "2: bearish" or "3: neutral"

Headlines:
${titlesForLLM}

Respond with ONLY the numbered sentiment labels, nothing else.`;

          const llmResp = await invokeLLM({
            messages: [
              { role: "system", content: "You are a crypto market sentiment analyst. Respond with ONLY numbered sentiment labels." },
              { role: "user", content: sentimentPrompt }
            ],
            maxTokens: 200,
          });

          // 解析 LLM 回應
          const sentimentMap = new Map<number, "bullish" | "bearish" | "neutral">();
          const llmText = typeof llmResp.choices[0]?.message?.content === "string" 
            ? llmResp.choices[0].message.content 
            : "";
          const lines = llmText.split("\n").filter((l: string) => l.trim());
          for (const line of lines as string[]) {
            const match = line.match(/^(\d+):\s*(bullish|bearish|neutral)/i);
            if (match) {
              const idx = parseInt(match[1]) - 1;
              const sent = match[2].toLowerCase() as "bullish" | "bearish" | "neutral";
              sentimentMap.set(idx, sent);
            }
          }

          withSentiment = allNews.map((item, idx) => {
            const llmSentiment = sentimentMap.get(idx);
            if (llmSentiment) return { ...item, sentiment: llmSentiment } as NewsItem;
            // 超出 LLM 分析範圍的新聞，用简單關鍵字備用
            const text = (item.title + " " + item.description).toLowerCase();
            const bull = ["surge","rally","gain","rise","bull","breakout","buy","boost","soar"].filter(w => text.includes(w)).length;
            const bear = ["drop","fall","crash","bear","sell","decline","plunge","dump","warn"].filter(w => text.includes(w)).length;
            return { ...item, sentiment: bull > bear ? "bullish" : bear > bull ? "bearish" : "neutral" } as NewsItem;
          });
          console.log(`[getLatestNews] LLM 情緒分析完成：${sentimentMap.size} 條新聞已分析`);
        } catch (llmErr) {
          console.warn(`[getLatestNews] LLM 情緒分析失敗，備用關鍵字比對:`, llmErr);
          // Fallback 到關鍵字比對
          withSentiment = allNews.map((item) => {
            const text = (item.title + " " + item.description).toLowerCase();
            const bull = ["surge","rally","gain","rise","bull","breakout","buy","boost","soar"].filter(w => text.includes(w)).length;
            const bear = ["drop","fall","crash","bear","sell","decline","plunge","dump","warn"].filter(w => text.includes(w)).length;
            return { ...item, sentiment: bull > bear ? "bullish" : bear > bull ? "bearish" : "neutral" } as NewsItem;
          });
        }

        const { data, error } = safeParseNews(withSentiment);
        const finalNews = (error || !data) ? withSentiment : data;
        if (error) console.warn(`[getLatestNews] Schema 驗證警告：${error}`);
        // 寫入快取
        newsCache.set(cacheKey, { data: finalNews, ts: Date.now() });
        return finalNews as NewsItem[];
      }),
  }),

  // ── Twitter 推文（透過 LLM 根據最新新聞生成加密貨幣 KOL 風格推文）──
  tweets: router({
    getLatestTweets: publicProcedure
      .input(z.object({
        symbol: z.string().default("BTCUSDT"),
        count:  z.number().int().min(5).max(30).default(15),
      }))
      .query(async ({ input }): Promise<TweetItem[]> => {
        const currency = input.symbol.replace("USDT", "").replace("BUSD", "");
        // 推文快取檢查
        const tweetCacheKey = `${currency}_${input.count}`;
        const cachedTweet = tweetCache.get(tweetCacheKey);
        if (cachedTweet && Date.now() - cachedTweet.ts < TWEET_CACHE_TTL) {
          return cachedTweet.data as TweetItem[];
        }
        const coinName = currency === "BTC" ? "Bitcoin"
          : currency === "ETH" ? "Ethereum"
          : currency === "SOL" ? "Solana"
          : currency === "BNB" ? "BNB"
          : currency === "XRP" ? "XRP"
          : currency;

        // 先從 RSS 拓取最新新聞標題作為背景資訊
        let newsContext = "";
        try {
          const rssRes = await fetch("https://cointelegraph.com/rss", {
            signal: AbortSignal.timeout(6_000),
            headers: { "User-Agent": "Mozilla/5.0 CryptoDashboard/2.0" },
          });
          if (rssRes.ok) {
            const xml = await rssRes.text();
            const parsed = await parseStringPromise(xml, { explicitArray: false });
            const items = parsed?.rss?.channel?.item ?? [];
            const arr = Array.isArray(items) ? items : [items];
            const headlines = arr
              .slice(0, 8)
              .map((item: Record<string, unknown>) =>
                String((item.title as Record<string, string>)?._ ?? item.title ?? "").trim()
              )
              .filter(Boolean)
              .join("\n- ");
            if (headlines) newsContext = `\n\nCurrent crypto market headlines:\n- ${headlines}`;
          }
        } catch {
          // 若無法拓取新聞，使用空背景
        }

        const CRYPTO_KOLS = [
          { author: "CZ Binance",        handle: "cz_binance",      avatar: "🐳" },
          { author: "Vitalik Buterin",   handle: "VitalikButerin",  avatar: "🦄" },
          { author: "Michael Saylor",    handle: "saylor",          avatar: "💼" },
          { author: "Cathie Wood",       handle: "CathieDWood",     avatar: "🚀" },
          { author: "Willy Woo",         handle: "woonomic",        avatar: "📈" },
          { author: "PlanB",             handle: "100trillionUSD",  avatar: "💯" },
          { author: "Raoul Pal",         handle: "RaoulGMI",        avatar: "🌍" },
          { author: "Arthur Hayes",      handle: "CryptoHayes",     avatar: "💰" },
          { author: "Lyn Alden",         handle: "LynAldenContact", avatar: "📊" },
          { author: "Crypto Rover",      handle: "rovercrc",        avatar: "🤖" },
          { author: "Pentoshi",          handle: "Pentosh1",        avatar: "🐧" },
          { author: "Credible Crypto",   handle: "CredibleCrypto",  avatar: "🔮" },
          { author: "Altcoin Daily",     handle: "AltcoinDailyio",  avatar: "⚡" },
          { author: "Coin Bureau",       handle: "coinbureau",      avatar: "🎥" },
          { author: "Scott Melker",      handle: "scottmelker",     avatar: "📰" },
        ];

        const nowMs = Date.now();
        const sixHoursAgo = nowMs - 6 * 3600000;

        const prompt = `You are a crypto market analyst. Generate ${input.count} realistic-style crypto Twitter posts about ${coinName} (${currency}).${newsContext}\n\nReturn ONLY valid JSON in this exact format, no markdown, no extra text:\n{"tweets":[{"id":"t001","author":"Author Name","handle":"twitterhandle","avatar":"single emoji","content":"tweet content 100-280 chars with hashtags, price levels, market analysis","pubDate":${sixHoursAgo},"likes":1000,"retweets":100,"sentiment":"bullish"}]}\n\nRules:\n1. Authors must be from: ${CRYPTO_KOLS.map(k => `${k.author}(@${k.handle})`).join(", ")}\n2. Each tweet must have unique style and perspective\n3. Include specific price levels, technical analysis, or market sentiment\n4. Mix bullish/bearish/neutral sentiments realistically\n5. pubDate must be Unix timestamp in milliseconds between ${sixHoursAgo} and ${nowMs}\n6. likes between 1000-50000, retweets between 100-5000\n7. Generate exactly ${input.count} tweets`;

        try {
          const result = await invokeLLM({
            messages: [{ role: "user", content: prompt }],
            maxTokens: 4096,
          });
          const rawContent = result.choices[0]?.message?.content;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const text = typeof rawContent === "string"
            ? rawContent
            : Array.isArray(rawContent)
              ? (rawContent as any[]).filter((c: any) => c.type === "text").map((c: any) => c.text as string).join("")
              : "";
          // 提取 JSON（跳過 <think> 標籤）
          const cleanText = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
          const jsonMatch = cleanText.match(/\{[\s\S]*\}/);
          if (!jsonMatch) throw new Error("LLM 未回傳 JSON");
          const parsed = JSON.parse(jsonMatch[0]) as { tweets: unknown[] };
          const rawTweets = (parsed.tweets ?? []).map((t: unknown) => ({
            ...(t as Record<string, unknown>),
            isAI: true,
          }));
          const { data, error } = safeParseTweets(rawTweets);
          const finalTweets = (error || !data) ? rawTweets as TweetItem[] : data;
          if (error) console.warn(`[getLatestTweets] Schema 驗證警告：${error}`);

          // ★ 更新情緒快取（供 analysis.ts 使用）—使用統一的 serverCache 取代 global 反模式
          try {
            const bullishCount = finalTweets.filter((t: TweetItem) => t.sentiment === "bullish").length;
            const bearishCount = finalTweets.filter((t: TweetItem) => t.sentiment === "bearish").length;
            const neutralCount = finalTweets.filter((t: TweetItem) => t.sentiment === "neutral").length;
            const total = finalTweets.length || 1;
            const bullishPct = Math.round((bullishCount / total) * 100);
            const bearishPct = Math.round((bearishCount / total) * 100);
            const neutralPct = Math.max(0, 100 - bullishPct - bearishPct);
            const score = parseFloat(((bullishPct - bearishPct) / 100).toFixed(2));
            const label = score > 0.2 ? "社群偏多" : score < -0.2 ? "社群偏空" : "社群中性";
            const cacheKey = tweetSentimentKey(input.symbol);
            serverCache.set(cacheKey, {
              bullish_pct: bullishPct,
              bearish_pct: bearishPct,
              neutral_pct: neutralPct,
              score,
              label,
              updated_at: Date.now(),
            }, 30 * 60 * 1000); // 30 分鐘 TTL
            console.log(`[getLatestTweets] 情緒快取已更新: ${cacheKey} = ${label} (score=${score})`);
          } catch (cacheErr) {
            console.warn(`[getLatestTweets] 快取更新失敗:`, cacheErr);
          }

          // 寫入推文快取
          tweetCache.set(tweetCacheKey, { data: finalTweets, ts: Date.now() });
          return finalTweets;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`[getLatestTweets] LLM 生成失敗：${msg}`);
          return [];
        }
      }),
  }),

  // ── 回測（本地引擎，無需 FastAPI）──
  backtest: router({
    run: publicProcedure
      .input(z.object({
        symbol:               z.string().default("BTCUSDT"),
        interval:             z.string().default("4H"),
        // Bug Fix: 补齊 liquidity_sweep 和 vwap_reversion
        strategy:             z.enum(["ema_cross", "rsi_reversal", "bollinger", "macd", "smc", "pa", "chan", "liquidity_sweep", "vwap_reversion", "composite"]).default("ema_cross"),
        limit:                z.number().int().min(50).max(4320).default(1080),
        atr_sl_mult:          z.number().min(0.5).max(5).default(1.5),
        atr_tp_mult:          z.number().min(0.5).max(10).default(3.0),
        // ★ 勝率提升新參數
        enable_mtf_filter:    z.boolean().default(true),
        enable_fee:           z.boolean().default(true),
        enable_trailing_stop: z.boolean().default(true),
        enable_adx_filter:    z.boolean().default(true),
        enable_fvg_ob_filter: z.boolean().default(false),
      }))
      .mutation(async ({ input }) => {
        const bar = input.interval.toLowerCase() === "1d" ? "1D"
          : input.interval.toLowerCase() === "4h" ? "4H"
          : input.interval.toLowerCase() === "1h" ? "1H"
          : input.interval.toLowerCase() === "15m" ? "15m"
          : input.interval.toLowerCase() === "5m" ? "5m"
          : input.interval;
        const sym = input.symbol.includes("-") ? input.symbol.replace("-", "") : input.symbol;
        const candles = input.limit > 300
          ? await fetchCandlesPaged(sym, bar, input.limit)
          : await fetchCandles(sym, bar, input.limit);
        if (candles.length < 50) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `K 線資料不足（${candles.length} 根），請降低數量或更換時間框架` });
        }
        // 抓取大級別 K 線用於 MTF 過濾（4H → 1D，1H → 4H，15m → 1H）
        let mtfCandles: Candle[] | undefined;
        if (input.enable_mtf_filter) {
          const mtfBarMap: Record<string, string> = { "4H": "1D", "1H": "4H", "15m": "1H", "5m": "15m" };
          const mtfBar = mtfBarMap[bar];
          if (mtfBar) {
            try { mtfCandles = await fetchCandles(sym, mtfBar, 300); } catch { /* 忽略錯誤，降頻計算 */ }
          }
        }
        const btResult = runBacktest({
          candles,
          strategy: input.strategy as BacktestStrategy,
          symbol: sym,
          interval: bar,
          atr_sl_mult:          input.atr_sl_mult,
          atr_tp_mult:          input.atr_tp_mult,
          enable_mtf_filter:    input.enable_mtf_filter,
          enable_fee:           input.enable_fee,
          enable_trailing_stop: input.enable_trailing_stop,
          enable_adx_filter:    input.enable_adx_filter,
          enable_fvg_ob_filter: input.enable_fvg_ob_filter,
          mtf_candles:          mtfCandles,
        });
        // ★ 新增：Monte Carlo 模擬（至少 10 筆交易才執行）
        const monteCarlo = btResult.trades.length >= 10
          ? runMonteCarlo(btResult.trades, 3000)
          : null;
        return { ...btResult, monte_carlo: monteCarlo };
      }),

    compare: publicProcedure
      .input(z.object({
        symbol:               z.string().default("BTCUSDT"),
        interval:             z.string().default("4H"),
        limit:                z.number().int().min(50).max(4320).default(1080),
        atr_sl_mult:          z.number().min(0.5).max(5).default(1.5),
        atr_tp_mult:          z.number().min(0.5).max(10).default(3.0),
        enable_mtf_filter:    z.boolean().default(true),
        enable_fee:           z.boolean().default(true),
        enable_trailing_stop: z.boolean().default(true),
        enable_adx_filter:    z.boolean().default(true),
      }))
      .mutation(async ({ input }) => {
        const bar = input.interval.toLowerCase() === "1d" ? "1D"
          : input.interval.toLowerCase() === "4h" ? "4H"
          : input.interval.toLowerCase() === "1h" ? "1H"
          : input.interval.toLowerCase() === "15m" ? "15m"
          : input.interval.toLowerCase() === "5m" ? "5m"
          : input.interval;
        const sym = input.symbol.includes("-") ? input.symbol.replace("-", "") : input.symbol;
        const candles = input.limit > 300
          ? await fetchCandlesPaged(sym, bar, input.limit)
          : await fetchCandles(sym, bar, input.limit);
        // 抓取大級別 K 線
        let mtfCandles: Candle[] | undefined;
        if (input.enable_mtf_filter) {
          const mtfBarMap: Record<string, string> = { "4H": "1D", "1H": "4H", "15m": "1H", "5m": "15m" };
          const mtfBar = mtfBarMap[bar];
          if (mtfBar) {
            try { mtfCandles = await fetchCandles(sym, mtfBar, 300); } catch { /* 忽略 */ }
          }
        }
        // Bug Fix: 补齊 liquidity_sweep 和 vwap_reversion 策略
        const strategies: BacktestStrategy[] = ["ema_cross", "rsi_reversal", "bollinger", "macd", "smc", "pa", "chan", "liquidity_sweep", "vwap_reversion", "composite"];
        const results = strategies.map(s => runBacktest({
          candles, strategy: s, symbol: sym, interval: bar,
          atr_sl_mult:          input.atr_sl_mult,
          atr_tp_mult:          input.atr_tp_mult,
          enable_mtf_filter:    input.enable_mtf_filter,
          enable_fee:           input.enable_fee,
          enable_trailing_stop: input.enable_trailing_stop,
          enable_adx_filter:    input.enable_adx_filter,
          mtf_candles:          mtfCandles,
        }));
        return results;
      }),

    history: publicProcedure
      .input(z.object({ limit: z.number().int().min(1).max(100).default(10) }))
      .query(async ({ input }) => {
        void input;
        return [] as unknown[];
      }),

    // ★ Walk-Forward 驗證（Opus 4.6 建議）
    walkForward: publicProcedure
      .input(z.object({
        symbol:               z.string().default("BTCUSDT"),
        interval:             z.string().default("4H"),
        // Bug Fix: 补齊 liquidity_sweep 和 vwap_reversion
        strategy:             z.enum(["ema_cross", "rsi_reversal", "bollinger", "macd", "smc", "pa", "chan", "liquidity_sweep", "vwap_reversion", "composite"]).default("ema_cross"),
        limit:                z.number().int().min(200).max(4320).default(1080),
        is_ratio:             z.number().min(0.5).max(0.85).default(0.7),
        enable_mtf_filter:    z.boolean().default(true),
        enable_fee:           z.boolean().default(true),
        enable_trailing_stop: z.boolean().default(true),
        enable_adx_filter:    z.boolean().default(true),
        enable_fvg_ob_filter: z.boolean().default(false),
      }))
      .mutation(async ({ input }) => {
        const bar = input.interval.toLowerCase() === "1d" ? "1D"
          : input.interval.toLowerCase() === "4h" ? "4H"
          : input.interval.toLowerCase() === "1h" ? "1H"
          : input.interval.toLowerCase() === "15m" ? "15m"
          : input.interval.toLowerCase() === "5m" ? "5m"
          : input.interval;
        const sym = input.symbol.includes("-") ? input.symbol.replace("-", "") : input.symbol;
        const candles = input.limit > 300
          ? await fetchCandlesPaged(sym, bar, input.limit)
          : await fetchCandles(sym, bar, input.limit);
        if (candles.length < 200) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `K 線資料不足（${candles.length} 根），Walk-Forward 需要至少 200 根` });
        }
        return runWalkForwardBacktest(
          sym,
          input.strategy as BacktestStrategy,
          bar,
          candles,
          input.is_ratio,
          {
            enable_mtf_filter:    input.enable_mtf_filter,
            enable_fee:           input.enable_fee,
            enable_trailing_stop: input.enable_trailing_stop,
            enable_adx_filter:    input.enable_adx_filter,
            enable_fvg_ob_filter: input.enable_fvg_ob_filter,
          }
        );
      }),
  }),

  // ── 高勝率策略掃描 v2.0（全面改良版）──
  highWinRate: router({
    scan: publicProcedure
      .input(z.object({
        symbol: z.string().default("BTCUSDT"),
        engine: z.enum(["opus", "codex", "local"]).default("codex"),
      }))
      .mutation(async ({ input }) => {
        const { runHighWinRateScan } = await import("./services/highWinRateService.js");
        const { fetchCandles: fc } = await import("./analysis.js");
        const analysisModule = await import("./analysis.js");
        const sym = input.symbol.includes("-") ? input.symbol.replace("-", "") : input.symbol;
        const engine = input.engine ?? "local";
        void analysisModule; // suppress unused warning

        // ─── 根據 engine 選擇 LLM ───
        const highWinRateLLM = async (opts: { messages: { role: string; content: string }[]; maxTokens?: number }) => {
          // local 引擎：直接回傳標記，由 highWinRateService 本地規則引擎處理
          if (engine === "local") {
            return { choices: [{ message: { content: "__LOCAL_ENGINE__" } }] };
          }

          let endpoint: string;
          let apiKey: string;
          let model: string;

          if (engine === "opus") {
            // 使用 gemini-2.5-flash（透過現有 OpenAI 相容 API）
            const baseUrl = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
            apiKey  = process.env.OPENAI_API_KEY ?? "";
            model   = "gemini-2.5-flash";
            endpoint = `${baseUrl}/chat/completions`;
          } else {
            // codex — soxio gpt-5.4（stream=true 必須）
            apiKey  = process.env.SOXIO_API_KEY ?? "";
            model   = "gpt-5.4";
            endpoint = "https://apikey.soxio.me/openai/v1/chat/completions";
          }

          // soxio (codex) 必須使用 stream=true，需特殊解析 SSE
          if (engine === "codex") {
            const soxioResp = await fetch(endpoint, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${apiKey}`,
              },
              body: JSON.stringify({
                model,
                messages: opts.messages,
                max_tokens: opts.maxTokens ?? 2800,
                stream: true,
              }),
              signal: AbortSignal.timeout(120000),
            });
            if (!soxioResp.ok) {
              const errText = await soxioResp.text();
              throw new Error(`[codex] soxio API failed: ${soxioResp.status} – ${errText.slice(0, 200)}`);
            }
            // 解析 SSE 串流，累積 content delta
            const rawText = await soxioResp.text();
            let fullContent = "";
            for (const line of rawText.split("\n")) {
              if (!line.startsWith("data: ")) continue;
              const jsonStr = line.slice(6).trim();
              if (jsonStr === "[DONE]") break;
              try {
                const chunk = JSON.parse(jsonStr) as { choices?: Array<{ delta?: { content?: string } }> };
                const delta = chunk.choices?.[0]?.delta?.content;
                if (delta) fullContent += delta;
              } catch { /* 忽略解析錯誤 */ }
            }
            if (!fullContent) throw new Error("[codex] soxio: empty response");
            // 包裝成標準 OpenAI 格式回傳
            return { choices: [{ message: { content: fullContent } }] };
          }

          const resp = await fetch(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model,
              messages: opts.messages,
              max_tokens: opts.maxTokens ?? 2800,
            }),
            signal: AbortSignal.timeout(120000),
          });
          if (!resp.ok) {
            const errText = await resp.text();
            throw new Error(`[${engine}] LLM failed: ${resp.status} ${resp.statusText} – ${errText.slice(0, 200)}`);
          }
          return resp.json() as Promise<{ choices: Array<{ message: { content: string } }> }>;
        };

        // ─── 呼叫全面改良版服務層 ───
        return await runHighWinRateScan(sym, fc, highWinRateLLM, engine);
      }),
  }),
    // ── 多幣種篩選器（Screener）──
  screener: router({
    scanAll: publicProcedure
      .input(z.object({ timeframe: z.enum(["1H", "4H", "1D"]).default("1H") }))
      .query(async ({ input }) => {
        const SYMBOLS = ["BTCUSDT","ETHUSDT","SOLUSDT","BNBUSDT","XRPUSDT","ADAUSDT","DOGEUSDT","AVAXUSDT","DOTUSDT","LINKUSDT"];
        const bar = input.timeframe;
        function emaArr(data: number[], period: number): number[] {
          const k = 2/(period+1); const result: number[] = []; let prev = data[0];
          for (const v of data) { prev = v*k+prev*(1-k); result.push(prev); } return result;
        }
        function rsiLast(closes: number[], period=14): number {
          if (closes.length < period+1) return 50;
          let g=0,l=0;
          for (let i=closes.length-period;i<closes.length;i++) { const d=closes[i]-closes[i-1]; if(d>0)g+=d; else l-=d; }
          return 100-100/(1+(l===0?100:g/l));
        }
        function macdHistLast(closes: number[]): number {
          const k12=2/13,k26=2/27,k9=2/10;
          let e12=closes[0],e26=closes[0],sig=0;
          for (const c of closes) { e12=c*k12+e12*(1-k12); e26=c*k26+e26*(1-k26); }
          const m=e12-e26; sig=m*k9+sig*(1-k9); return m-sig;
        }
        function adxLast(candles: Candle[], period=14): number {
          if (candles.length<period*2) return 20;
          const trs: number[]=[],pDMs: number[]=[],mDMs: number[]=[];
          for (let i=1;i<candles.length;i++) {
            const c=candles[i],p=candles[i-1];
            trs.push(Math.max(c.high-c.low,Math.abs(c.high-p.close),Math.abs(c.low-p.close)));
            const up=c.high-p.high,dn=p.low-c.low;
            pDMs.push(up>dn&&up>0?up:0); mDMs.push(dn>up&&dn>0?dn:0);
          }
          const sl=(arr: number[])=>arr.slice(-period);
          const sumTR=sl(trs).reduce((a,b)=>a+b,0);
          const sumP=sl(pDMs).reduce((a,b)=>a+b,0),sumM=sl(mDMs).reduce((a,b)=>a+b,0);
          if(sumTR===0) return 20;
          const pDI=(sumP/sumTR)*100,mDI=(sumM/sumTR)*100;
          return Math.abs(pDI-mDI)/(pDI+mDI+0.001)*100;
        }
        function bollingerLast(closes: number[],period=20,mult=2) {
          const sl=closes.slice(-period),mid=sl.reduce((a,b)=>a+b,0)/period;
          const std=Math.sqrt(sl.reduce((s,v)=>s+(v-mid)**2,0)/period);
          return { upper:mid+mult*std,lower:mid-mult*std,mid,bandwidth:(mult*2*std)/mid*100,percent_b:(closes[closes.length-1]-(mid-mult*std))/(mult*2*std) };
        }
        function detectSmcStr(candles: Candle[],close: number,ema50: number): string {
          const recent=candles.slice(-30); let h=0,l=0;
          for (let i=1;i<recent.length-1;i++) {
            if(recent[i].high>recent[i-1].high&&recent[i].high>recent[i+1].high) h++;
            if(recent[i].low<recent[i-1].low&&recent[i].low<recent[i+1].low) l++;
          }
          if(close>ema50&&h>l) return "bullish"; if(close<ema50&&l>h) return "bearish"; return "ranging";
        }
        function detectLiqSweep(candles: Candle[],close: number) {
          const sl=candles.slice(-50); const highs: number[]=[],lows: number[]=[];
          for (let i=4;i<sl.length-4;i++) {
            if(sl.slice(i-4,i).every(c=>c.high<=sl[i].high)&&sl.slice(i+1,i+5).every(c=>c.high<=sl[i].high)) highs.push(sl[i].high);
            if(sl.slice(i-4,i).every(c=>c.low>=sl[i].low)&&sl.slice(i+1,i+5).every(c=>c.low>=sl[i].low)) lows.push(sl[i].low);
          }
          const r5=candles.slice(-5);
          return { bslSwept:highs.slice(-3).some(h=>r5.some(c=>c.high>h)&&close<h), sslSwept:lows.slice(-3).some(l=>r5.some(c=>c.low<l)&&close>l) };
        }
        function calcChanTrend(candles: Candle[]): "bullish"|"bearish"|"ranging" {
          const frac: {idx:number;type:"top"|"bottom";price:number}[]=[];
          for (let i=1;i<candles.length-1;i++) {
            const p=candles[i-1],c=candles[i],n=candles[i+1];
            if(c.high>p.high&&c.high>n.high) frac.push({idx:i,type:"top",price:c.high});
            else if(c.low<p.low&&c.low<n.low) frac.push({idx:i,type:"bottom",price:c.low});
          }
          const merged: typeof frac=[];
          for (const f of frac) {
            const last=merged[merged.length-1];
            if(last&&last.type===f.type) { if(f.type==="top"&&f.price>last.price)merged[merged.length-1]=f; else if(f.type==="bottom"&&f.price<last.price)merged[merged.length-1]=f; }
            else merged.push(f);
          }
          const bis: {direction:"up"|"down";start:number;end:number}[]=[];
          for (let i=0;i<merged.length-1;i++) {
            const a=merged[i],b=merged[i+1];
            if(b.idx-a.idx<4) continue;
            if(a.type==="bottom"&&b.type==="top") bis.push({direction:"up",start:a.price,end:b.price});
            else if(a.type==="top"&&b.type==="bottom") bis.push({direction:"down",start:a.price,end:b.price});
          }
          if(bis.length<2) return "ranging";
          const last=bis[bis.length-1],prev=bis[bis.length-3]??bis[0];
          if(last.direction==="up"&&last.end>prev.end) return "bullish";
          if(last.direction==="down"&&last.end<prev.end) return "bearish";
          return "ranging";
        }
        function calcVolumeProfile(candles: Candle[],bins=20) {
          const pMin=Math.min(...candles.map(c=>c.low)),pMax=Math.max(...candles.map(c=>c.high));
          const bSize=(pMax-pMin)/bins;
          const vBins: {price:number;volume:number;isBull:boolean}[]=[];
          for (let b=0;b<bins;b++) {
            const bLow=pMin+b*bSize,bHigh=bLow+bSize,bMid=(bLow+bHigh)/2;
            let vol=0,bVol=0;
            for (const c of candles) {
              const ov=Math.min(c.high,bHigh)-Math.max(c.low,bLow);
              if(ov>0) { const f=ov/(c.high-c.low||1); vol+=c.volume*f; if(c.close>c.open)bVol+=c.volume*f; }
            }
            vBins.push({price:bMid,volume:vol,isBull:bVol>vol*0.5});
          }
          const poc=vBins.reduce((a,b)=>a.volume>b.volume?a:b);
          const sorted=[...vBins].sort((a,b)=>b.volume-a.volume);
          const total=sorted.reduce((s,b)=>s+b.volume,0);
          let cumVol=0; const vahBins: number[]=[];
          for (const bin of sorted) { cumVol+=bin.volume; if(cumVol/total<=0.7)vahBins.push(bin.price); }
          return { poc:poc.price, vah:vahBins.length>0?Math.max(...vahBins):pMax, val:vahBins.length>0?Math.min(...vahBins):pMin, bins:vBins };
        }
        const results = await Promise.allSettled(SYMBOLS.map(async (sym) => {
          try {
            const candles = await fetchCandles(sym,bar,100);
            if(candles.length<50) throw new Error("K線不足");
            const close=candles[candles.length-1].close;
            const closes=candles.map(c=>c.close);
            const e20=emaArr(closes,20),e50=emaArr(closes,50);
            const ema20=e20[e20.length-1],ema50=e50[e50.length-1];
            const rsi=rsiLast(closes),macdH=macdHistLast(closes),adx=adxLast(candles);
            const boll=bollingerLast(closes);
            const smcStr=detectSmcStr(candles,close,ema50);
            const liq=detectLiqSweep(candles,close);
            const chanTrend=calcChanTrend(candles);
            const vp=calcVolumeProfile(candles.slice(-50));
            const prev24=candles[Math.max(0,candles.length-25)];
            const change24h=prev24?((close-prev24.close)/prev24.close)*100:0;
            let score=50;
            if(close>ema20)score+=8;else score-=8;
            if(close>ema50)score+=7;else score-=7;
            if(rsi>55&&rsi<75)score+=8;else if(rsi<45&&rsi>25)score-=8;else if(rsi>=75)score-=5;else if(rsi<=25)score+=5;
            if(macdH>0)score+=7;else score-=7;
            if(smcStr==="bullish")score+=10;else if(smcStr==="bearish")score-=10;
            if(chanTrend==="bullish")score+=10;else if(chanTrend==="bearish")score-=10;
            score=Math.max(0,Math.min(100,score));
            const direction: "long"|"short"|"neutral"=score>=62?"long":score<=38?"short":"neutral";
            return { symbol:sym,coin:sym.replace("USDT",""),close,change24h,rsi,macd_hist:macdH,adx,ema20,ema50,bb_percent:boll.percent_b,bb_bandwidth:boll.bandwidth,smc_structure:smcStr,liq_sweep_bsl:liq.bslSwept,liq_sweep_ssl:liq.sslSwept,chan_trend:chanTrend,score,direction,volume_profile:vp,scanned_at:Date.now() };
          } catch(e) { return { symbol:sym,coin:sym.replace("USDT",""),close:0,change24h:0,rsi:50,macd_hist:0,adx:20,ema20:0,ema50:0,bb_percent:0.5,bb_bandwidth:5,smc_structure:"ranging",liq_sweep_bsl:false,liq_sweep_ssl:false,chan_trend:"ranging" as const,score:50,direction:"neutral" as const,volume_profile:{poc:0,vah:0,val:0,bins:[]},scanned_at:Date.now(),error:String(e) }; }
        }));
        return results.map(r=>r.status==="fulfilled"?r.value:{symbol:"",coin:"",close:0,change24h:0,rsi:50,macd_hist:0,adx:20,ema20:0,ema50:0,bb_percent:0.5,bb_bandwidth:5,smc_structure:"ranging",liq_sweep_bsl:false,liq_sweep_ssl:false,chan_trend:"ranging" as const,score:50,direction:"neutral" as const,volume_profile:{poc:0,vah:0,val:0,bins:[]},scanned_at:Date.now()});
      }),
  }),

  // ── 市場情緒熱力圖（Heatmap）──
  heatmap: router({
    getMarketOverview: publicProcedure
      .input(z.object({ timeframe: z.enum(["1H","4H","1D"]).default("4H") }))
      .query(async ({ input }) => {
        const SYMBOLS=["BTCUSDT","ETHUSDT","SOLUSDT","BNBUSDT","XRPUSDT","ADAUSDT","DOGEUSDT","AVAXUSDT","DOTUSDT","LINKUSDT"];
        const bar=input.timeframe;
        function rsiLast(closes: number[],period=14): number {
          if(closes.length<period+1) return 50;
          let g=0,l=0;
          for(let i=closes.length-period;i<closes.length;i++){const d=closes[i]-closes[i-1];if(d>0)g+=d;else l-=d;}
          return 100-100/(1+(l===0?100:g/l));
        }
        function emaArr(data: number[],period: number): number[] {
          const k=2/(period+1);const result: number[]=[];let prev=data[0];
          for(const v of data){prev=v*k+prev*(1-k);result.push(prev);}return result;
        }
        const results=await Promise.allSettled(SYMBOLS.map(async(sym)=>{
          try {
            const candles=await fetchCandles(sym,bar,100);
            if(candles.length<20) throw new Error("K線不足");
            const close=candles[candles.length-1].close;
            const closes=candles.map(c=>c.close);
            const rsi=rsiLast(closes);
            const e20=emaArr(closes,20),e50=emaArr(closes,50);
            const ema20=e20[e20.length-1],ema50=e50[e50.length-1];
            const change1h=candles.length>=2?((close-candles[candles.length-2].close)/candles[candles.length-2].close)*100:0;
            const change24h=candles.length>=25?((close-candles[candles.length-25].close)/candles[candles.length-25].close)*100:0;
            const change7d=candles.length>=43?((close-candles[candles.length-43].close)/candles[candles.length-43].close)*100:0;
            const vol5=candles.slice(-5).reduce((s,c)=>s+c.volume,0)/5;
            const vol20=candles.slice(-20).reduce((s,c)=>s+c.volume,0)/20;
            const volTrend=vol5>vol20*1.2?"increasing":vol5<vol20*0.8?"decreasing":"neutral";
            let score=50;
            if(close>ema20)score+=10;else score-=10;
            if(close>ema50)score+=10;else score-=10;
            if(rsi>55&&rsi<75)score+=10;else if(rsi<45&&rsi>25)score-=10;else if(rsi>=75)score-=5;else if(rsi<=25)score+=5;
            if(change24h>2)score+=10;else if(change24h<-2)score-=10;
            score=Math.max(0,Math.min(100,score));
            const sentiment: "strong_bull"|"bull"|"neutral"|"bear"|"strong_bear"=score>=75?"strong_bull":score>=60?"bull":score>=40?"neutral":score>=25?"bear":"strong_bear";
            return {symbol:sym,coin:sym.replace("USDT",""),close,rsi,ema20,ema50,change1h,change24h,change7d,vol_trend:volTrend,score,sentiment};
          } catch { return {symbol:sym,coin:sym.replace("USDT",""),close:0,rsi:50,ema20:0,ema50:0,change1h:0,change24h:0,change7d:0,vol_trend:"neutral" as const,score:50,sentiment:"neutral" as const}; }
        }));
        const data=results.map(r=>r.status==="fulfilled"?r.value:{symbol:"",coin:"",close:0,rsi:50,ema20:0,ema50:0,change1h:0,change24h:0,change7d:0,vol_trend:"neutral" as const,score:50,sentiment:"neutral" as const});
        const bullCount=data.filter(d=>d.sentiment==="strong_bull"||d.sentiment==="bull").length;
        const bearCount=data.filter(d=>d.sentiment==="strong_bear"||d.sentiment==="bear").length;
        const avgScore=data.reduce((s,d)=>s+d.score,0)/data.length;
        const avgRsi=data.reduce((s,d)=>s+d.rsi,0)/data.length;
        return { coins:data, market_summary:{ bull_count:bullCount, bear_count:bearCount, neutral_count:data.length-bullCount-bearCount, avg_score:Math.round(avgScore), avg_rsi:Math.round(avgRsi*10)/10, market_sentiment:avgScore>=65?"bull_market":avgScore<=35?"bear_market":"mixed" }, scanned_at:Date.now() };
      }),
  }),

  // ── 自訂警報系統（Alerts）──
  alerts: router({
    checkAlerts: publicProcedure
      .input(z.object({
        alerts: z.array(z.object({
          id: z.string(),
          symbol: z.string(),
          condition: z.enum(["price_above","price_below","rsi_above","rsi_below","macd_cross_up","macd_cross_down","bb_squeeze","volume_spike","smc_bos","fvg_touch"]),
          value: z.number().optional(),
          enabled: z.boolean().default(true),
        }))
      }))
      .mutation(async ({ input }) => {
        const triggered: {id:string;symbol:string;condition:string;message:string;price:number;time:number}[]=[];
        function rsiLast(closes: number[],period=14): number {
          if(closes.length<period+1) return 50;
          let g=0,l=0;
          for(let i=closes.length-period;i<closes.length;i++){const d=closes[i]-closes[i-1];if(d>0)g+=d;else l-=d;}
          return 100-100/(1+(l===0?100:g/l));
        }
        function macdHistFn(closes: number[]): {cur:number;prev:number} {
          const k12=2/13,k26=2/27,k9=2/10;
          let e12=closes[0],e26=closes[0],sig=0;
          for(const c of closes){e12=c*k12+e12*(1-k12);e26=c*k26+e26*(1-k26);}
          const m=e12-e26;sig=m*k9+sig*(1-k9);
          let e12p=closes[0],e26p=closes[0],sigp=0;
          for(const c of closes.slice(0,-1)){e12p=c*k12+e12p*(1-k12);e26p=c*k26+e26p*(1-k26);}
          const mp=e12p-e26p;sigp=mp*k9+sigp*(1-k9);
          return {cur:m-sig,prev:mp-sigp};
        }
        function bbBandwidth(closes: number[],period=20,mult=2): number {
          const sl=closes.slice(-period),mid=sl.reduce((a,b)=>a+b,0)/period;
          const std=Math.sqrt(sl.reduce((s,v)=>s+(v-mid)**2,0)/period);
          return(mult*2*std)/mid*100;
        }
        const enabledAlerts=input.alerts.filter(a=>a.enabled);
        const uniqueSyms=Array.from(new Set(enabledAlerts.map(a=>a.symbol)));
        const candleMap=new Map<string,Candle[]>();
        await Promise.allSettled(uniqueSyms.map(async(sym)=>{
          try{const c=await fetchCandles(sym,"1H",50);candleMap.set(sym,c);}catch{}
        }));
        for(const alert of enabledAlerts) {
          const candles=candleMap.get(alert.symbol);
          if(!candles||candles.length<20) continue;
          const close=candles[candles.length-1].close;
          const closes=candles.map(c=>c.close);
          const rsi=rsiLast(closes);
          const {cur:hist,prev:prevHist}=macdHistFn(closes);
          const bw=bbBandwidth(closes);
          const vol5=candles.slice(-5).reduce((s,c)=>s+c.volume,0)/5;
          const vol20=candles.slice(-20).reduce((s,c)=>s+c.volume,0)/20;
          let fired=false,msg="";
          switch(alert.condition) {
            case "price_above": if(alert.value&&close>alert.value){fired=true;msg=`${alert.symbol} 價格突破 ${alert.value.toFixed(2)}`;} break;
            case "price_below": if(alert.value&&close<alert.value){fired=true;msg=`${alert.symbol} 價格跌破 ${alert.value.toFixed(2)}`;} break;
            case "rsi_above": if(alert.value&&rsi>alert.value){fired=true;msg=`${alert.symbol} RSI(${rsi.toFixed(1)}) 超過 ${alert.value}`;} break;
            case "rsi_below": if(alert.value&&rsi<alert.value){fired=true;msg=`${alert.symbol} RSI(${rsi.toFixed(1)}) 低於 ${alert.value}`;} break;
            case "macd_cross_up": if(prevHist<0&&hist>0){fired=true;msg=`${alert.symbol} MACD 金叉（柱狀圖轉正）`;} break;
            case "macd_cross_down": if(prevHist>0&&hist<0){fired=true;msg=`${alert.symbol} MACD 死叉（柱狀圖轉負）`;} break;
            case "bb_squeeze": if(bw<3){fired=true;msg=`${alert.symbol} 布林帶收窄(BW=${bw.toFixed(2)}%)，即將爆發`;} break;
            case "volume_spike": if(vol5>vol20*2){fired=true;msg=`${alert.symbol} 成交量爆升(${(vol5/vol20).toFixed(1)}x均量)`;} break;
            case "smc_bos": {
              const r10=candles.slice(-10);
              const pH=Math.max(...candles.slice(-30,-10).map(c=>c.high));
              const pL=Math.min(...candles.slice(-30,-10).map(c=>c.low));
              if(r10.some(c=>c.close>pH)){fired=true;msg=`${alert.symbol} SMC BOS 突破前高(${pH.toFixed(2)})`; }
              else if(r10.some(c=>c.close<pL)){fired=true;msg=`${alert.symbol} SMC BOS 跌破前低(${pL.toFixed(2)})`; }
              break;
            }
            case "fvg_touch": {
              let touched=false;
              for(let i=1;i<candles.length-1;i++) {
                const prev=candles[i-1],next=candles[i+1];
                if(prev.high<next.low){const mid=(prev.high+next.low)/2;if(Math.abs(close-mid)/close<0.005){touched=true;msg=`${alert.symbol} 觸及多方FVG(${mid.toFixed(2)})`;break;}}
                if(prev.low>next.high){const mid=(prev.low+next.high)/2;if(Math.abs(close-mid)/close<0.005){touched=true;msg=`${alert.symbol} 觸及空方FVG(${mid.toFixed(2)})`;break;}}
              }
              if(touched) fired=true;
              break;
            }
          }
          if(fired) triggered.push({id:alert.id,symbol:alert.symbol,condition:alert.condition,message:msg,price:close,time:Date.now()});
        }
        return {triggered,checked_at:Date.now()};
      }),

    // ── 多條件組合警報（Phase 4 新增）──
    checkCompositeAlerts: publicProcedure
      .input(z.object({
        compositeAlerts: z.array(z.object({
          id: z.string(),
          symbol: z.string(),
          label: z.string(),
          enabled: z.boolean().default(true),
          logic: z.enum(["AND", "OR"]).default("AND"),
          conditions: z.array(z.object({
            condition: z.enum(["price_above","price_below","rsi_above","rsi_below","macd_cross_up","macd_cross_down","bb_squeeze","volume_spike","smc_bos","fvg_touch"]),
            value: z.number().optional(),
          })).min(1).max(5),
        }))
      }))
      .mutation(async ({ input }) => {
        const triggered: {id:string;symbol:string;label:string;message:string;price:number;time:number;matchedConditions:string[]}[]=[];
        function rsiLast(closes: number[],period=14): number {
          if(closes.length<period+1) return 50;
          let g=0,l=0;
          for(let i=closes.length-period;i<closes.length;i++){const d=closes[i]-closes[i-1];if(d>0)g+=d;else l-=d;}
          return 100-100/(1+(l===0?100:g/l));
        }
        function macdHistFn(closes: number[]): {cur:number;prev:number} {
          const k12=2/13,k26=2/27,k9=2/10;
          let e12=closes[0],e26=closes[0],sig=0;
          for(const c of closes){e12=c*k12+e12*(1-k12);e26=c*k26+e26*(1-k26);}
          const m=e12-e26;sig=m*k9+sig*(1-k9);
          let e12p=closes[0],e26p=closes[0],sigp=0;
          for(const c of closes.slice(0,-1)){e12p=c*k12+e12p*(1-k12);e26p=c*k26+e26p*(1-k26);}
          const mp=e12p-e26p;sigp=mp*k9+sigp*(1-k9);
          return {cur:m-sig,prev:mp-sigp};
        }
        function bbBandwidth(closes: number[],period=20,mult=2): number {
          const sl=closes.slice(-period),mid=sl.reduce((a,b)=>a+b,0)/period;
          const std=Math.sqrt(sl.reduce((s,v)=>s+(v-mid)**2,0)/period);
          return(mult*2*std)/mid*100;
        }
        function evalCondition(cond: {condition:string;value?:number}, candles: Candle[]): {fired:boolean;msg:string} {
          const close=candles[candles.length-1].close;
          const closes=candles.map(c=>c.close);
          const rsi=rsiLast(closes);
          const {cur:hist,prev:prevHist}=macdHistFn(closes);
          const bw=bbBandwidth(closes);
          const vol5=candles.slice(-5).reduce((s,c)=>s+c.volume,0)/5;
          const vol20=candles.slice(-20).reduce((s,c)=>s+c.volume,0)/20;
          switch(cond.condition) {
            case "price_above": if(cond.value&&close>cond.value) return {fired:true,msg:`價格突破 ${cond.value.toFixed(2)}`}; break;
            case "price_below": if(cond.value&&close<cond.value) return {fired:true,msg:`價格跌破 ${cond.value.toFixed(2)}`}; break;
            case "rsi_above": if(cond.value&&rsi>cond.value) return {fired:true,msg:`RSI(${rsi.toFixed(1)})>${cond.value}`}; break;
            case "rsi_below": if(cond.value&&rsi<cond.value) return {fired:true,msg:`RSI(${rsi.toFixed(1)})<${cond.value}`}; break;
            case "macd_cross_up": if(prevHist<0&&hist>0) return {fired:true,msg:`MACD 金叉`}; break;
            case "macd_cross_down": if(prevHist>0&&hist<0) return {fired:true,msg:`MACD 死叉`}; break;
            case "bb_squeeze": if(bw<3) return {fired:true,msg:`布林帶收窄(${bw.toFixed(2)}%)`}; break;
            case "volume_spike": if(vol5>vol20*2) return {fired:true,msg:`成交量爆升(${(vol5/vol20).toFixed(1)}x)`}; break;
            case "smc_bos": {
              const r10=candles.slice(-10);
              const pH=Math.max(...candles.slice(-30,-10).map(c=>c.high));
              const pL=Math.min(...candles.slice(-30,-10).map(c=>c.low));
              if(r10.some(c=>c.close>pH)) return {fired:true,msg:`SMC BOS 突破前高(${pH.toFixed(2)})`};
              if(r10.some(c=>c.close<pL)) return {fired:true,msg:`SMC BOS 跌破前低(${pL.toFixed(2)})`};
              break;
            }
            case "fvg_touch": {
              for(let i=1;i<candles.length-1;i++) {
                const prev=candles[i-1],next=candles[i+1];
                if(prev.high<next.low){const mid=(prev.high+next.low)/2;if(Math.abs(close-mid)/close<0.005) return {fired:true,msg:`觸及多方FVG(${mid.toFixed(2)})`};}
                if(prev.low>next.high){const mid=(prev.low+next.high)/2;if(Math.abs(close-mid)/close<0.005) return {fired:true,msg:`觸及空方FVG(${mid.toFixed(2)})`};}
              }
              break;
            }
          }
          return {fired:false,msg:""};
        }
        const enabledAlerts=input.compositeAlerts.filter(a=>a.enabled);
        const uniqueSyms=Array.from(new Set(enabledAlerts.map(a=>a.symbol)));
        const candleMap=new Map<string,Candle[]>();
        await Promise.allSettled(uniqueSyms.map(async(sym)=>{
          try{const c=await fetchCandles(sym,"1H",50);candleMap.set(sym,c);}catch{}
        }));
        for(const alert of enabledAlerts) {
          const candles=candleMap.get(alert.symbol);
          if(!candles||candles.length<20) continue;
          const close=candles[candles.length-1].close;
          const results=alert.conditions.map(c=>evalCondition(c,candles));
          const matchedConditions=results.filter(r=>r.fired).map(r=>r.msg);
          const fired=alert.logic==="AND"
            ?results.every(r=>r.fired)
            :results.some(r=>r.fired);
          if(fired) {
            const msg=`${alert.symbol} [${alert.logic}] ${matchedConditions.join(" + ")}`;
            triggered.push({id:alert.id,symbol:alert.symbol,label:alert.label,message:msg,price:close,time:Date.now(),matchedConditions});
          }
        }
        return {triggered,checked_at:Date.now()};
      }),
  }),

  // ── Widget 偏好（加入 Zod 輸入驗證）──
  widgets: router({
    getPrefs: publicProcedure
      .input(z.object({ openId: z.string().optional() }))
      .query(async ({ input }): Promise<string[] | null> => {
        if (!input.openId) return null;
        return getWidgetPrefs(input.openId);
      }),

    savePrefs: publicProcedure
      .input(
        z.object({
          openId:    z.string().min(1),
          widgetIds: z.array(z.string().min(1)).max(50),
        })
      )
      .mutation(async ({ input }) => {
        const result = WidgetPrefsSchema.safeParse(input);
        if (!result.success) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Widget 偏好格式錯誤：${result.error.message}`,
          });
        }
        await saveWidgetPrefs(result.data.openId, result.data.widgetIds);
        return { success: true };
      }),
  }),

  // ── 熊貓策略面板（@bh1908 熊敖策略）──
  panda: router({
    scan: publicProcedure
      .input(z.object({
        symbol: z.string().default("BTCUSDT"),
        timeframe: z.enum(["1H", "4H", "1D"]).default("4H"),
      }))
      .mutation(async ({ input }) => {
        const { runPandaScanV54 } = await import("./utils/pandaStrategy.js");
        const sym = normalizeSymbol(input.symbol);
        const tfMap: Record<string, string> = { "1H": "1h", "4H": "4h", "1D": "1d" };
        const htfMap: Record<string, string> = { "1H": "4h", "4H": "1d", "1D": "1w" };
        const ltfBar = tfMap[input.timeframe] ?? "4h";
        const htfBar = htfMap[input.timeframe] ?? "1d";
        // v5.4: Vegas 雙通道需要 700+ 根 K 棒，HTF 取 200 根，LTF 取 800 根
        const [ltfCandles, htfCandles] = await Promise.all([
          fetchCandles(sym, ltfBar, 800),
          fetchCandles(sym, htfBar, 200),
        ]);
        return runPandaScanV54(sym, htfCandles as any, ltfCandles as any);
      }),

    backtest: publicProcedure
      .input(z.object({
        symbol: z.string().default("BTCUSDT"),
        timeframe: z.enum(["1H", "4H", "1D"]).default("4H"),
        minScore: z.number().min(0).max(100).default(55),
      }))
      .mutation(async ({ input }) => {
        const { runPandaBacktest } = await import("./utils/pandaStrategy.js");
        const sym = normalizeSymbol(input.symbol);
        const tfMap: Record<string, string> = { "1H": "1h", "4H": "4h", "1D": "1d" };
        const htfMap: Record<string, string> = { "1H": "4h", "4H": "1d", "1D": "1w" };
        const ltfBar = tfMap[input.timeframe] ?? "4h";
        const htfBar = htfMap[input.timeframe] ?? "1d";
        const [ltfCandles, htfCandles] = await Promise.all([
          fetchCandles(sym, ltfBar, 500),
          fetchCandles(sym, htfBar, 200),
        ]);
        return runPandaBacktest(sym, htfCandles as any, ltfCandles as any, input.minScore);
      }),
  }),
});

export type AppRouter = typeof appRouter;
