import crypto from "crypto";
import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  fetchLatestBaileysVersion,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
  type WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import { prisma } from "../../database/prisma.js";

export type WhatsappStatusSummary = {
  connected: boolean;
  status: "DISCONNECTED" | "CONNECTING" | "CONNECTED";
  phoneNumber: string | null;
  displayName: string | null;
  qrDataUrl: string | null;
  lastConnectedAt: string | null;
  lastError: string | null;
};

type StoredAuthData = {
  creds: AuthenticationCreds;
  keys: Record<string, Record<string, unknown>>;
};

type AdminWaRuntime = {
  sock: WASocket | null;
  status: "DISCONNECTED" | "CONNECTING" | "CONNECTED";
  phoneNumber: string | null;
  displayName: string | null;
  qrDataUrl: string | null;
  lastConnectedAt: Date | null;
  lastError: string | null;
  manualDisconnect: boolean;
  reconnectTimer: NodeJS.Timeout | null;
  connectingPromise: Promise<void> | null;
};

const runtimes = new Map<string, AdminWaRuntime>();
const silentLogger = pino({ level: "silent" });

function getOrCreateRuntime(adminId: string): AdminWaRuntime {
  let rt = runtimes.get(adminId);
  if (!rt) {
    rt = {
      sock: null,
      status: "DISCONNECTED",
      phoneNumber: null,
      displayName: null,
      qrDataUrl: null,
      lastConnectedAt: null,
      lastError: null,
      manualDisconnect: false,
      reconnectTimer: null,
      connectingPromise: null,
    };
    runtimes.set(adminId, rt);
  }
  return rt;
}

export function normalizeIndianPhone(input: string): string {
  const digits = input.replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) {
    return `+91${digits.slice(1)}`;
  }
  if (digits.length === 12 && digits.startsWith("91")) {
    return `+${digits}`;
  }
  if (digits.length >= 10 && digits.length <= 15) {
    return `+${digits}`;
  }
  return "";
}

export function toWhatsappJid(normalizedPhone: string): string {
  const digits = normalizedPhone.replace(/\D/g, "");
  return `${digits}@s.whatsapp.net`;
}

export function hashOtpValue(requestId: string, otp: string): string {
  const secret = process.env.JWT_SECRET || "insuretalk-otp-secret";
  return crypto
    .createHmac("sha256", secret)
    .update(`${requestId}:${otp}`)
    .digest("hex");
}

function parseJidPhone(jid?: string | null): string | null {
  if (!jid) return null;
  const userPart = jid.split("@")[0]?.split(":")[0] || "";
  const digits = userPart.replace(/\D/g, "");
  return digits ? `+${digits}` : null;
}

async function usePostgresAuthState(adminId: string): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
}> {
  const existing = await prisma.whatsappSession.findUnique({
    where: { adminId },
    select: { authStateJson: true },
  });

  let authData: StoredAuthData;
  if (existing?.authStateJson) {
    try {
      const parsed = JSON.parse(existing.authStateJson, BufferJSON.reviver) as StoredAuthData;
      authData = {
        creds: parsed.creds || initAuthCreds(),
        keys: parsed.keys || {},
      };
    } catch {
      authData = { creds: initAuthCreds(), keys: {} };
    }
  } else {
    authData = { creds: initAuthCreds(), keys: {} };
  }

  let flushTimer: NodeJS.Timeout | null = null;
  const persistNow = async () => {
    const serialized = JSON.stringify(authData, BufferJSON.replacer);
    await prisma.whatsappSession.upsert({
      where: { adminId },
      create: {
        adminId,
        status: "CONNECTING",
        authStateJson: serialized,
      },
      update: {
        authStateJson: serialized,
      },
    });
  };

  const schedulePersist = () => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void persistNow().catch((err) => {
        console.error("[WhatsApp] Failed to persist auth state:", err);
      });
    }, 350);
  };

  const state: AuthenticationState = {
    creds: authData.creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const result: { [id: string]: SignalDataTypeMap[T] } = {};
        const bucket = authData.keys[type] || {};
        for (const id of ids) {
          let value = bucket[id];
          if (type === "app-state-sync-key" && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(
              value as Record<string, unknown>
            );
          }
          if (value !== undefined) {
            result[id] = value as SignalDataTypeMap[T];
          }
        }
        return result;
      },
      set: async (data: SignalDataSet) => {
        for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
          const entries = data[category];
          if (!entries) continue;
          if (!authData.keys[category]) {
            authData.keys[category] = {};
          }
          for (const id of Object.keys(entries)) {
            const val = entries[id];
            if (val === null || val === undefined) {
              delete authData.keys[category][id];
            } else {
              authData.keys[category][id] = val;
            }
          }
        }
        schedulePersist();
      },
      clear: async () => {
        authData.keys = {};
        schedulePersist();
      },
    },
  };

  return {
    state,
    saveCreds: persistNow,
  };
}

