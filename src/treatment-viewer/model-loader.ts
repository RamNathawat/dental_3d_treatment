/**
 * Model loader for treatment stages.
 *
 * Fetches STL files and parses them with the same STLLoader used by the existing viewer.
 * Supports loading from remote URLs, ArchAsset records, or locally dropped File/Blob objects.
 * Handles loading errors gracefully, keeping the previous valid view intact on failure.
 *
 * Memory management: Three.js geometry and materials are disposed when switching stages,
 * so accumulating meshes across stage changes does not leak GPU memory.
 */

import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { BufferAttribute, BufferGeometry, type Mesh } from "three";
import { get as idbGet, set as idbSet, keys as idbKeys, delMany as idbDelMany, createStore } from "idb-keyval";
import * as fflate from "fflate";
import { computeAnatomicalColors } from "../viewer/three-viewport";
import { capPlanarOpenings } from "../viewer/cap-planar";
import { computeToothCentroids } from "./tooth-data";
import type { ArchAsset, StageDefinition } from "./stage-manifest";

/**
 * Transparently decompresses Gzipped buffers (magic bytes 0x1F, 0x8B).
 * If the buffer is uncompressed (raw GLB or STL), it is returned untouched.
 */
export function decompressIfGzipped(buf: ArrayBuffer): ArrayBuffer {
  if (buf && buf.byteLength >= 2) {
    const u8 = new Uint8Array(buf);
    if (u8[0] === 0x1f && u8[1] === 0x8b) {
      try {
        const decomp = fflate.gunzipSync(u8);
        return decomp.buffer.slice(
          decomp.byteOffset,
          decomp.byteOffset + decomp.byteLength,
        ) as ArrayBuffer;
      } catch (err) {
        console.warn("Gzip decompression error, using raw buffer:", err);
      }
    }
  }
  return buf;
}

const isTestEnv =
  (typeof process !== "undefined" &&
    (process.env.NODE_ENV === "test" || process.env.VITEST === "true")) ||
  (typeof window !== "undefined" && "__VITEST__" in window);

const modelStore =
  !isTestEnv &&
  typeof window !== "undefined" &&
  typeof indexedDB !== "undefined"
    ? createStore("dental-models-db-v4", "glb-cache")
    : null;

export type ModelProgressCallback = (
  loadedBytes: number,
  totalBytes: number,
  percent: number,
) => void;

let globalProgressCallback: ModelProgressCallback | null = null;
const activeDownloads = new Map<string, { loaded: number; total: number; completed: boolean }>();
let highestReportedPercent = 0;

export function resetModelProgress(): void {
  activeDownloads.clear();
  highestReportedPercent = 0;
  if (globalProgressCallback) {
    globalProgressCallback(0, 0, 0);
  }
}

/**
 * Purges stale IndexedDB and in-memory model buffers for a specific treatment case.
 * If currentVersionTag is provided, any keys for this case that do not match the version tag
 * are deleted, guaranteeing that updated/re-uploaded models are loaded fresh.
 */
export async function purgeStaleIndexedDBCache(
  caseId: string,
  currentVersionTag?: string | number,
): Promise<void> {
  if (!caseId) return;

  // 1. Purge from in-memory cache
  for (const url of Array.from(bufferCache.keys())) {
    if (url.includes(caseId)) {
      if (!currentVersionTag || !url.includes(`v=${currentVersionTag}`)) {
        bufferCache.delete(url);
        rawGlbCache.delete(url);
      }
    }
  }

  // 2. Purge from persistent IndexedDB
  if (modelStore) {
    try {
      const allKeys = await idbKeys<string>(modelStore);
      const toDelete: string[] = [];
      for (const key of allKeys) {
        if (typeof key === "string" && key.includes(caseId)) {
          if (!currentVersionTag || !key.includes(`v=${currentVersionTag}`)) {
            toDelete.push(key);
          }
        }
      }
      if (toDelete.length > 0) {
        await idbDelMany(toDelete, modelStore);
      }
    } catch (e) {
      console.warn("Could not purge stale IndexedDB entries:", e);
    }
  }
}

function reportDownloadProgress(
  url: string,
  loaded: number,
  total: number,
  completed = false,
): void {
  activeDownloads.set(url, { loaded, total, completed });

  let sumLoaded = 0;
  let sumTotal = 0;
  for (const entry of activeDownloads.values()) {
    sumLoaded += entry.loaded;
    sumTotal += entry.total;
  }

  if (sumTotal > 0) {
    const rawPct = Math.round((sumLoaded / sumTotal) * 100);
    const monotonicPct = Math.min(100, Math.max(highestReportedPercent, rawPct));
    highestReportedPercent = monotonicPct;
    if (globalProgressCallback) {
      globalProgressCallback(sumLoaded, sumTotal, monotonicPct);
    }
  } else if (globalProgressCallback) {
    globalProgressCallback(sumLoaded, sumTotal, 0);
  }
}

export function setModelProgressCallback(
  cb: ModelProgressCallback | null,
): void {
  globalProgressCallback = cb;
}

export type ModelSource = string | ArchAsset | File | Blob;

export interface LoadedModels {
  readonly upperStl: ArrayBuffer | null;
  readonly lowerStl: ArrayBuffer | null;
}

export interface LoadResult {
  readonly ok: true;
  readonly models: LoadedModels;
}

export interface LoadError {
  readonly ok: false;
  readonly reason: string;
}

export type LoadOutcome = LoadResult | LoadError;

/** The loader is stateless — one instance shared across all loads is fine. */
const stlLoader = new STLLoader();

let lastKnownValidUpperBuffer: ArrayBuffer | null = null;
let lastKnownValidLowerBuffer: ArrayBuffer | null = null;
let lastKnownValidUpperStageNum: number | null = null;
let lastKnownValidLowerStageNum: number | null = null;

export function getLastKnownValidArchStages(): {
  upperStageNum: number | null;
  lowerStageNum: number | null;
} {
  return {
    upperStageNum: lastKnownValidUpperStageNum,
    lowerStageNum: lastKnownValidLowerStageNum,
  };
}

export function setLastKnownValidArchStages(
  upper?: number | null,
  lower?: number | null,
): void {
  if (upper !== undefined) lastKnownValidUpperStageNum = upper;
  if (lower !== undefined) lastKnownValidLowerStageNum = lower;
}

