import type { Readable } from "stream";

export type StorageProviderName = "LOCAL" | "R2";

export interface PutObjectInput {
  key: string;
  buffer: Buffer;
  contentType: string;
}

export interface ByteRange {
  start: number;
  end: number;
}

export interface HeadObjectResult {
  exists: boolean;
  sizeBytes?: number;
}

export interface StorageProvider {
  readonly providerType: StorageProviderName;
  putObject(input: PutObjectInput): Promise<void>;
  getObjectStream(key: string, range?: ByteRange): Promise<Readable>;
  headObject(key: string): Promise<HeadObjectResult>;
  deleteObject(key: string): Promise<void>;
  getSignedDownloadUrl?(
    key: string,
    expiresInSeconds?: number,
  ): Promise<string | null>;
}
