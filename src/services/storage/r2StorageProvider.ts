import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Readable } from "stream";
import type {
  ByteRange,
  HeadObjectResult,
  PutObjectInput,
  StorageProvider,
} from "./types.js";

interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  endpoint: string;
  region: string;
}

function readAndValidateR2Config(): R2Config {
  const enabled = process.env.R2_ENABLED === "true";
  if (!enabled) {
    throw new Error(
      "R2 storage provider selected, but R2_ENABLED is not 'true'. Refusing to connect.",
    );
  }

  const accountId = process.env.R2_ACCOUNT_ID?.trim() || "";
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim() || "";
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim() || "";
  const bucketName = process.env.R2_BUCKET_NAME?.trim() || "";
  const endpoint = process.env.R2_ENDPOINT?.trim() || "";
  const region = process.env.R2_REGION?.trim() || "auto";

  const missing: string[] = [];
  if (!accountId) missing.push("R2_ACCOUNT_ID");
  if (!accessKeyId) missing.push("R2_ACCESS_KEY_ID");
  if (!secretAccessKey) missing.push("R2_SECRET_ACCESS_KEY");
  if (!bucketName) missing.push("R2_BUCKET_NAME");
  if (!endpoint) missing.push("R2_ENDPOINT");

  if (missing.length > 0) {
    throw new Error(
      `R2 storage provider is enabled, but required configuration is missing: ${missing.join(", ")}`,
    );
  }

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucketName,
    endpoint,
    region,
  };
}

export class R2StorageProvider implements StorageProvider {
  readonly providerType = "R2" as const;
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor() {
    const cfg = readAndValidateR2Config();
    this.bucket = cfg.bucketName;
    this.client = new S3Client({
      region: cfg.region,
      endpoint: cfg.endpoint,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
    });
  }

  async putObject(input: PutObjectInput): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        Body: input.buffer,
        ContentType: input.contentType,
      }),
    );
  }

  async getObjectStream(key: string, range?: ByteRange): Promise<Readable> {
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
      }),
    );
    if (!response.Body) {
      throw new Error("Empty object body from R2.");
    }
    return response.Body as Readable;
  }

  async headObject(key: string): Promise<HeadObjectResult> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
      return { exists: true, sizeBytes: res.ContentLength };
    } catch {
      return { exists: false };
    }
  }

  async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }

  async getSignedDownloadUrl(
    key: string,
    expiresInSeconds = 120,
  ): Promise<string | null> {
    const cmd = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });
    return getSignedUrl(this.client, cmd, { expiresIn: expiresInSeconds });
  }

  async purgeAllObjects(keepKeys?: Set<string>): Promise<number> {
    let deletedCount = 0;
    let continuationToken: string | undefined;

    do {
      const listed = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          ContinuationToken: continuationToken,
        }),
      );
      const objectsToDelete = (listed.Contents ?? [])
        .map((obj) => obj.Key)
        .filter(
          (k): k is string =>
            typeof k === "string" && k.length > 0 && !(keepKeys?.has(k) ?? false),
        );

      if (objectsToDelete.length > 0) {
        await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: {
              Objects: objectsToDelete.map((Key) => ({ Key })),
              Quiet: true,
            },
          }),
        );
        deletedCount += objectsToDelete.length;
      }

      continuationToken = listed.IsTruncated
        ? listed.NextContinuationToken
        : undefined;
    } while (continuationToken);

    return deletedCount;
  }
}
