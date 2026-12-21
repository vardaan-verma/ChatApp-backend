import crypto from "crypto";
import path from "path";
import ApiError from "./ApiError.js";

export const MAX_UPLOAD_SIZE_BYTES = Math.min(
  26_214_400,
  Number(process.env.MAX_UPLOAD_SIZE_BYTES) || 26_214_400,
); // 25 MiB hard cap

const DANGEROUS_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".bat",
  ".cmd",
  ".msi",
  ".ps1",
  ".psm1",
  ".js",
  ".mjs",
  ".cjs",
  ".vbs",
  ".vbe",
  ".jar",
  ".sh",
  ".bash",
  ".dat",
  ".html",
  ".htm",
  ".svg",
  ".php",
  ".py",
  ".scr",
  ".com",
  ".pif",
  ".cpl",
  ".hta",
  ".reg",
  ".docm",
  ".xlsm",
  ".pptm",
]);

interface AllowedSpec {
  mimeTypes: string[];
  checkSignature: (buf: Buffer) => boolean;
  safeImage?: boolean;
}

function startsWithBytes(buf: Buffer, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (buf[offset + i] !== bytes[i]) return false;
  }
  return true;
}

function isZipSignature(buf: Buffer): boolean {
  return (
    startsWithBytes(buf, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWithBytes(buf, [0x50, 0x4b, 0x05, 0x06]) ||
    startsWithBytes(buf, [0x50, 0x4b, 0x07, 0x08])
  );
}

function isExecutableSignature(buf: Buffer): boolean {
  // Windows PE/MZ ("MZ"), ELF ("\x7FELF"), Mach-O, or shebang "#!"
  if (startsWithBytes(buf, [0x4d, 0x5a])) return true;
  if (startsWithBytes(buf, [0x7f, 0x45, 0x4c, 0x46])) return true;
  if (startsWithBytes(buf, [0x23, 0x21])) return true;
  const head = buf.subarray(0, 256).toString("utf8").trimStart().toLowerCase();
  if (
    head.startsWith("<html") ||
    head.startsWith("<!doctype html") ||
    head.startsWith("<svg") ||
    head.startsWith("<script")
  ) {
    return true;
  }
  return false;
}

function isSafeTextFile(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  if (buf.includes(0x00)) return false; // reject binary files disguised as .txt
  if (isExecutableSignature(buf)) return false;
  return true;
}

const ALLOWED_BY_EXT: Record<string, AllowedSpec> = {
  ".jpg": {
    mimeTypes: ["image/jpeg"],
    checkSignature: (b) => startsWithBytes(b, [0xff, 0xd8, 0xff]),
    safeImage: true,
  },
  ".jpeg": {
    mimeTypes: ["image/jpeg"],
    checkSignature: (b) => startsWithBytes(b, [0xff, 0xd8, 0xff]),
    safeImage: true,
  },
  ".png": {
    mimeTypes: ["image/png"],
    checkSignature: (b) =>
      startsWithBytes(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    safeImage: true,
  },
  ".webp": {
    mimeTypes: ["image/webp"],
    checkSignature: (b) =>
      startsWithBytes(b, [0x52, 0x49, 0x46, 0x46]) &&
      b.subarray(8, 12).toString("ascii") === "WEBP",
    safeImage: true,
  },
  ".pdf": {
    mimeTypes: ["application/pdf"],
    checkSignature: (b) => b.subarray(0, 5).toString("ascii") === "%PDF-",
  },
  ".txt": {
    mimeTypes: ["text/plain"],
    checkSignature: isSafeTextFile,
  },
  ".zip": {
    mimeTypes: [
      "application/zip",
      "application/x-zip-compressed",
      "application/octet-stream",
    ],
    checkSignature: isZipSignature,
  },
  ".docx": {
    mimeTypes: [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/zip",
    ],
    checkSignature: isZipSignature,
  },
  ".xlsx": {
    mimeTypes: [
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/zip",
    ],
    checkSignature: isZipSignature,
  },
  ".pptx": {
    mimeTypes: [
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/zip",
    ],
    checkSignature: isZipSignature,
  },
  ".mp4": {
    mimeTypes: ["video/mp4"],
    checkSignature: (b) => b.subarray(4, 8).toString("ascii") === "ftyp",
  },
  ".mkv": {
    mimeTypes: ["video/x-matroska", "video/webm"],
    checkSignature: (b) => startsWithBytes(b, [0x1a, 0x45, 0xdf, 0xa3]),
  },
};

export function sanitizeFilename(rawName: string): string {
  const base = path.basename(rawName || "file");
  const cleaned = base
    .replace(/[\r\n\t\0"\\/<>:|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || "attachment").slice(0, 200);
}

export interface ValidatedFile {
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  isSafeImage: boolean;
}

export function validateUploadedFile(file: {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}): ValidatedFile {
  if (!file || !file.buffer || file.size <= 0) {
    throw new ApiError(400, "Empty file uploads are not allowed.");
  }

  if (file.size > MAX_UPLOAD_SIZE_BYTES || file.buffer.length > MAX_UPLOAD_SIZE_BYTES) {
    throw new ApiError(413, "File exceeds maximum allowed size of 25 MiB.");
  }

  const sanitized = sanitizeFilename(file.originalname);
  const ext = path.extname(sanitized).toLowerCase();

  if (!ext || DANGEROUS_EXTENSIONS.has(ext)) {
    throw new ApiError(400, `File type "${ext || "unknown"}" is not permitted.`);
  }

  const spec = ALLOWED_BY_EXT[ext];
  if (!spec) {
    throw new ApiError(400, `Unsupported file extension "${ext}".`);
  }

  const declaredMime = (file.mimetype || "").toLowerCase().split(";")[0].trim();
  if (!spec.mimeTypes.includes(declaredMime)) {
    throw new ApiError(
      400,
      `MIME type "${declaredMime}" does not match extension "${ext}".`,
    );
  }

  if (isExecutableSignature(file.buffer)) {
    throw new ApiError(
      400,
      "File rejected: executable or active script signature detected.",
    );
  }

  if (!spec.checkSignature(file.buffer)) {
    throw new ApiError(
      400,
      `File signature does not match declared type "${ext}".`,
    );
  }

  const canonicalMime = spec.mimeTypes[0];
  const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");

  return {
    originalName: sanitized,
    mimeType: canonicalMime,
    sizeBytes: file.buffer.length,
    sha256,
    isSafeImage: Boolean(spec.safeImage),
  };
}
