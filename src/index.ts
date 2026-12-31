import "./config/env.js";
import express from "express";
import http from "http";
import { Server } from "socket.io";
import cors from "cors";
import rateLimit from "express-rate-limit";
import requestIp from "request-ip";
import cookieParser from "cookie-parser";
import morgan from "morgan";
import compression from "compression";
import { corsOriginValidator, getConfiguredOrigins } from "./config/cors.js";
import { socketLogger } from "./utils/socketLogger.js";

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader(
    "Permissions-Policy",
    "camera=(self), microphone=(), geolocation=()",
  );
  if (process.env.NODE_ENV === "production") {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  }
  next();
});

const httpServer = http.createServer(app);

app.use(compression());

const morganFormat = process.env.NODE_ENV === "production" ? "combined" : "dev";
app.use(morgan(morganFormat));

const configuredOrigins = getConfiguredOrigins();
console.log("Allowed Origins:", configuredOrigins);

const io = new Server(httpServer, {
  pingTimeout: 25000,
  pingInterval: 20000,
  cors: {
    origin: corsOriginValidator,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  },
  connectTimeout: 15000,
  transports: ["websocket", "polling"],
});

app.set("io", io);

app.use(
  cors({
    origin: corsOriginValidator,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  }),
);
app.use(requestIp.mw());

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => requestIp.getClientIp(req) || "unknown",
  skip: (req) => req.method === "OPTIONS",
});

app.use(limiter);
app.use(express.json({ limit: "16kb" }));
app.use(express.urlencoded({ extended: true, limit: "16kb" }));
app.use(
  express.static("public", {
    maxAge: "1d",
  }),
);
app.use(cookieParser());

import { csrfOriginCheck } from "./middleware/auth.js";
app.use(csrfOriginCheck);

app.get("/api/v1/ping", (req, res) => {
  res.status(200).json({
    status: "ok",
    message: "pong",
    timestamp: Date.now(),
  });
});

app.get("/api/v1/health", async (_req, res) => {
  const dbHealthy = await checkDatabaseHealth();
  res.status(dbHealthy ? 200 : 503).json({
    status: dbHealthy ? "ok" : "degraded",
    database: dbHealthy ? "connected" : "disconnected",
    timestamp: new Date().toISOString(),
  });
});

app.get("/", (req, res) => {
  res.status(200).json({
    status: "ok",
    message: "Server is running",
    timestamp: new Date().toISOString(),
  });
});

// Routes
import authRouter from "./routes/auth.js";
import adminRouter from "./routes/admin.js";
import superAdminRouter from "./routes/superAdmin.js";
import chatRouter from "./routes/chat.js";
import messageRouter from "./routes/message.js";
import attachmentRouter from "./routes/attachment.js";
import paymentRouter from "./routes/payment.js";
import profileRouter from "./routes/profile.js";
import usersRouter from "./routes/users.js";
import notificationsRouter from "./routes/notifications.js";
import worksRouter from "./routes/works.js";
import {
  checkDatabaseHealth,
  disconnectPrisma,
  ensureWhatsappOtpSchema,
} from "./database/prisma.js";
import { restoreConnectedWhatsappSessions } from "./services/whatsapp/whatsappManager.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { initializeSocketIO } from "./socket/index.js";

initializeSocketIO(io);

// API Routes
app.use("/api/v1/auth", authRouter);
app.use("/api/v1/admin", adminRouter);
app.use("/api/v1/super-admin", superAdminRouter);
app.use("/api/v1/chats", chatRouter);
app.use("/api/v1/messages", messageRouter);
app.use("/api/v1/attachments", attachmentRouter);
app.use("/api/v1/payments", paymentRouter);
app.use("/api/v1/profile", profileRouter);
app.use("/api/v1/users", usersRouter);
app.use("/api/v1/notifications", notificationsRouter);
app.use("/api/v1/works", worksRouter);

app.use(errorHandler);

const PORT = process.env.PORT || 8000;

(async (): Promise<void> => {
  try {
    const pgHealthy = await checkDatabaseHealth();
    if (!pgHealthy) {
      console.error("Neon PostgreSQL health check failed on startup.");
      process.exit(1);
    }
    console.log("Neon PostgreSQL connected successfully");
    await ensureWhatsappOtpSchema();

    httpServer.listen(PORT, () => {
      console.log(`Server is running on http://localhost:${PORT}`);
      void restoreConnectedWhatsappSessions();
    });
  } catch (error) {
    console.error("Server startup failed:", error);
    process.exit(1);
  }
})();

const shutdown = async () => {
  socketLogger.info("server_shutdown");
  io.close();
  httpServer.close();
  await disconnectPrisma();
  process.exit(0);
};

process.on("unhandledRejection", (reason) => {
  socketLogger.error("unhandled_rejection", {
    error: reason instanceof Error ? reason.message : String(reason),
  });
});

process.on("uncaughtException", (err) => {
  socketLogger.error("uncaught_exception", {
    error: err instanceof Error ? err.message : String(err),
  });
});

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
