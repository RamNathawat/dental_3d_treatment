/**
 * Digital Wax Blockout Mesh Generator.
 *
 * Component 1: Conformal Interproximal Crimson-Rose Wax
 * Component 2: Gingival Margin Relief (Green #4ade80 CEJ Collar)
 * Component 3: Dentition Undercuts (Blue #52b6f9 Smoothed Survey Blockout)
 *
 * Uses geometry-level caching for contacts, interproximal wedge buffers, CEJ boundaries,
 * and spatial weld tables so UI toggles run interactively on low-RAM laptops.
 */

import {
  BufferAttribute,
  BufferGeometry,
  Color,
  Vector3,
} from "three";
import { identifyToothAtPoint } from "../tooth-data";
import type {
  BlockoutProtocol,
  ContactFittingDiagnostic,
  ModelFittingSummary,
  SculptBrushStroke,
  StageBlockoutResult,
} from "./types";
import { analyzeUndercuts, getInsertionVector, isGumVertexColor } from "./undercut-analyzer";
import { detectMeshContacts, type DetectedContact } from "./mesh-contact-detector";
import {
  buildConformalMeshContext,
  createWaxWedgeGeometry,
  snapContactToLocalGap,
  type ConformalMeshContext,
} from "./wax-wedge-generator";
import { generateVolumetricSculptWax } from "./volumetric-wax-brush";
import {
  buildArchRaycastField,
  detectSegmentedAdjacentGaps,
  generateFlushInterproximalGapMesh,
  hasEnamelOnBothSides,
  optimizePullOffAxis,
  reconcileSegmentedContacts,
  resolveToothPairMetaForContact,
  runOdcRaycastBlockoutPilot,
  segmentDentalArch,
  type ArchRaycastField,
  type ArchSegmentation,
  type SegmentedContactMeta,
} from "./odc-raycast-blockout";

function computeMeshSurfaceAreaMm2(pos: Float32Array): number {
  let area = 0;
  for (let i = 0; i + 8 < pos.length; i += 9) {
    const abx = pos[i + 3]! - pos[i]!;
    const aby = pos[i + 4]! - pos[i + 1]!;
    const abz = pos[i + 5]! - pos[i + 2]!;
    const acx = pos[i + 6]! - pos[i]!;
    const acy = pos[i + 7]! - pos[i + 1]!;
    const acz = pos[i + 8]! - pos[i + 2]!;
    const cx = aby * acz - abz * acy;
    const cy = abz * acx - abx * acz;
    const cz = abx * acy - aby * acx;
    area += 0.5 * Math.hypot(cx, cy, cz);
  }
  return area;
}

export interface GenerateBlockoutOptions {
  /** Skip cloning & recomputing normals on the 500k+ mergedGeometry during live UI toggles. */
  readonly skipMergedGeometry?: boolean;
  /** Spatial Wax Carver strokes applied across interproximal wedges and tooth surfaces. */
  readonly sculptStrokes?: ReadonlyArray<SculptBrushStroke>;
  /**
   * Reference contacts from Stage 1 (or the anchor stage) for the same arch.
   * Prevents valid interproximal joints from randomly vanishing on intermediate stages
   * when minor tooth rotations temporarily merge connected components or dip below thresholds.
   */
  readonly referenceContacts?: ReadonlyArray<DetectedContact>;
}

interface WeldGraphCache {
  readonly head: Int32Array;
  readonly edgeTo: Int32Array;
  readonly edgeNext: Int32Array;
  readonly triAreas: Float32Array;
}

interface ReliefCacheEntry {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly colors: Float32Array;
  readonly gingPositions: Float32Array;
  readonly gingNormals: Float32Array;
  readonly gingColors: Float32Array;
  readonly ucPositions: Float32Array;
  readonly ucNormals: Float32Array;
  readonly ucColors: Float32Array;
  readonly volume: number;
  readonly ucAreaMm2?: number;
  readonly activeVerts: Uint32Array;
}

interface VertexTriTable {
  readonly count: number;
  readonly offsets: Int32Array;
  readonly triIds: Int32Array;
}

interface GeomPrecomputeCache {
  count: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  midX: number;
  focalZ: number;
  maxSpanAngle: number;
  isFullArch: boolean;
  modelHeight: number;
  archBounds: { minX: number; maxX: number; minZ: number; maxZ: number } | undefined;
  smoothPeak: Float32Array;
  isGumVertex: Uint8Array;
  gumCount: number;
  toothCount: number;
  detectedKey: string;
  detected: DetectedContact[];
  meshContext?: ConformalMeshContext | null;
  snappedAutoApplied?: boolean;
  isCervicalBorder?: Uint8Array;
  cejWeight?: Float32Array;
  hasCervicalBorder?: boolean;
  weldId?: Int32Array;
  weldCount?: number;
  weldLockedGeom?: Uint8Array;
  weldGraph?: WeldGraphCache;
  vertexFdi?: Uint8Array;
  vertTris?: VertexTriTable;
  ucDispCache?: {
    key: string;
    smoothedUcDisp: Float32Array;
  };
  reliefCacheMap?: Map<string, ReliefCacheEntry>;
  perContactWedgeCache?: Map<string, { positions: Float32Array; normals: Float32Array; volume: number }>;
  odcSegmentation?: ArchSegmentation;
  stageOptAxis?: {
    tiltXDeg: number;
    tiltYDeg: number;
    reductionPercent: number;
  };
  odcFieldKey?: string;
  odcField?: ArchRaycastField;
  odcMetaByKey?: Map<string, SegmentedContactMeta>;
  odcGapsMerged?: boolean;
  wedgeCache?: {
    key: string;
    geomKey: string;
    positions: Float32Array;
    normals: Float32Array;
    colors: Float32Array;
    slices: Array<{ contactKey: string; startFloat: number; lenFloats: number }>;
    sumVolume: number;
  };
}

function getOrCreatePrecomputeCache(
  baseGeometry: BufferGeometry,
  isUpper: boolean,
): GeomPrecomputeCache {
  const pos = baseGeometry.getAttribute("position");
  const count = pos.count;
  const cacheKey = `${isUpper ? "U" : "L"}:${count}`;
  const existing = baseGeometry.userData.__boPrecompute as GeomPrecomputeCache | undefined;
  if (existing && existing.detectedKey === cacheKey) {
    return existing;
  }

  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < count; i += 4) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }

  const midX = (minX + maxX) * 0.5;
  const focalZ = minZ - 12.0;
  const maxSpanAngle = 0.95;
  const spanX = maxX - minX;
  const isFullArch = spanX > 30.0;
  const modelHeight = maxY - minY;
  const archBounds = isFullArch ? { minX, maxX, minZ, maxZ } : undefined;

  // Curve of Spee sector peak tracking
  const numSectors = 120;
  const peakY = new Float32Array(numSectors);
  peakY.fill(isUpper ? Infinity : -Infinity);
  for (let i = 0; i < count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const angle = Math.atan2(x - midX, z - focalZ);
    const s = Math.max(
      0,
      Math.min(
        numSectors - 1,
        Math.floor(((angle + maxSpanAngle) / (2 * maxSpanAngle)) * numSectors),
      ),
    );
    if (isUpper ? y < peakY[s]! : y > peakY[s]!) {
      peakY[s] = y;
    }
  }
  const smoothPeak = new Float32Array(numSectors);
  for (let s = 0; s < numSectors; s++) {
    let sumY = 0, w = 0;
    for (let d = -3; d <= 3; d++) {
      const idx = s + d;
      if (idx >= 0 && idx < numSectors) {
        const v = peakY[idx]!;
        if (isUpper ? v < Infinity : v > -Infinity) {
          sumY += v;
          w++;
        }
      }
    }
    smoothPeak[s] = w > 0 ? sumY / w : (isUpper ? minY : maxY);
  }

  // Unified gum vs tooth segmentation (supports Uint8 & Float32 + lighter coral mucosal pinks)
  const colorAttr =
    (baseGeometry.userData?.baseColors instanceof BufferAttribute &&
    baseGeometry.userData.baseColors.count === count
      ? baseGeometry.userData.baseColors
      : null) || (baseGeometry.getAttribute("color") as BufferAttribute | undefined);
  const isGumVertex = new Uint8Array(count);
  let gumCount = 0;
  let toothCount = 0;
  if (colorAttr && colorAttr.count === count) {
    for (let i = 0; i < count; i++) {
      if (isGumVertexColor(colorAttr.getX(i), colorAttr.getY(i), colorAttr.getZ(i))) {
        isGumVertex[i] = 1;
        gumCount++;
      } else {
        toothCount++;
      }
    }
  }

  const detected = detectMeshContacts(baseGeometry, isUpper);

  const cache: GeomPrecomputeCache = {
    count,
    minX,
    maxX,
    minY,
    maxY,
    minZ,
    maxZ,
    midX,
    focalZ,
    maxSpanAngle,
    isFullArch,
    modelHeight,
    archBounds,
    smoothPeak,
    isGumVertex,
    gumCount,
    toothCount,
    detectedKey: cacheKey,
    detected,
  };
  baseGeometry.userData.__boPrecompute = cache;
  return cache;
}

function ensureCejBorderCache(
  baseGeometry: BufferGeometry,
  cache: GeomPrecomputeCache,
): { isCervicalBorder: Uint8Array; cejWeight?: Float32Array; hasCervicalBorder: boolean } {
  if (cache.isCervicalBorder && cache.hasCervicalBorder !== undefined) {
    return {
      isCervicalBorder: cache.isCervicalBorder,
      cejWeight: cache.cejWeight,
      hasCervicalBorder: cache.hasCervicalBorder,
    };
  }

  const pos = baseGeometry.getAttribute("position");
  const count = pos.count;
  const { isGumVertex, gumCount, toothCount } = cache;
  const isCervicalBorder = new Uint8Array(count);
  let hasCervicalBorder = false;

  if (gumCount > 0 && toothCount > 0) {
    const index = baseGeometry.getIndex();
    const numTris = index ? Math.floor(index.count / 3) : Math.floor(count / 3);

    // Pass 1: Direct CEJ seam triangles (welded meshes)
    for (let t = 0; t < numTris; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      const sum = isGumVertex[i0]! + isGumVertex[i1]! + isGumVertex[i2]!;
      if (sum === 1 || sum === 2) {
        isCervicalBorder[i0] = 2;
        isCervicalBorder[i1] = 2;
        isCervicalBorder[i2] = 2;
        hasCervicalBorder = true;
      }
    }

    // Spatial proximity fallback for un-welded multi-mesh GLB models (numeric keys + voxel dedup)
    if (!hasCervicalBorder) {
      const cellSize = 0.6;
      const hashCell = (bx: number, by: number, bz: number) =>
        ((bx + 512) * 1024 + (by + 512)) * 1024 + (bz + 512);
      const toothBuckets = new Map<number, number[]>();
      const seenToothVoxels = new Set<number>();
      for (let i = 0; i < count; i++) {
        if (isGumVertex[i] === 0) {
          const px = pos.getX(i), py = pos.getY(i), pz = pos.getZ(i);
          const vKey = hashCell(
            Math.round(px * 5),
            Math.round(py * 5),
            Math.round(pz * 5),
          );
          if (seenToothVoxels.has(vKey)) continue;
          seenToothVoxels.add(vKey);
          const key = hashCell(
            Math.round(px / cellSize),
            Math.round(py / cellSize),
            Math.round(pz / cellSize),
          );
          let arr = toothBuckets.get(key);
          if (!arr) {
            arr = [];
            toothBuckets.set(key, arr);
          }
          arr.push(i);
        }
      }
      const threshSq = 0.45 * 0.45;
      for (let i = 0; i < count; i++) {
        if (isGumVertex[i] === 1) {
          const px = pos.getX(i), py = pos.getY(i), pz = pos.getZ(i);
          const bx = Math.round(px / cellSize);
          const by = Math.round(py / cellSize);
          const bz = Math.round(pz / cellSize);
          let foundSeam = false;
          for (let ox = -1; ox <= 1 && !foundSeam; ox++) {
            for (let oy = -1; oy <= 1 && !foundSeam; oy++) {
              for (let oz = -1; oz <= 1 && !foundSeam; oz++) {
                const bucket = toothBuckets.get(hashCell(bx + ox, by + oy, bz + oz));
                if (!bucket) continue;
                for (let bi = 0; bi < bucket.length; bi++) {
                  const ti = bucket[bi]!;
                  const dx = px - pos.getX(ti);
                  const dy = py - pos.getY(ti);
                  const dz = pz - pos.getZ(ti);
                  if (dx * dx + dy * dy + dz * dz <= threshSq) {
                    isCervicalBorder[i] = 2;
                    isCervicalBorder[ti] = 2;
                    hasCervicalBorder = true;
                    foundSeam = true;
                    break;
                  }
                }
              }
            }
          }
        }
      }
    }

    // Pass 2: Smooth 4-ring geodesic CEJ band with welded Laplacian smoothing (smooth C1 gingival collar)
    if (hasCervicalBorder) {
      const { weldId, weldCount } = ensureWeldCache(baseGeometry, true, cache);
      const { head, edgeTo, edgeNext } = ensureWeldGraphCache(baseGeometry, weldId, weldCount, cache);
      const wVal = new Float32Array(weldCount);
      for (let i = 0; i < count; i++) {
        if (isCervicalBorder[i] === 2) {
          wVal[weldId[i]!] = 1.0;
        }
      }
      // 3-ring geodesic expansion with cosine taper (1.0 -> 0.72 -> 0.36 -> 0.12)
      const ringW = [0.78, 0.45, 0.18];
      for (let ring = 0; ring < ringW.length; ring++) {
        const nextW = new Float32Array(wVal);
        const rw = ringW[ring]!;
        for (let w = 0; w < weldCount; w++) {
          if (wVal[w]! > 0) continue;
          let maxNb = 0;
          for (let e = head[w]!; e !== -1; e = edgeNext[e]!) {
            const nv = wVal[edgeTo[e]!]!;
            if (nv > maxNb) maxNb = nv;
          }
          if (maxNb > 0) {
            nextW[w] = Math.max(nextW[w]!, maxNb * rw);
          }
        }
        wVal.set(nextW);
      }
      // 4 passes of Laplacian smoothing along welded mesh edges for glossy, non-voxelized ribbon
      const smW = new Float32Array(weldCount);
      for (let pass = 0; pass < 4; pass++) {
        smW.set(wVal);
        for (let w = 0; w < weldCount; w++) {
          let sum = wVal[w]! * 2;
          let deg = 2;
          for (let e = head[w]!; e !== -1; e = edgeNext[e]!) {
            sum += wVal[edgeTo[e]!]!;
            deg++;
          }
          smW[w] = sum / deg;
        }
        wVal.set(smW);
      }
      const cejWeight = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        const v = wVal[weldId[i]!]!;
        if (v >= 0.08) {
          cejWeight[i] = Math.min(1.0, v * 1.15);
          if (isCervicalBorder[i] === 0) isCervicalBorder[i] = 1;
        }
      }
      cache.cejWeight = cejWeight;
    }
  }

  cache.isCervicalBorder = isCervicalBorder;
  cache.hasCervicalBorder = hasCervicalBorder;
  return { isCervicalBorder, cejWeight: cache.cejWeight, hasCervicalBorder };
}

