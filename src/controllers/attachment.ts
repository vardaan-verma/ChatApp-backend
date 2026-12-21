import type { Request, Response, NextFunction } from "express";
import { prisma } from "../database/prisma.js";
import ApiError from "../utils/ApiError.js";
import {
  assertConversationAccess,
  assertValidUuid,
} from "../utils/conversationAuth.js";
import { sanitizeFilename } from "../utils/fileValidation.js";
import { getStorageProvider } from "../services/storage/index.js";

const SAFE_INLINE_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const SAFE_INLINE_VIDEO_MIMES = new Set([
  "video/mp4",
  "video/x-matroska",
  "video/webm",
]);

function parseByteRange(
  rangeHeader: string,
  totalSize: number,
): { start: number; end: number } | "invalid" {
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return "invalid";

  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return "invalid";

  let start: number;
  let end: number;

  if (!rawStart) {
    const suffixLen = Number(rawEnd);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return "invalid";
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end >= totalSize ||
    start > end
  ) {
    return "invalid";
  }

  return { start, end };
}

export const downloadAttachment = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) {
      throw new ApiError(401, "Authentication required.");
    }

    const { attachmentId } = req.params;
    assertValidUuid(attachmentId, "attachment ID");

    const attachment = await prisma.attachment.findUnique({
      where: { id: attachmentId },
    });

    if (!attachment) {
      throw new ApiError(404, "Attachment not found.");
    }

    // Strict per-download authorization (enforces Option A for groups & direct privacy)
    await assertConversationAccess(attachment.conversationId, req.user);

    const storage = getStorageProvider(attachment.storageProvider);
    const safeName = sanitizeFilename(attachment.originalName);
    const wantsPreview = req.query.preview === "1";
    const isSafeInline =
      (wantsPreview && SAFE_INLINE_IMAGE_MIMES.has(attachment.mimeType)) ||
      (Boolean(req.headers.range) &&
        SAFE_INLINE_VIDEO_MIMES.has(attachment.mimeType));

    const rangeHeader = req.headers.range;
    let range: { start: number; end: number } | undefined;

    if (rangeHeader && attachment.sizeBytes > 0) {
      const parsed = parseByteRange(rangeHeader, attachment.sizeBytes);
      if (parsed === "invalid") {
        res.setHeader("Content-Range", `bytes */${attachment.sizeBytes}`);
        res.status(416).end();
        return;
      }
      range = parsed;
    }

    const stream = await storage.getObjectStream(attachment.storageKey, range);

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", attachment.mimeType);
    res.setHeader(
      "Content-Disposition",
      `${isSafeInline ? "inline" : "attachment"}; filename="${safeName}"`,
    );

    if (range) {
      const chunkLength = range.end - range.start + 1;
      res.status(206);
      res.setHeader(
        "Content-Range",
        `bytes ${range.start}-${range.end}/${attachment.sizeBytes}`,
      );
      res.setHeader("Content-Length", String(chunkLength));
    } else {
      res.setHeader("Content-Length", String(attachment.sizeBytes));
    }

    stream.on("error", (err) => {
      console.error("Attachment stream error:", err);
      if (!res.headersSent) {
        next(new ApiError(404, "Stored attachment file could not be read."));
      } else {
        res.destroy();
      }
    });

    stream.pipe(res);
  } catch (error) {
    next(error);
  }
};
