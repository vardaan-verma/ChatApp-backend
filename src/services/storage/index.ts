import { LocalStorageProvider } from "./localStorageProvider.js";
import { R2StorageProvider } from "./r2StorageProvider.js";
import type { StorageProvider, StorageProviderName } from "./types.js";

let cachedLocal: LocalStorageProvider | null = null;
let cachedR2: R2StorageProvider | null = null;

export function getConfiguredProviderName(): StorageProviderName {
  const raw = (process.env.STORAGE_PROVIDER || "local").trim().toLowerCase();
  if (raw === "r2") {
    return "R2";
  }
  if (raw === "local") {
    return "LOCAL";
  }
  throw new Error(`Unsupported STORAGE_PROVIDER: "${raw}". Use 'local' or 'r2'.`);
}

export function getStorageProvider(
  explicit?: StorageProviderName,
): StorageProvider {
  const name = explicit || getConfiguredProviderName();
  if (name === "R2") {
    if (!cachedR2) {
      cachedR2 = new R2StorageProvider();
    }
    return cachedR2;
  }
  if (!cachedLocal) {
    cachedLocal = new LocalStorageProvider();
  }
  return cachedLocal;
}

export type { StorageProvider, StorageProviderName };