export async function connectAdminWhatsapp(adminId: string): Promise<WhatsappStatusSummary> {
  const rt = getOrCreateRuntime(adminId);
  rt.manualDisconnect = false;
  if (rt.reconnectTimer) {
    clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = null;
  }

  if (rt.status === "CONNECTED" && rt.sock) {
    return getAdminWhatsappStatus(adminId);
  }

  if (rt.connectingPromise) {
    await rt.connectingPromise;
    return getAdminWhatsappStatus(adminId);
  }

  rt.connectingPromise = (async () => {
    try {
      if (rt.sock) {
        try {
          rt.sock.end(undefined);
        } catch {
          // ignore
        }
        rt.sock = null;
      }

      rt.status = "CONNECTING";
      rt.lastError = null;

      await prisma.whatsappSession.upsert({
        where: { adminId },
        create: {
          adminId,
          status: "CONNECTING",
          lastError: null,
        },
        update: {
          status: "CONNECTING",
          lastError: null,
        },
      });

      const { state, saveCreds } = await usePostgresAuthState(adminId);
      let version: [number, number, number] | undefined;
      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest.version;
      } catch {
        version = undefined;
      }

      const sock = makeWASocket({
        ...(version ? { version } : {}),
        logger: silentLogger,
        auth: state,
        browser: Browsers.ubuntu("InsureTalk"),
        printQRInTerminal: false,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 30_000,
      });

      rt.sock = sock;

      sock.ev.on("creds.update", () => {
        void saveCreds().catch((err) => {
          console.error("[WhatsApp] creds.update persist failed:", err);
        });
      });

      sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            rt.qrDataUrl = await QRCode.toDataURL(qr, {
              margin: 2,
              width: 280,
              color: { dark: "#0f172a", light: "#ffffff" },
            });
            rt.status = "CONNECTING";
          } catch (err) {
            console.error("[WhatsApp] QR encode failed:", err);
          }
        }

        if (connection === "open") {
          const phone = parseJidPhone(sock.user?.id);
          const displayName = sock.user?.name || null;
          const now = new Date();
          rt.status = "CONNECTED";
          rt.phoneNumber = phone;
          rt.displayName = displayName;
          rt.qrDataUrl = null;
          rt.lastConnectedAt = now;
          rt.lastError = null;

          await saveCreds().catch(() => {});
          await prisma.whatsappSession.upsert({
            where: { adminId },
            create: {
              adminId,
              status: "CONNECTED",
              phoneNumber: phone,
              displayName,
              lastConnectedAt: now,
              lastError: null,
            },
            update: {
              status: "CONNECTED",
              phoneNumber: phone,
              displayName,
              lastConnectedAt: now,
              lastError: null,
            },
          });
        } else if (connection === "close") {
          const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)
            ?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut;
          rt.sock = null;
          rt.qrDataUrl = null;

          if (rt.manualDisconnect || loggedOut) {
            rt.status = "DISCONNECTED";
            rt.phoneNumber = null;
            rt.displayName = null;
            rt.lastError = loggedOut
              ? "WhatsApp logged out from phone. Please scan QR again."
              : null;

            await prisma.whatsappSession
              .update({
                where: { adminId },
                data: {
                  status: "DISCONNECTED",
                  phoneNumber: null,
                  displayName: null,
                  authStateJson: null,
                  lastError: rt.lastError,
                },
              })
              .catch(() => {});
          } else {
            rt.status = "CONNECTING";
            rt.lastError = `Reconnecting WhatsApp session (code ${statusCode ?? "unknown"})...`;
            await prisma.whatsappSession
              .update({
                where: { adminId },
                data: {
                  status: "CONNECTING",
                  lastError: rt.lastError,
                },
              })
              .catch(() => {});

            if (!rt.reconnectTimer) {
              rt.reconnectTimer = setTimeout(() => {
                rt.reconnectTimer = null;
                void connectAdminWhatsapp(adminId).catch((err) => {
                  console.error("[WhatsApp] Reconnect failed:", err);
                });
              }, 3000);
            }
          }
        }
      });
    } catch (err) {
      rt.status = "DISCONNECTED";
      rt.lastError = err instanceof Error ? err.message : "Failed to initialize WhatsApp";
      await prisma.whatsappSession
        .upsert({
          where: { adminId },
          create: {
            adminId,
            status: "DISCONNECTED",
            lastError: rt.lastError.slice(0, 250),
          },
          update: {
            status: "DISCONNECTED",
            lastError: rt.lastError.slice(0, 250),
          },
        })
        .catch(() => {});
    } finally {
      rt.connectingPromise = null;
    }
  })();

  await rt.connectingPromise;
  return getAdminWhatsappStatus(adminId);
}