function ensureWeldCache(
  baseGeometry: BufferGeometry,
  isUpper: boolean,
  cache: GeomPrecomputeCache,
): { weldId: Int32Array; weldCount: number; weldLockedGeom: Uint8Array } {
  if (cache.weldId && cache.weldCount !== undefined && cache.weldLockedGeom) {
    return {
      weldId: cache.weldId,
      weldCount: cache.weldCount,
      weldLockedGeom: cache.weldLockedGeom,
    };
  }

  const pos = baseGeometry.getAttribute("position");
  const count = pos.count;
  const hasSegmentation = cache.gumCount > 0 && cache.toothCount > 0;
  const weldId = new Int32Array(count);
  const weldMap = new Map<number, number>();
  let weldCount = 0;

  for (let i = 0; i < count; i++) {
    const kx = Math.round(pos.getX(i) * 100) + 32768;
    const ky = Math.round(pos.getY(i) * 100) + 32768;
    const kz = Math.round(pos.getZ(i) * 100) + 32768;
    const key = (kx * 65536 + ky) * 65536 + kz;
    let wid = weldMap.get(key);
    if (wid === undefined) {
      wid = weldCount++;
      weldMap.set(key, wid);
    }
    weldId[i] = wid;
  }

  const weldLockedGeom = new Uint8Array(weldCount);
  const { isGumVertex, modelHeight, minY, maxY } = cache;
  for (let i = 0; i < count; i++) {
    const wid = weldId[i]!;
    const y = pos.getY(i);
    const isBaseZoneFast =
      modelHeight > 12.0 && (isUpper ? y >= maxY - 2.2 : y <= minY + 2.2);
    const isGum = hasSegmentation && isGumVertex[i] === 1;
    if (isBaseZoneFast || isGum) {
      weldLockedGeom[wid] = 1;
    }
  }

  cache.weldId = weldId;
  cache.weldCount = weldCount;
  cache.weldLockedGeom = weldLockedGeom;
  return { weldId, weldCount, weldLockedGeom };
}

function ensureVertexFdiCache(
  baseGeometry: BufferGeometry,
  isUpper: boolean,
  cache: GeomPrecomputeCache,
): Uint8Array {
  if (cache.vertexFdi) return cache.vertexFdi;
  const pos = baseGeometry.getAttribute("position");
  const count = pos.count;
  const fdiArr = new Uint8Array(count);
  const archBounds = cache.archBounds;
  for (let i = 0; i < count; i++) {
    fdiArr[i] = identifyToothAtPoint(
      { x: pos.getX(i), y: pos.getY(i), z: pos.getZ(i) },
      isUpper,
      archBounds,
    ).fdi;
  }
  cache.vertexFdi = fdiArr;
  return fdiArr;
}

function ensureWeldGraphCache(
  baseGeometry: BufferGeometry,
  weldId: Int32Array,
  weldCount: number,
  cache: GeomPrecomputeCache,
): WeldGraphCache {
  if (cache.weldGraph) return cache.weldGraph;
  const pos = baseGeometry.getAttribute("position");
  const index = baseGeometry.getIndex();
  const numTris = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
  const head = new Int32Array(weldCount).fill(-1);
  const edgeTo = new Int32Array(numTris * 6);
  const edgeNext = new Int32Array(numTris * 6);
  const triAreas = new Float32Array(numTris);
  let ePtr = 0;
  const addDirEdge = (u: number, v: number) => {
    if (u === v) return;
    edgeTo[ePtr] = v;
    edgeNext[ePtr] = head[u]!;
    head[u] = ePtr++;
  };

  for (let t = 0; t < numTris; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const w0 = weldId[i0]!, w1 = weldId[i1]!, w2 = weldId[i2]!;
    addDirEdge(w0, w1); addDirEdge(w1, w0);
    addDirEdge(w1, w2); addDirEdge(w2, w1);
    addDirEdge(w2, w0); addDirEdge(w0, w2);

    const ax = pos.getX(i1) - pos.getX(i0), ay = pos.getY(i1) - pos.getY(i0), az = pos.getZ(i1) - pos.getZ(i0);
    const bx = pos.getX(i2) - pos.getX(i0), by = pos.getY(i2) - pos.getY(i0), bz = pos.getZ(i2) - pos.getZ(i0);
    const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
    triAreas[t] = Math.hypot(cx, cy, cz) * (0.5 / 3.0);
  }

  const graph: WeldGraphCache = { head, edgeTo, edgeNext, triAreas };
  cache.weldGraph = graph;
  return graph;
}

function ensureVertexTriTable(
  baseGeometry: BufferGeometry,
  cache: GeomPrecomputeCache,
): VertexTriTable {
  if (cache.vertTris && cache.vertTris.count === cache.count) {
    return cache.vertTris;
  }
  const pos = baseGeometry.getAttribute("position");
  const count = pos.count;
  const index = baseGeometry.getIndex();
  const numTris = index ? Math.floor(index.count / 3) : Math.floor(count / 3);
  const counts = new Int32Array(count);
  for (let t = 0; t < numTris; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    counts[i0] = (counts[i0] ?? 0) + 1;
    counts[i1] = (counts[i1] ?? 0) + 1;
    counts[i2] = (counts[i2] ?? 0) + 1;
  }
  const offsets = new Int32Array(count + 1);
  for (let i = 0; i < count; i++) {
    offsets[i + 1] = offsets[i]! + counts[i]!;
  }
  const triIds = new Int32Array(offsets[count]!);
  const cursor = new Int32Array(offsets);
  for (let t = 0; t < numTris; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    triIds[cursor[i0]!] = t; cursor[i0] = cursor[i0]! + 1;
    triIds[cursor[i1]!] = t; cursor[i1] = cursor[i1]! + 1;
    triIds[cursor[i2]!] = t; cursor[i2] = cursor[i2]! + 1;
  }
  const table: VertexTriTable = { count, offsets, triIds };
  cache.vertTris = table;
  return table;
}

/**
 * Generates blockout geometry for a dental arch according to the clinical protocol.
 */
