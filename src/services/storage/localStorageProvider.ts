import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import type { Readable } from "stream";
import type {
  ByteRange,
  HeadObjectResult,
  PutObjectInput,
  StorageProvider,
} from "./types.js";

export class LocalStorageProvider implements StorageProvider {
  readonly providerType = "LOCAL" as const;
  private readonly rootDir: string;

  constructor(uploadDir?: string) {
    this.rootDir = path.resolve(
      process.cwd(),
      uploadDir || process.env.LOCAL_UPLOAD_DIR || "./.data/uploads",
    );
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  private resolveSafePath(key: string): string {
    const cleanKey = key.replace(/^[/\\]+/, "");
    const resolved = path.resolve(this.rootDir, cleanKey);
    if (
      resolved !== this.rootDir &&
      !resolved.startsWith(this.rootDir + path.sep)
    ) {
      throw new Error("Invalid storage key path traversal attempt.");
    }
    return resolved;
  }

  async putObject(input: PutObjectInput): Promise<void> {
    const targetPath = this.resolveSafePath(input.key);
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    await fsp.writeFile(targetPath, input.buffer);
  }

  async getObjectStream(key: string, range?: ByteRange): Promise<Readable> {
    const targetPath = this.resolveSafePath(key);
    await fsp.access(targetPath, fs.constants.R_OK);
    return range
      ? fs.createReadStream(targetPath, { start: range.start, end: range.end })
      : fs.createReadStream(targetPath);
  }

  async headObject(key: string): Promise<HeadObjectResult> {
    try {
      const targetPath = this.resolveSafePath(key);
      const stat = await fsp.stat(targetPath);
      return { exists: true, sizeBytes: stat.size };
    } catch {
      return { exists: false };
    }
  }

  async deleteObject(key: string): Promise<void> {
    try {
      const targetPath = this.resolveSafePath(key);
      await fsp.unlink(targetPath);
    } catch (err: unknown) {
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code: string }).code === "ENOENT"
      ) {
        return;
      }
      throw err;
    }
  }
}