export async function disconnectAdminWhatsapp(adminId: string): Promise<WhatsappStatusSummary> {
  const rt = getOrCreateRuntime(adminId);
  rt.manualDisconnect = true;
  if (rt.reconnectTimer) {
    clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = null;
  }

  if (rt.sock) {
    try {
      await rt.sock.logout();
    } catch {
      // ignore if already closed
    }
    try {
      rt.sock.end(undefined);
    } catch {
      // ignore
    }
    rt.sock = null;
  }

  rt.status = "DISCONNECTED";
  rt.phoneNumber = null;
  rt.displayName = null;
  rt.qrDataUrl = null;
  rt.lastError = null;

  await prisma.whatsappSession
    .upsert({
      where: { adminId },
      create: {
        adminId,
        status: "DISCONNECTED",
        phoneNumber: null,
        displayName: null,
        authStateJson: null,
        lastError: null,
      },
      update: {
        status: "DISCONNECTED",
        phoneNumber: null,
        displayName: null,
        authStateJson: null,
        lastError: null,
      },
    })
    .catch(() => {});

  return getAdminWhatsappStatus(adminId);
}

export async function disconnectAllWhatsappSessions(): Promise<void> {
  const adminIds = Array.from(runtimes.keys());
  for (const adminId of adminIds) {
    await disconnectAdminWhatsapp(adminId).catch(() => {});
  }
  runtimes.clear();
}

export async function getAdminWhatsappStatus(adminId: string): Promise<WhatsappStatusSummary> {
  const rt = runtimes.get(adminId);
  const db = await prisma.whatsappSession.findUnique({
    where: { adminId },
    select: {
      status: true,
      phoneNumber: true,
      displayName: true,
      lastConnectedAt: true,
      lastError: true,
      authStateJson: true,
    },
  });

  if (rt) {
    return {
      connected: rt.status === "CONNECTED" && Boolean(rt.sock),
      status: rt.status,
      phoneNumber: rt.phoneNumber ?? db?.phoneNumber ?? null,
      displayName: rt.displayName ?? db?.displayName ?? null,
      qrDataUrl: rt.qrDataUrl,
      lastConnectedAt: (rt.lastConnectedAt ?? db?.lastConnectedAt)?.toISOString() ?? null,
      lastError: rt.lastError ?? db?.lastError ?? null,
    };
  }

  return {
    connected: false,
    status: db?.authStateJson ? "DISCONNECTED" : db?.status || "DISCONNECTED",
    phoneNumber: db?.phoneNumber ?? null,
    displayName: db?.displayName ?? null,
    qrDataUrl: null,
    lastConnectedAt: db?.lastConnectedAt?.toISOString() ?? null,
    lastError: db?.lastError ?? null,
  };
}

