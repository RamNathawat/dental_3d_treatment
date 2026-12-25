/**
 * Lightweight IndexedDB persistence for precomputed Blockout Studio stage results.
 * Keyed by (version, caseId, arch, protocolSignature, stageIndex) so re-opening
 * a case or switching back between Upper/Lower hydrates all stages in < 300 ms.
 * Gracefully no-ops in non-browser / Vitest environments.
 */

import type { ModelFittingSummary, StageBlockoutResult } from "./types";

const DB_NAME = "dental_blockout_stage_cache_v1";
const STORE_NAME = "stages";
const CACHE_SCHEMA_VERSION = "v23-molar-reach-and-marker-sync-25dec";
const MAX_STORED_ENTRIES = 180;

export interface SerializedLayerBuffer {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly colors: Float32Array;
}

export interface CachedStagePayload {
  readonly key: string;
  readonly savedAt: number;
  readonly stageId: string;
  readonly stageNum: number;
  readonly wax: SerializedLayerBuffer | null;
  readonly interproximal: SerializedLayerBuffer | null;
  readonly gingival: SerializedLayerBuffer | null;
  readonly undercut: SerializedLayerBuffer | null;
  readonly sculpt: SerializedLayerBuffer | null;
  readonly surveyMaxDepthMm?: number;
  readonly surveyAvgDepthMm?: number;
  readonly surveyUndercutAreaMm2?: number;
  readonly fittingSummary?: ModelFittingSummary;
  readonly adaptedAxis?: StageBlockoutResult["adaptedAxis"];
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
          store.createIndex("savedAt", "savedAt", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export function buildIdbStageKey(
  caseId: string,
  arch: "upper" | "lower",
  protocolSignature: string,
  stageIndex: number,
): string {
  return `${CACHE_SCHEMA_VERSION}|${caseId}|${arch}|${stageIndex}|${protocolSignature}`;
}

export async function getIdbCachedStage(
  key: string,
): Promise<CachedStagePayload | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise<CachedStagePayload | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve((req.result as CachedStagePayload | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function putIdbCachedStage(payload: CachedStagePayload): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    store.put(payload);
    // Lightweight FIFO pruning if cache grows beyond MAX_STORED_ENTRIES
    const countReq = store.count();
    countReq.onsuccess = () => {
      const excess = (countReq.result || 0) - MAX_STORED_ENTRIES;
      if (excess > 0) {
        let deleted = 0;
        const idx = store.index("savedAt");
        const cursorReq = idx.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor && deleted < excess) {
            cursor.delete();
            deleted++;
            cursor.continue();
          }
        };
      }
    };
  } catch {
    // Best-effort cache write; ignore quota errors
  }
}