async function probePreviousArchBuffer(
  source: ModelSource,
  signal?: AbortSignal,
): Promise<{ buffer: ArrayBuffer; stageNum: number } | null> {
  const rawUrl =
    typeof source === "string"
      ? source
      : source && typeof source === "object" && "url" in source
      ? source.url
      : null;
  if (!rawUrl) return null;

  const url = decodeURIComponent(rawUrl);

  const match =
    url.match(/(?:lower|mandib|upper|maxill)[\s_.-]*(?:jaw[\s_.-]*)?0*([1-9]\d*)/i) ||
    url.match(/0*([1-9]\d*)[\s_.-]*(?:lower|mandib|upper|maxill)/i) ||
    url.match(/(?:jaw|model)[\s_.-]*0*([1-9]\d*)/i) ||
    url.match(/0*([1-9]\d*)[\s_.-]*(?:model|glb|stl)/i);
  if (!match || !match[1]) return null;

  const currentNum = parseInt(match[1], 10);
  for (let n = currentNum - 1; n >= 1; n--) {
    const pad = String(n).padStart(2, "0");
    let testDecoded = url;
    if (/(?:jaw|model|upper|lower|maxill|mandib)[\s_.-]*-[\s_.-]*0*[1-9]\d*/i.test(url)) {
      testDecoded = url.replace(
        /((?:jaw|model|upper|lower|maxill|mandib)[\s_.-]*-[\s_.-]*)0*[1-9]\d*/i,
        `$1${pad}`,
      );
    } else if (/0*[1-9]\d*([\s_.-]*-[\s_.-]*(?:model|glb|stl))/i.test(url)) {
      testDecoded = url.replace(
        /0*[1-9]\d*([\s_.-]*-[\s_.-]*(?:model|glb|stl))/i,
        `${pad}$1`,
      );
    }

    const testUrls = [testDecoded, encodeURI(testDecoded)];
    for (const testUrl of testUrls) {
      try {
        const res = await fetchStl(testUrl, signal);
        if (res.ok) {
          if (isGlb(res.buffer)) {
            rawGlbCache.set(rawUrl, res.buffer);
            rawGlbCache.set(testUrl, res.buffer);
          }
          return { buffer: res.buffer, stageNum: n };
        }
      } catch {
        // Continue searching backwards
      }
    }
  }
  return null;
}

/**
 * Loads models for a stage in parallel (from URLs, ArchAssets, or Files).
 * Supports dual-arch (both upper and lower) as well as single-arch (upper only or lower only).
 * If one arch completes earlier than the other (e.g. Upper has 23 stages, Lower stopped at 18),
 * seamlessly holds the completed arch at its final stage without failing playback or throwing errors.
 */