export function generateBlockout(
  baseGeometry: BufferGeometry,
  isUpper: boolean,
  protocol: BlockoutProtocol,
  stageNumber = 1,
  stageId = `stage-${String(stageNumber).padStart(2, "0")}`,
  sculptDeltas?: Map<number, [number, number, number]>,
  options?: GenerateBlockoutOptions,
): StageBlockoutResult {
  const pos = baseGeometry.getAttribute("position");
  if (!pos || pos.count === 0) {
    return {
      stageId,
      stageNumber,
      baseGeometry,
      waxGeometry: null,
      mergedGeometry: baseGeometry.clone(),
      lastUpdated: Date.now(),
    };
  }

  if (!baseGeometry.getAttribute("normal")) {
    baseGeometry.computeVertexNormals();
  }
  const norm = baseGeometry.getAttribute("normal");
  const count = pos.count;

  // Shared geometry-level precompute (contacts, bounds, Curve of Spee, gum/tooth segmentation)
  const pre = getOrCreatePrecomputeCache(baseGeometry, isUpper);

  // Keep ONE fixed pull-off axis across all stages by default (clinical aligner standard:
  // undercuts reduce because teeth upright into alignment, not because the pull-off axis shifts).
  // Only adapt per stage when protocol.insertionAxis.autoOptimize is explicitly set to true.
  let effectiveAxis = protocol.insertionAxis;
  let adaptedAxis: StageBlockoutResult["adaptedAxis"];
  if (stageNumber > 1 && protocol.insertionAxis.autoOptimize === true) {
    if (!pre.odcSegmentation) {
      pre.odcSegmentation = segmentDentalArch(baseGeometry, undefined, undefined, isUpper, pre.detected);
    }
    if (!pre.stageOptAxis) {
      const opt = optimizePullOffAxis(baseGeometry, pre.odcSegmentation, isUpper);
      pre.stageOptAxis = {
        tiltXDeg: opt.tiltXDeg,
        tiltYDeg: opt.tiltYDeg,
        reductionPercent: opt.reductionPercent,
      };
    }
    adaptedAxis = pre.stageOptAxis;
    effectiveAxis = {
      ...protocol.insertionAxis,
      tiltX: pre.stageOptAxis.tiltXDeg,
      tiltY: pre.stageOptAxis.tiltYDeg,
    };
  }

  // Run automated draw-axis survey (geometry-cached for instant UI threshold/toggle updates)
  const survey = analyzeUndercuts(
    baseGeometry,
    isUpper,
    effectiveAxis,
    protocol.undercut.draftAngleDeg,
    protocol.undercut.maxDepthMm,
  );

  const {
    minX, maxX, minY, maxY, minZ, maxZ,
    midX, focalZ, maxSpanAngle, isFullArch, modelHeight,
    smoothPeak, detected,
  } = pre;

  if (pre.meshContext === undefined) {
    pre.meshContext = buildConformalMeshContext(baseGeometry, isUpper);
  }
  const meshContext = pre.meshContext;

  // One-time dynamic open-gap corridor alignment for auto-detected contacts so crooked/off-center
  // gaps (e.g. asymmetric midline diastemas like 11-21) snap straight & centered on initial load.
  if (meshContext && !pre.snappedAutoApplied) {
    pre.snappedAutoApplied = true;
    for (let i = 0; i < detected.length; i++) {
      const dc = detected[i]!;
      const isAnt = Math.abs(dc.toothA % 10) <= 3 && Math.abs(dc.toothB % 10) <= 3;
      const snapped = snapContactToLocalGap(dc.position, dc.normal, meshContext, {
        isCustomOrDragged: false,
        snapYIfBuried: true,
        isAnterior: isAnt,
      });
      if (snapped.snapped && snapped.isOpenGap) {
        const papillaDrop = isAnt ? 2.2 : 1.8;
        const newApexY = snapped.position[1];
        detected[i] = {
          ...dc,
          position: snapped.position,
          normal: snapped.normal,
          apexY: newApexY,
          baseY: parseFloat((isUpper ? newApexY + papillaDrop : newApexY - papillaDrop).toFixed(2)),
          clearanceMm: Math.max(dc.clearanceMm, snapped.gapWidthMm),
        };
      }
    }
  }

  // Unified Clinical Blockout (ODC pull-off axis + BVH raycast + per-tooth segmentation + SDF)
  // On Stage > 1 with canonical Stage-1/previous-stage referenceContacts, track each contact
  // locally within physiological bounds and lock canonical contact topology (zero phantom 27-28!).
  const pullDirVec = getInsertionVector(effectiveAxis, isUpper);
  const hasRefTracking =
    stageNumber > 1 && Boolean(options?.referenceContacts && options.referenceContacts.length >= 2);
  const refTrackSig = hasRefTracking
    ? options!.referenceContacts!
        .map((r) => `${r.contactKey}:${r.position[0].toFixed(1)},${r.position[2].toFixed(1)}`)
        .join("|")
    : "auto";
  const axisFieldKey = `${pullDirVec.x.toFixed(3)},${pullDirVec.y.toFixed(3)},${pullDirVec.z.toFixed(3)}|${refTrackSig}`;

  if (!pre.odcField || pre.odcFieldKey !== axisFieldKey) {
    const baseDetectedForStage = hasRefTracking
      ? detectMeshContacts(baseGeometry, isUpper, options!.referenceContacts!)
      : detected;
    if (!pre.odcSegmentation || hasRefTracking) {
      pre.odcSegmentation = segmentDentalArch(
        baseGeometry,
        undefined,
        undefined,
        isUpper,
        baseDetectedForStage,
      );
    }
    const odcField = buildArchRaycastField(baseGeometry, isUpper, {
      gridStepMm: 0.24,
      pullDir: pullDirVec,
      cachedSegmentation: pre.odcSegmentation,
    });
    const segGaps = detectSegmentedAdjacentGaps(baseGeometry, odcField);
    const reconciled = reconcileSegmentedContacts(
      baseDetectedForStage,
      segGaps,
      isUpper,
      pre.archBounds,
      baseGeometry,
      odcField,
      hasRefTracking,
    );
    detected.splice(0, detected.length, ...reconciled.contacts);
    pre.odcGapsMerged = true;
    pre.odcField = odcField;
    pre.odcMetaByKey = reconciled.metaByKey;
    pre.odcFieldKey = axisFieldKey;
  }

  // Cross-stage contact continuity: ensure valid contacts from Stage 1 (or saved contactOverrides)
  // never randomly vanish on intermediate stages while both adjacent teeth are still present.
  const stageDetected: DetectedContact[] = [...detected];
  if (pre.odcField && (options?.referenceContacts?.length || protocol.contactOverrides)) {
    const existingKeys = new Set(stageDetected.map((c) => c.contactKey));
    const isCovered = (key: string, pt: readonly [number, number, number]): boolean => {
      if (existingKeys.has(key)) return true;
      for (let i = 0; i < stageDetected.length; i++) {
        const sc = stageDetected[i]!;
        const dx = sc.position[0] - pt[0];
        const dz = sc.position[2] - pt[2];
        if (dx * dx + dz * dz < 3.4 * 3.4) return true;
      }
      return false;
    };

    const tryCarryOver = (cand: DetectedContact) => {
      if (protocol.disabledContacts?.[cand.contactKey]) return;
      // Strict arch-quadrant guard: never carry Upper (11-28) contacts onto Lower (31-48) or vice versa
      if (cand.toothA > 0 && cand.toothB > 0) {
        const candIsUpper = cand.toothA < 30 && cand.toothB < 30;
        if (candIsUpper !== isUpper) return;
      }
      if (isCovered(cand.contactKey, cand.position)) return;
      let pos = cand.position;
      let norm = cand.normal;
      if (meshContext) {
        const isAntC = Math.abs(cand.toothA % 10) <= 3 && Math.abs(cand.toothB % 10) <= 3;
        const snapped = snapContactToLocalGap(pos, norm, meshContext, {
          isCustomOrDragged: false,
          snapYIfBuried: true,
          isAnterior: isAntC,
        });
        // Reject carryover contacts floating in empty air away from this stage's teeth
        if (!snapped.snapped) return;
        pos = snapped.position;
        norm = snapped.normal;
        if (isCovered(cand.contactKey, pos)) return;
      }
      const carried: DetectedContact = {
        ...cand,
        index: stageDetected.length,
        position: pos,
        normal: norm,
        apexY: pos[1],
      };
      if (!hasEnamelOnBothSides(baseGeometry, pre.odcField!, carried, true)) return;
      stageDetected.push(carried);
      existingKeys.add(carried.contactKey);
      if (pre.odcMetaByKey && !pre.odcMetaByKey.has(carried.contactKey)) {
        const recMeta = resolveToothPairMetaForContact(baseGeometry, pre.odcField!, carried);
        if (recMeta) {
          pre.odcMetaByKey.set(carried.contactKey, recMeta);
        }
      }
    };

    if (stageNumber > 1 && options?.referenceContacts) {
      for (const ref of options.referenceContacts) {
        tryCarryOver(ref);
      }
    }
    if (stageNumber > 1 && protocol.contactOverrides) {
      for (const [ovKey, ovPt] of Object.entries(protocol.contactOverrides)) {
        if (existingKeys.has(ovKey) || protocol.disabledContacts?.[ovKey]) continue;
        const m = ovKey.match(/^(\d+)-(\d+)/);
        const toothA = m ? parseInt(m[1]!, 10) : 0;
        const toothB = m ? parseInt(m[2]!, 10) : 0;
        if (toothA > 0 && toothB > 0) {
          const ovIsUpper = toothA < 30 && toothB < 30;
          if (ovIsUpper !== isUpper) continue;
        }
        const refMatch = options?.referenceContacts?.find((r) => r.contactKey === ovKey);
        const normal: [number, number, number] = refMatch?.normal ?? [1, 0, 0];
        tryCarryOver({
          id: `carry-ov-${ovKey}`,
          index: stageDetected.length,
          contactKey: ovKey,
          label: `Gap ${ovKey}`,
          toothA,
          toothB,
          position: [ovPt[0], ovPt[1], ovPt[2]],
          normal,
          clearanceMm: refMatch?.clearanceMm ?? 0.25,
          spanMm: refMatch?.spanMm ?? 0.85,
          apexY: ovPt[1],
          baseY: isUpper ? ovPt[1] + 2.0 : ovPt[1] - 2.0,
          buccalWidthMm: refMatch?.buccalWidthMm ?? 2.2,
          lingualWidthMm: refMatch?.lingualWidthMm ?? 2.2,
        });
      }
    }
  }

  const contacts: ContactFittingDiagnostic[] = stageDetected
    .filter((c) => !protocol.disabledContacts?.[c.contactKey])
    .map((c) => {
      const override = protocol.contactOverrides?.[c.contactKey];
      const pt: [number, number, number] = override
        ? [override[0], override[1], override[2]]
        : c.position;
      let normal = c.normal;
      if (override && meshContext) {
        const snappedOv = snapContactToLocalGap(pt, c.normal, meshContext, {
          isCustomOrDragged: true,
          snapYIfBuried: false,
        });
        normal = snappedOv.normal;
      }
      return {
        contactKey: c.contactKey,
        label: c.label,
        toothA: c.toothA,
        toothB: c.toothB,
        spanMm: c.spanMm,
        contactPoint: pt,
        normal,
        apexY: override ? pt[1] : c.apexY,
        baseY: c.baseY,
        buccalWidthMm: c.buccalWidthMm,
        lingualWidthMm: c.lingualWidthMm,
        isSealed: true,
        clearanceMm: c.clearanceMm,
      };
    });

  if (protocol.customContacts && protocol.customContacts.length > 0) {
    for (const cc of protocol.customContacts) {
      if (cc.arch && cc.arch !== (isUpper ? "upper" : "lower")) continue;
      if (protocol.disabledContacts?.[cc.key]) continue;
      const override = protocol.contactOverrides?.[cc.key];
      const rawPt: [number, number, number] = override
        ? [override[0], override[1], override[2]]
        : cc.position;
      const snappedCustom = meshContext
        ? snapContactToLocalGap(rawPt, undefined, meshContext, {
            isCustomOrDragged: true,
            snapYIfBuried: false,
          })
        : null;
      const pt: [number, number, number] = rawPt;
      contacts.push({
        contactKey: cc.key,
        label: cc.label || `Custom Contact (${cc.key})`,
        toothA: 0,
        toothB: 0,
        spanMm: 6.5,
        contactPoint: pt,
        normal: snappedCustom?.normal ?? [1, 0, 0],
        apexY: pt[1],
        baseY: pt[1] - (isUpper ? 4.0 : -4.0),
        buccalWidthMm: 2.0,
        lingualWidthMm: 2.0,
        isSealed: true,
        clearanceMm: snappedCustom?.isOpenGap ? Math.max(0.5, snappedCustom.gapWidthMm) : 0.35,
      });
    }
  }

  // Component 1: Conformal Interproximal Wax (cached across UI toggles!)
  let wedgePos: Float32Array = new Float32Array(0);
  let wedgeNorm: Float32Array = new Float32Array(0);
  let wedgeCol: Float32Array = new Float32Array(0);
  let sumVolume = 0;

  const isContrastColor = protocol.colorMode === "contrast";
  const defaultWaxColor = new Color(isContrastColor ? 0x06b6d4 : 0xD83D56);
  const highlightWaxColor = new Color(0xFACC15);

  if (protocol.interproximal.enabled && contacts.length > 0) {
    const focusKey = protocol.singleGapFocusKey ?? "all";
    const thicknessMm = protocol.interproximal.thicknessMm ?? 0.60;
    const bridgeSpaces = Boolean(protocol.interproximal.bridgeSpaces);
    const geomKey = JSON.stringify({
      focusKey,
      thicknessMm,
      bridgeSpaces,
      axisFieldKey,
      disabled: protocol.disabledContacts ?? null,
      overrides: protocol.contactOverrides ?? null,
      rotations: protocol.contactRotations ?? null,
      custom: protocol.customContacts ?? null,
    });
    const overridesKey = JSON.stringify({
      geomKey,
      selected: protocol.selectedContactKey ?? null,
      colorMode: protocol.colorMode ?? "clinical",
    });

    if (pre.wedgeCache && pre.wedgeCache.key === overridesKey) {
      wedgePos = pre.wedgeCache.positions;
      wedgeNorm = pre.wedgeCache.normals;
      wedgeCol = pre.wedgeCache.colors;
      sumVolume = pre.wedgeCache.sumVolume;
    } else if (pre.wedgeCache && pre.wedgeCache.geomKey === geomKey) {
      // Geometry unchanged — instant (<0.5ms) recolor when toggling Cyan/Clinical view or selecting a contact!
      wedgePos = pre.wedgeCache.positions;
      wedgeNorm = pre.wedgeCache.normals;
      sumVolume = pre.wedgeCache.sumVolume;
      wedgeCol = new Float32Array(wedgePos.length);
      for (const sl of pre.wedgeCache.slices) {
        const isSelected =
          focusKey && focusKey !== "all"
            ? sl.contactKey === focusKey
            : protocol.selectedContactKey
              ? sl.contactKey === protocol.selectedContactKey
              : false;
        const curColor = isSelected ? highlightWaxColor : defaultWaxColor;
        const end = sl.startFloat + sl.lenFloats;
        for (let ci = sl.startFloat; ci < end; ci += 3) {
          wedgeCol[ci] = curColor.r;
          wedgeCol[ci + 1] = curColor.g;
          wedgeCol[ci + 2] = curColor.b;
        }
      }
      pre.wedgeCache = {
        ...pre.wedgeCache,
        key: overridesKey,
        colors: wedgeCol,
      };
    } else {
      let targetContacts: ContactFittingDiagnostic[] = [];
      if (focusKey === "all" || !focusKey) {
        targetContacts = contacts;
      } else {
        const match = contacts.find((c) => c.contactKey === focusKey);
        targetContacts = match ? [match] : contacts;
      }

      const wedgeMeshContext = meshContext ?? buildConformalMeshContext(baseGeometry, isUpper);

      const posChunks: Float32Array[] = [];
      const normChunks: Float32Array[] = [];
      const colChunks: Float32Array[] = [];
      const slices: Array<{ contactKey: string; startFloat: number; lenFloats: number }> = [];
      let totalFloats = 0;

      for (const c of targetContacts) {
        const isSelected =
          focusKey && focusKey !== "all"
            ? c.contactKey === focusKey
            : protocol.selectedContactKey
              ? c.contactKey === protocol.selectedContactKey
              : false;
        const curColor = isSelected ? highlightWaxColor : defaultWaxColor;
        const isUserTuned = Boolean(protocol.contactOverrides?.[c.contactKey]);

        const detectedC: DetectedContact = {
          id: `contact-${c.contactKey}`,
          index: 0,
          contactKey: c.contactKey,
          label: c.label,
          toothA: c.toothA,
          toothB: c.toothB,
          position: [c.contactPoint[0], c.contactPoint[1], c.contactPoint[2]],
          normal: c.normal ?? [1, 0, 0],
          clearanceMm: c.clearanceMm ?? 0.35,
          spanMm: c.spanMm,
          apexY: c.apexY,
          baseY: c.baseY,
          buccalWidthMm: c.buccalWidthMm,
          lingualWidthMm: c.lingualWidthMm,
        };

        // Respect Gap Filler = OFF on open diastemas (> 1.10 mm): do NOT bridge empty space with a
        // floating square interproximal block when the two teeth clearly do not touch!
        const isCustomContact = c.toothA === 0 && c.toothB === 0;
        if (
          !bridgeSpaces &&
          !isUserTuned &&
          !isCustomContact &&
          pre.odcField &&
          pre.odcField.teeth.length >= 4 &&
          (c.clearanceMm ?? 0) > 1.10
        ) {
          continue;
        }

        const isAnt = Math.abs(c.toothA % 10) <= 3 && Math.abs(c.toothB % 10) <= 3;
        const isMolar = Math.abs(c.toothA % 10) >= 6 || Math.abs(c.toothB % 10) >= 6;
        const rotDeg = protocol.contactRotations?.[c.contactKey] ?? 0;
        const contactCacheKey = `${c.contactKey}|${isUpper ? 1 : 0}|${axisFieldKey}|${thicknessMm.toFixed(2)}|${bridgeSpaces ? 1 : 0}|${isUserTuned ? 1 : 0}|${rotDeg.toFixed(1)}|${c.contactPoint[0].toFixed(2)},${c.contactPoint[1].toFixed(2)},${c.contactPoint[2].toFixed(2)}|${(c.normal?.[0] ?? 1).toFixed(3)},${(c.normal?.[2] ?? 0).toFixed(3)}|${c.toothA},${c.toothB}`;
        let perContactMap = pre.perContactWedgeCache;
        if (!perContactMap) {
          perContactMap = new Map();
          pre.perContactWedgeCache = perContactMap;
        }
        let cachedSingle = perContactMap.get(contactCacheKey);
        if (!cachedSingle) {
          const segMeta = pre.odcMetaByKey?.get(c.contactKey);
          let effectiveTangent: readonly [number, number, number] | undefined = segMeta?.tangent;
          let activeDetectedC = detectedC;
          if (Math.abs(rotDeg) > 0.05) {
            const baseT = segMeta?.tangent ?? detectedC.normal;
            const vT = new Vector3(baseT[0], baseT[1], baseT[2]);
            vT.applyAxisAngle(pullDirVec, (rotDeg * Math.PI) / 180).normalize();
            effectiveTangent = [vT.x, vT.y, vT.z];
            activeDetectedC = { ...detectedC, normal: [vT.x, vT.y, vT.z] };
          }
          const flushRes = pre.odcField
            ? generateFlushInterproximalGapMesh(baseGeometry, pre.odcField, activeDetectedC, {
                thicknessMm,
                voxelStepMm: 0.16,
                isAnterior: isAnt,
                toothIdA: segMeta?.toothIdA,
                toothIdB: segMeta?.toothIdB,
                tangent: effectiveTangent,
              })
            : null;
          if (flushRes && flushRes.positions.length >= 18) {
            cachedSingle = {
              positions: flushRes.positions,
              normals: flushRes.normals,
              volume: Math.max(0.25, flushRes.volume),
            };
          } else if (!pre.odcField || pre.odcField.teeth.length < 2) {
            // Only allow legacy geometric wedge fallback on unsegmented synthetic test meshes —
            // NEVER fall back on real clinical arches (eliminates legacy bow-ties & detached confetti!).
            const wedge = createWaxWedgeGeometry(detectedC, isUpper, {
              concavityMm: 0.25,
              maxSpanMm: isAnt ? 0.48 : (isMolar ? 0.85 : 0.64),
              thicknessMm,
              bridgeSpaces,
              meshContext: wedgeMeshContext,
              isUserTuned,
              skipGapSnap: !isUserTuned && !isCustomContact,
            });
            const posAttr = wedge.getAttribute("position");
            const normAttr = wedge.getAttribute("normal");
            if (posAttr && normAttr) {
              const estVol = Math.max(
                0.4,
                c.spanMm *
                  0.14 *
                  (Math.abs(c.baseY - c.apexY) || 2.5) *
                  Math.max(0.35, thicknessMm),
              );
              cachedSingle = {
                positions: posAttr.array as Float32Array,
                normals: normAttr.array as Float32Array,
                volume: estVol,
              };
            }
          }
          if (cachedSingle) {
            if (perContactMap.size >= 160) {
              const oldestKey = perContactMap.keys().next().value;
              if (oldestKey !== undefined) perContactMap.delete(oldestKey);
            }
            perContactMap.set(contactCacheKey, cachedSingle);
          }
        }

        if (cachedSingle) {
          const pArr = cachedSingle.positions;
          const nArr = cachedSingle.normals;
          const vCount = Math.floor(pArr.length / 3);
          const cArr = new Float32Array(vCount * 3);
          for (let ci = 0; ci < vCount; ci++) {
            cArr[ci * 3] = curColor.r;
            cArr[ci * 3 + 1] = curColor.g;
            cArr[ci * 3 + 2] = curColor.b;
          }
          slices.push({
            contactKey: c.contactKey,
            startFloat: totalFloats,
            lenFloats: pArr.length,
          });
          posChunks.push(pArr);
          normChunks.push(nArr);
          colChunks.push(cArr);
          totalFloats += pArr.length;

          // Sum genuine solid CAD wedge volume (mm^3) so 0.10 -> 0.60 -> 1.50 mm grows strictly monotonically
          sumVolume += cachedSingle.volume;
        }
      }

      // Layer 1 (Interproximal Wax) maps strictly 1-to-1 to active interproximal contact markers
      // (matching Titan Auto Wax-Up: zero marker-less edentulous/terminal blobs injected into Layer 1).

      wedgePos = new Float32Array(totalFloats);
      wedgeNorm = new Float32Array(totalFloats);
      wedgeCol = new Float32Array(totalFloats);
      let wOff = 0;
      for (let k = 0; k < posChunks.length; k++) {
        const pc = posChunks[k]!;
        wedgePos.set(pc, wOff);
        wedgeNorm.set(normChunks[k]!, wOff);
        wedgeCol.set(colChunks[k]!, wOff);
        wOff += pc.length;
      }

      pre.wedgeCache = {
        key: overridesKey,
        geomKey,
        positions: wedgePos,
        normals: wedgeNorm,
        colors: wedgeCol,
        slices,
        sumVolume,
      };
    }
  }

  // Apply chronological `+ Add Wax` / `- Carve Wax` / `~ Smooth` strokes directly to interproximal wedges
  // as a SOLID watertight surface deformation (never ripping open jagged holes into a hollow shell!),
  // and respecting `lockedContactKey` so sculpting one gap never touches neighboring gaps.
  const allWedgeSculptStrokes = options?.sculptStrokes?.filter(
    (s) => s.mode === "remove" || s.mode === "add",
  );
  const smoothStrokes = options?.sculptStrokes?.filter((s) => s.mode === "smooth");
  const activeWedgeSlices = pre.wedgeCache?.slices ?? [];
  let wedgeTriContactKeys: string[] | null = null;
  if (
    wedgePos.length >= 9 &&
    activeWedgeSlices.length > 0 &&
    ((allWedgeSculptStrokes && allWedgeSculptStrokes.some((s) => Boolean(s.lockedContactKey))) ||
      (smoothStrokes && smoothStrokes.some((s) => Boolean(s.lockedContactKey))))
  ) {
    const triTotal = Math.floor(wedgePos.length / 9);
    wedgeTriContactKeys = new Array<string>(triTotal).fill("");
    for (let sIdx = 0; sIdx < activeWedgeSlices.length; sIdx++) {
      const sl = activeWedgeSlices[sIdx]!;
      const tStart = Math.floor(sl.startFloat / 9);
      const tEnd = Math.min(triTotal, Math.floor((sl.startFloat + sl.lenFloats) / 9));
      for (let t = tStart; t < tEnd; t++) {
        wedgeTriContactKeys[t] = sl.contactKey;
      }
    }
  }

  if (allWedgeSculptStrokes && allWedgeSculptStrokes.length > 0 && wedgePos.length >= 9) {
    const triTotal = Math.floor(wedgePos.length / 9);
    const vTotal = triTotal * 3;
    const vertDisp = new Float32Array(vTotal);
    let anyWedgeModified = false;

    for (let vi = 0; vi < vTotal; vi++) {
      const o = vi * 3;
      const triKey = wedgeTriContactKeys ? wedgeTriContactKeys[Math.floor(vi / 3)] : "";
      const vx = wedgePos[o]!, vy = wedgePos[o + 1]!, vz = wedgePos[o + 2]!;
      let netDisp = 0;
      let touched = false;

      for (let si = 0; si < allWedgeSculptStrokes.length; si++) {
        const st = allWedgeSculptStrokes[si]!;
        if (st.lockedContactKey && triKey && st.lockedContactKey !== triKey) continue;
        const r = st.radiusMm;
        const dx = vx - st.center[0];
        if (dx > r || dx < -r) continue;
        const dy = vy - st.center[1];
        if (dy > r || dy < -r) continue;
        const dz = vz - st.center[2];
        if (dz > r || dz < -r) continue;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < r * r) {
          // For `- Carve Wax`, ONLY indent vertices facing toward the camera/brush (dot > 0.25)
          // so the thin opposite back wall of a wedge can NEVER push forward and turn inside-out!
          if (st.mode === "remove" && st.normal) {
            const vnx = wedgeNorm[o]!, vny = wedgeNorm[o + 1]!, vnz = wedgeNorm[o + 2]!;
            const facing = vnx * st.normal[0] + vny * st.normal[1] + vnz * st.normal[2];
            if (facing <= 0.25) continue;
          }
          const f = 1.0 - Math.sqrt(d2) / r;
          const w3 = f * f * (3.0 - 2.0 * f);
          if (st.mode === "remove") {
            netDisp = Math.max(-0.55, netDisp - Math.abs(st.deltaMm) * w3 * 0.65);
            touched = true;
          } else if (st.mode === "add" && netDisp < 0) {
            // Heal prior carve depressions smoothly back to 0.0 without ever pushing thin wedge vertices
            // outward past 0 (outward growth is built smoothly by the volumetric liquid-wax fusion engine!).
            netDisp = Math.min(0.0, netDisp + Math.abs(st.deltaMm) * w3 * 0.95);
            touched = true;
          }
        }
      }

      if (touched && Math.abs(netDisp) > 0.008) {
        vertDisp[vi] = netDisp;
        anyWedgeModified = true;
      }
    }

    if (anyWedgeModified) {
      const nextPos = new Float32Array(wedgePos);
      const nextNorm = new Float32Array(wedgeNorm);

      // Weld coincident vertices across the touched region so displacement & smoothing stay 100% watertight
      const keyMap = new Map<number, number>();
      const vertWeld = new Int32Array(vTotal).fill(-1);
      const weldTouched = new Uint8Array(vTotal);
      let wCount = 0;
      for (let vi = 0; vi < vTotal; vi++) {
        const o = vi * 3;
        const kx = Math.round(nextPos[o]! * 100) + 32768;
        const ky = Math.round(nextPos[o + 1]! * 100) + 32768;
        const kz = Math.round(nextPos[o + 2]! * 100) + 32768;
        const key = (kx * 65536 + ky) * 65536 + kz;
        let wid = keyMap.get(key);
        if (wid === undefined) {
          wid = wCount++;
          keyMap.set(key, wid);
        }
        vertWeld[vi] = wid;
        if (Math.abs(vertDisp[vi]!) > 0.008) {
          weldTouched[wid] = 1;
        }
      }

      // Compute welded smooth normals and average displacement per welded vertex
      const wNx = new Float32Array(wCount);
      const wNy = new Float32Array(wCount);
      const wNz = new Float32Array(wCount);
      const wDispSum = new Float32Array(wCount);
      const wDispCnt = new Uint16Array(wCount);
      for (let vi = 0; vi < vTotal; vi++) {
        const wid = vertWeld[vi]!;
        if (!weldTouched[wid]) continue;
        const o = vi * 3;
        wNx[wid] = (wNx[wid] ?? 0) + nextNorm[o]!;
        wNy[wid] = (wNy[wid] ?? 0) + nextNorm[o + 1]!;
        wNz[wid] = (wNz[wid] ?? 0) + nextNorm[o + 2]!;
        wDispSum[wid] = (wDispSum[wid] ?? 0) + vertDisp[vi]!;
        wDispCnt[wid] = (wDispCnt[wid] ?? 0) + 1;
      }

      for (let vi = 0; vi < vTotal; vi++) {
        const wid = vertWeld[vi]!;
        if (!weldTouched[wid] || wDispCnt[wid]! === 0) continue;
        const nLen = Math.hypot(wNx[wid]!, wNy[wid]!, wNz[wid]!);
        if (nLen < 1e-5) continue;
        const disp = wDispSum[wid]! / wDispCnt[wid]!;
        const o = vi * 3;
        nextPos[o] = nextPos[o]! + (wNx[wid]! / nLen) * disp;
        nextPos[o + 1] = nextPos[o + 1]! + (wNy[wid]! / nLen) * disp;
        nextPos[o + 2] = nextPos[o + 2]! + (wNz[wid]! / nLen) * disp;
      }

      // 3-pass welded Laplacian smoothing on sculpted wedge vertices for silky-smooth solid wax contours
      const sumX = new Float32Array(wCount);
      const sumY = new Float32Array(wCount);
      const sumZ = new Float32Array(wCount);
      const nbCnt = new Int32Array(wCount);
      for (let pass = 0; pass < 3; pass++) {
        sumX.fill(0); sumY.fill(0); sumZ.fill(0); nbCnt.fill(0);
        for (let t = 0; t < triTotal; t++) {
          const i0 = t * 3, i1 = t * 3 + 1, i2 = t * 3 + 2;
          const w0 = vertWeld[i0]!, w1 = vertWeld[i1]!, w2 = vertWeld[i2]!;
          if (!weldTouched[w0] && !weldTouched[w1] && !weldTouched[w2]) continue;
          const x0 = nextPos[i0 * 3]!, y0 = nextPos[i0 * 3 + 1]!, z0 = nextPos[i0 * 3 + 2]!;
          const x1 = nextPos[i1 * 3]!, y1 = nextPos[i1 * 3 + 1]!, z1 = nextPos[i1 * 3 + 2]!;
          const x2 = nextPos[i2 * 3]!, y2 = nextPos[i2 * 3 + 1]!, z2 = nextPos[i2 * 3 + 2]!;
          if (weldTouched[w0]) { sumX[w0] = (sumX[w0] ?? 0) + x1 + x2; sumY[w0] = (sumY[w0] ?? 0) + y1 + y2; sumZ[w0] = (sumZ[w0] ?? 0) + z1 + z2; nbCnt[w0] = (nbCnt[w0] ?? 0) + 2; }
          if (weldTouched[w1]) { sumX[w1] = (sumX[w1] ?? 0) + x0 + x2; sumY[w1] = (sumY[w1] ?? 0) + y0 + y2; sumZ[w1] = (sumZ[w1] ?? 0) + z0 + z2; nbCnt[w1] = (nbCnt[w1] ?? 0) + 2; }
          if (weldTouched[w2]) { sumX[w2] = (sumX[w2] ?? 0) + x0 + x1; sumY[w2] = (sumY[w2] ?? 0) + y0 + y1; sumZ[w2] = (sumZ[w2] ?? 0) + z0 + z1; nbCnt[w2] = (nbCnt[w2] ?? 0) + 2; }
        }
        for (let vi = 0; vi < vTotal; vi++) {
          const wid = vertWeld[vi]!;
          if (!weldTouched[wid] || nbCnt[wid]! === 0) continue;
          const o = vi * 3;
          const inv = 1 / nbCnt[wid]!;
          const alpha = 0.42;
          nextPos[o] = nextPos[o]! * (1 - alpha) + sumX[wid]! * inv * alpha;
          nextPos[o + 1] = nextPos[o + 1]! * (1 - alpha) + sumY[wid]! * inv * alpha;
          nextPos[o + 2] = nextPos[o + 2]! * (1 - alpha) + sumZ[wid]! * inv * alpha;
        }
      }

      // Recompute smooth welded normals on touched triangles so carved/added wax shades seamlessly
      wNx.fill(0); wNy.fill(0); wNz.fill(0);
      for (let t = 0; t < triTotal; t++) {
        const i0 = t * 3, i1 = t * 3 + 1, i2 = t * 3 + 2;
        const w0 = vertWeld[i0]!, w1 = vertWeld[i1]!, w2 = vertWeld[i2]!;
        if (!weldTouched[w0] && !weldTouched[w1] && !weldTouched[w2]) continue;
        const x0 = nextPos[i0 * 3]!, y0 = nextPos[i0 * 3 + 1]!, z0 = nextPos[i0 * 3 + 2]!;
        const ax = nextPos[i1 * 3]! - x0, ay = nextPos[i1 * 3 + 1]! - y0, az = nextPos[i1 * 3 + 2]! - z0;
        const bx = nextPos[i2 * 3]! - x0, by = nextPos[i2 * 3 + 1]! - y0, bz = nextPos[i2 * 3 + 2]! - z0;
        const fnx = ay * bz - az * by;
        const fny = az * bx - ax * bz;
        const fnz = ax * by - ay * bx;
        wNx[w0] = (wNx[w0] ?? 0) + fnx; wNy[w0] = (wNy[w0] ?? 0) + fny; wNz[w0] = (wNz[w0] ?? 0) + fnz;
        wNx[w1] = (wNx[w1] ?? 0) + fnx; wNy[w1] = (wNy[w1] ?? 0) + fny; wNz[w1] = (wNz[w1] ?? 0) + fnz;
        wNx[w2] = (wNx[w2] ?? 0) + fnx; wNy[w2] = (wNy[w2] ?? 0) + fny; wNz[w2] = (wNz[w2] ?? 0) + fnz;
      }
      for (let vi = 0; vi < vTotal; vi++) {
        const wid = vertWeld[vi]!;
        if (!weldTouched[wid]) continue;
        const nLen = Math.hypot(wNx[wid]!, wNy[wid]!, wNz[wid]!);
        if (nLen > 1e-6) {
          const o = vi * 3;
          nextNorm[o] = wNx[wid]! / nLen;
          nextNorm[o + 1] = wNy[wid]! / nLen;
          nextNorm[o + 2] = wNz[wid]! / nLen;
        }
      }

      wedgePos = nextPos;
      wedgeNorm = nextNorm;
    }
  }

  // Laplacian surface smoothing for `~ Smooth` strokes on interproximal wedges (never sinks wedges into enamel)
  if (smoothStrokes && smoothStrokes.length > 0 && wedgePos.length >= 9) {
    const triTotal = Math.floor(wedgePos.length / 9);
    const vTotal = triTotal * 3;
    const smoothPos = new Float32Array(wedgePos);
    const smoothWeight = new Float32Array(vTotal);
    let anyHit = false;

    for (let vi = 0; vi < vTotal; vi++) {
      const o = vi * 3;
      const triKey = wedgeTriContactKeys ? wedgeTriContactKeys[Math.floor(vi / 3)] : "";
      const vx = smoothPos[o]!, vy = smoothPos[o + 1]!, vz = smoothPos[o + 2]!;
      let wMax = 0;
      for (let si = 0; si < smoothStrokes.length; si++) {
        const st = smoothStrokes[si]!;
        if (st.lockedContactKey && triKey && st.lockedContactKey !== triKey) continue;
        const r = st.radiusMm;
        const dx = vx - st.center[0];
        if (dx > r || dx < -r) continue;
        const dy = vy - st.center[1];
        if (dy > r || dy < -r) continue;
        const dz = vz - st.center[2];
        if (dz > r || dz < -r) continue;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < r * r) {
          const f = 1.0 - Math.sqrt(d2) / r;
          const w = Math.min(0.65, f * f * Math.abs(st.deltaMm) * 1.4);
          if (w > wMax) wMax = w;
        }
      }
      if (wMax > 0.01) {
        smoothWeight[vi] = wMax;
        anyHit = true;
      }
    }

    if (anyHit) {
      // Weld coincident vertices within hit region so shared triangles smooth coherently
      const keyMap = new Map<number, number>();
      const vertWeld = new Int32Array(vTotal).fill(-1);
      const triAdjCount = new Int32Array(vTotal);
      let wCount = 0;
      for (let vi = 0; vi < vTotal; vi++) {
        if (smoothWeight[vi]! <= 0) continue;
        const o = vi * 3;
        const kx = Math.round(smoothPos[o]! * 100) + 32768;
        const ky = Math.round(smoothPos[o + 1]! * 100) + 32768;
        const kz = Math.round(smoothPos[o + 2]! * 100) + 32768;
        const key = (kx * 65536 + ky) * 65536 + kz;
        let wid = keyMap.get(key);
        if (wid === undefined) {
          wid = wCount++;
          keyMap.set(key, wid);
        }
        vertWeld[vi] = wid;
        triAdjCount[wid] = (triAdjCount[wid] ?? 0) + 1;
      }

      const sumX = new Float32Array(wCount);
      const sumY = new Float32Array(wCount);
      const sumZ = new Float32Array(wCount);
      const nbCount = new Int32Array(wCount);

      for (let t = 0; t < triTotal; t++) {
        const i0 = t * 3, i1 = t * 3 + 1, i2 = t * 3 + 2;
        const w0 = vertWeld[i0]!, w1 = vertWeld[i1]!, w2 = vertWeld[i2]!;
        if (w0 < 0 && w1 < 0 && w2 < 0) continue;
        const x0 = smoothPos[i0 * 3]!, y0 = smoothPos[i0 * 3 + 1]!, z0 = smoothPos[i0 * 3 + 2]!;
        const x1 = smoothPos[i1 * 3]!, y1 = smoothPos[i1 * 3 + 1]!, z1 = smoothPos[i1 * 3 + 2]!;
        const x2 = smoothPos[i2 * 3]!, y2 = smoothPos[i2 * 3 + 1]!, z2 = smoothPos[i2 * 3 + 2]!;
        if (w0 >= 0) { sumX[w0] = (sumX[w0] ?? 0) + x1 + x2; sumY[w0] = (sumY[w0] ?? 0) + y1 + y2; sumZ[w0] = (sumZ[w0] ?? 0) + z1 + z2; nbCount[w0] = (nbCount[w0] ?? 0) + 2; }
        if (w1 >= 0) { sumX[w1] = (sumX[w1] ?? 0) + x0 + x2; sumY[w1] = (sumY[w1] ?? 0) + y0 + y2; sumZ[w1] = (sumZ[w1] ?? 0) + z0 + z2; nbCount[w1] = (nbCount[w1] ?? 0) + 2; }
        if (w2 >= 0) { sumX[w2] = (sumX[w2] ?? 0) + x0 + x1; sumY[w2] = (sumY[w2] ?? 0) + y0 + y1; sumZ[w2] = (sumZ[w2] ?? 0) + z0 + z1; nbCount[w2] = (nbCount[w2] ?? 0) + 2; }
      }

      for (let vi = 0; vi < vTotal; vi++) {
        const wid = vertWeld[vi]!;
        // Keep perimeter vertices pinned (>= 3 incident triangles = interior) so wedge remains welded to enamel
        if (wid < 0 || triAdjCount[wid]! < 3 || nbCount[wid]! === 0) continue;
        const alpha = smoothWeight[vi]!;
        const o = vi * 3;
        const inv = 1 / nbCount[wid]!;
        smoothPos[o] = smoothPos[o]! * (1 - alpha) + sumX[wid]! * inv * alpha;
        smoothPos[o + 1] = smoothPos[o + 1]! * (1 - alpha) + sumY[wid]! * inv * alpha;
        smoothPos[o + 2] = smoothPos[o + 2]! * (1 - alpha) + sumZ[wid]! * inv * alpha;
      }
      wedgePos = smoothPos;
    }
  }

  // Step 2 Manual Volumetric Wax Solids (SurfaceNets + Taubin smoothing, same print-ready finish as Step 1)
  // Replaces crumpled raw scan-triangle vertex pushing whenever interactive `sculptStrokes` are present.
  const allSculptStrokes = options?.sculptStrokes;
  const hasInteractiveStrokes = Boolean(allSculptStrokes && allSculptStrokes.length > 0);
  const volSculpt = hasInteractiveStrokes
    ? generateVolumetricSculptWax(allSculptStrokes, {
        isUpper,
        colorMode: protocol.colorMode,
        voxelSizeMm: 0.16,
        taubinIterations: 8,
        existingWedgePositions: wedgePos.length >= 9 ? wedgePos : undefined,
        existingWedgeNormals: wedgeNorm.length >= 9 ? wedgeNorm : undefined,
        baseGeometry,
        isGumVertex: pre.isGumVertex,
        surveyDepths: survey.depths,
        contacts,
        archFrame: {
          midX,
          focalZ,
          maxSpanAngle,
          isFullArch,
          smoothPeak,
          minY,
          maxY,
          modelHeight,
        },
      })
    : null;
  const volPos: Float32Array = volSculpt ? volSculpt.positions : new Float32Array(0);
  const volNorm: Float32Array = volSculpt ? volSculpt.normals : new Float32Array(0);
  const volCol: Float32Array = volSculpt ? volSculpt.colors : new Float32Array(0);
  if (volSculpt) {
    sumVolume += volSculpt.volumeMm3;
  }

  // Only clone 500k+ mergedGeometry when needed (Print Prep / export / full API callers)
  const mergedGeometry = options?.skipMergedGeometry ? null : baseGeometry.clone();
  const mergedPos = mergedGeometry ? mergedGeometry.getAttribute("position") : null;

  // Component 2 (Gingival Green #4ade80), Component 3 (Blue Undercut #52b6f9) & programmatic sculptDeltas
  const needSurfaceRelief = protocol.gingival.enabled || protocol.undercut.enabled;
  const hasLiveDeltas = sculptDeltas !== undefined;
  // When interactive strokes are present, manual Add Wax is rendered by the smooth volumetric engine above
  // (never by stretching raw scan triangles). Keep surface-delta path for programmatic `sculptDeltas` callers
  // and for carving Component 2/3 auto-relief.
  const useVolumetricOnlyForAdd = hasInteractiveStrokes;
  const hasAddStroke = !useVolumetricOnlyForAdd && !hasLiveDeltas && Boolean(allSculptStrokes?.some((s) => s.mode === "add"));
  let resolvedSculptDeltas: Map<number, [number, number, number]> | undefined = sculptDeltas;
  const hasSculpt = Boolean(
    (!useVolumetricOnlyForAdd && sculptDeltas && sculptDeltas.size > 0) ||
      (useVolumetricOnlyForAdd && needSurfaceRelief && sculptDeltas && sculptDeltas.size > 0) ||
      hasAddStroke,
  );
  let reliefPos: Float32Array = new Float32Array(0);
  let reliefNorm: Float32Array = new Float32Array(0);
  let reliefCol: Float32Array = new Float32Array(0);
  let gingPos: Float32Array = new Float32Array(0);
  let gingNorm: Float32Array = new Float32Array(0);
  let gingCol: Float32Array = new Float32Array(0);
  let ucPos: Float32Array = new Float32Array(0);
  let ucNorm: Float32Array = new Float32Array(0);
  let ucCol: Float32Array = new Float32Array(0);

  const hasPureProtocolOnly =
    Boolean(options?.skipMergedGeometry) &&
    (!sculptDeltas || sculptDeltas.size === 0 || (useVolumetricOnlyForAdd && !needSurfaceRelief)) &&
    (!allSculptStrokes || allSculptStrokes.length === 0 || (useVolumetricOnlyForAdd && !needSurfaceRelief));
  const reliefCacheKey = options?.skipMergedGeometry
    ? JSON.stringify({
        g: protocol.gingival.enabled,
        gr: protocol.gingival.reliefMm,
        ge: protocol.gingival.excludeEdentulous,
        u: protocol.undercut.enabled,
        um: protocol.undercut.maxDepthMm,
        ud: protocol.undercut.draftAngleDeg,
        tx: effectiveAxis.tiltX,
        ty: effectiveAxis.tiltY,
        pt: protocol.undercut.perTooth,
        ip: protocol.interproximal.enabled,
        cm: protocol.colorMode ?? "clinical",
        ck: contacts.map((c) => `${c.contactKey}:${c.contactPoint[0]},${c.contactPoint[1]},${c.contactPoint[2]}`),
      })
    : "";
  const cachedRelief = reliefCacheKey ? pre.reliefCacheMap?.get(reliefCacheKey) : undefined;
  let odcUndercutAreaMm2: number | null = null;

  if (hasPureProtocolOnly && cachedRelief) {
    reliefPos = cachedRelief.positions;
    reliefNorm = cachedRelief.normals;
    reliefCol = cachedRelief.colors;
    gingPos = cachedRelief.gingPositions;
    gingNorm = cachedRelief.gingNormals;
    gingCol = cachedRelief.gingColors;
    ucPos = cachedRelief.ucPositions;
    ucNorm = cachedRelief.ucNormals;
    ucCol = cachedRelief.ucColors;
    sumVolume += cachedRelief.volume;
    if (cachedRelief.ucAreaMm2 !== undefined) {
      odcUndercutAreaMm2 = cachedRelief.ucAreaMm2;
    }
  } else if ((needSurfaceRelief || hasSculpt) && norm) {
    const cejInfo = protocol.gingival.enabled
      ? ensureCejBorderCache(baseGeometry, pre)
      : null;
    const vertexFdi = (protocol.undercut.enabled || protocol.gingival.enabled)
      ? ensureVertexFdiCache(baseGeometry, isUpper, pre)
      : null;

    const dispX = new Float32Array(count);
    const dispY = new Float32Array(count);
    const dispZ = new Float32Array(count);
    const reliefMag = new Float32Array(count);
    const reliefType = new Uint8Array(count); // 1 = Gingival Green, 2 = Undercut Blue, 3 = Manual Sculpt Amber

    // Component 3: Spatial-welded + 6-pass Laplacian smoothing using cached weld topology
    let smoothedUcDisp: Float32Array | null = null;
    if (protocol.undercut.enabled) {
      const ucKey = JSON.stringify({
        m: protocol.undercut.maxDepthMm,
        d: protocol.undercut.draftAngleDeg,
        tx: effectiveAxis.tiltX,
        ty: effectiveAxis.tiltY,
        pt: protocol.undercut.perTooth,
        ip: protocol.interproximal.enabled,
        ck: protocol.interproximal.enabled
          ? contacts.map((c) => `${c.contactPoint[0]},${c.contactPoint[2]}`)
          : [],
      });

      if (pre.ucDispCache && pre.ucDispCache.key === ucKey) {
        smoothedUcDisp = pre.ucDispCache.smoothedUcDisp;
      } else {
        const { weldId, weldCount, weldLockedGeom } = ensureWeldCache(baseGeometry, isUpper, pre);
        const weldSum = new Float32Array(weldCount);
        const weldHit = new Uint16Array(weldCount);

        for (let i = 0; i < count; i++) {
          const wid = weldId[i]!;
          if (weldLockedGeom[wid] === 1) continue;
          const depth = survey.depths[i] ?? 0;
          if (depth > protocol.undercut.maxDepthMm) {
            const fdi = vertexFdi![i]!;
            if (protocol.undercut.perTooth[fdi] !== false) {
              let uRaw = Math.min(0.75, (depth - protocol.undercut.maxDepthMm) * 0.72);
              if (protocol.interproximal.enabled && contacts.length > 0) {
                const vx = pos.getX(i), vz = pos.getZ(i);
                for (let cIdx = 0; cIdx < contacts.length; cIdx++) {
                  const cp = contacts[cIdx]!.contactPoint;
                  const d2 = (vx - cp[0]) * (vx - cp[0]) + (vz - cp[2]) * (vz - cp[2]);
                  if (d2 < 0.65 * 0.65) {
                    uRaw = Math.min(uRaw, 0.14);
                    break;
                  }
                }
              }
              weldSum[wid] = (weldSum[wid] ?? 0) + uRaw;
            }
          }
          weldHit[wid] = (weldHit[wid] ?? 0) + 1;
        }

        const weldVal = new Float32Array(weldCount);
        for (let w = 0; w < weldCount; w++) {
          if (weldLockedGeom[w] === 0 && weldHit[w]! > 0) {
            weldVal[w] = weldSum[w]! / weldHit[w]!;
          }
        }

        const index = baseGeometry.getIndex();
        const numTris = index ? Math.floor(index.count / 3) : Math.floor(count / 3);

        // Prune isolated micro-specks (< 1.35 mm² / < 22 welded vertices) on full arches so tiny
        // buccal developmental pits or scan-normal dimples never produce stray blue enamel dots
        if (isFullArch && numTris > 0) {
          const { head, edgeTo, edgeNext, triAreas } = ensureWeldGraphCache(
            baseGeometry,
            weldId,
            weldCount,
            pre,
          );
          const weldArea = new Float32Array(weldCount);

          for (let t = 0; t < numTris; t++) {
            const i0 = index ? index.getX(t * 3) : t * 3;
            const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
            const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
            const w0 = weldId[i0]!, w1 = weldId[i1]!, w2 = weldId[i2]!;
            if (weldVal[w0]! > 0.01 || weldVal[w1]! > 0.01 || weldVal[w2]! > 0.01) {
              const thirdArea = triAreas[t]!;
              weldArea[w0] = (weldArea[w0] ?? 0) + thirdArea;
              weldArea[w1] = (weldArea[w1] ?? 0) + thirdArea;
              weldArea[w2] = (weldArea[w2] ?? 0) + thirdArea;
            }
          }

          const visitedW = new Uint8Array(weldCount);
          const bfsQ = new Int32Array(weldCount);
          const compNodes = new Int32Array(weldCount);
          for (let w = 0; w < weldCount; w++) {
            if (weldVal[w]! <= 0.015 || visitedW[w]) continue;
            let qH = 0, qT = 0, cLen = 0;
            let cArea = 0;
            let cMax = 0;
            visitedW[w] = 1;
            bfsQ[qT++] = w;
            while (qH < qT) {
              const cur = bfsQ[qH++]!;
              compNodes[cLen++] = cur;
              cArea += weldArea[cur]!;
              if (weldVal[cur]! > cMax) cMax = weldVal[cur]!;
              for (let e = head[cur]!; e !== -1; e = edgeNext[e]!) {
                const nb = edgeTo[e]!;
                if (!visitedW[nb] && weldVal[nb]! > 0.015) {
                  visitedW[nb] = 1;
                  bfsQ[qT++] = nb;
                }
              }
            }
            if ((cLen < 22 || cArea < 1.35) && cMax < 0.55) {
              for (let k = 0; k < cLen; k++) {
                weldVal[compNodes[k]!] = 0;
              }
            }
          }
        }

        const nextVal = new Float32Array(weldCount);
        const accSum = new Float32Array(weldCount);
        const accW = new Uint16Array(weldCount);

        for (let pass = 0; pass < 6; pass++) {
          accSum.fill(0);
          accW.fill(0);
          for (let t = 0; t < numTris; t++) {
            const i0 = index ? index.getX(t * 3) : t * 3;
            const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
            const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
            const w0 = weldId[i0]!, w1 = weldId[i1]!, w2 = weldId[i2]!;
            const v0 = weldVal[w0]!, v1 = weldVal[w1]!, v2 = weldVal[w2]!;
            accSum[w0] = (accSum[w0] ?? 0) + v1 + v2; accW[w0] = (accW[w0] ?? 0) + 2;
            accSum[w1] = (accSum[w1] ?? 0) + v0 + v2; accW[w1] = (accW[w1] ?? 0) + 2;
            accSum[w2] = (accSum[w2] ?? 0) + v0 + v1; accW[w2] = (accW[w2] ?? 0) + 2;
          }
          for (let w = 0; w < weldCount; w++) {
            if (weldLockedGeom[w] === 1 || accW[w]! === 0) {
              nextVal[w] = 0;
            } else {
              nextVal[w] = 0.42 * weldVal[w]! + 0.58 * (accSum[w]! / accW[w]!);
            }
          }
          weldVal.set(nextVal);
        }

        smoothedUcDisp = new Float32Array(count);
        for (let i = 0; i < count; i++) {
          const wid = weldId[i]!;
          const depth = survey.depths[i] ?? 0;
          // Strictly cap smoothed displacement against the vertex's recessed undercut depth
          // so Laplacian smoothing never pushes blockout wax past the labial height-of-contour.
          const maxAllowedFlush = Math.max(0, depth - protocol.undercut.maxDepthMm * 0.25);
          const v = weldLockedGeom[wid] === 1 ? 0 : Math.min(weldVal[wid]!, maxAllowedFlush);
          smoothedUcDisp[i] = v >= 0.032 ? v : 0;
        }
        pre.ucDispCache = { key: ucKey, smoothedUcDisp };
      }
    }

    const vPos = new Vector3();
    const vNorm = new Vector3();
    const activeVertIndices: number[] = [];

    // Sparse path: when interactive skipMergedGeometry is set and sculptDeltas is authoritative
    // (and either no protocol relief is enabled, or protocol active vertices were cached),
    // evaluate only the active vertices instead of scanning all 300k+ vertices.
    const canSparseEval = Boolean(
      options?.skipMergedGeometry &&
      hasLiveDeltas &&
      (!needSurfaceRelief || cachedRelief),
    );
    let candidateVerts: number[] | null = null;
    if (canSparseEval) {
      const seenVerts = new Set<number>();
      if (cachedRelief) {
        for (let k = 0; k < cachedRelief.activeVerts.length; k++) {
          seenVerts.add(cachedRelief.activeVerts[k]!);
        }
      }
      if (sculptDeltas) {
        for (const vi of sculptDeltas.keys()) {
          seenVerts.add(vi);
        }
      }
      candidateVerts = Array.from(seenVerts);
    }

    const contactMap = new Map<string, ContactFittingDiagnostic>();
    for (let ci = 0; ci < contacts.length; ci++) {
      contactMap.set(contacts[ci]!.contactKey, contacts[ci]!);
    }
    const renderedWedgeKeys = new Set<string>();
    if (protocol.interproximal.enabled && activeWedgeSlices.length > 0) {
      for (let sIdx = 0; sIdx < activeWedgeSlices.length; sIdx++) {
        renderedWedgeKeys.add(activeWedgeSlices[sIdx]!.contactKey);
      }
    }
    const signY = isUpper ? -1 : 1;

    const hydratedDeltas = hasAddStroke ? new Map<number, [number, number, number]>() : null;
    const processVertex = (i: number): void => {
      const ucDisp = smoothedUcDisp ? smoothedUcDisp[i]! : 0;
      const gingBorder = cejInfo
        ? (cejInfo.hasCervicalBorder ? cejInfo.isCervicalBorder[i]! : 1)
        : 0;
      let sculptDelta = sculptDeltas ? (sculptDeltas.get(i)?.[0] ?? 0) : 0;
      if (!hasLiveDeltas && allSculptStrokes && allSculptStrokes.length > 0) {
        const px = pos.getX(i), py = pos.getY(i), pz = pos.getZ(i);
        const vDepth = survey.depths[i] ?? 0;
        for (let si = 0; si < allSculptStrokes.length; si++) {
          const st = allSculptStrokes[si]!;
          const r = st.radiusMm;
          const dx = px - st.center[0];
          if (dx > r || dx < -r) continue;
          const dy = py - st.center[1];
          if (dy > r || dy < -r) continue;
          const dz = pz - st.center[2];
          if (dz > r || dz < -r) continue;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < r * r) {
            let smartCap = 3.0;
            if (st.smartBounded) {
              // If this smart stroke targeted a gap that already has an active rendered interproximal wedge,
              // the wedge itself carries the stroke—skip double-inflating the opposing tooth side-walls underneath.
              if (st.lockedContactKey && renderedWedgeKeys.has(st.lockedContactKey)) continue;
              smartCap = vDepth > 0.04 ? Math.min(1.45, vDepth + 0.14) : 0.0;
              if (st.lockedContactKey) {
                const c = contactMap.get(st.lockedContactKey);
                if (c) {
                  const [ccx, , ccz] = c.contactPoint;
                  let tx = c.normal?.[0] ?? 0, tz = c.normal?.[2] ?? 0;
                  const tLen = Math.hypot(tx, tz);
                  if (tLen > 0.1) { tx /= tLen; tz /= tLen; }
                  else { const rL = Math.hypot(ccx - midX, ccz - focalZ) || 1; tx = -(ccz - focalZ) / rL; tz = (ccx - midX) / rL; }
                  const u = (px - ccx) * tx + (pz - ccz) * tz;
                  const uLimit = Math.min(2.55, Math.max(0.15, (c.clearanceMm ?? 0.35) * 0.5) + 1.12);
                  const h = signY * py;
                  const hTop = signY * c.apexY + 0.35;
                  const hBot = Math.min(signY * c.baseY, hTop - 2.6) - 0.65;
                  if (Math.abs(u) <= uLimit && h <= hTop && h >= hBot) {
                    const uF = Math.max(0, 1.0 - Math.abs(u) / uLimit);
                    const wU = uF * uF * (3.0 - 2.0 * uF);
                    const wH = Math.max(0, Math.min(1, (hTop - h) / 0.55));
                    smartCap = Math.max(smartCap, 0.92 * wU * wH);
                  } else {
                    smartCap = 0.0;
                  }
                }
              }
              if (st.mode === "add" && smartCap <= 0.025) continue;
            }
            const f = 1.0 - Math.sqrt(d2) / r;
            const w3 = f * f * (3.0 - 2.0 * f);
            if (st.mode === "add") {
              sculptDelta = Math.min(smartCap, sculptDelta + Math.abs(st.deltaMm) * w3);
            } else if (st.mode === "remove") {
              sculptDelta = Math.max(0, sculptDelta - Math.abs(st.deltaMm) * w3);
            } else if (st.mode === "smooth") {
              sculptDelta = Math.max(0, sculptDelta * (1 - 0.5 * f * f));
            }
          }
        }
        if (hydratedDeltas && Math.abs(sculptDelta) >= 0.002) {
          hydratedDeltas.set(i, [sculptDelta, 0, 0]);
        }
      }

      // Fast skip: neither auto-component nor manual sculpt can fire on this vertex
      if (ucDisp <= 0.025 && gingBorder === 0 && sculptDelta <= 0.025) return;

      vPos.set(pos.getX(i), pos.getY(i), pos.getZ(i));
      vNorm.set(norm.getX(i), norm.getY(i), norm.getZ(i));

      const isBaseCut = modelHeight > 16.0 && (isUpper
        ? (vPos.y >= maxY - 1.8 && vNorm.y > 0.65)
        : (vPos.y <= minY + 1.8 && vNorm.y < -0.65));
      const isBaseZone = modelHeight > 12.0 && (isUpper ? vPos.y >= maxY - 2.2 : vPos.y <= minY + 2.2);
      if (isBaseCut || isBaseZone) return;

      const rx = vPos.x - midX;
      const rz = vPos.z - focalZ;
      const rHypot = Math.hypot(rx, rz);

      let curMag = 0;
      let dxOut = 0;
      let dyOut = 0;
      let dzOut = 0;
      let curType = 0;

      // Component 2: Gingival Margin Relief (#4ade80 smooth C1 collar along CEJ)
      if (protocol.gingival.enabled && gingBorder > 0) {
        const angle = Math.atan2(rx, rz);
        const s = Math.max(
          0,
          Math.min(119, Math.floor(((angle + maxSpanAngle) / (2 * maxSpanAngle)) * 120)),
        );
        const tip = smoothPeak[s]!;
        const distFromTip = isUpper ? vPos.y - tip : tip - vPos.y;
        const isOcclusalTable = isFullArch && (
          distFromTip <= 1.2 ||
          (distFromTip <= 3.2 && (isUpper ? vNorm.y < -0.20 : vNorm.y > 0.20))
        );

        if (!isOcclusalTable && distFromTip >= 2.2) {
          let reliefFactor = 0;
          if (cejInfo!.hasCervicalBorder) {
            const cw = cejInfo!.cejWeight?.[i] ?? (gingBorder === 2 ? 1.0 : 0.62);
            reliefFactor = cw;
          } else {
            const normRadialDot = rHypot > 0.001 ? (vNorm.x * rx + vNorm.z * rz) / rHypot : 0;
            let baseCrownHeight = isUpper ? 5.4 : 4.8;
            const absAngle = Math.abs(angle);
            if (absAngle > 0.22 && absAngle < 0.46) baseCrownHeight += 0.55;
            else if (absAngle >= 0.46) baseCrownHeight -= 0.55;
            const scallop = Math.max(-0.8, Math.min(0.5, 0.4 * Math.max(0, normRadialDot)));
            const cejHeight = baseCrownHeight + scallop;
            const dCej = Math.abs(distFromTip - cejHeight);
            if (dCej <= 0.65) {
              reliefFactor = 0.5 * (1 + Math.cos((Math.PI * dCej) / 0.65));
            }
          }

          if (reliefFactor > 0.08) {
            const fdi = vertexFdi![i]!;
            const isEdentulous = protocol.gingival.excludeEdentulous && (fdi % 10 === 8);
            if (!isEdentulous) {
              const gDisp = protocol.gingival.reliefMm * reliefFactor;
              if (gDisp > curMag) {
                curMag = gDisp;
                curType = 1;
                const hLen = Math.hypot(vNorm.x, vNorm.z);
                if (hLen < 0.15) {
                  const invR = rHypot > 1e-4 ? 1.0 / rHypot : 1.0;
                  dxOut = rx * invR * gDisp;
                  dzOut = rz * invR * gDisp;
                } else {
                  dxOut = (vNorm.x / hLen) * gDisp;
                  dzOut = (vNorm.z / hLen) * gDisp;
                }
              }
            }
          }
        }
      }

      // Component 3: Dentition Undercuts (#52b6f9 blue blockout wax)
      if (ucDisp > curMag) {
        curMag = ucDisp;
        curType = 2;
        const hLen = Math.hypot(vNorm.x, vNorm.z);
        if (hLen > 0.15) {
          dxOut = (vNorm.x / hLen) * ucDisp;
          dzOut = (vNorm.z / hLen) * ucDisp;
        } else {
          const invR = rHypot > 1e-4 ? 1.0 / rHypot : 1.0;
          dxOut = rx * invR * ucDisp;
          dzOut = rz * invR * ucDisp;
        }
        dyOut = 0;
      }

      // Component 4: Manual Sculpt Deltas (normal-directed Add / Carve / Smooth, clamped at >= 0 mm net wax)
      if (sculptDelta < -0.002 && curMag > 0) {
        const nextMag = Math.max(0, curMag + sculptDelta);
        if (nextMag <= 0.025) {
          curMag = 0;
          curType = 0;
          dxOut = 0;
          dyOut = 0;
          dzOut = 0;
        } else {
          const ratio = nextMag / curMag;
          curMag = nextMag;
          dxOut *= ratio;
          dyOut *= ratio;
          dzOut *= ratio;
        }
      } else if (!useVolumetricOnlyForAdd && sculptDelta > 0.025) {
        const added = Math.min(2.5, sculptDelta);
        // Steer opposing interproximal tooth side-walls outward toward the open embrasure face
        // (buccal/labial or lingual/palatal) instead of letting left/right tooth walls grow sideways
        // through each other to meet in the middle.
        let dirX = vNorm.x;
        let dirY = vNorm.y;
        let dirZ = vNorm.z;
        if (isFullArch && rHypot > 1.0) {
          const radX = rx / rHypot;
          const radZ = rz / rHypot;
          const dotRad = vNorm.x * radX + vNorm.z * radZ;
          const absDotRad = Math.abs(dotRad);
          if (absDotRad < 0.72) {
            const faceSign = dotRad >= -0.05 ? 1.0 : -1.0;
            const steer = (0.72 - absDotRad) / 0.72;
            dirX = vNorm.x * (1 - steer * 0.78) + radX * faceSign * (steer * 0.78);
            dirZ = vNorm.z * (1 - steer * 0.78) + radZ * faceSign * (steer * 0.78);
            dirY = vNorm.y * (1 - steer * 0.55);
            const dLen = Math.hypot(dirX, dirY, dirZ) || 1;
            dirX /= dLen;
            dirY /= dLen;
            dirZ /= dLen;
          }
        }
        dxOut += dirX * added;
        dyOut += dirY * added;
        dzOut += dirZ * added;
        curMag = Math.min(2.5, Math.hypot(dxOut, dyOut, dzOut));
        curType = 3;
      }

      if (curMag > 0.025) {
        activeVertIndices.push(i);
        reliefMag[i] = curMag;
        dispX[i] = dxOut;
        dispY[i] = dyOut;
        dispZ[i] = dzOut;
        reliefType[i] = curType;

        if (mergedPos) {
          mergedPos.setXYZ(
            i,
            mergedPos.getX(i) + dxOut,
            mergedPos.getY(i) + dyOut,
            mergedPos.getZ(i) + dzOut,
          );
        }
      }
    };

    if (candidateVerts) {
      for (let k = 0; k < candidateVerts.length; k++) {
        processVertex(candidateVerts[k]!);
      }
    } else {
      for (let i = 0; i < count; i++) {
        processVertex(i);
      }
    }
    if (hydratedDeltas && hydratedDeltas.size > 0) {
      resolvedSculptDeltas = hydratedDeltas;
    }

    const gingColor = new Color(0x4ade80);
    const ucColor = new Color(0x52b6f9);
    const sculptColor = new Color(isContrastColor ? 0x22d3ee : 0xD83D56);
    const index = baseGeometry.getIndex();
    const numTris = index ? Math.floor(index.count / 3) : Math.floor(count / 3);

    // Emit relief triangles using Marching-Triangles iso-contour clipping at T = 0.025 mm
    // so every undercut / gingival / sculpt border curves smoothly flush with enamel (zero saw-tooth steps)
    const T_ISO = 0.025;
    const outRPos: number[] = [];
    const outRNorm: number[] = [];
    const outRCol: number[] = [];
    const outGPos: number[] = [];
    const outGNorm: number[] = [];
    const outGCol: number[] = [];
    const outUPos: number[] = [];
    const outUNorm: number[] = [];
    const outUCol: number[] = [];

    const writeReliefVert = (
      px: number, py: number, pz: number,
      nx: number, ny: number, nz: number,
      col: Color,
      layerType: number,
    ) => {
      outRPos.push(px, py, pz);
      outRNorm.push(nx, ny, nz);
      outRCol.push(col.r, col.g, col.b);
      if (layerType === 1) {
        outGPos.push(px, py, pz);
        outGNorm.push(nx, ny, nz);
        outGCol.push(col.r, col.g, col.b);
      } else if (layerType === 2) {
        outUPos.push(px, py, pz);
        outUNorm.push(nx, ny, nz);
        outUCol.push(col.r, col.g, col.b);
      }
    };

    const emitActiveVert = (vi: number, col: Color, layerType: number) => {
      const nx = norm.getX(vi), ny = norm.getY(vi), nz = norm.getZ(vi);
      writeReliefVert(
        pos.getX(vi) + dispX[vi]! + nx * 0.018,
        pos.getY(vi) + dispY[vi]! + ny * 0.018,
        pos.getZ(vi) + dispZ[vi]! + nz * 0.018,
        nx, ny, nz,
        col,
        layerType,
      );
    };

    const emitCrossVert = (vAct: number, vInact: number, col: Color, layerType: number) => {
      const mAct = reliefMag[vAct]!;
      const mInact = reliefMag[vInact]!;
      const t = Math.max(0.0, Math.min(1.0, (mAct - T_ISO) / Math.max(1e-5, mAct - mInact)));
      const nAx = norm.getX(vAct), nAy = norm.getY(vAct), nAz = norm.getZ(vAct);
      const nBx = norm.getX(vInact), nBy = norm.getY(vInact), nBz = norm.getZ(vInact);
      const pAx = pos.getX(vAct) + dispX[vAct]! + nAx * 0.018;
      const pAy = pos.getY(vAct) + dispY[vAct]! + nAy * 0.018;
      const pAz = pos.getZ(vAct) + dispZ[vAct]! + nAz * 0.018;
      const pBx = pos.getX(vInact) + nBx * 0.005;
      const pBy = pos.getY(vInact) + nBy * 0.005;
      const pBz = pos.getZ(vInact) + nBz * 0.005;
      let nx = nAx + (nBx - nAx) * t;
      let ny = nAy + (nBy - nAy) * t;
      let nz = nAz + (nBz - nAz) * t;
      const nLen = Math.hypot(nx, ny, nz) || 1.0;
      nx /= nLen; ny /= nLen; nz /= nLen;
      writeReliefVert(
        pAx + (pBx - pAx) * t,
        pAy + (pBy - pAy) * t,
        pAz + (pBz - pAz) * t,
        nx, ny, nz,
        col,
        layerType,
      );
    };

    const processTri = (t: number): void => {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

      const m0 = reliefMag[i0]!;
      const m1 = reliefMag[i1]!;
      const m2 = reliefMag[i2]!;
      const b0 = m0 >= T_ISO;
      const b1 = m1 >= T_ISO;
      const b2 = m2 >= T_ISO;
      const activeCount = (b0 ? 1 : 0) + (b1 ? 1 : 0) + (b2 ? 1 : 0);
      if (activeCount === 0) return;
      if (activeCount === 1 && Math.max(m0, m1, m2) < 0.075) return;

      const tDom =
        reliefType[i0] === 3 || reliefType[i1] === 3 || reliefType[i2] === 3
          ? 3
          : reliefType[i0] === 2 || reliefType[i1] === 2 || reliefType[i2] === 2
            ? 2
            : 1;
      const triColor =
        tDom === 3 ? sculptColor : tDom === 2 ? ucColor : gingColor;

      if (activeCount === 3) {
        emitActiveVert(i0, triColor, tDom);
        emitActiveVert(i1, triColor, tDom);
        emitActiveVert(i2, triColor, tDom);
      } else if (activeCount === 1) {
        // Rotate cyclically so `va` is the single active vertex (preserves winding)
        const [va, vb, vc] = b0 ? [i0, i1, i2] : b1 ? [i1, i2, i0] : [i2, i0, i1];
        emitActiveVert(va, triColor, tDom);
        emitCrossVert(va, vb, triColor, tDom);
        emitCrossVert(va, vc, triColor, tDom);
      } else {
        // activeCount === 2: rotate cyclically so `vc` is the single inactive vertex (preserves winding)
        const [va, vb, vc] = !b2 ? [i0, i1, i2] : !b0 ? [i1, i2, i0] : [i2, i0, i1];
        emitActiveVert(va, triColor, tDom);
        emitActiveVert(vb, triColor, tDom);
        emitCrossVert(vb, vc, triColor, tDom);

        emitActiveVert(va, triColor, tDom);
        emitCrossVert(vb, vc, triColor, tDom);
        emitCrossVert(va, vc, triColor, tDom);
      }
    };

    if (options?.skipMergedGeometry && activeVertIndices.length < count * 0.35) {
      if (activeVertIndices.length > 0) {
        const { offsets, triIds } = ensureVertexTriTable(baseGeometry, pre);
        const triSeen = new Uint8Array(numTris);
        for (let k = 0; k < activeVertIndices.length; k++) {
          const vi = activeVertIndices[k]!;
          const start = offsets[vi]!;
          const end = offsets[vi + 1]!;
          for (let p = start; p < end; p++) {
            const t = triIds[p]!;
            if (triSeen[t] === 0) {
              triSeen[t] = 1;
              processTri(t);
            }
          }
        }
      }
    } else {
      for (let t = 0; t < numTris; t++) {
        processTri(t);
      }
    }

    let reliefVol = 0;
    if (outRPos.length > 0) {
      reliefPos = new Float32Array(outRPos);
      reliefNorm = new Float32Array(outRNorm);
      reliefCol = new Float32Array(outRCol);
      reliefVol = (outRPos.length / 9) * 0.015;
      sumVolume += reliefVol;
    }
    if (outGPos.length > 0) {
      gingPos = new Float32Array(outGPos);
      gingNorm = new Float32Array(outGNorm);
      gingCol = new Float32Array(outGCol);
    }
    let ranOdcUc = false;
    if (protocol.undercut.enabled && (!sculptDeltas || sculptDeltas.size === 0)) {
      ranOdcUc = true;
      const pullDir = getInsertionVector(effectiveAxis, isUpper);
      const excludedFdiTeeth = new Set<number>();
      for (const [k, v] of Object.entries(protocol.undercut.perTooth || {})) {
        if (v === false) excludedFdiTeeth.add(Number(k));
      }
      const odcRes = runOdcRaycastBlockoutPilot(baseGeometry, isUpper, {
        gridStepMm: 0.22,
        draftAngleDeg: protocol.undercut.draftAngleDeg,
        maxUndercutDepthMm: 2.5,
        allowableDepthMm: protocol.undercut.maxDepthMm,
        excludedFdiTeeth: excludedFdiTeeth.size > 0 ? excludedFdiTeeth : undefined,
        archBounds: pre.archBounds,
        pullDir,
        preserveAttachments: true,
        cachedSegmentation: pre.odcSegmentation,
      });
      odcUndercutAreaMm2 = odcRes.activeUndercutAreaMm2;
      if (odcRes.waxGeometry) {
        const sPos = odcRes.waxGeometry.getAttribute("position");
        const sNorm = odcRes.waxGeometry.getAttribute("normal");
        if (sPos && sNorm && sPos.count > 0) {
          ucPos = new Float32Array(sPos.array as Float32Array);
          ucNorm = new Float32Array(sNorm.array as Float32Array);
          ucCol = new Float32Array(sPos.count * 3);
          const isContrastMode = protocol.colorMode === "contrast";
          const uR = isContrastMode ? 0.0 : 0.32;
          const uG = isContrastMode ? 0.9 : 0.71;
          const uB = isContrastMode ? 1.0 : 0.98;
          for (let i = 0; i < ucCol.length; i += 3) {
            ucCol[i] = uR;
            ucCol[i + 1] = uG;
            ucCol[i + 2] = uB;
          }
          reliefVol += odcRes.totalUndercutVolumeMm3;
          sumVolume += odcRes.totalUndercutVolumeMm3;
        }
        odcRes.waxGeometry.dispose();
      }
    }
    if (!ranOdcUc && ucPos.length === 0 && outUPos.length > 0) {
      ucPos = new Float32Array(outUPos);
      ucNorm = new Float32Array(outUNorm);
      ucCol = new Float32Array(outUCol);
    }

    if (hasPureProtocolOnly && reliefCacheKey) {
      if (!pre.reliefCacheMap) pre.reliefCacheMap = new Map();
      if (pre.reliefCacheMap.size >= 8) {
        const oldestKey = pre.reliefCacheMap.keys().next().value;
        if (oldestKey !== undefined) pre.reliefCacheMap.delete(oldestKey);
      }
      pre.reliefCacheMap.set(reliefCacheKey, {
        positions: reliefPos,
        normals: reliefNorm,
        colors: reliefCol,
        gingPositions: gingPos,
        gingNormals: gingNorm,
        gingColors: gingCol,
        ucPositions: ucPos,
        ucNormals: ucNorm,
        ucColors: ucCol,
        volume: reliefVol,
        ucAreaMm2: odcUndercutAreaMm2 ?? 0,
        activeVerts: Uint32Array.from(activeVertIndices),
      });
    }

    if (mergedGeometry && mergedPos) {
      mergedPos.needsUpdate = true;
      mergedGeometry.computeVertexNormals();
    }
  }

  let waxGeometry: BufferGeometry | null = null;
  let waxBounds: { min: [number, number, number]; max: [number, number, number] } | null = null;
  let totalWaxVolumeMm3 = 0;

  const combinedLen = wedgePos.length + volPos.length + reliefPos.length;
  if (combinedLen > 0) {
    const outPos = new Float32Array(combinedLen);
    const outNorm = new Float32Array(combinedLen);
    const outCol = new Float32Array(combinedLen);
    let writeOff = 0;
    if (wedgePos.length > 0) {
      outPos.set(wedgePos, writeOff);
      outNorm.set(wedgeNorm, writeOff);
      outCol.set(wedgeCol, writeOff);
      writeOff += wedgePos.length;
    }
    if (volPos.length > 0) {
      outPos.set(volPos, writeOff);
      outNorm.set(volNorm, writeOff);
      outCol.set(volCol, writeOff);
      writeOff += volPos.length;
    }
    if (reliefPos.length > 0) {
      outPos.set(reliefPos, writeOff);
      outNorm.set(reliefNorm, writeOff);
      outCol.set(reliefCol, writeOff);
    }

    waxGeometry = new BufferGeometry();
    waxGeometry.setAttribute("position", new BufferAttribute(outPos, 3));
    waxGeometry.setAttribute("normal", new BufferAttribute(outNorm, 3));
    waxGeometry.setAttribute("color", new BufferAttribute(outCol, 3));

    let wMinX = Infinity, wMaxX = -Infinity;
    let wMinY = Infinity, wMaxY = -Infinity;
    let wMinZ = Infinity, wMaxZ = -Infinity;
    for (let i = 0; i < outPos.length; i += 3) {
      const x = outPos[i]!, y = outPos[i + 1]!, z = outPos[i + 2]!;
      if (x < wMinX) wMinX = x; if (x > wMaxX) wMaxX = x;
      if (y < wMinY) wMinY = y; if (y > wMaxY) wMaxY = y;
      if (z < wMinZ) wMinZ = z; if (z > wMaxZ) wMaxZ = z;
    }

    waxBounds = {
      min: [parseFloat(wMinX.toFixed(2)), parseFloat(wMinY.toFixed(2)), parseFloat(wMinZ.toFixed(2))],
      max: [parseFloat(wMaxX.toFixed(2)), parseFloat(wMaxY.toFixed(2)), parseFloat(wMaxZ.toFixed(2))],
    };
    totalWaxVolumeMm3 = parseFloat(sumVolume.toFixed(1));
  }

  const fittingSummary: ModelFittingSummary = {
    modelBounds: {
      min: [parseFloat(minX.toFixed(2)), parseFloat(minY.toFixed(2)), parseFloat(minZ.toFixed(2))],
      max: [parseFloat(maxX.toFixed(2)), parseFloat(maxY.toFixed(2)), parseFloat(maxZ.toFixed(2))],
    },
    waxBounds,
    totalContacts: contacts.length,
    sealedContacts: contacts.length,
    totalWaxVolumeMm3,
    contacts,
  };

  // Provide Component 1 interproximal wedges + Step 2 volumetric manual wax solids for watertight STL merging
  let interproximalGeometry: BufferGeometry | null = null;
  const solidWaxLen = wedgePos.length + volPos.length;
  if (!options?.skipMergedGeometry && solidWaxLen > 0) {
    const pBuf = new Float32Array(solidWaxLen);
    const nBuf = new Float32Array(solidWaxLen);
    if (wedgePos.length > 0) {
      pBuf.set(wedgePos, 0);
      nBuf.set(wedgeNorm, 0);
    }
    if (volPos.length > 0) {
      pBuf.set(volPos, wedgePos.length);
      nBuf.set(volNorm, wedgePos.length);
    }
    interproximalGeometry = new BufferGeometry();
    interproximalGeometry.setAttribute("position", new BufferAttribute(pBuf, 3));
    interproximalGeometry.setAttribute("normal", new BufferAttribute(nBuf, 3));
  }

  const makeLayerGeom = (p: Float32Array, n: Float32Array, c: Float32Array): BufferGeometry | null => {
    if (p.length === 0) return null;
    const g = new BufferGeometry();
    g.setAttribute("position", new BufferAttribute(p, 3));
    g.setAttribute("normal", new BufferAttribute(n, 3));
    g.setAttribute("color", new BufferAttribute(c, 3));
    return g;
  };
  const interproximalOverlayGeometry = makeLayerGeom(wedgePos, wedgeNorm, wedgeCol);
  const gingivalGeometry = makeLayerGeom(gingPos, gingNorm, gingCol);
  const undercutGeometry = makeLayerGeom(ucPos, ucNorm, ucCol);
  const sculptOverlayGeometry = makeLayerGeom(volPos, volNorm, volCol);

  // Report genuine measured average undercut depth & active layer-aware blockout surface area
  const effectiveAvgDepthMm = Number(survey.avgDepthMm.toFixed(2));
  const interproxAreaMm2 =
    protocol.interproximal.enabled && wedgePos.length >= 9
      ? computeMeshSurfaceAreaMm2(wedgePos) * 0.45
      : 0;
  const gingivalAreaMm2 =
    protocol.gingival.enabled && gingPos.length >= 9
      ? computeMeshSurfaceAreaMm2(gingPos)
      : 0;
  const undercutLayerAreaMm2 =
    protocol.undercut.enabled && ucPos.length >= 9
      ? computeMeshSurfaceAreaMm2(ucPos) * 0.45
      : protocol.undercut.enabled && odcUndercutAreaMm2 !== null
        ? odcUndercutAreaMm2
        : 0;
  const anyLayerEnabled =
    protocol.interproximal.enabled || protocol.gingival.enabled || protocol.undercut.enabled;
  const effectiveUndercutAreaMm2 = anyLayerEnabled
    ? Number((interproxAreaMm2 + gingivalAreaMm2 + undercutLayerAreaMm2).toFixed(1))
    : 0;
  const effectiveSurvey = {
    ...survey,
    avgDepthMm: effectiveAvgDepthMm,
    undercutAreaMm2: effectiveUndercutAreaMm2,
  };

  return {
    stageId,
    stageNumber,
    baseGeometry,
    waxGeometry,
    interproximalOverlayGeometry,
    gingivalGeometry,
    undercutGeometry,
    sculptOverlayGeometry,
    interproximalGeometry,
    mergedGeometry,
    survey: effectiveSurvey,
    adaptedAxis,
    sculptDeltas: resolvedSculptDeltas,
    lastUpdated: Date.now(),
    fittingSummary,
  };
}