export async function restoreConnectedWhatsappSessions(): Promise<void> {
  try {
    const sessions = await prisma.whatsappSession.findMany({
      where: {
        authStateJson: { not: null },
      },
      select: { adminId: true },
    });
    for (const s of sessions) {
      void connectAdminWhatsapp(s.adminId).catch((err) => {
        console.error(`[WhatsApp] Failed to restore session for admin ${s.adminId}:`, err);
      });
    }
  } catch (err) {
    console.error("[WhatsApp] Failed to query sessions on startup:", err);
  }
}

export async function sendAdminWhatsappOtp(params: {
  adminId: string;
  phone: string;
  messageText: string;
}): Promise<{ sessionId: string }> {
  const { adminId, phone, messageText } = params;

  const session = await prisma.whatsappSession.findUnique({
    where: { adminId },
    select: { id: true, authStateJson: true },
  });

  if (!session) {
    throw new Error("Admin WhatsApp is not connected. Please ask your Admin to link WhatsApp first.");
  }

  let rt = getOrCreateRuntime(adminId);
  if (rt.status !== "CONNECTED" || !rt.sock) {
    if (session.authStateJson) {
      await connectAdminWhatsapp(adminId);
      // Wait up to 6 seconds for handshake if socket just started
      for (let i = 0; i < 12; i++) {
        rt = getOrCreateRuntime(adminId);
        if (rt.status === "CONNECTED" && rt.sock) break;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  if (rt.status !== "CONNECTED" || !rt.sock) {
    throw new Error(
      "Admin WhatsApp session is offline. Please ask your Admin to scan the WhatsApp QR code in Admin Panel."
    );
  }

  const jid = toWhatsappJid(phone);
  try {
    const results = await rt.sock.onWhatsApp(jid);
    const match = results?.[0];
    if (match && match.exists === false) {
      throw new Error(`The number ${phone} is not registered on WhatsApp.`);
    }
    const targetJid = match?.jid || jid;
    await rt.sock.sendMessage(targetJid, { text: messageText });
    return { sessionId: session.id };
  } catch (err) {
    if (err instanceof Error && err.message.includes("not registered on WhatsApp")) {
      throw err;
    }
    throw new Error(
      err instanceof Error
        ? `Failed to send WhatsApp OTP: ${err.message}`
        : "Failed to send WhatsApp OTP"
    );
  }
}

export function buildWhatsappOtpMessage(params: {
  customerName: string;
  totalAmountInr: number;
  upiAmountInr: number;
  cashAmountInr: number;
  vehicleNumbers: string[];
  servicesSummary: string;
  otp: string;
}): string {
  const {
    customerName,
    totalAmountInr,
    upiAmountInr,
    cashAmountInr,
    vehicleNumbers,
    servicesSummary,
    otp,
  } = params;

  const splitParts: string[] = [];
  if (upiAmountInr > 0) splitParts.push(`UPI: Rs.${upiAmountInr.toFixed(0)}`);
  if (cashAmountInr > 0) splitParts.push(`Cash: Rs.${cashAmountInr.toFixed(0)}`);
  const splitLine = splitParts.length > 0 ? ` (${splitParts.join(" + ")})` : "";
  const vehiclesLine =
    vehicleNumbers.length > 0 ? `\nVehicle: ${vehicleNumbers.join(", ")}` : "";
  const servicesLine = servicesSummary ? `\nService: ${servicesSummary}` : "";

  return (
    `*InsureTalk Payment Verification*\n\n` +
    `Dear ${customerName},\n` +
    `Your total logged payment is *Rs.${totalAmountInr.toFixed(0)}*${splitLine}.` +
    `${vehiclesLine}${servicesLine}\n\n` +
    `OTP: *${otp}*\n` +
    `Share this OTP ONLY if the total amount shown above matches what you paid.`
  );
}
