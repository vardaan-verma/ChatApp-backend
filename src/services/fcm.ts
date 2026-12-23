import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";
import { prisma } from "../database/prisma.js";

let initialized = false;
let warnedMissing = false;

function ensureFirebaseAdmin(): boolean {
  if (initialized || getApps().length > 0) {
    initialized = true;
    return true;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const rawKey = process.env.FIREBASE_PRIVATE_KEY;
  const privateKey = rawKey ? rawKey.replace(/\\n/g, "\n").trim() : undefined;

  if (!projectId || !clientEmail || !privateKey) {
    if (!warnedMissing) {
      warnedMissing = true;
      console.log(
        "FCM disabled: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, or FIREBASE_PRIVATE_KEY not set.",
      );
    }
    return false;
  }

  try {
    initializeApp({
      credential: cert({
        projectId,
        clientEmail,
        privateKey,
      }),
    });
    initialized = true;
    console.log("Firebase Admin FCM initialized");
    return true;
  } catch (err) {
    console.error("Failed to initialize Firebase Admin FCM:", err);
    return false;
  }
}

export async function sendPushToUsers(
  userIds: string[],
  payload: {
    title: string;
    body: string;
    channelId?: string;
    data?: Record<string, string>;
  },
): Promise<void> {
  if (userIds.length === 0) return;
  if (!ensureFirebaseAdmin()) return;

  try {
    const records = await prisma.fcmToken.findMany({
      where: {
        userId: { in: userIds },
        user: { status: "ACTIVE" },
      },
      select: { id: true, token: true },
    });

    if (records.length === 0) return;

    const isRing = payload.channelId === "insuretalk_ringer_v2";
    const tokens = records.map((r) => r.token);
    const res = await getMessaging().sendEachForMulticast({
      tokens,
      ...(isRing
        ? {}
        : {
            notification: {
              title: payload.title,
              body: payload.body,
            },
          }),
      data: {
        ...(payload.data || {}),
        title: payload.title,
        body: payload.body,
      },
      webpush: {
        notification: {
          title: payload.title,
          body: payload.body,
          icon: "/icons/icon-192.png",
          badge: "/icons/icon-192.png",
        },
        fcmOptions: {
          link: payload.data?.chatId ? "/chats" : "/",
        },
      },
      android: isRing
        ? {
            priority: "high",
          }
        : {
            priority: "high",
            notification: {
              channelId: payload.channelId || "insuretalk_messages_v2",
              sound: "default",
            },
          },
    });

    const invalidTokens: string[] = [];
    res.responses.forEach((resp, idx) => {
      if (!resp.success) {
        const code = resp.error?.code || "";
        if (
          code === "messaging/registration-token-not-registered" ||
          code === "messaging/invalid-registration-token"
        ) {
          invalidTokens.push(tokens[idx]);
        }
      }
    });

    if (invalidTokens.length > 0) {
      await prisma.fcmToken.deleteMany({
        where: { token: { in: invalidTokens } },
      });
    }
  } catch (err) {
    console.error("FCM send error:", err);
  }
}