export async function loadStageModels(
  upper?: ModelSource | null,
  lower?: ModelSource | null,
  signal?: AbortSignal,
): Promise<LoadOutcome> {
  if (!upper && !lower) {
    return { ok: false, reason: "Stage must contain at least an Upper or Lower model." };
  }

  try {
    resetModelProgress();
    const [upperResult, lowerResult] = await Promise.all([
      upper ? resolveStlBuffer(upper, "Upper jaw", signal) : Promise.resolve(null),
      lower ? resolveStlBuffer(lower, "Lower jaw", signal) : Promise.resolve(null),
    ]);

    let finalUpperBuffer: ArrayBuffer | null =
      upperResult && upperResult.ok ? upperResult.buffer : null;
    let finalLowerBuffer: ArrayBuffer | null =
      lowerResult && lowerResult.ok ? lowerResult.buffer : null;

    if (upper && upperResult && !upperResult.ok) {
      if (lastKnownValidUpperBuffer) {
        console.info(
          `Upper jaw model held at stage ${lastKnownValidUpperStageNum ?? "final"}.`,
        );
        finalUpperBuffer = lastKnownValidUpperBuffer;
        if (typeof upper === "object" && "url" in upper && upper.url) {
          rawGlbCache.set(upper.url, lastKnownValidUpperBuffer);
        }
      } else {
        const fallback = await probePreviousArchBuffer(upper, signal);
        if (fallback) {
          console.info(
            `Upper jaw model not found for this stage (holding upper arch at stage ${fallback.stageNum}).`,
          );
          finalUpperBuffer = fallback.buffer;
          lastKnownValidUpperBuffer = fallback.buffer;
          lastKnownValidUpperStageNum = fallback.stageNum;
          if (typeof upper === "object" && "url" in upper && upper.url) {
            rawGlbCache.set(upper.url, fallback.buffer);
          }
        } else if (lowerResult && lowerResult.ok) {
          // Dual-arch case where only lower is available at this stage
        } else {
          return { ok: false, reason: `Upper jaw: ${upperResult.reason}` };
        }
      }
    }

    if (lower && lowerResult && !lowerResult.ok) {
      if (lastKnownValidLowerBuffer) {
        console.info(
          `Lower jaw model held at stage ${lastKnownValidLowerStageNum ?? "final"}.`,
        );
        finalLowerBuffer = lastKnownValidLowerBuffer;
        if (typeof lower === "object" && "url" in lower && lower.url) {
          rawGlbCache.set(lower.url, lastKnownValidLowerBuffer);
        }
      } else {
        const fallback = await probePreviousArchBuffer(lower, signal);
        if (fallback) {
          console.info(
            `Lower jaw model not found for this stage (holding lower arch at stage ${fallback.stageNum}).`,
          );
          finalLowerBuffer = fallback.buffer;
          lastKnownValidLowerBuffer = fallback.buffer;
          lastKnownValidLowerStageNum = fallback.stageNum;
          if (typeof lower === "object" && "url" in lower && lower.url) {
            rawGlbCache.set(lower.url, fallback.buffer);
          }
        } else if (upperResult && upperResult.ok) {
          // Dual-arch case where only upper is available at this stage
        } else {
          return { ok: false, reason: `Lower jaw: ${lowerResult.reason}` };
        }
      }
    }

    if (finalUpperBuffer) lastKnownValidUpperBuffer = finalUpperBuffer;
    if (finalLowerBuffer) lastKnownValidLowerBuffer = finalLowerBuffer;

    return {
      ok: true,
      models: {
        upperStl: finalUpperBuffer,
        lowerStl: finalLowerBuffer,
      },
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return { ok: false, reason: "Load cancelled" };
    }
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Fire-and-forget pre-warm: begins fetching the given stage's STL files in the
 * background so they land in the in-memory cache before the user navigates to
 * them. Errors are swallowed; a cache miss on the actual navigate just falls
 * through to a fresh fetch.
 */
export function prefetchStageModels(
  upper?: ModelSource | null,
  lower?: ModelSource | null,
): void {
  if (upper) void resolveStlBuffer(upper, "Upper jaw (prefetch)");
  if (lower) void resolveStlBuffer(lower, "Lower jaw (prefetch)");
}

/**
 * Pre-warms an entire case progression in the background so that all
 * intermediate stages load with 0ms latency during playback and scrubbing.
 */
export function prewarmAllStages(
  stages: readonly { upper?: ModelSource | null; lower?: ModelSource | null }[],
): void {
  for (const s of stages) {
    prefetchStageModels(s.upper, s.lower);
  }
}


interface BufferSuccess {
  readonly ok: true;
  readonly buffer: ArrayBuffer;
}
interface BufferFailure {
  readonly ok: false;
  readonly reason: string;
}
type BufferOutcome = BufferSuccess | BufferFailure;

async function resolveStlBuffer(
  source: ModelSource,
  archLabel: string,
  signal?: AbortSignal,
): Promise<BufferOutcome> {
  if (signal?.aborted) {
    return { ok: false, reason: "Load cancelled" };
  }

  // 1. In-memory File, Blob, or ArrayBuffer
  if (source instanceof Blob) {
    try {
      const buffer = await source.arrayBuffer();
      return { ok: true, buffer: decompressIfGzipped(buffer) };
    } catch (err) {
      return {
        ok: false,
        reason: `Could not read ${archLabel} file: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (source instanceof ArrayBuffer) {
    return { ok: true, buffer: decompressIfGzipped(source) };
  }

  if (source instanceof Uint8Array) {
    const raw = source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength) as ArrayBuffer;
    return { ok: true, buffer: decompressIfGzipped(raw) };
  }

  // 2. ArchAsset object
  if (typeof source === "object" && source !== null && "filename" in source) {
    if ((source as any).buffer) {
      const raw = (source as any).buffer;
      if (raw instanceof ArrayBuffer) return { ok: true, buffer: decompressIfGzipped(raw) };
      if (raw instanceof Uint8Array) {
        const b = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
        return { ok: true, buffer: decompressIfGzipped(b) };
      }
    }
    if (source.file) {
      return resolveStlBuffer(source.file, archLabel, signal);
    }
    if (source.url) {
      return fetchStl(source.url, signal);
    }
    return {
      ok: false,
      reason: `No file or URL provided for ${archLabel} ("${source.filename}")`,
    };
  }

  // 3. String URL
  if (typeof source === "string") {
    return fetchStl(source, signal);
  }

  return {
    ok: false,
    reason: `Invalid source specified for ${archLabel}`,
  };
}

/** Check if array buffer is GLB format by magic number ('glTF' = 0x46546c67), supporting gzipped GLBs */
export function isGlb(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 4) return false;
  const view = new DataView(buf);
  if (view.getUint32(0, true) === 0x46546c67) return true;
  // If gzipped, check if uncompressed content starts with 'glTF'
  if (buf.byteLength >= 2) {
    const u8 = new Uint8Array(buf);
    if (u8[0] === 0x1f && u8[1] === 0x8b) {
      try {
        const decomp = fflate.gunzipSync(u8);
        if (decomp.byteLength >= 4) {
          const dv = new DataView(decomp.buffer, decomp.byteOffset, decomp.byteLength);
          return dv.getUint32(0, true) === 0x46546c67;
        }
      } catch {
        return false;
      }
    }
  }
  return false;
}

/** Converts a binary GLB buffer into a standard binary STL ArrayBuffer. */
export async function convertGlbToStlBuffer(glbBuffer: ArrayBuffer): Promise<ArrayBuffer> {
  const gltfLoader = new GLTFLoader();
  const gltf = await gltfLoader.parseAsync(glbBuffer, "");
  let mesh: import("three").Mesh | null = null;
  gltf.scene.traverse((child) => {
    if ((child as import("three").Mesh).isMesh && !mesh) {
      mesh = child as import("three").Mesh;
    }
  });

  if (!mesh) throw new Error("No mesh found inside GLB container");

  const nonIndexed = (mesh as import("three").Mesh).geometry.toNonIndexed();
  const posAttr = nonIndexed.attributes["position"];
  if (!posAttr) throw new Error("No position attribute in GLB mesh");

  const posArray = posAttr.array as Float32Array;
  const triangleCount = posArray.length / 9;
  const stlBuffer = new ArrayBuffer(84 + triangleCount * 50);
  const view = new DataView(stlBuffer);
  view.setUint32(80, triangleCount, true);

  let offset = 84;
  let posOffset = 0;
  for (let i = 0; i < triangleCount; i++) {
    // 12 bytes normal (can be 0)
    offset += 12;
    // v1
    view.setFloat32(offset, posArray[posOffset++]!, true);
    view.setFloat32(offset + 4, posArray[posOffset++]!, true);
    view.setFloat32(offset + 8, posArray[posOffset++]!, true);
    offset += 12;
    // v2
    view.setFloat32(offset, posArray[posOffset++]!, true);
    view.setFloat32(offset + 4, posArray[posOffset++]!, true);
    view.setFloat32(offset + 8, posArray[posOffset++]!, true);
    offset += 12;
    // v3
    view.setFloat32(offset, posArray[posOffset++]!, true);
    view.setFloat32(offset + 4, posArray[posOffset++]!, true);
    view.setFloat32(offset + 8, posArray[posOffset++]!, true);
    offset += 14;
  }

  return stlBuffer;
}

const bufferCache = new Map<string, ArrayBuffer>();
const rawGlbCache = new Map<string, ArrayBuffer>();
const inFlightFetches = new Map<string, Promise<BufferOutcome>>();

export function clearStlBufferCache(): void {
  bufferCache.clear();
  rawGlbCache.clear();
  inFlightFetches.clear();
  clearStageGeometryCache();
  lastKnownValidUpperBuffer = null;
  lastKnownValidLowerBuffer = null;
  lastKnownValidUpperStageNum = null;
  lastKnownValidLowerStageNum = null;
}

function calibrateGeometryColors(geom: BufferGeometry): void {
  sanitizeNonFiniteGeometryInPlace(geom);
  sanitizeColorAttribute(geom);
  if (!geom.getAttribute("normal")) {
    geom.computeVertexNormals();
  }
  geom.computeBoundingBox();
  geom.computeBoundingSphere();

  const colorAttr = geom.getAttribute("color");
  if (!colorAttr) return;

  const arr = colorAttr.array as Float32Array;
  const pos = geom.getAttribute("position");
  const norm = geom.getAttribute("normal");
  const count = colorAttr.count;

  // 1. Gather arch statistics to classify Upper vs Lower and bounds
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  let toothSumY = 0, toothCount = 0;
  let gumSumY = 0, gumCount = 0;

  for (let i = 0; i < count; i++) {
    const cIdx = i * 3;
    const r = arr[cIdx]!;
    const g = arr[cIdx + 1]!;
    const b = arr[cIdx + 2]!;
    const y = pos ? pos.getY(i) : 0;

    // Attachments: deep contrast orange (#E04C0A / #EA580C) - preserve and omit from arch stats
    const isAttachment = (r > 0.75 && g > 0.16 && g < 0.55 && b < 0.18) || (r > 0.85 && g > 0.35 && g < 0.72 && b < 0.28);
    if (isAttachment) continue;

    const isGum = (r > 0.35 && (r - g) > 0.08) || (r > 0.40 && g < 0.35 && b < 0.35);
    if (isGum) {
      gumSumY += y;
      gumCount++;
    } else {
      toothSumY += y;
      toothCount++;
    }

    if (pos) {
      const x = pos.getX(i), z = pos.getZ(i);
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
  }

  // In Lower jaw: teeth sit above gums (toothMeanY > gumMeanY).
  // In Upper jaw: teeth hang below gums (toothMeanY < gumMeanY).
  const isUpper = gumCount > 0 && toothCount > 0 ? (toothSumY / toothCount) < (gumSumY / gumCount) : false;

  const midX = (minX + maxX) / 2;
  const focalZ = minZ - 12.0;
  const toothExtentY = Math.max(1, maxY - minY);

  // Calibrated Clinical Palette: Natural warm ivory / off-white enamel (matches Veer reference)
  // Prevents harsh chalky blowout and reveals crisp occlusal grooves and anatomical contours
  const tipR = 0.82, tipG = 0.79, tipB = 0.72; // Incisal edge & cusp tips (warm ivory highlight)
  const midR = 0.76, midG = 0.71, midB = 0.63; // Mid-crown body (natural warm ivory enamel)
  const nckR = 0.68, nckG = 0.61, nckB = 0.50; // Cervical neck warmth (natural dentin depth)
  const shdR = 0.46, shdG = 0.40, shdB = 0.32; // Occlusal fissure & interproximal shadow depth

  const gumR = 0.50, gumG = 0.09, gumB = 0.12; // Rich vascular coral-rose

  for (let i = 0; i < count; i++) {
    const cIdx = i * 3;
    const r = arr[cIdx]!;
    const g = arr[cIdx + 1]!;
    const b = arr[cIdx + 2]!;

    // 0. Orthodontic attachments: preserve deep contrast orange (#E04C0A / #EA580C)
    const isAttachment = (r > 0.75 && g > 0.16 && g < 0.55 && b < 0.18) || (r > 0.85 && g > 0.35 && g < 0.72 && b < 0.28);
    if (isAttachment) {
      continue;
    }

    // 1. Remove green CAD labels (e.g., "NIYA 1", "NIYA 2") from models:
    if (g > 0.30 && g > r * 1.20) {
      arr[cIdx] = gumR;
      arr[cIdx + 1] = gumG;
      arr[cIdx + 2] = gumB;
      continue;
    }

    // 2. Gum / Gingiva: rich healthy vascular coral-rose
    const isGum = (r > 0.35 && (r - g) > 0.08) || (r > 0.40 && g < 0.35 && b < 0.35);
    if (isGum) {
      arr[cIdx] = gumR;
      arr[cIdx + 1] = gumG;
      arr[cIdx + 2] = gumB;
      continue;
    }

    // 3. Tooth Enamel: warm ivory / off-white with realistic anatomical fissure & contact depth
    if (pos && norm) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const nx = norm.getX(i), ny = norm.getY(i), nz = norm.getZ(i);

      const dx = x - midX;
      const dz = z - focalZ;
      const dist2D = Math.sqrt(dx * dx + dz * dz) || 1;
      const ux = dx / dist2D, uz = dz / dist2D;
      const nTangent = nx * (-uz) + nz * ux;
      const absTangent = Math.abs(nTangent);
      const absAngle = Math.abs(Math.atan2(dx, dz));

      // Normalized crown height: 0 at cusp tip, 1 at cervical margin
      const h = isUpper
        ? Math.max(0, Math.min(1, (y - minY) / (toothExtentY * 0.55)))
        : Math.max(0, Math.min(1, (maxY - y) / (toothExtentY * 0.55)));

      // Base gradient from cusp tip down to cervical neck
      let tr: number, tg: number, tb: number;
      if (h < 0.45) {
        const t = h / 0.45;
        tr = tipR + (midR - tipR) * t;
        tg = tipG + (midG - tipG) * t;
        tb = tipB + (midB - tipB) * t;
      } else {
        const t = (h - 0.45) / 0.55;
        tr = midR + (nckR - midR) * t;
        tg = midG + (nckG - midG) * t;
        tb = midB + (nckB - midB) * t;
      }

      // Interproximal contact shadow between teeth
      let crevice = Math.max(0, Math.min(1, (absTangent - 0.38) * 2.2));

      // Occlusal fissures, central grooves, and fossae on premolars and molars
      if (absAngle > 0.28 && h < 0.45) {
        const occlusalTilt = 1.0 - Math.abs(ny);
        if (occlusalTilt > 0.20) {
          const fissure = Math.max(0, Math.min(1, (occlusalTilt - 0.20) * 1.8));
          crevice = Math.max(crevice, fissure * 0.85);
        }
      }

      if (crevice > 0) {
        tr = tr + (shdR - tr) * (crevice * 0.65);
        tg = tg + (shdG - tg) * (crevice * 0.65);
        tb = tb + (shdB - tb) * (crevice * 0.65);
      }

      arr[cIdx] = tr;
      arr[cIdx + 1] = tg;
      arr[cIdx + 2] = tb;
    } else {
      arr[cIdx] = midR;
      arr[cIdx + 1] = midG;
      arr[cIdx + 2] = midB;
    }
  }
  colorAttr.needsUpdate = true;
}

/**
 * Applies a deep, vibrant contrast orange (~#E04C0A / #EA580C) to attachment vertices.
 * This makes orthodontic composite engagers and buttons immediately distinct and punchy against warm ivory teeth,
 * with subtle micro-depth highlights along attachment facets without bleaching under illumination.
 */
export function applyAttachmentContrastColor(geom: BufferGeometry): void {
  const posAttr = geom.getAttribute("position");
  if (!posAttr) return;
  const count = posAttr.count;
  if (count === 0) return;

  if (!geom.getAttribute("normal")) {
    geom.computeVertexNormals();
  }
  const normAttr = geom.getAttribute("normal");
  let colorAttr = geom.getAttribute("color");
  if (!colorAttr || colorAttr.count !== count) {
    const colors = new Float32Array(count * 3);
    geom.setAttribute("color", new BufferAttribute(colors, 3));
    colorAttr = geom.getAttribute("color");
  }

  const arr = colorAttr.array as Float32Array;

  // Deep contrast burnt orange (RGB ~ 0.88, 0.30, 0.04)
  for (let i = 0; i < count; i++) {
    const idx = i * 3;
    let factor = 1.0;
    if (normAttr) {
      const nz = normAttr.getZ(i);
      const ny = normAttr.getY(i);
      // Subtle faceted shading: catch top and front light
      factor = 0.90 + 0.14 * Math.max(0, nz) + 0.06 * Math.max(0, ny);
    }
    arr[idx] = Math.min(1.0, 0.88 * factor);
    arr[idx + 1] = Math.min(1.0, 0.30 * factor);
    arr[idx + 2] = Math.min(1.0, 0.04 * factor);
  }
  colorAttr.needsUpdate = true;
}

export interface ExtractedGlbGeometries {
  readonly full: BufferGeometry;
  readonly noAttachments: BufferGeometry;
  readonly hasAttachments: boolean;
}

/**
 * Ensures any color attribute is converted to a clean standard Float32Array (normalized: false).
 * Safely unpacks InterleavedBufferAttributes (e.g. 4-byte aligned GLTF accessors) and normalized Uint8
 * buffers using per-vertex coordinate getters, preventing byte-phase shifts and BufferGeometryUtils mismatches.
 */
export function sanitizeColorAttribute(geom: BufferGeometry): void {
  const col = geom.getAttribute("color") as BufferAttribute | undefined;
  if (!col) return;

  const isInterleaved = Boolean((col as any).isInterleavedBufferAttribute);
  const isStandardFloat32 =
    !isInterleaved &&
    col.array instanceof Float32Array &&
    !col.normalized &&
    col.itemSize === 3 &&
    (col as any).gpuType === undefined;

  if (isStandardFloat32) return;

  const count = col.count;
  const f32 = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    let r = col.getX(i);
    let g = col.getY(i);
    let b = col.getZ(i);

    // If values are in un-normalized integer range (> 1.0)
    if (!col.normalized && (r > 1.0 || g > 1.0 || b > 1.0)) {
      r /= 255;
      g /= 255;
      b /= 255;
    }

    const idx = i * 3;
    f32[idx] = Math.max(0, Math.min(1, r));
    f32[idx + 1] = Math.max(0, Math.min(1, g));
    f32[idx + 2] = Math.max(0, Math.min(1, b));
  }

  const cleanAttr = new BufferAttribute(f32, 3, false);
  geom.setAttribute("color", cleanAttr);
}

function safeMergeGeometries(g1: BufferGeometry, g2: BufferGeometry): BufferGeometry {
  const c1 = g1.clone();
  const c2 = g2.clone();

  const hasIndex1 = Boolean(c1.getIndex());
  const hasIndex2 = Boolean(c2.getIndex());
  let b1 = c1;
  let b2 = c2;
  if (hasIndex1 !== hasIndex2) {
    b1 = b1.toNonIndexed();
    b2 = b2.toNonIndexed();
  }

  if (!b1.getAttribute("normal")) b1.computeVertexNormals();
  if (!b2.getAttribute("normal")) b2.computeVertexNormals();

  sanitizeColorAttribute(b1);
  sanitizeColorAttribute(b2);

  // If one geometry has color and the other does not, harmonize with warm ivory
  const col1 = b1.getAttribute("color");
  const col2 = b2.getAttribute("color");
  if (col1 && !col2) {
    const count = b2.getAttribute("position")?.count || 0;
    const f32 = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      f32[i * 3] = 0.82; f32[i * 3 + 1] = 0.76; f32[i * 3 + 2] = 0.68;
    }
    b2.setAttribute("color", new BufferAttribute(f32, 3, false));
  } else if (!col1 && col2) {
    const count = b1.getAttribute("position")?.count || 0;
    const f32 = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      f32[i * 3] = 0.82; f32[i * 3 + 1] = 0.76; f32[i * 3 + 2] = 0.68;
    }
    b1.setAttribute("color", new BufferAttribute(f32, 3, false));
  }

  for (const name of Object.keys(b1.attributes)) {
    if (name !== "position" && name !== "normal" && name !== "color") {
      b1.deleteAttribute(name);
    }
  }
  for (const name of Object.keys(b2.attributes)) {
    if (name !== "position" && name !== "normal" && name !== "color") {
      b2.deleteAttribute(name);
    }
  }

  const merged = mergeGeometries([b1, b2], false);
  return merged || b1;
}

/** Extracts native BufferGeometries directly from an in-memory GLB buffer in ~10ms.
 * Safely preserves multi-mesh containers and separates distinct attachment submeshes. */
export function pruneCrossPalateTriangles(geom: BufferGeometry): BufferGeometry {
  const pos = geom.getAttribute("position");
  if (!pos) return geom;
  const index = geom.getIndex();
  const count = index ? index.count / 3 : pos.count / 3;

  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  const validIndices: number[] = [];
  let pruned = false;

  for (let t = 0; t < count; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

    const x0 = pos.getX(i0), y0 = pos.getY(i0), z0 = pos.getZ(i0);
    const x1 = pos.getX(i1), y1 = pos.getY(i1), z1 = pos.getZ(i1);
    const x2 = pos.getX(i2), y2 = pos.getY(i2), z2 = pos.getZ(i2);

    // Preserve planar or gently sloped base-cap triangles near the arch cut plane
    const avgY = (y0 + y1 + y2) / 3;
    const nearBaseCut = avgY - minY < 3.5 || maxY - avgY < 3.5;
    const ux = x1 - x0, uy = y1 - y0, uz = z1 - z0;
    const vx = x2 - x0, vy = y2 - y0, vz = z2 - z0;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const nLen = Math.hypot(nx, ny, nz);
    const isHorizontalCapTri = nLen > 1e-8 && Math.abs(ny) / nLen > 0.72;
    const isPlanarBase =
      (nearBaseCut && isHorizontalCapTri) ||
      (Math.abs(y0 - y1) < 0.8 && Math.abs(y1 - y2) < 0.8 && Math.abs(y2 - y0) < 0.8);
    if (isPlanarBase) {
      validIndices.push(i0, i1, i2);
      continue;
    }

    const d01 = Math.hypot(x0 - x1, y0 - y1, z0 - z1);
    const d12 = Math.hypot(x1 - x2, y1 - y2, z1 - z2);
    const d20 = Math.hypot(x2 - x0, y2 - y0, z2 - z0);
    const maxEdge = Math.max(d01, d12, d20);

    const cx = (x0 + x1 + x2) / 3;
    const cz = (z0 + z1 + z2) / 3;
    // Cross-palate or cross-tongue bridging chords across the arch interior
    const isCrossArch = maxEdge > 35.0 || (maxEdge > 12.0 && Math.abs(cx) < 8.0 && cz > -6.0 && cz < 16.0);

    if (isCrossArch) {
      pruned = true;
      continue;
    }

    validIndices.push(i0, i1, i2);
  }

  if (!pruned) return geom;

  const newGeom = geom.clone();
  newGeom.setIndex(validIndices);
  if (newGeom.groups && newGeom.groups.length > 0) {
    newGeom.clearGroups();
  }
  newGeom.computeVertexNormals();
  if (geom.userData?.baseColors) {
    newGeom.userData.baseColors = geom.userData.baseColors.clone();
  }
  return newGeom;
}

/**
 * Strips any triangle containing NaN or Infinite vertex positions (and compacts
 * position/color/index buffers in place) so corrupt intraoral STL/GLB scans can
 * never trigger Three.js NaN bounding-box errors, BigInt RangeErrors, or WebGL
 * GL_INVALID_OPERATION blank viewports.
 */
export function sanitizeNonFiniteGeometryInPlace(geom: BufferGeometry): boolean {
  const pos = geom.getAttribute("position");
  if (!pos || pos.count === 0) return false;
  const posArr = pos.array as ArrayLike<number>;
  let hasBadPos = false;
  for (let i = 0; i < posArr.length; i++) {
    if (!Number.isFinite(posArr[i]!)) {
      hasBadPos = true;
      break;
    }
  }
  const index = geom.getIndex();
  let hasBadIdx = false;
  if (index) {
    const idxArr = index.array as ArrayLike<number>;
    for (let i = 0; i < idxArr.length; i++) {
      const idx = idxArr[i]!;
      if (!Number.isFinite(idx) || idx < 0 || idx >= pos.count) {
        hasBadIdx = true;
        break;
      }
    }
  }
  if (!hasBadPos && !hasBadIdx) return false;

  const col = geom.getAttribute("color");
  const colItemSize = col ? col.itemSize : 0;
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
  const cleanPos: number[] = [];
  const cleanCol: number[] = [];

  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    if (
      i0 < 0 || i0 >= pos.count ||
      i1 < 0 || i1 >= pos.count ||
      i2 < 0 || i2 >= pos.count
    ) {
      continue;
    }
    const x0 = pos.getX(i0), y0 = pos.getY(i0), z0 = pos.getZ(i0);
    const x1 = pos.getX(i1), y1 = pos.getY(i1), z1 = pos.getZ(i1);
    const x2 = pos.getX(i2), y2 = pos.getY(i2), z2 = pos.getZ(i2);
    if (
      !Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(z0) ||
      !Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(z1) ||
      !Number.isFinite(x2) || !Number.isFinite(y2) || !Number.isFinite(z2)
    ) {
      continue;
    }
    cleanPos.push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
    if (col) {
      for (const vi of [i0, i1, i2]) {
        const r = col.getX(vi);
        const g = col.getY(vi);
        const b = col.getZ(vi);
        cleanCol.push(
          Number.isFinite(r) ? r : 0.85,
          Number.isFinite(g) ? g : 0.85,
          Number.isFinite(b) ? b : 0.85,
        );
        if (colItemSize === 4) {
          const a = col.getW(vi);
          cleanCol.push(Number.isFinite(a) ? a : 1.0);
        }
      }
    }
  }

  geom.setIndex(null);
  geom.setAttribute("position", new BufferAttribute(new Float32Array(cleanPos), 3));
  if (col) {
    geom.setAttribute("color", new BufferAttribute(new Float32Array(cleanCol), colItemSize));
  }
  geom.deleteAttribute("normal");
  geom.deleteAttribute("uv");
  if (geom.groups && geom.groups.length > 0) {
    geom.clearGroups();
  }
  geom.computeVertexNormals();
  return true;
}

function finalizeLoadedArchGeometry(
  geom: BufferGeometry,
  isUpper: boolean,
): BufferGeometry {
  sanitizeNonFiniteGeometryInPlace(geom);
  // Prune bogus cross-arch bridge triangles FIRST so genuine base-cap triangles added next are never stripped
  let finalized = pruneCrossPalateTriangles(geom);
  finalized = capPlanarOpenings(finalized, isUpper);
  if (finalized.getAttribute("color")) {
    finalized.userData.baseColors = finalized.getAttribute("color")!.clone();
  }
  finalized.computeVertexNormals();
  finalized.computeBoundingBox();
  finalized.computeBoundingSphere();
  return finalized;
}

export async function extractGeometriesFromGlb(
  glbBuffer: ArrayBuffer,
): Promise<ExtractedGlbGeometries | null> {
  const decompressedGlb = decompressIfGzipped(glbBuffer);
  const gltfLoader = new GLTFLoader();
  const gltf = await gltfLoader.parseAsync(decompressedGlb, "");
  const baseGeoms: BufferGeometry[] = [];
  const attGeoms: BufferGeometry[] = [];

  gltf.scene.updateMatrixWorld(true);
  gltf.scene.traverse((child) => {
    if ((child as Mesh).isMesh) {
      const m = child as Mesh;
      const g = m.geometry.clone();
      g.applyMatrix4(m.matrixWorld);
      sanitizeColorAttribute(g);
      const name = (child.name || "").toLowerCase();
      if (name.includes("attachment")) {
        attGeoms.push(g);
      } else {
        baseGeoms.push(g);
      }
    }
  });

  if (baseGeoms.length === 0 && attGeoms.length === 0) return null;

  baseGeoms.forEach(sanitizeColorAttribute);
  attGeoms.forEach(sanitizeColorAttribute);

  if (attGeoms.length > 0) {
    const baseGeom =
      baseGeoms.length === 1
        ? baseGeoms[0]!
        : mergeGeometries(baseGeoms, false) || baseGeoms[0]!;
    const attGeom =
      attGeoms.length === 1
        ? attGeoms[0]!
        : mergeGeometries(attGeoms, false) || attGeoms[0]!;

    // Ensure baseGeom has vertex colors before merging with colored attGeom
    if (!baseGeom.getAttribute("color")) {
      const pos = baseGeom.getAttribute("position");
      if (pos) {
        const count = pos.count;
        const colors = new Float32Array(count * 3);
        // Default warm ivory enamel (0.76, 0.71, 0.63)
        for (let i = 0; i < count; i++) {
          colors[i * 3] = 0.76;
          colors[i * 3 + 1] = 0.71;
          colors[i * 3 + 2] = 0.63;
        }
        baseGeom.setAttribute("color", new BufferAttribute(colors, 3));
      }
    }

    calibrateGeometryColors(baseGeom);
    applyAttachmentContrastColor(attGeom);

    const fullGeom = safeMergeGeometries(baseGeom, attGeom);

    if (fullGeom.getAttribute("color")) {
      fullGeom.userData.baseColors = fullGeom.getAttribute("color")!.clone();
    }
    if (baseGeom.getAttribute("color")) {
      baseGeom.userData.baseColors = baseGeom.getAttribute("color")!.clone();
    }

    const cleanFull = fullGeom;
    const cleanBase = baseGeom;

    return {
      full: cleanFull,
      noAttachments: cleanBase,
      hasAttachments: true,
    };
  }

  // If no separate attachment submeshes are present in the GLB,
  // return the clean base geometry without altering or mutating any vertices.
  const baseGeom =
    baseGeoms.length === 1
      ? baseGeoms[0]!
      : mergeGeometries(baseGeoms, false) || baseGeoms[0]!;
  calibrateGeometryColors(baseGeom);

  const cleanBase = baseGeom;

  if (cleanBase.getAttribute("color")) {
    cleanBase.userData.baseColors = cleanBase.getAttribute("color")!.clone();
  }

  return {
    full: cleanBase,
    noAttachments: cleanBase,
    hasAttachments: false,
  };
}

/** Extracts native BufferGeometry directly from an in-memory GLB buffer in ~10ms.
 * Safely preserves multi-mesh containers (merging all arch submeshes). */
export async function extractGeometryFromGlb(glbBuffer: ArrayBuffer): Promise<BufferGeometry | null> {
  const result = await extractGeometriesFromGlb(glbBuffer);
  return result ? result.full : null;
}

async function fetchStl(
  url: string,
  signal?: AbortSignal,
): Promise<BufferOutcome> {
  if (signal?.aborted) {
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    throw err;
  }

  // 1. In-memory RAM cache check
  const cached = bufferCache.get(url);
  if (cached) {
    return { ok: true, buffer: cached };
  }

  const inFlight = inFlightFetches.get(url);
  if (inFlight) {
    return inFlight;
  }

  const promise = (async (): Promise<BufferOutcome> => {
    // 2. Persistent IndexedDB cache check (<5ms instant)
    if (modelStore) {
      try {
        const idbCached = await idbGet<ArrayBuffer>(url, modelStore);
        if (idbCached && idbCached.byteLength > 0) {
          const decompressed = decompressIfGzipped(idbCached);
          bufferCache.set(url, decompressed);
          if (isGlb(decompressed)) {
            rawGlbCache.set(url, decompressed);
          }
          reportDownloadProgress(url, idbCached.byteLength, idbCached.byteLength, true);
          return { ok: true, buffer: decompressed };
        }
      } catch {
        // Fall through to network fetch if IndexedDB read fails
      }
    }

    try {
      const response = await fetch(url, { signal });
      if (!response.ok) {
        return {
          ok: false,
          reason: `HTTP ${response.status} fetching "${url}"`,
        };
      }

      let buffer: ArrayBuffer;
      const contentLength = response.headers?.get
        ? response.headers.get("content-length")
        : null;
      const total = contentLength ? parseInt(contentLength, 10) : 0;

      // 3. Streaming download with live byte progress
      if (
        response.body &&
        typeof response.body.getReader === "function" &&
        total > 0
      ) {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let loaded = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            loaded += value.length;
            reportDownloadProgress(url, loaded, total, false);
          }
        }
        reportDownloadProgress(url, loaded, total, true);
        const merged = new Uint8Array(loaded);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.length;
        }
        buffer = merged.buffer;
      } else {
        try {
          buffer = await response.arrayBuffer();
          reportDownloadProgress(url, buffer.byteLength, total || buffer.byteLength, true);
        } catch (fetchErr: any) {
          if (fetchErr && (fetchErr.name === "AbortError" || String(fetchErr).includes("aborted"))) {
            return { ok: false, reason: "Fetch aborted" };
          }
          throw fetchErr;
        }
      }

      // Save raw compressed buffer in IndexedDB to save client disk storage
      if (modelStore) {
        idbSet(url, buffer, modelStore).catch(async (e) => {
          const isQuota = e && (e.name === "QuotaExceededError" || (e as any).code === 22);
          if (isQuota) {
            // Browser IndexedDB storage quota reached (common in Incognito mode or low disk space).
            // Evict oldest keys to free quota without disrupting the viewer
            try {
              const keys = await idbKeys<string>(modelStore);
              if (keys.length > 10) {
                await idbDelMany(keys.slice(0, 10), modelStore);
              }
            } catch {
              // Silently ignore eviction errors
            }
          }
        });
      }

      const decompressed = decompressIfGzipped(buffer);

      if (isGlb(decompressed)) {
        rawGlbCache.set(url, decompressed);
      }
      bufferCache.set(url, decompressed);

      return { ok: true, buffer: decompressed };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      return {
        ok: false,
        reason: `Network error fetching "${url}": ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      inFlightFetches.delete(url);
    }
  })();

  inFlightFetches.set(url, promise);
  return promise;
}

export { stlLoader };

export interface StageGeometries {
  readonly upper: BufferGeometry | null;
  readonly lower: BufferGeometry | null;
  readonly upperNoAttachments?: BufferGeometry | null;
  readonly lowerNoAttachments?: BufferGeometry | null;
  readonly hasAttachments?: boolean;
  readonly upperCentroids: Record<number, [number, number, number]>;
  readonly lowerCentroids: Record<number, [number, number, number]>;
}

const stageGeomCache = new Map<string, StageGeometries>();
const inFlightGeoms = new Map<
  string,
  Promise<
    { ok: true; geometries: StageGeometries } | { ok: false; reason: string }
  >
>();

export function getCachedStageGeometries(
  stageId: string,
): StageGeometries | undefined {
  return stageGeomCache.get(stageId);
}

export function isStageGeomCached(stageId: string): boolean {
  return stageGeomCache.has(stageId);
}

export type StageBufferedCallback = (
  stageId: string,
  cachedCount: number,
  totalCount: number,
) => void;

let globalStageBufferedCallback: StageBufferedCallback | null = null;
let totalRegisteredStagesCount = 0;

export function setStageBufferedCallback(cb: StageBufferedCallback | null): void {
  globalStageBufferedCallback = cb;
}

export function getBufferedStageCount(): number {
  return stageGeomCache.size;
}

export function getBufferedStageIds(): ReadonlySet<string> {
  return new Set(stageGeomCache.keys());
}

export function clearStageGeometryCache(): void {
  for (const entry of stageGeomCache.values()) {
    try { entry.upper?.dispose(); } catch {}
    try { entry.upperNoAttachments?.dispose(); } catch {}
    try { entry.lower?.dispose(); } catch {}
    try { entry.lowerNoAttachments?.dispose(); } catch {}
  }
  stageGeomCache.clear();
  inFlightGeoms.clear();
  activePrewarmPromise = null;
  currentRegisteredStages = [];
  rawGlbCache.clear();
  resetModelProgress();
  lastKnownValidUpperBuffer = null;
  lastKnownValidLowerBuffer = null;
  lastKnownValidUpperStageNum = null;
  lastKnownValidLowerStageNum = null;
}

/**
 * Loads, parses, and caches full Three.js geometries for a stage, including
 * pre-computed vertex normals, anatomical colors, per-tooth spatial centroids,
 * and distinct attachment/no-attachment configurations for visibility toggling.
 * Supports dual-arch as well as single-arch (upper-only or lower-only).
 *
 * Subsequent requests for the same stage resolve with 0ms latency.
 */
export async function loadStageGeometries(
  stage: StageDefinition,
  signal?: AbortSignal,
): Promise<
  { ok: true; geometries: StageGeometries } | { ok: false; reason: string }
> {
  const cached = stageGeomCache.get(stage.id);
  if (cached) {
    return { ok: true, geometries: cached };
  }

  const inFlight = inFlightGeoms.get(stage.id);
  if (inFlight) {
    return inFlight;
  }

  const promise = (async (): Promise<
    { ok: true; geometries: StageGeometries } | { ok: false; reason: string }
  > => {
    try {
      const outcome = await loadStageModels(stage.upper, stage.lower, signal);
      if (!outcome.ok) {
        return outcome;
      }

      const getGlbBuffer = (source?: ModelSource | null): ArrayBuffer | undefined => {
        if (!source) return undefined;
        if (typeof source === "object" && source !== null && "url" in source && source.url) {
          return rawGlbCache.get(source.url);
        }
        if (typeof source === "string") {
          return rawGlbCache.get(source);
        }
        return undefined;
      };

      let upperGeom: BufferGeometry | null = null;
      let upperNoAttGeom: BufferGeometry | null = null;
      let upperHasAtts = false;

      if (stage.upper && outcome.models.upperStl) {
        const upperGlb = getGlbBuffer(stage.upper);
        if (upperGlb) {
          const res = await extractGeometriesFromGlb(upperGlb);
          if (res) {
            upperGeom = res.full;
            upperNoAttGeom = res.noAttachments;
            upperHasAtts = res.hasAttachments;
          }
        }
        if (!upperGeom) {
          const isModelGlb = isGlb(outcome.models.upperStl);
          if (isModelGlb) {
            const res = await extractGeometriesFromGlb(outcome.models.upperStl);
            if (res) {
              upperGeom = res.full;
              upperNoAttGeom = res.noAttachments;
              upperHasAtts = res.hasAttachments;
            }
          } else {
            const rawUpper = stlLoader.parse(outcome.models.upperStl);
            if (rawUpper) {
              upperGeom = rawUpper;
              upperGeom.computeVertexNormals();
              if (!upperGeom.getAttribute("color")) {
                computeAnatomicalColors(
                  upperGeom,
                  stage.upper.filename || `${stage.label} - Upper`,
                );
              }
              calibrateGeometryColors(upperGeom);
              if (upperGeom.getAttribute("color")) {
                upperGeom.userData.baseColors = upperGeom.getAttribute("color")!.clone();
              }
              upperHasAtts = false;
              upperNoAttGeom = upperGeom;
            }
          }
        }
        if (upperGeom) {
          upperGeom = finalizeLoadedArchGeometry(upperGeom, true);
          if (upperNoAttGeom && upperNoAttGeom !== upperGeom) {
            upperNoAttGeom = finalizeLoadedArchGeometry(upperNoAttGeom, true);
          } else {
            upperNoAttGeom = upperGeom;
          }
        }
      }

      let lowerGeom: BufferGeometry | null = null;
      let lowerNoAttGeom: BufferGeometry | null = null;
      let lowerHasAtts = false;

      if (stage.lower && outcome.models.lowerStl) {
        const lowerGlb = getGlbBuffer(stage.lower);
        if (lowerGlb) {
          const res = await extractGeometriesFromGlb(lowerGlb);
          if (res) {
            lowerGeom = res.full;
            lowerNoAttGeom = res.noAttachments;
            lowerHasAtts = res.hasAttachments;
          }
        }
        if (!lowerGeom) {
          const isModelGlb = isGlb(outcome.models.lowerStl);
          if (isModelGlb) {
            const res = await extractGeometriesFromGlb(outcome.models.lowerStl);
            if (res) {
              lowerGeom = res.full;
              lowerNoAttGeom = res.noAttachments;
              lowerHasAtts = res.hasAttachments;
            }
          } else {
            const rawLower = stlLoader.parse(outcome.models.lowerStl);
            if (rawLower) {
              lowerGeom = rawLower;
              lowerGeom.computeVertexNormals();
              if (!lowerGeom.getAttribute("color")) {
                computeAnatomicalColors(
                  lowerGeom,
                  stage.lower.filename || `${stage.label} - Lower`,
                );
              }
              calibrateGeometryColors(lowerGeom);
              if (lowerGeom.getAttribute("color")) {
                lowerGeom.userData.baseColors = lowerGeom.getAttribute("color")!.clone();
              }
              lowerHasAtts = false;
              lowerNoAttGeom = lowerGeom;
            }
          }
        }
        if (lowerGeom) {
          lowerGeom = finalizeLoadedArchGeometry(lowerGeom, false);
          if (lowerNoAttGeom && lowerNoAttGeom !== lowerGeom) {
            lowerNoAttGeom = finalizeLoadedArchGeometry(lowerNoAttGeom, false);
          } else {
            lowerNoAttGeom = lowerGeom;
          }
        }
      }

      if (!upperGeom && !lowerGeom) {
        return { ok: false, reason: "Could not parse geometry for either arch in this stage." };
      }

      const upperCentroids = upperGeom ? computeToothCentroids(upperGeom, true) : {};
      const lowerCentroids = lowerGeom ? computeToothCentroids(lowerGeom, false) : {};

      const geometries: StageGeometries = {
        upper: upperGeom,
        lower: lowerGeom,
        upperNoAttachments: upperNoAttGeom,
        lowerNoAttachments: lowerNoAttGeom,
        hasAttachments: upperHasAtts || lowerHasAtts,
        upperCentroids,
        lowerCentroids,
      };
      stageGeomCache.set(stage.id, geometries);
      if (globalStageBufferedCallback) {
        globalStageBufferedCallback(stage.id, stageGeomCache.size, totalRegisteredStagesCount);
      }
      return { ok: true, geometries };
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      inFlightGeoms.delete(stage.id);
    }
  })();

  inFlightGeoms.set(stage.id, promise);
  return promise;
}

let currentRegisteredStages: readonly StageDefinition[] = [];
let activePrewarmPromise: Promise<void> | null = null;

/**
 * Prioritizes a specific stage by immediately invoking its geometry load.
 * If the user clicks Play or navigates ahead, this ensures the target stage is loaded immediately.
 */
export function prioritizeStage(stageId: string): void {
  if (stageGeomCache.has(stageId)) {
    return;
  }
  const stage = currentRegisteredStages.find((s) => s.id === stageId);
  if (stage) {
    void loadStageGeometries(stage);
  }
}

export function prioritizeStages(stageIds: readonly string[]): void {
  for (let i = 0; i < stageIds.length; i++) {
    const id = stageIds[i];
    if (id) prioritizeStage(id);
  }
}

/**
 * Pre-warms and parses all stage 3D geometries in parallel using a high-concurrency
 * worker pool (up to 12 parallel HTTP/2 streams).
 * Returns a real Promise that resolves when all stages have loaded into RAM/IndexedDB,
 * ensuring 100% zero-latency playback and instant scrubbing with zero buffering.
 */
export async function prewarmAllStageGeometries(
  stages: readonly StageDefinition[],
  concurrency = 12,
): Promise<void> {
  if (!stages || stages.length === 0) return;
  currentRegisteredStages = stages;
  totalRegisteredStagesCount = stages.length;

  if (activePrewarmPromise) {
    return activePrewarmPromise;
  }

  activePrewarmPromise = (async () => {
    try {
      let index = 0;
      const workerCount = Math.min(concurrency, stages.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (index < stages.length) {
          const currentStage = stages[index++];
          if (currentStage && !stageGeomCache.has(currentStage.id)) {
            try {
              await loadStageGeometries(currentStage);
            } catch (err) {
              console.warn(`Prewarm error on stage ${currentStage.id}:`, err);
            }
          }
        }
      });

      await Promise.allSettled(workers);
    } finally {
      activePrewarmPromise = null;
    }
  })();

  return activePrewarmPromise;
}

