/**
 * useDashboardWebSocket.ts — Phase 7
 *
 * 連接後端 /ws WebSocket 伺服器，訂閱多幣種即時 ticker。
 *
 * 特性：
 * - 自動重連（指數退避，最大 30 秒）
 * - 支援動態更新訂閱幣種列表
 * - 心跳 ping/pong 保持連接
 * - 以後端提供的市場資料狀態為準，不再直連受限環境下容易失敗的第三方 WebSocket
 */

import { useState, useEffect, useRef, useCallback } from "react";

export interface TickerData {
  symbol: string;
  price: number;
  change24h: number;
  high24h: number;
  low24h: number;
  volume24h: number;
  ts: number;
}

interface UseDashboardWebSocketOptions {
  symbols: string[];
  enabled?: boolean;
  fallbackToBinance?: boolean;
}

interface DashboardWsState {
  tickers: Map<string, TickerData>;
  status: "connecting" | "connected" | "disconnected" | "error" | "fallback";
  isLive: boolean;
  latency: number | null;
  provider: "kraken_polling" | "none" | null;
  lastUpdateTs: number | null;
  message: string | null;
}

interface StatusMessage {
  type: "status";
  connected: boolean;
  subscribedSymbols: string[];
  clientCount: number;
  provider?: "kraken_polling" | "none";
  marketDataConnected?: boolean;
  lastUpdateTs?: number | null;
  message?: string | null;
}

const PING_INTERVAL = 25_000;
const MAX_RECONNECT_DELAY = 30_000;

function getWsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = window.location.host;
  return `${proto}//${host}/ws`;
}

export function useDashboardWebSocket({
  symbols,
  enabled = true,
  fallbackToBinance = false,
}: UseDashboardWebSocketOptions): DashboardWsState {
  const [state, setState] = useState<DashboardWsState>({
    tickers: new Map(),
    status: "disconnected",
    isLive: false,
    latency: null,
    provider: null,
    lastUpdateTs: null,
    message: null,
  });

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const reconnectCountRef = useRef(0);
  const mountedRef = useRef(true);
  const symbolsRef = useRef<string[]>(symbols);
  const pingTimeRef = useRef<number | null>(null);

  useEffect(() => {
    symbolsRef.current = symbols;
  }, [symbols]);

  const startPing = useCallback((ws: WebSocket) => {
    if (pingTimerRef.current) clearInterval(pingTimerRef.current);
    pingTimerRef.current = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        pingTimeRef.current = Date.now();
        try {
          ws.send(JSON.stringify({ type: "ping" }));
        } catch {}
      }
    }, PING_INTERVAL);
  }, []);

  const subscribe = useCallback((ws: WebSocket, syms: string[]) => {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "subscribe", symbols: syms }));
      } catch {}
    }
  }, []);

  const applyStatusMessage = useCallback((msg: StatusMessage) => {
    setState((prev) => ({
      ...prev,
      status: msg.connected ? (msg.marketDataConnected ? "connected" : "fallback") : "error",
      isLive: !!msg.marketDataConnected,
      provider: msg.provider ?? prev.provider,
      lastUpdateTs: msg.lastUpdateTs ?? null,
      message: msg.message ?? null,
    }));
  }, []);

  const connect = useCallback(() => {
    if (!enabled || !mountedRef.current) return;

    const url = getWsUrl();
    setState((prev) => ({ ...prev, status: "connecting", message: null }));

    try {
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!mountedRef.current) return;
        reconnectCountRef.current = 0;
        setState((prev) => ({ ...prev, status: "connected" }));
        subscribe(ws, symbolsRef.current);
        startPing(ws);
      };

      ws.onmessage = (event) => {
        if (!mountedRef.current) return;
        try {
          const msg = JSON.parse(event.data as string);

          switch (msg.type) {
            case "ticker": {
              const ticker: TickerData = {
                symbol: msg.symbol,
                price: msg.price,
                change24h: msg.change24h ?? 0,
                high24h: msg.high24h ?? msg.price,
                low24h: msg.low24h ?? msg.price,
                volume24h: msg.volume24h ?? 0,
                ts: msg.ts ?? Date.now(),
              };
              setState((prev) => {
                const newTickers = new Map(prev.tickers);
                newTickers.set(ticker.symbol, ticker);
                return {
                  ...prev,
                  tickers: newTickers,
                  isLive: true,
                  status: "connected",
                  lastUpdateTs: ticker.ts,
                  message: null,
                };
              });
              break;
            }

            case "pong": {
              if (pingTimeRef.current !== null) {
                const latency = Date.now() - pingTimeRef.current;
                pingTimeRef.current = null;
                setState((prev) => ({ ...prev, latency }));
              }
              break;
            }

            case "status": {
              applyStatusMessage(msg as StatusMessage);
              break;
            }
          }
        } catch {}
      };

      ws.onerror = () => {
        if (!mountedRef.current) return;
        setState((prev) => ({
          ...prev,
          status: "error",
          isLive: false,
          message: fallbackToBinance
            ? "即時連線異常，已停用第三方直連回退以避免受限環境反覆失敗。"
            : "即時連線異常，系統將自動重試。",
        }));
      };

      ws.onclose = () => {
        if (!mountedRef.current) return;
        wsRef.current = null;
        if (pingTimerRef.current) clearInterval(pingTimerRef.current);
        setState((prev) => ({
          ...prev,
          status: "disconnected",
          isLive: false,
          message: prev.message ?? "即時連線已中斷，系統正在重連。",
        }));

        const delay = Math.min(1000 * Math.pow(2, reconnectCountRef.current), MAX_RECONNECT_DELAY);
        reconnectCountRef.current++;
        reconnectTimerRef.current = setTimeout(() => {
          if (mountedRef.current) connect();
        }, delay);
      };
    } catch {
      setState((prev) => ({
        ...prev,
        status: "error",
        isLive: false,
        message: "即時連線初始化失敗。",
      }));
    }
  }, [enabled, subscribe, startPing, applyStatusMessage, fallbackToBinance]);

  useEffect(() => {
    mountedRef.current = true;
    if (enabled) connect();

    return () => {
      mountedRef.current = false;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (pingTimerRef.current) clearInterval(pingTimerRef.current);
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.onerror = null;
        wsRef.current.onmessage = null;
        try {
          wsRef.current.close();
        } catch {}
        wsRef.current = null;
      }
    };
  }, [connect, enabled]);

  useEffect(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      subscribe(ws, symbols);
    }
  }, [symbols, subscribe]);

  return state;
}

export function useLiveTicker(symbol: string, enabled = true) {
  const { tickers, status, isLive, latency, provider, lastUpdateTs, message } = useDashboardWebSocket({
    symbols: enabled ? [symbol] : [],
    enabled,
  });

  const ticker = tickers.get(symbol);

  return {
    livePrice: ticker?.price ?? null,
    change24h: ticker?.change24h ?? null,
    high24h: ticker?.high24h ?? null,
    low24h: ticker?.low24h ?? null,
    volume24h: ticker?.volume24h ?? null,
    isLive,
    status,
    latency,
    provider,
    lastUpdateTs,
    message,
  };
}
