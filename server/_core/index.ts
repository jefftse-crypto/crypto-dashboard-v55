import "dotenv/config";
import express from "express";
import { createServer } from "http";
import net from "net";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerOAuthRoutes } from "./oauth";
import { appRouter } from "../routers";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { initWebSocketServer, getWsServerStats } from "../wsServer";

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function startServer() {
  const app = express();
  const server = createServer(app);
  // Configure body parser with larger size limit for file uploads
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  // OAuth callback under /api/oauth/callback
  registerOAuthRoutes(app);

  // 健康檢查端點（Phase 7 更新：加入 WebSocket 狀態）
  const healthHandler = (_req: express.Request, res: express.Response) => {
    const wsStats = getWsServerStats();
    res.json({
      status: "ok",
      uptime: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      version: "7.0",
      model: process.env.OPENAI_MODEL || "claude-opus-4-6",
      ws: {
        clients: wsStats.clientCount,
        market_data_connected: wsStats.marketDataConnected,
        provider: wsStats.provider,
        subscribed_symbols: wsStats.subscribedSymbols,
        last_update_ts: wsStats.lastUpdateTs,
        last_error: wsStats.lastError,
      },
    });
  };
  app.get("/health", healthHandler);
  app.get("/api/health", healthHandler);

  // tRPC API
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    })
  );

  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  const preferredPort = parseInt(process.env.PORT || "3000");
  const port = await findAvailablePort(preferredPort);

  if (port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  server.listen(port, () => {
    console.log(`Server running on http://localhost:${port}/`);
    // Phase 7：初始化 WebSocket 伺服器（在 HTTP 伺服器啟動後）
    initWebSocketServer(server);
    console.log(`WebSocket server ready at ws://localhost:${port}/ws`);
  });
}

startServer().catch(console.error);
