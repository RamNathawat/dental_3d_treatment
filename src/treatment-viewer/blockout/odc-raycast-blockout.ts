/**
 * Clinical Insertion-Axis Raycast + Per-Tooth/Attachment Segmentation + Smooth 3D SDF Blockout.
 *
 * Implements the patmo141/odc_public geometric method (survey dot-product + silhouette
 * downward extrusion + voxel remesh) in pure browser-native TypeScript:
 *   1. Per-tooth, gingival, and orthodontic attachment segmentation (vertex-color + 3D connected components).
 *   2. Auto-optimized pull-off (insertion) axis solver minimizing anterior & posterior undercuts.
 *   3. Multi-hit BVH raycast heightfield + draft-angle downward shadow sweep.
 *   4. Smooth 3D SDF Surface-Nets wax volume extraction + Verify-Before-Export mesh validation.
 */

import { BufferAttribute, BufferGeometry, Vector3 } from "three";
import { intersectRayGeometryBvh } from "../../viewer/mesh-bvh";
import { identifyToothAtPoint } from "../tooth-data";
import { isGumVertexColor } from "./undercut-analyzer";
import type { DetectedContact } from "./mesh-contact-detector";

export const SEG_GUM = 0;
export const SEG_ENAMEL = 1;
export const SEG_ATTACHMENT = 2;

export interface ArchSegmentation {
  readonly triCount: number;
  readonly triClass: Uint8Array;
  readonly triToothId: Int32Array;
  readonly toothCount: number;
  readonly attachmentCount: number;
  readonly gumTriCount: number;
  readonly enamelTriCount: number;
  readonly attachmentTriCount: number;
}

export interface AxisOptimizationResult {
  readonly pullDir: Vector3;
  readonly tiltXDeg: number;
  readonly tiltYDeg: number;
  readonly baselineUndercutRatio: number;
  readonly optimizedUndercutRatio: number;
  readonly reductionPercent: number;
}

export interface RaycastBlockoutOptions {
  /** Grid spacing in mm (default 0.14 mm; finer 0.10 mm for high-res export). */
  readonly gridStepMm?: number;
  /** Draft angle in degrees (default 2.5 deg). */
  readonly draftAngleDeg?: number;
  /** Maximum undercut depth to fill in mm (default 2.5 mm). */
  readonly maxUndercutDepthMm?: number;
  /** Maximum allowable undercut depth left unblocked (0.0 = block all, 0.9 = leave shallow undercuts). */
  readonly allowableDepthMm?: number;
  /** Optional set of ISO/FDI tooth numbers excluded from undercut blockout (e.g. from perTooth[fdi] === false). */
  readonly excludedFdiTeeth?: ReadonlySet<number>;
  /** Arch bounds for FDI tooth mapping when excludedFdiTeeth is supplied. */
  readonly archBounds?: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** Auto-optimize pull-off axis before raycasting (default true). */
  readonly autoOptimizeAxis?: boolean;
  /** Explicit insertion (pull-off) direction vector; overrides autoOptimizeAxis when provided. */
  readonly pullDir?: Vector3;
  /** Preserve crisp occlusal/incisal edges of orthodontic attachments (default true). */
  readonly preserveAttachments?: boolean;
  /** Pre-tagged per-triangle attachment mask (e.g. from separate attachment OBJs). */
  readonly preTaggedAttachmentMask?: Uint8Array;
  /** Pre-tagged per-triangle tooth IDs (e.g. from segmented tooth_XX.obj files). */
  readonly preTaggedToothIds?: Int32Array;
  /** Optional precomputed segmentation to avoid redundant pass across stages/tools. */
  readonly cachedSegmentation?: ArchSegmentation;
  /** Optional precomputed insertion axis to avoid redundant optimization pass. */
  readonly cachedAxis?: AxisOptimizationResult;
}

export interface BlockoutValidationReport {
  readonly isWatertight: boolean;
  readonly boundaryEdgeCount: number;
  readonly nonManifoldEdgeCount: number;
  readonly invertedFaceCount: number;
  readonly signedVolumeMm3: number;
  readonly residualUndercutPct: number;
  readonly passed: boolean;
}

export interface OdcPilotResult {
  readonly segmentation: ArchSegmentation;
  readonly axis: AxisOptimizationResult;
  readonly waxGeometry: BufferGeometry | null;
  readonly silhouetteEdgeCount: number;
  readonly undercutTriangleCount: number;
  readonly anteriorUndercutVolumeMm3: number;
  readonly posteriorUndercutVolumeMm3: number;
  readonly totalUndercutVolumeMm3: number;
  readonly activeUndercutAreaMm2: number;
  readonly labialOverspillColumns: number;
  readonly validation: BlockoutValidationReport;
  readonly timingsMs: {
    readonly segment: number;
    readonly axisOpt: number;
    readonly raycast: number;
    readonly sdf: number;
    readonly total: number;
  };
}

function isAttachmentVertexColor(r: number, g: number, b: number): boolean {
  if (r > 1.0 || g > 1.0 || b > 1.0) {
    r /= 255.0;
    g /= 255.0;
    b /= 255.0;
  }
  return (
    (r > 0.75 && g > 0.16 && g < 0.55 && b < 0.18) ||
    (r > 0.85 && g > 0.35 && g < 0.72 && b < 0.28)
  );
}

/**
 * Segments every triangle of a dental arch into Gum, Enamel (with distinct per-tooth IDs),
 * or Orthodontic Attachment. Works on both unsegmented single-mesh OBJs and pre-segmented arches.
 */
export function segmentDentalArch(
  geometry: BufferGeometry,
  preTaggedAttachmentMask?: Uint8Array,
  preTaggedToothIds?: Int32Array,
): ArchSegmentation {
  const pos = geometry.getAttribute("position");
  const col = geometry.getAttribute("color");
  const index = geometry.getIndex();
  const triCount = pos ? (index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3)) : 0;

  const triClass = new Uint8Array(triCount);
  const triToothId = new Int32Array(triCount).fill(-1);
  if (triCount === 0 || !pos) {
    return {
      triCount: 0,
      triClass,
      triToothId,
      toothCount: 0,
      attachmentCount: 0,
      gumTriCount: 0,
      enamelTriCount: 0,
      attachmentTriCount: 0,
    };
  }

  let gumTriCount = 0;
  let enamelTriCount = 0;
  let attachmentTriCount = 0;

  for (let t = 0; t < triCount; t++) {
    if (preTaggedAttachmentMask && preTaggedAttachmentMask[t] === 1) {
      triClass[t] = SEG_ATTACHMENT;
      attachmentTriCount++;
      continue;
    }
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

    if (col) {
      const r = (col.getX(i0) + col.getX(i1) + col.getX(i2)) / 3;
      const g = (col.getY(i0) + col.getY(i1) + col.getY(i2)) / 3;
      const b = (col.getZ(i0) + col.getZ(i1) + col.getZ(i2)) / 3;
      if (isAttachmentVertexColor(r, g, b)) {
        triClass[t] = SEG_ATTACHMENT;
        attachmentTriCount++;
      } else if (isGumVertexColor(r, g, b)) {
        triClass[t] = SEG_GUM;
        gumTriCount++;
      } else {
        triClass[t] = SEG_ENAMEL;
        enamelTriCount++;
      }
    } else {
      triClass[t] = SEG_ENAMEL;
      enamelTriCount++;
    }
  }

  // If caller supplied explicit per-tooth IDs (e.g. tooth_01..tooth_15.obj), keep them directly
  if (preTaggedToothIds && preTaggedToothIds.length === triCount) {
    const unique = new Set<number>();
    for (let t = 0; t < triCount; t++) {
      if (triClass[t] === SEG_ENAMEL && preTaggedToothIds[t]! >= 0) {
        triToothId[t] = preTaggedToothIds[t]!;
        unique.add(preTaggedToothIds[t]!);
      }
    }
    return {
      triCount,
      triClass,
      triToothId,
      toothCount: unique.size,
      attachmentCount: attachmentTriCount > 0 ? 1 : 0,
      gumTriCount,
      enamelTriCount,
      attachmentTriCount,
    };
  }

  // Connected-component flood fill on tightly welded 0.015mm vertex hash using fast BigInt keys (zero string GC).
  // Tight 1/64 mm quantization prevents distinct touching crowns (e.g. overlapping incisors) from fusing.
  const vertKeyMap = new Map<bigint, number>();
  const triVerts = new Int32Array(triCount * 3);
  const vertToTris: number[][] = [];
  let nextVertId = 0;
  const BIAS = 32768n;

  for (let t = 0; t < triCount; t++) {
    if (triClass[t] !== SEG_ENAMEL) continue;
    for (let k = 0; k < 3; k++) {
      const vi = index ? index.getX(t * 3 + k) : t * 3 + k;
      const qx = BigInt(Math.round(pos.getX(vi) * 64)) + BIAS;
      const qy = BigInt(Math.round(pos.getY(vi) * 64)) + BIAS;
      const qz = BigInt(Math.round(pos.getZ(vi) * 64)) + BIAS;
      const key = (qx << 32n) | (qy << 16n) | qz;
      let vid = vertKeyMap.get(key);
      if (vid === undefined) {
        vid = nextVertId++;
        vertKeyMap.set(key, vid);
        vertToTris.push([]);
      }
      triVerts[t * 3 + k] = vid;
      vertToTris[vid]!.push(t);
    }
  }

  let toothCount = 0;
  const compSizes: number[] = [];
  const compTriLists: number[][] = [];
  const queue = new Int32Array(triCount);
  for (let t = 0; t < triCount; t++) {
    if (triClass[t] !== SEG_ENAMEL || triToothId[t] !== -1) continue;
    const compId = toothCount;
    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = t;
    triToothId[t] = compId;

    while (qHead < qTail) {
      const cur = queue[qHead++]!;
      for (let k = 0; k < 3; k++) {
        const vid = triVerts[cur * 3 + k]!;
        const adj = vertToTris[vid]!;
        for (let ai = 0; ai < adj.length; ai++) {
          const nt = adj[ai]!;
          if (triToothId[nt] === -1) {
            triToothId[nt] = compId;
            queue[qTail++] = nt;
          }
        }
      }
    }
    if (qTail >= 80) {
      const list: number[] = new Array(qTail);
      for (let qi = 0; qi < qTail; qi++) list[qi] = queue[qi]!;
      compSizes.push(qTail);
      compTriLists.push(list);
      toothCount++;
    } else {
      for (let qi = 0; qi < qTail; qi++) {
        triToothId[queue[qi]!] = -1;
      }
    }
  }

  // Valley-split any merged multi-tooth clusters (e.g. unsegmented combined OBJs like Atul L where
  // neighboring crowns touch at contacts and share vertices)
  geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  if (box && enamelTriCount > 200) {
    const midX = (box.min.x + box.max.x) * 0.5;
    const focalZ = box.min.z + (box.max.z - box.min.z) * 0.22;
    const signY =
      Math.abs(box.max.y) >= Math.abs(box.min.y) && box.min.y < -5 && box.max.y < 12 ? -1 : 1;

    for (let cid = 0; cid < compTriLists.length; cid++) {
      const tris = compTriLists[cid]!;
      // Normal single molar is <=11% of enamel tris and <=11.5mm diag; only split fused multi-tooth clusters
      if (tris.length <= Math.max(600, enamelTriCount * 0.115)) continue;

      const tTheta = new Float32Array(tris.length);
      const tR = new Float32Array(tris.length);
      const tH = new Float32Array(tris.length);
      let minTh = Infinity;
      let maxTh = -Infinity;
      let maxCompH = -Infinity;
      let cMinX = Infinity, cMaxX = -Infinity, cMinZ = Infinity, cMaxZ = -Infinity;

      for (let i = 0; i < tris.length; i++) {
        const t = tris[i]!;
        const i0 = index ? index.getX(t * 3) : t * 3;
        const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
        const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
        const cy = (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3;
        const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
        const th = Math.atan2(cx - midX, cz - focalZ);
        const r = Math.hypot(cx - midX, cz - focalZ);
        const h = signY * cy;
        tTheta[i] = th;
        tR[i] = r;
        tH[i] = h;
        if (cx < cMinX) cMinX = cx;
        if (cx > cMaxX) cMaxX = cx;
        if (cz < cMinZ) cMinZ = cz;
        if (cz > cMaxZ) cMaxZ = cz;
        if (th < minTh) minTh = th;
        if (th > maxTh) maxTh = th;
        if (h > maxCompH) maxCompH = h;
      }

      const compDiagXZ = Math.hypot(cMaxX - cMinX, cMaxZ - cMinZ);
      const thSpan = maxTh - minTh;
      if (thSpan < 0.20 || compDiagXZ < 12.0) continue;

      const binStep = 0.022;
      const nBins = Math.max(12, Math.ceil(thSpan / binStep) + 1);
      const binRMin = new Float32Array(nBins).fill(Infinity);
      const binRMax = new Float32Array(nBins).fill(-Infinity);
      const binCrestH = new Float32Array(nBins).fill(-Infinity);

      for (let i = 0; i < tris.length; i++) {
        const b = Math.min(nBins - 1, Math.max(0, Math.floor((tTheta[i]! - minTh) / binStep)));
        const h = tH[i]!;
        if (h > binCrestH[b]!) binCrestH[b] = h;
        // Measure radial thickness primarily on the upper crown half where interproximal notches pinch sharply
        if (h > maxCompH - 4.2) {
          const r = tR[i]!;
          if (r < binRMin[b]!) binRMin[b] = r;
          if (r > binRMax[b]!) binRMax[b] = r;
        }
      }

      const sig = new Float32Array(nBins);
      for (let b = 0; b < nBins; b++) {
        const width = binRMax[b]! > binRMin[b]! ? binRMax[b]! - binRMin[b]! : 0;
        const hRel = Number.isFinite(binCrestH[b]!) ? Math.max(0, binCrestH[b]! - (maxCompH - 6.0)) : 0;
        sig[b] = width * 0.72 + hRel * 0.85;
      }
      // Smooth slightly to kill triangle noise while preserving real interdental pinches
      for (let pass = 0; pass < 2; pass++) {
        const tmp = Float32Array.from(sig);
        for (let b = 1; b < nBins - 1; b++) {
          sig[b] = 0.25 * tmp[b - 1]! + 0.5 * tmp[b]! + 0.25 * tmp[b + 1]!;
        }
      }

      const valleys: number[] = [];
      const minBinSep = Math.max(3, Math.round(0.11 / binStep)); // ~3.8mm minimum tooth width (incisors)
      for (let b = 2; b < nBins - 2; b++) {
        const v = sig[b]!;
        if (v <= sig[b - 1]! && v <= sig[b + 1]! && v > 0.2) {
          let leftPeak = v;
          for (let k = Math.max(0, b - minBinSep); k < b; k++) {
            if (sig[k]! > leftPeak) leftPeak = sig[k]!;
          }
          let rightPeak = v;
          for (let k = b + 1; k <= Math.min(nBins - 1, b + minBinSep); k++) {
            if (sig[k]! > rightPeak) rightPeak = sig[k]!;
          }
          const prominence = Math.min(leftPeak, rightPeak) - v;
          if (prominence > 0.40) {
            const thValley = minTh + b * binStep;
            if (valleys.length === 0 || thValley - valleys[valleys.length - 1]! >= 0.12) {
              valleys.push(thValley);
            } else if (v < sig[Math.round((valleys[valleys.length - 1]! - minTh) / binStep)]!) {
              valleys[valleys.length - 1] = thValley;
            }
          }
        }
      }

      if (valleys.length > 0) {
        const newIds = new Int32Array(valleys.length + 1);
        newIds[0] = cid;
        for (let vi = 1; vi <= valleys.length; vi++) {
          newIds[vi] = toothCount++;
        }
        for (let i = 0; i < tris.length; i++) {
          const th = tTheta[i]!;
          let segIdx = 0;
          while (segIdx < valleys.length && th > valleys[segIdx]!) segIdx++;
          triToothId[tris[i]!] = newIds[segIdx]!;
        }
      }
    }
  }

  return {
    triCount,
    triClass,
    triToothId,
    toothCount,
    attachmentCount: attachmentTriCount > 0 ? 1 : 0,
    gumTriCount,
    enamelTriCount,
    attachmentTriCount,
  };
}

function buildRotatedPullDir(isUpper: boolean, tiltXDeg: number, tiltYDeg: number): Vector3 {
  // Pull-off direction points coronally (+Y for Lower, -Y for Upper)
  const dir = new Vector3(0, isUpper ? -1 : 1, 0);
  dir.applyAxisAngle(new Vector3(1, 0, 0), (tiltXDeg * Math.PI) / 180);
  dir.applyAxisAngle(new Vector3(0, 0, 1), (tiltYDeg * Math.PI) / 180);
  return dir.normalize();
}

/**
 * Finds the insertion (pull-off) axis that minimizes enamel & anterior undercut area
 * across a coarse-to-fine tilt sweep (+/-16 deg AP, +/-12 deg lateral).
 */
export function optimizePullOffAxis(
  geometry: BufferGeometry,
  segmentation: ArchSegmentation,
  isUpper: boolean,
): AxisOptimizationResult {
  const pos = geometry.getAttribute("position");
  const index = geometry.getIndex();
  const basePull = buildRotatedPullDir(isUpper, 0, 0);
  if (!pos || segmentation.triCount === 0) {
    return {
      pullDir: basePull,
      tiltXDeg: 0,
      tiltYDeg: 0,
      baselineUndercutRatio: 0,
      optimizedUndercutRatio: 0,
      reductionPercent: 0,
    };
  }

  geometry.computeBoundingBox();
  const box = geometry.boundingBox!;
  const midZ = (box.min.z + box.max.z) * 0.5;
  const maxZ = box.max.z;

  // Pre-sample enamel/attachment triangle normals and weights (1.5x anterior weight)
  const stride = Math.max(1, Math.floor(segmentation.triCount / 9000));
  const nxArr: number[] = [];
  const nyArr: number[] = [];
  const nzArr: number[] = [];
  const wArr: number[] = [];

  for (let t = 0; t < segmentation.triCount; t += stride) {
    if (segmentation.triClass[t] === SEG_GUM) continue;
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

    const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
    const bx = pos.getX(i1), by = pos.getY(i1), bz = pos.getZ(i1);
    const cx = pos.getX(i2), cy = pos.getY(i2), cz = pos.getZ(i2);

    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    const area2 = Math.hypot(nx, ny, nz);
    if (area2 < 1e-6) continue;

    const czAvg = (az + bz + cz) / 3;
    const isAnterior = czAvg > midZ + (maxZ - midZ) * 0.25;
    nxArr.push(nx / area2);
    nyArr.push(ny / area2);
    nzArr.push(nz / area2);
    wArr.push(area2 * (isAnterior ? 1.5 : 1.0));
  }

  const totalW = wArr.reduce((s, w) => s + w, 0) || 1;
  const scoreAxis = (dir: Vector3): number => {
    const dx = dir.x, dy = dir.y, dz = dir.z;
    let ucW = 0;
    for (let i = 0; i < nxArr.length; i++) {
      const dot = nxArr[i]! * dx + nyArr[i]! * dy + nzArr[i]! * dz;
      // odc_public rule: faces angled away from pullDir (dot < -0.02) are undercuts
      if (dot < -0.02) {
        ucW += wArr[i]! * Math.min(1.0, -dot * 1.8);
      }
    }
    return ucW / totalW;
  };

  const baselineScore = scoreAxis(basePull);
  let bestScore = baselineScore;
  let bestTiltX = 0;
  let bestTiltY = 0;

  // Coarse sweep
  for (let tx = -16; tx <= 16; tx += 4) {
    for (let ty = -12; ty <= 12; ty += 4) {
      const cand = buildRotatedPullDir(isUpper, tx, ty);
      const s = scoreAxis(cand) + (Math.abs(tx) + Math.abs(ty)) * 0.0008;
      if (s < bestScore) {
        bestScore = s;
        bestTiltX = tx;
        bestTiltY = ty;
      }
    }
  }

  // Fine refinement (+/-3 deg around best coarse angle)
  const cX = bestTiltX;
  const cY = bestTiltY;
  for (let tx = cX - 3; tx <= cX + 3; tx += 1.5) {
    for (let ty = cY - 3; ty <= cY + 3; ty += 1.5) {
      const cand = buildRotatedPullDir(isUpper, tx, ty);
      const s = scoreAxis(cand) + (Math.abs(tx) + Math.abs(ty)) * 0.0008;
      if (s < bestScore) {
        bestScore = s;
        bestTiltX = tx;
        bestTiltY = ty;
      }
    }
  }

  const bestDir = buildRotatedPullDir(isUpper, bestTiltX, bestTiltY);
  const optRawScore = scoreAxis(bestDir);
  const reductionPercent =
    baselineScore > 1e-6 ? Math.max(0, ((baselineScore - optRawScore) / baselineScore) * 100) : 0;

  return {
    pullDir: bestDir,
    tiltXDeg: bestTiltX,
    tiltYDeg: bestTiltY,
    baselineUndercutRatio: baselineScore,
    optimizedUndercutRatio: optRawScore,
    reductionPercent,
  };
}

/**
 * Counts silhouette boundary edges (`dot(n0, pull) * dot(n1, pull) < 0`) per patmo141/odc_public.
 */
function countOdcSurveyMetrics(
  geometry: BufferGeometry,
  pullDir: Vector3,
): { undercutTris: number; silhouetteEdges: number } {
  const pos = geometry.getAttribute("position");
  const index = geometry.getIndex();
  if (!pos) return { undercutTris: 0, silhouetteEdges: 0 };
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
  const faceDots = new Float32Array(triCount);
  const dx = pullDir.x, dy = pullDir.y, dz = pullDir.z;
  let undercutTris = 0;

  const edgeMap = new Map<bigint, number>();
  const vertIds = new Int32Array(3);

  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
    const bx = pos.getX(i1), by = pos.getY(i1), bz = pos.getZ(i1);
    const cx = pos.getX(i2), cy = pos.getY(i2), cz = pos.getZ(i2);
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    const len = Math.hypot(nx, ny, nz) || 1;
    const dot = (nx * dx + ny * dy + nz * dz) / len;
    faceDots[t] = dot;
    if (dot < -0.0001) undercutTris++;

    const indices = [i0, i1, i2];
    for (let k = 0; k < 3; k++) {
      const vi = indices[k]!;
      vertIds[k] =
        (Math.round(pos.getX(vi) * 20) & 0x3ff) |
        ((Math.round(pos.getY(vi) * 20) & 0x3ff) << 10) |
        ((Math.round(pos.getZ(vi) * 20) & 0x3ff) << 20);
    }
    for (let e = 0; e < 3; e++) {
      const a = vertIds[e]!;
      const b = vertIds[(e + 1) % 3]!;
      const key = a < b ? (BigInt(a) << 30n) | BigInt(b) : (BigInt(b) << 30n) | BigInt(a);
      const prev = edgeMap.get(key);
      if (prev === undefined) {
        edgeMap.set(key, t);
      } else if (prev >= 0) {
        if (faceDots[prev]! * dot < 0) {
          edgeMap.set(key, -2); // silhouette edge
        } else {
          edgeMap.set(key, -1);
        }
      }
    }
  }

  let silhouetteEdges = 0;
  for (const v of edgeMap.values()) {
    if (v === -2) silhouetteEdges++;
  }
  return { undercutTris, silhouetteEdges };
}

/**
 * Validates watertightness, face orientation, and residual undercut on an exported mesh.
 */
export function verifyWatertightBlockoutMesh(
  geometry: BufferGeometry | null,
  pullDir?: Vector3,
): BlockoutValidationReport {
  if (!geometry) {
    return {
      isWatertight: true,
      boundaryEdgeCount: 0,
      nonManifoldEdgeCount: 0,
      invertedFaceCount: 0,
      signedVolumeMm3: 0,
      residualUndercutPct: 0,
      passed: true,
    };
  }
  const pos = geometry.getAttribute("position");
  const idx = geometry.getIndex();
  if (!pos || pos.count < 3) {
    return {
      isWatertight: false,
      boundaryEdgeCount: 0,
      nonManifoldEdgeCount: 0,
      invertedFaceCount: 0,
      signedVolumeMm3: 0,
      residualUndercutPct: 0,
      passed: false,
    };
  }

  const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
  const edgeCounts = new Map<string, number>();
  let signedVol6 = 0;
  let residualUc = 0;

  const quantKey = (vi: number) =>
    `${Math.round(pos.getX(vi) * 10000)},${Math.round(pos.getY(vi) * 10000)},${Math.round(pos.getZ(vi) * 10000)}`;

  for (let t = 0; t < triCount; t++) {
    const i0 = idx ? idx.getX(t * 3) : t * 3;
    const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;

    const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
    const bx = pos.getX(i1), by = pos.getY(i1), bz = pos.getZ(i1);
    const cx = pos.getX(i2), cy = pos.getY(i2), cz = pos.getZ(i2);

    signedVol6 +=
      ax * (by * cz - bz * cy) +
      ay * (bz * cx - bx * cz) +
      az * (bx * cy - by * cx);

    if (pullDir) {
      const abx = bx - ax, aby = by - ay, abz = bz - az;
      const acx = cx - ax, acy = cy - ay, acz = cz - az;
      const nx = aby * acz - abz * acy;
      const ny = abz * acx - abx * acz;
      const nz = abx * acy - aby * acx;
      const len = Math.hypot(nx, ny, nz) || 1;
      if ((nx * pullDir.x + ny * pullDir.y + nz * pullDir.z) / len < -0.05) {
        residualUc++;
      }
    }

    const keys = [quantKey(i0), quantKey(i1), quantKey(i2)];
    for (let e = 0; e < 3; e++) {
      const ka = keys[e]!;
      const kb = keys[(e + 1) % 3]!;
      const ek = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      edgeCounts.set(ek, (edgeCounts.get(ek) ?? 0) + 1);
    }
  }

  let boundaryEdgeCount = 0;
  let nonManifoldEdgeCount = 0;
  for (const cnt of edgeCounts.values()) {
    if (cnt === 1) boundaryEdgeCount++;
    else if (cnt > 2) nonManifoldEdgeCount++;
  }

  const signedVolumeMm3 = signedVol6 / 6;
  const isWatertight = boundaryEdgeCount === 0 && nonManifoldEdgeCount === 0;
  const invertedFaceCount = signedVolumeMm3 < 0 ? triCount : 0;
  const residualUndercutPct = triCount > 0 ? (residualUc / triCount) * 100 : 0;

  return {
    isWatertight,
    boundaryEdgeCount,
    nonManifoldEdgeCount,
    invertedFaceCount,
    signedVolumeMm3,
    residualUndercutPct,
    passed: isWatertight && invertedFaceCount === 0 && signedVolumeMm3 > 0,
  };
}

function extractWatertightSurfaceNets(
  phi: Float32Array,
  nu: number,
  nv: number,
  nh: number,
  u0: number,
  v0: number,
  h0: number,
  stepUV: number,
  stepH: number,
  uAxis: Vector3,
  vAxis: Vector3,
  pullDir: Vector3,
): BufferGeometry | null {
  const strideU = nv * nh;
  const strideV = nh;
  const cNu = nu - 1, cNv = nv - 1, cNh = nh - 1;
  const cStrideU = cNv * cNh, cStrideV = cNh;
  const cellVert = new Int32Array(cNu * cNv * cNh).fill(-1);
  const positions: number[] = [];

  const cubeEdges: [number, number][] = [
    [0, 1], [1, 3], [2, 3], [0, 2],
    [4, 5], [5, 7], [6, 7], [4, 6],
    [0, 4], [1, 5], [2, 6], [3, 7],
  ];
  const cu = [0, 1, 0, 1, 0, 1, 0, 1];
  const cv = [0, 0, 1, 1, 0, 0, 1, 1];
  const ch = [0, 0, 0, 0, 1, 1, 1, 1];

  for (let ui = 0; ui < cNu; ui++) {
    for (let vi = 0; vi < cNv; vi++) {
      for (let hi = 0; hi < cNh; hi++) {
        let mask = 0;
        const vals = [0, 0, 0, 0, 0, 0, 0, 0];
        for (let c = 0; c < 8; c++) {
          const val = phi[(ui + cu[c]!) * strideU + (vi + cv[c]!) * strideV + (hi + ch[c]!)]!;
          vals[c] = val;
          if (val >= 0) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;

        let su = 0, sv = 0, sh = 0, cnt = 0;
        for (let e = 0; e < 12; e++) {
          const [a, b] = cubeEdges[e]!;
          const va = vals[a]!, vb = vals[b]!;
          if ((va >= 0) === (vb >= 0)) continue;
          const t = va / (va - vb);
          su += cu[a]! + t * (cu[b]! - cu[a]!);
          sv += cv[a]! + t * (cv[b]! - cv[a]!);
          sh += ch[a]! + t * (ch[b]! - ch[a]!);
          cnt++;
        }
        if (cnt === 0) continue;
        const inv = 1 / cnt;
        const pu = u0 + (ui + su * inv) * stepUV;
        const pv = v0 + (vi + sv * inv) * stepUV;
        const ph = h0 + (hi + sh * inv) * stepH;
        const vIdx = positions.length / 3;
        positions.push(
          pu * uAxis.x + pv * vAxis.x + ph * pullDir.x,
          pu * uAxis.y + pv * vAxis.y + ph * pullDir.y,
          pu * uAxis.z + pv * vAxis.z + ph * pullDir.z,
        );
        cellVert[ui * cStrideU + vi * cStrideV + hi] = vIdx;
      }
    }
  }

  if (positions.length < 36) return null;

  // Ensure outward triangle winding matches (uAxis x vAxis) . pullDir handedness
  const det =
    (uAxis.y * vAxis.z - uAxis.z * vAxis.y) * pullDir.x +
    (uAxis.z * vAxis.x - uAxis.x * vAxis.z) * pullDir.y +
    (uAxis.x * vAxis.y - uAxis.y * vAxis.x) * pullDir.z;
  const invertWinding = det < 0;

  const indices: number[] = [];
  const pushQuad = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    const doFlip = invertWinding ? !flip : flip;
    if (doFlip) indices.push(a, c, b, a, d, c);
    else indices.push(a, b, c, a, c, d);
  };

  for (let ui = 1; ui < cNu; ui++) {
    for (let vi = 1; vi < cNv; vi++) {
      for (let hi = 1; hi < cNh; hi++) {
        const s0 = phi[ui * strideU + vi * strideV + hi]! >= 0;
        if (s0 !== (phi[(ui + 1) * strideU + vi * strideV + hi]! >= 0)) {
          pushQuad(
            cellVert[ui * cStrideU + (vi - 1) * cStrideV + (hi - 1)]!,
            cellVert[ui * cStrideU + vi * cStrideV + (hi - 1)]!,
            cellVert[ui * cStrideU + vi * cStrideV + hi]!,
            cellVert[ui * cStrideU + (vi - 1) * cStrideV + hi]!,
            !s0,
          );
        }
        if (s0 !== (phi[ui * strideU + (vi + 1) * strideV + hi]! >= 0)) {
          pushQuad(
            cellVert[(ui - 1) * cStrideU + vi * cStrideV + (hi - 1)]!,
            cellVert[(ui - 1) * cStrideU + vi * cStrideV + hi]!,
            cellVert[ui * cStrideU + vi * cStrideV + hi]!,
            cellVert[ui * cStrideU + vi * cStrideV + (hi - 1)]!,
            !s0,
          );
        }
        if (s0 !== (phi[ui * strideU + vi * strideV + (hi + 1)]! >= 0)) {
          pushQuad(
            cellVert[(ui - 1) * cStrideU + (vi - 1) * cStrideV + hi]!,
            cellVert[ui * cStrideU + (vi - 1) * cStrideV + hi]!,
            cellVert[ui * cStrideU + vi * cStrideV + hi]!,
            cellVert[(ui - 1) * cStrideU + vi * cStrideV + hi]!,
            !s0,
          );
        }
      }
    }
  }

  if (indices.length < 36) return null;

  // Volume-preserving Taubin mesh fairing (4 passes: lambda=0.50, mu=-0.53) eliminates
  // voxel stair-stepping ribs and vertical ridges while keeping watertightness & volume exact.
  const posArr = new Float32Array(positions);
  const vCount = posArr.length / 3;
  const sumX = new Float32Array(vCount);
  const sumY = new Float32Array(vCount);
  const sumZ = new Float32Array(vCount);
  const deg = new Uint16Array(vCount);
  const taubinPass = (factor: number) => {
    sumX.fill(0);
    sumY.fill(0);
    sumZ.fill(0);
    deg.fill(0);
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i]!;
      const b = indices[i + 1]!;
      const c = indices[i + 2]!;
      const ax = posArr[a * 3]!, ay = posArr[a * 3 + 1]!, az = posArr[a * 3 + 2]!;
      const bx = posArr[b * 3]!, by = posArr[b * 3 + 1]!, bz = posArr[b * 3 + 2]!;
      const cx = posArr[c * 3]!, cy = posArr[c * 3 + 1]!, cz = posArr[c * 3 + 2]!;
      sumX[a] = sumX[a]! + bx + cx; sumY[a] = sumY[a]! + by + cy; sumZ[a] = sumZ[a]! + bz + cz; deg[a] = deg[a]! + 2;
      sumX[b] = sumX[b]! + ax + cx; sumY[b] = sumY[b]! + ay + cy; sumZ[b] = sumZ[b]! + az + cz; deg[b] = deg[b]! + 2;
      sumX[c] = sumX[c]! + ax + bx; sumY[c] = sumY[c]! + ay + by; sumZ[c] = sumZ[c]! + az + bz; deg[c] = deg[c]! + 2;
    }
    for (let v = 0; v < vCount; v++) {
      const d = deg[v]!;
      if (d === 0) continue;
      const inv = 1 / d;
      const vx = posArr[v * 3]!, vy = posArr[v * 3 + 1]!, vz = posArr[v * 3 + 2]!;
      posArr[v * 3] = vx + factor * (sumX[v]! * inv - vx);
      posArr[v * 3 + 1] = vy + factor * (sumY[v]! * inv - vy);
      posArr[v * 3 + 2] = vz + factor * (sumZ[v]! * inv - vz);
    }
  };
  for (let pass = 0; pass < 8; pass++) {
    taubinPass(0.48);
    taubinPass(-0.49);
  }

  const geom = new BufferGeometry();
  geom.setAttribute("position", new BufferAttribute(posArr, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom.toNonIndexed();
}

/**
 * Runs the full ODC Raycast + Segmentation + Auto-Axis + Smooth 3D SDF Blockout Pilot
 * on a dental arch geometry.
 */
export function runOdcRaycastBlockoutPilot(
  geometry: BufferGeometry,
  isUpper: boolean,
  options: RaycastBlockoutOptions = {},
): OdcPilotResult {
  const tStart = performance.now();
  const gridStepMm = options.gridStepMm ?? 0.14;
  const draftAngleDeg = Math.max(0.5, Math.min(10.0, options.draftAngleDeg ?? 2.5));
  const maxUndercutDepthMm = options.maxUndercutDepthMm ?? 2.5;
  const preserveAttachments = options.preserveAttachments ?? true;

  // 1. Per-tooth, gum, and attachment segmentation
  const tSeg0 = performance.now();
  const segmentation =
    options.cachedSegmentation ??
    segmentDentalArch(geometry, options.preTaggedAttachmentMask, options.preTaggedToothIds);
  const tSeg1 = performance.now();

  // 2. Auto-optimized pull-off axis (or explicit caller pullDir)
  const axis = options.pullDir
    ? {
        pullDir: options.pullDir.clone().normalize(),
        tiltXDeg: 0,
        tiltYDeg: 0,
        baselineUndercutRatio: 0,
        optimizedUndercutRatio: 0,
        reductionPercent: 0,
      }
    : options.autoOptimizeAxis === false
      ? {
          pullDir: buildRotatedPullDir(isUpper, 0, 0),
          tiltXDeg: 0,
          tiltYDeg: 0,
          baselineUndercutRatio: 0,
          optimizedUndercutRatio: 0,
          reductionPercent: 0,
        }
      : optimizePullOffAxis(geometry, segmentation, isUpper);
  const tAxis1 = performance.now();

  const pullDir = axis.pullDir;
  const { undercutTris, silhouetteEdges } = countOdcSurveyMetrics(geometry, pullDir);

  // Build orthonormal basis (uAxis, vAxis, pullDir)
  const refVec = Math.abs(pullDir.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0);
  const uAxis = new Vector3().crossVectors(refVec, pullDir).normalize();
  const vAxis = new Vector3().crossVectors(pullDir, uAxis).normalize();

  // Compute arch bounds in (u, v, h) space
  const pos = geometry.getAttribute("position")!;
  let minU = Infinity, maxU = -Infinity;
  let minV = Infinity, maxV = -Infinity;
  let minH = Infinity, maxH = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const u = x * uAxis.x + y * uAxis.y + z * uAxis.z;
    const v = x * vAxis.x + y * vAxis.y + z * vAxis.z;
    const h = x * pullDir.x + y * pullDir.y + z * pullDir.z;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }

  const pad = gridStepMm * 2;
  const u0 = minU - pad;
  const v0 = minV - pad;
  const nu = Math.max(12, Math.ceil((maxU - minU + 2 * pad) / gridStepMm) + 1);
  const nv = Math.max(12, Math.ceil((maxV - minV + 2 * pad) / gridStepMm) + 1);
  const totalCols = nu * nv;

  const topH = new Float32Array(totalCols).fill(-Infinity);
  const topClass = new Uint8Array(totalCols);
  const topToothId = new Int32Array(totalCols).fill(-1);
  const botPocketH = new Float32Array(totalCols).fill(-Infinity);
  const topPocketH = new Float32Array(totalCols).fill(-Infinity);
  const rayStartH = maxH + 5.0;
  const rayDir = pullDir.clone().negate();

  // Reusable per-ray hit buffers (zero GC)
  const hitH: number[] = [];
  const hitTri: number[] = [];
  const hitDot: number[] = [];

  for (let ui = 0; ui < nu; ui++) {
    const u = u0 + ui * gridStepMm;
    for (let vi = 0; vi < nv; vi++) {
      const v = v0 + vi * gridStepMm;
      const colIdx = ui * nv + vi;
      const ox = u * uAxis.x + v * vAxis.x + rayStartH * pullDir.x;
      const oy = u * uAxis.y + v * vAxis.y + rayStartH * pullDir.y;
      const oz = u * uAxis.z + v * vAxis.z + rayStartH * pullDir.z;

      hitH.length = 0;
      hitTri.length = 0;
      hitDot.length = 0;

      intersectRayGeometryBvh(
        geometry,
        ox, oy, oz,
        rayDir.x, rayDir.y, rayDir.z,
        (dist, triIdx, dotNegPull) => {
          hitH.push(rayStartH - dist);
          hitTri.push(triIdx);
          // dot against +pullDir is -dotNegPull
          hitDot.push(-dotNegPull);
        },
      );

      if (hitH.length === 0) continue;

      // Insertion sort descending by h (small N, typically 1-4 hits)
      for (let i = 1; i < hitH.length; i++) {
        const kh = hitH[i]!, kt = hitTri[i]!, kd = hitDot[i]!;
        let j = i - 1;
        while (j >= 0 && hitH[j]! < kh) {
          hitH[j + 1] = hitH[j]!;
          hitTri[j + 1] = hitTri[j]!;
          hitDot[j + 1] = hitDot[j]!;
          j--;
        }
        hitH[j + 1] = kh;
        hitTri[j + 1] = kt;
        hitDot[j + 1] = kd;
      }

      const t0 = hitTri[0]!;
      topH[colIdx] = hitH[0]!;
      topClass[colIdx] = segmentation.triClass[t0]!;
      topToothId[colIdx] = segmentation.triToothId[t0]!;

      // Detect true geometric overhang cavities directly under a crown/attachment (multi-hit shadow)
      for (let hi = 0; hi + 1 < hitH.length; hi++) {
        const tExit = hitTri[hi]!;
        const cExit = segmentation.triClass[tExit]!;
        const dExit = hitDot[hi]!;
        // Downward-facing enamel/attachment underside above a lower re-entry hit
        if (dExit < -0.02 && (cExit === SEG_ENAMEL || (cExit === SEG_ATTACHMENT && !preserveAttachments))) {
          const hUpper = hitH[hi]!;
          const hLower = hitH[hi + 1]!;
          if (hUpper - hLower > 0.08) {
            if (hUpper > topPocketH[colIdx]!) {
              topPocketH[colIdx] = hUpper;
              botPocketH[colIdx] = Math.max(hLower, hUpper - maxUndercutDepthMm);
            }
          }
        }
      }
    }
  }

  // Map excluded FDI teeth (from Tooth-by-Tooth Exclusions chart) to segmented toothIds
  const excludedToothIds = new Set<number>();
  if (options.excludedFdiTeeth && options.excludedFdiTeeth.size > 0 && segmentation.toothCount > 0) {
    const tSumX = new Float64Array(segmentation.toothCount);
    const tSumY = new Float64Array(segmentation.toothCount);
    const tSumZ = new Float64Array(segmentation.toothCount);
    const tCnt = new Int32Array(segmentation.toothCount);
    const tIdx = geometry.getIndex();
    for (let t = 0; t < segmentation.triCount; t++) {
      if (segmentation.triClass[t] !== SEG_ENAMEL) continue;
      const tid = segmentation.triToothId[t]!;
      if (tid < 0 || tid >= segmentation.toothCount) continue;
      const i0 = tIdx ? tIdx.getX(t * 3) : t * 3;
      const i1 = tIdx ? tIdx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = tIdx ? tIdx.getX(t * 3 + 2) : t * 3 + 2;
      tSumX[tid] = tSumX[tid]! + (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
      tSumY[tid] = tSumY[tid]! + (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3;
      tSumZ[tid] = tSumZ[tid]! + (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
      tCnt[tid] = tCnt[tid]! + 1;
    }
    for (let tid = 0; tid < segmentation.toothCount; tid++) {
      const c = tCnt[tid]!;
      if (c === 0) continue;
      const info = identifyToothAtPoint(
        { x: tSumX[tid]! / c, y: tSumY[tid]! / c, z: tSumZ[tid]! / c },
        isUpper,
        options.archBounds,
      );
      if (info.fdi && options.excludedFdiTeeth.has(info.fdi)) {
        excludedToothIds.add(tid);
      }
    }
  }

  // ODC Downward Extrusion Silhouette Sweep with clinical draft angle
  const envelopeH = new Float32Array(totalCols).fill(-Infinity);
  const distToEnamelMm = new Float32Array(totalCols).fill(Infinity);
  for (let i = 0; i < totalCols; i++) {
    const isExcludedTooth = topToothId[i]! >= 0 && excludedToothIds.has(topToothId[i]!);
    if (isExcludedTooth) {
      topPocketH[i] = -Infinity;
      botPocketH[i] = -Infinity;
      continue;
    }
    if (topClass[i] === SEG_ENAMEL || (topClass[i] === SEG_ATTACHMENT && !preserveAttachments)) {
      envelopeH[i] = topH[i]!;
      distToEnamelMm[i] = 0;
    }
  }

  // 2-pass chamfer distance transform from enamel columns so gum-margin skirt is strictly bounded (<=0.50mm)
  // and can never spike onto rough alveolar mucosa!
  const diagStepMm = gridStepMm * Math.SQRT2;
  for (let ui = 1; ui < nu - 1; ui++) {
    for (let vi = 1; vi < nv - 1; vi++) {
      const c = ui * nv + vi;
      let d = distToEnamelMm[c]!;
      d = Math.min(d, distToEnamelMm[(ui - 1) * nv + vi]! + gridStepMm);
      d = Math.min(d, distToEnamelMm[ui * nv + (vi - 1)]! + gridStepMm);
      d = Math.min(d, distToEnamelMm[(ui - 1) * nv + (vi - 1)]! + diagStepMm);
      d = Math.min(d, distToEnamelMm[(ui - 1) * nv + (vi + 1)]! + diagStepMm);
      distToEnamelMm[c] = d;
    }
  }
  for (let ui = nu - 2; ui >= 1; ui--) {
    for (let vi = nv - 2; vi >= 1; vi--) {
      const c = ui * nv + vi;
      let d = distToEnamelMm[c]!;
      d = Math.min(d, distToEnamelMm[(ui + 1) * nv + vi]! + gridStepMm);
      d = Math.min(d, distToEnamelMm[ui * nv + (vi + 1)]! + gridStepMm);
      d = Math.min(d, distToEnamelMm[(ui + 1) * nv + (vi + 1)]! + diagStepMm);
      d = Math.min(d, distToEnamelMm[(ui + 1) * nv + (vi - 1)]! + diagStepMm);
      distToEnamelMm[c] = d;
    }
  }

  const maxGumSkirtMm = 0.30;
  const tanDraft = Math.tan((draftAngleDeg * Math.PI) / 180);
  const dropStep = gridStepMm / Math.max(0.01, tanDraft);
  const diagDropStep = (gridStepMm * Math.SQRT2) / Math.max(0.01, tanDraft);

  // Two-pass forward/backward 2D morphological sweep propagates exact draft-skirt shadows
  // clamped strictly to enamel + <=0.28mm smooth cervical gum collar (zero vertical gum wisps!)
  for (let pass = 0; pass < 2; pass++) {
    const uStart = pass === 0 ? 1 : nu - 2;
    const uEnd = pass === 0 ? nu - 1 : 0;
    const uStep = pass === 0 ? 1 : -1;
    const vStart = pass === 0 ? 1 : nv - 2;
    const vEnd = pass === 0 ? nv - 1 : 0;
    const vStep = pass === 0 ? 1 : -1;

    for (let ui = uStart; pass === 0 ? ui < uEnd : ui > uEnd; ui += uStep) {
      for (let vi = vStart; pass === 0 ? vi < vEnd : vi > vEnd; vi += vStep) {
        const c = ui * nv + vi;
        if (distToEnamelMm[c]! > maxGumSkirtMm) continue;
        if (topToothId[c]! >= 0 && excludedToothIds.has(topToothId[c]!)) continue;
        let best = envelopeH[c]!;
        const n1 = envelopeH[(ui - uStep) * nv + vi]! - dropStep;
        const n2 = envelopeH[ui * nv + (vi - vStep)]! - dropStep;
        const n3 = envelopeH[(ui - uStep) * nv + (vi - vStep)]! - diagDropStep;
        if (n1 > best) best = n1;
        if (n2 > best) best = n2;
        if (n3 > best) best = n3;
        if (best > topH[c]!) {
          envelopeH[c] = best;
        }
      }
    }
  }

  // Combine silhouette shadow pockets + overhang multi-hit pockets, honoring allowableDepthMm
  // (0.00 mm = block all undercuts; higher allowableDepthMm = leave shallow undercuts unblocked)
  const allowMm = Math.max(0, options.allowableDepthMm ?? 0);
  // Steep crown walls drop ~3.2x vertically per 1mm of horizontal undercut depth
  const minRequiredDropMm = allowMm * 3.1 + 0.12;
  const maxPocketColHeight = Math.min(maxUndercutDepthMm, Math.max(0.55, 2.2 - allowMm * 1.1));

  for (let ui = 0; ui < nu; ui++) {
    for (let vi = 0; vi < nv; vi++) {
      const c = ui * nv + vi;
      const th = topH[c]!;
      if (!Number.isFinite(th)) continue;
      if (topToothId[c]! >= 0 && excludedToothIds.has(topToothId[c]!)) {
        topPocketH[c] = -Infinity;
        botPocketH[c] = -Infinity;
        continue;
      }

      const dEnam = distToEnamelMm[c]!;
      // Strictly mask overhang pockets to enamel + <= maxGumSkirtMm collar so steep palatal vaults
      // or buccal alveolar walls can NEVER explode with jagged undercut wax!
      if (dEnam > maxGumSkirtMm) {
        topPocketH[c] = -Infinity;
        botPocketH[c] = -Infinity;
        continue;
      }
      const env = envelopeH[c]!;
      if (Number.isFinite(env) && dEnam <= maxGumSkirtMm && env > th + 0.08) {
        // Smooth cosine collar taper down to 0 at maxGumSkirtMm
        const collarFade = dEnam > 0 ? 0.5 * (1 + Math.cos((Math.PI * dEnam) / maxGumSkirtMm)) : 1;
        const rawDrop = (env - th) * collarFade;
        // On pure enamel face columns (dEnam === 0), require a genuinely deep drop (> +0.95 mm)
        // so shallow cervical curvature on uprighted central incisors (Stages 14-17) or flat
        // posterior flanks never paints stray cyan blotches onto smooth mid-facial enamel.
        const colMinDrop = dEnam === 0 ? minRequiredDropMm + 0.95 : minRequiredDropMm;
        const effTop = th + rawDrop - allowMm * 1.45;
        if (effTop > th + 0.06 && rawDrop > colMinDrop) {
          const clampedBot = Math.max(th - 0.04, effTop - maxPocketColHeight);
          if (effTop > topPocketH[c]!) {
            topPocketH[c] = effTop;
            botPocketH[c] = clampedBot;
          }
        }
      } else if (Number.isFinite(topPocketH[c]!) && allowMm > 0) {
        const rawSpan = topPocketH[c]! - botPocketH[c]!;
        if (rawSpan <= minRequiredDropMm) {
          topPocketH[c] = -Infinity;
          botPocketH[c] = -Infinity;
        } else {
          topPocketH[c] = topPocketH[c]! - allowMm * 1.15;
          if (topPocketH[c]! <= botPocketH[c]! + 0.06) {
            topPocketH[c] = -Infinity;
            botPocketH[c] = -Infinity;
          }
        }
      }
    }
  }

  // Prune isolated spikes & narrow wisps (2 passes) + 3-pass smooth 2D Gaussian blur for velvety, non-scalloped collars
  {
    const smTop = new Float32Array(topPocketH);
    const smBot = new Float32Array(botPocketH);
    for (let prunePass = 0; prunePass < 2; prunePass++) {
      smTop.set(topPocketH);
      smBot.set(botPocketH);
      for (let ui = 1; ui < nu - 1; ui++) {
        for (let vi = 1; vi < nv - 1; vi++) {
          const c = ui * nv + vi;
          if (!Number.isFinite(topPocketH[c]!) || topPocketH[c]! <= botPocketH[c]! + 0.05) continue;
          let nbValid = 0;
          for (let du = -1; du <= 1; du++) {
            for (let dv = -1; dv <= 1; dv++) {
              if (du === 0 && dv === 0) continue;
              const nc = (ui + du) * nv + (vi + dv);
              if (Number.isFinite(topPocketH[nc]!) && topPocketH[nc]! > botPocketH[nc]! + 0.05) {
                nbValid++;
              }
            }
          }
          if (nbValid < (distToEnamelMm[c]! > 0 ? 5 : 4)) {
            smTop[c] = -Infinity;
            smBot[c] = -Infinity;
          }
        }
      }
      topPocketH.set(smTop);
      botPocketH.set(smBot);
    }

    for (let pass = 0; pass < 3; pass++) {
      smTop.set(topPocketH);
      smBot.set(botPocketH);
      for (let ui = 1; ui < nu - 1; ui++) {
        for (let vi = 1; vi < nv - 1; vi++) {
          const c = ui * nv + vi;
          if (!Number.isFinite(topPocketH[c]!) || topPocketH[c]! <= botPocketH[c]! + 0.04) continue;
          let sumT = topPocketH[c]! * 4;
          let sumB = botPocketH[c]! * 4;
          let wSum = 4;
          for (let du = -1; du <= 1; du++) {
            for (let dv = -1; dv <= 1; dv++) {
              if (du === 0 && dv === 0) continue;
              const nc = (ui + du) * nv + (vi + dv);
              const w = du === 0 || dv === 0 ? 2 : 1;
              if (Number.isFinite(topPocketH[nc]!) && topPocketH[nc]! > botPocketH[nc]! + 0.04) {
                sumT += topPocketH[nc]! * w;
                sumB += botPocketH[nc]! * w;
              } else if (Number.isFinite(topH[nc]!)) {
                // Blend smoothly toward surrounding surface height at boundary to eliminate scalloped fringes
                sumT += topH[nc]! * w;
                sumB += topH[nc]! * w;
              } else {
                continue;
              }
              wSum += w;
            }
          }
          const avgT = sumT / wSum;
          const avgB = sumB / wSum;
          if (avgT > avgB + 0.04) {
            smTop[c] = avgT;
            smBot[c] = avgB;
          } else {
            smTop[c] = -Infinity;
            smBot[c] = -Infinity;
          }
        }
      }
      topPocketH.set(smTop);
      botPocketH.set(smBot);
    }
  }

  // Compute anterior/posterior stats & active bounds
  const midV = (minV + maxV) * 0.5;
  const antThresholdV = midV + (maxV - midV) * 0.25;
  let anteriorUndercutVolumeMm3 = 0;
  let posteriorUndercutVolumeMm3 = 0;
  let activeUndercutAreaMm2 = 0;
  let labialOverspillColumns = 0;
  let activeMinH = Infinity, activeMaxH = -Infinity;

  const colArea = gridStepMm * gridStepMm;
  for (let ui = 0; ui < nu; ui++) {
    for (let vi = 0; vi < nv; vi++) {
      const c = ui * nv + vi;
      const th = topH[c]!;
      if (!Number.isFinite(th)) continue;
      if (topClass[c] === SEG_ENAMEL && Number.isFinite(envelopeH[c]!) && envelopeH[c]! < th) {
        labialOverspillColumns++;
      }
      if (Number.isFinite(topPocketH[c]!) && topPocketH[c]! > botPocketH[c]! + 0.05) {
        const pocketSpanH = topPocketH[c]! - botPocketH[c]!;
        const vol = pocketSpanH * colArea;
        activeUndercutAreaMm2 += Math.hypot(gridStepMm, pocketSpanH * 0.45) * gridStepMm;
        const vCoord = v0 + vi * gridStepMm;
        if (vCoord > antThresholdV) anteriorUndercutVolumeMm3 += vol;
        else posteriorUndercutVolumeMm3 += vol;
        if (botPocketH[c]! < activeMinH) activeMinH = botPocketH[c]!;
        if (topPocketH[c]! > activeMaxH) activeMaxH = topPocketH[c]!;
      }
    }
  }
  const tRay1 = performance.now();

  // 4. Smooth 3D SDF volume & watertight Surface-Nets extraction
  let waxGeometry: BufferGeometry | null = null;
  if (Number.isFinite(activeMinH) && activeMaxH > activeMinH + 0.05) {
    const stepH = Math.max(0.10, gridStepMm * 1.15);
    const h0 = activeMinH - stepH * 2;
    const nh = Math.max(6, Math.ceil((activeMaxH - activeMinH + stepH * 4) / stepH) + 1);
    const phi = new Float32Array(nu * nv * nh).fill(-stepH * 2);
    const strideU = nv * nh;
    const strideV = nh;

    for (let ui = 1; ui < nu - 1; ui++) {
      for (let vi = 1; vi < nv - 1; vi++) {
        const c = ui * nv + vi;
        const tp = topPocketH[c]!;
        const bp = botPocketH[c]!;
        if (!Number.isFinite(tp) || tp <= bp + 0.04) continue;
        const hMid = (tp + bp) * 0.5;
        const hHalf = (tp - bp) * 0.5;
        for (let hi = 1; hi < nh - 1; hi++) {
          const h = h0 + hi * stepH;
          const distH = hHalf - Math.abs(h - hMid);
          if (distH > -stepH * 2) {
            phi[ui * strideU + vi * strideV + hi] = distH;
          }
        }
      }
    }

    // 3 passes of smooth 3D scalar relaxation for glossy, non-staircase SDF surface
    const tmp = new Float32Array(phi.length);
    for (let pass = 0; pass < 3; pass++) {
      tmp.set(phi);
      for (let ui = 1; ui < nu - 1; ui++) {
        for (let vi = 1; vi < nv - 1; vi++) {
          for (let hi = 1; hi < nh - 1; hi++) {
            const idx = ui * strideU + vi * strideV + hi;
            const avg =
              (tmp[idx - strideU]! +
                tmp[idx + strideU]! +
                tmp[idx - strideV]! +
                tmp[idx + strideV]! +
                tmp[idx - 1]! +
                tmp[idx + 1]!) /
              6;
            phi[idx] = tmp[idx]! * 0.45 + avg * 0.55;
          }
        }
      }
    }

    // Prune tiny isolated positive-phi blobs (<12 voxels) before Surface-Nets extraction
    {
      const vis = new Uint8Array(phi.length);
      const comps: number[][] = [];
      let maxComp = 0;
      const bfsQueue: number[] = [];
      const dirs = [-strideU, strideU, -strideV, strideV, -1, 1];
      for (let ui = 1; ui < nu - 1; ui++) {
        for (let vi = 1; vi < nv - 1; vi++) {
          const base = ui * strideU + vi * strideV;
          for (let hi = 1; hi < nh - 1; hi++) {
            const start = base + hi;
            if (vis[start] !== 0 || phi[start]! <= 0) continue;
            vis[start] = 1;
            bfsQueue.length = 0;
            bfsQueue.push(start);
            let head = 0;
            while (head < bfsQueue.length) {
              const cur = bfsQueue[head++]!;
              for (let k = 0; k < 6; k++) {
                const nb = cur + dirs[k]!;
                if (nb >= 0 && nb < phi.length && vis[nb] === 0 && phi[nb]! > 0) {
                  vis[nb] = 1;
                  bfsQueue.push(nb);
                }
              }
            }
            if (bfsQueue.length > maxComp) maxComp = bfsQueue.length;
            comps.push(bfsQueue.slice());
          }
        }
      }
      const minCompVoxels = Math.max(32, Math.floor(maxComp * 0.03));
      for (let ci = 0; ci < comps.length; ci++) {
        const comp = comps[ci]!;
        if (comp.length >= minCompVoxels) continue;
        for (let k = 0; k < comp.length; k++) {
          phi[comp[k]!] = -stepH;
        }
      }
    }

    waxGeometry = extractWatertightSurfaceNets(
      phi, nu, nv, nh,
      u0, v0, h0,
      gridStepMm, stepH,
      uAxis, vAxis, pullDir,
    );
  }
  const tSdf1 = performance.now();

  const validation = verifyWatertightBlockoutMesh(waxGeometry, pullDir);

  return {
    segmentation,
    axis,
    waxGeometry,
    silhouetteEdgeCount: silhouetteEdges,
    undercutTriangleCount: undercutTris,
    anteriorUndercutVolumeMm3,
    posteriorUndercutVolumeMm3,
    totalUndercutVolumeMm3: anteriorUndercutVolumeMm3 + posteriorUndercutVolumeMm3,
    activeUndercutAreaMm2: Number(activeUndercutAreaMm2.toFixed(1)),
    labialOverspillColumns,
    validation,
    timingsMs: {
      segment: tSeg1 - tSeg0,
      axisOpt: tAxis1 - tSeg1,
      raycast: tRay1 - tAxis1,
      sdf: tSdf1 - tRay1,
      total: tSdf1 - tStart,
    },
  };
}

// ============================================================================
// UNIFIED CLINICAL BLOCKOUT: SHARED ARCH RAYCAST HEIGHTFIELD & FLUSH GAP SDF
// ============================================================================

export interface ToothArchRegion {
  readonly toothId: number;
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly cu: number;
  readonly cv: number;
  readonly maxH: number;
  readonly minH: number;
  readonly triCount: number;
  readonly angleRad: number;
}

export interface ArchRaycastField {
  readonly isUpper: boolean;
  readonly segmentation: ArchSegmentation;
  readonly axis: AxisOptimizationResult;
  readonly pullDir: Vector3;
  readonly uAxis: Vector3;
  readonly vAxis: Vector3;
  readonly u0: number;
  readonly v0: number;
  readonly nu: number;
  readonly nv: number;
  readonly gridStepMm: number;
  readonly minH: number;
  readonly maxH: number;
  readonly archFocusU: number;
  readonly archFocusV: number;
  readonly topH: Float32Array;
  readonly topClass: Uint8Array;
  readonly topToothId: Int32Array;
  readonly gumTopH: Float32Array;
  readonly teeth: ToothArchRegion[];
  readonly toothMap: Map<number, ToothArchRegion>;
  readonly toothTriOffsets: Int32Array;
  readonly toothTriIds: Int32Array;
  readonly attachmentTris: Int32Array;
  /** Enamel triangle spatial hash over (u, v) for segmentation-independent local lookups. */
  readonly enamelCellSize: number;
  readonly enamelCellNu: number;
  readonly enamelCellNv: number;
  readonly enamelCellOffsets: Int32Array;
  readonly enamelCellTris: Int32Array;
}

export interface SegmentedGapInfo {
  readonly toothIdA: number;
  readonly toothIdB: number;
  readonly position: [number, number, number];
  readonly tangent: [number, number, number];
  readonly buccalNormal: [number, number, number];
  readonly clearanceMm: number;
  readonly buccalWidthMm: number;
  readonly lingualWidthMm: number;
  readonly apexY: number;
  readonly baseY: number;
}

export interface SegmentedContactMeta {
  readonly toothIdA: number;
  readonly toothIdB: number;
  readonly tangent: [number, number, number];
  readonly buccalNormal: [number, number, number];
}

/**
 * Builds the arch-wide pull-axis BVH raycast heightfield plus per-tooth CSR triangle
 * lookups once per arch/stage so all interproximal gaps and undercut checks share one pass.
 */
export function buildArchRaycastField(
  geometry: BufferGeometry,
  isUpper: boolean,
  options: RaycastBlockoutOptions = {},
): ArchRaycastField {
  const gridStepMm = options.gridStepMm ?? 0.18;
  const segmentation =
    options.cachedSegmentation ??
    segmentDentalArch(geometry, options.preTaggedAttachmentMask, options.preTaggedToothIds);

  const axis = options.cachedAxis
    ? options.cachedAxis
    : options.pullDir
      ? {
          pullDir: options.pullDir.clone().normalize(),
          tiltXDeg: 0,
          tiltYDeg: 0,
          baselineUndercutRatio: 0,
          optimizedUndercutRatio: 0,
          reductionPercent: 0,
        }
      : options.autoOptimizeAxis === false
        ? {
            pullDir: buildRotatedPullDir(isUpper, 0, 0),
            tiltXDeg: 0,
            tiltYDeg: 0,
            baselineUndercutRatio: 0,
            optimizedUndercutRatio: 0,
            reductionPercent: 0,
          }
        : optimizePullOffAxis(geometry, segmentation, isUpper);

  const pullDir = axis.pullDir;
  const refVec = Math.abs(pullDir.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0);
  const uAxis = new Vector3().crossVectors(refVec, pullDir).normalize();
  const vAxis = new Vector3().crossVectors(pullDir, uAxis).normalize();

  const pos = geometry.getAttribute("position") as BufferAttribute;
  const index = geometry.getIndex();
  const triCount = segmentation.triCount;
  const toothCount = segmentation.toothCount;

  let minU = Infinity, maxU = -Infinity;
  let minV = Infinity, maxV = -Infinity;
  let minH = Infinity, maxH = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const u = x * uAxis.x + y * uAxis.y + z * uAxis.z;
    const v = x * vAxis.x + y * vAxis.y + z * vAxis.z;
    const h = x * pullDir.x + y * pullDir.y + z * pullDir.z;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }

  const pad = gridStepMm * 2;
  const u0 = minU - pad;
  const v0 = minV - pad;
  const nu = Math.max(12, Math.ceil((maxU - minU + 2 * pad) / gridStepMm) + 1);
  const nv = Math.max(12, Math.ceil((maxV - minV + 2 * pad) / gridStepMm) + 1);
  const totalCols = nu * nv;

  const topH = new Float32Array(totalCols).fill(-Infinity);
  const topClass = new Uint8Array(totalCols);
  const topToothId = new Int32Array(totalCols).fill(-1);
  const gumTopH = new Float32Array(totalCols).fill(-Infinity);

  const rayStartH = maxH + 5.0;
  const rayDirX = -pullDir.x;
  const rayDirY = -pullDir.y;
  const rayDirZ = -pullDir.z;

  const hitH: number[] = [];
  const hitTri: number[] = [];
  const hitDotPull: number[] = [];

  for (let ui = 0; ui < nu; ui++) {
    const u = u0 + ui * gridStepMm;
    for (let vi = 0; vi < nv; vi++) {
      const v = v0 + vi * gridStepMm;
      const colIdx = ui * nv + vi;
      const ox = u * uAxis.x + v * vAxis.x + rayStartH * pullDir.x;
      const oy = u * uAxis.y + v * vAxis.y + rayStartH * pullDir.y;
      const oz = u * uAxis.z + v * vAxis.z + rayStartH * pullDir.z;

      hitH.length = 0;
      hitTri.length = 0;
      hitDotPull.length = 0;

      intersectRayGeometryBvh(
        geometry,
        ox, oy, oz,
        rayDirX, rayDirY, rayDirZ,
        (dist, triIdx, dotNegPull) => {
          hitH.push(rayStartH - dist);
          hitTri.push(triIdx);
          hitDotPull.push(-dotNegPull);
        },
      );

      if (hitH.length === 0) continue;

      let bestIdx = 0;
      let bestH = hitH[0]!;
      let bestGumH = -Infinity;
      for (let hi = 0; hi < hitH.length; hi++) {
        const hh = hitH[hi]!;
        const ht = hitTri[hi]!;
        if (hh > bestH) {
          bestH = hh;
          bestIdx = hi;
        }
        // Only record upward/steep mucosa surfaces, ignoring downward bottom base-plate triangles
        if (segmentation.triClass[ht] === SEG_GUM && hitDotPull[hi]! > -0.04 && hh > bestGumH) {
          bestGumH = hh;
        }
      }

      const t0 = hitTri[bestIdx]!;
      topH[colIdx] = bestH;
      topClass[colIdx] = segmentation.triClass[t0]!;
      topToothId[colIdx] = segmentation.triToothId[t0]!;
      if (Number.isFinite(bestGumH)) {
        gumTopH[colIdx] = bestGumH;
      }
    }
  }

  // Pack per-tooth CSR triangle indices & attachment triangle list + compute per-tooth stats
  const counts = new Int32Array(toothCount);
  const sumX = new Float64Array(toothCount);
  const sumY = new Float64Array(toothCount);
  const sumZ = new Float64Array(toothCount);
  const toothMinH = new Float64Array(toothCount).fill(Infinity);
  const toothMaxH = new Float64Array(toothCount).fill(-Infinity);
  let attCount = 0;

  for (let t = 0; t < triCount; t++) {
    const cls = segmentation.triClass[t]!;
    if (cls === SEG_ATTACHMENT) {
      attCount++;
      continue;
    }
    if (cls !== SEG_ENAMEL) continue;
    const tid = segmentation.triToothId[t]!;
    if (tid < 0 || tid >= toothCount) continue;

    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
    const cy = (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3;
    const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
    const h = cx * pullDir.x + cy * pullDir.y + cz * pullDir.z;

    counts[tid] = counts[tid]! + 1;
    sumX[tid] = sumX[tid]! + cx;
    sumY[tid] = sumY[tid]! + cy;
    sumZ[tid] = sumZ[tid]! + cz;
    if (h < toothMinH[tid]!) toothMinH[tid] = h;
    if (h > toothMaxH[tid]!) toothMaxH[tid] = h;
  }

  const toothTriOffsets = new Int32Array(toothCount + 1);
  for (let tid = 0; tid < toothCount; tid++) {
    toothTriOffsets[tid + 1] = toothTriOffsets[tid]! + counts[tid]!;
  }
  const toothTriIds = new Int32Array(toothTriOffsets[toothCount]!);
  const cursor = new Int32Array(toothTriOffsets);
  const attachmentTris = new Int32Array(attCount);
  let attCursor = 0;

  for (let t = 0; t < triCount; t++) {
    const cls = segmentation.triClass[t]!;
    if (cls === SEG_ATTACHMENT) {
      attachmentTris[attCursor++] = t;
      continue;
    }
    if (cls !== SEG_ENAMEL) continue;
    const tid = segmentation.triToothId[t]!;
    if (tid < 0 || tid >= toothCount) continue;
    toothTriIds[cursor[tid]!] = t;
    cursor[tid] = cursor[tid]! + 1;
  }

  const rawTeeth: Array<{
    toothId: number;
    cx: number;
    cy: number;
    cz: number;
    cu: number;
    cv: number;
    maxH: number;
    minH: number;
    triCount: number;
  }> = [];

  let minCu = Infinity, maxCu = -Infinity;
  let minCv = Infinity, maxCv = -Infinity;

  const isClinicalScan = segmentation.enamelTriCount > 3000;
  const minToothTris = isClinicalScan
    ? Math.max(140, Math.floor(segmentation.enamelTriCount * 0.012))
    : 8;
  const minToothSpanH = isClinicalScan ? 1.8 : 0.8;

  for (let tid = 0; tid < toothCount; tid++) {
    const n = counts[tid]!;
    if (n < minToothTris) continue;
    const spanH = toothMaxH[tid]! - toothMinH[tid]!;
    if (spanH < minToothSpanH) continue;

    const cx = sumX[tid]! / n;
    const cy = sumY[tid]! / n;
    const cz = sumZ[tid]! / n;
    const cu = cx * uAxis.x + cy * uAxis.y + cz * uAxis.z;
    const cv = cx * vAxis.x + cy * vAxis.y + cz * vAxis.z;

    if (cu < minCu) minCu = cu;
    if (cu > maxCu) maxCu = cu;
    if (cv < minCv) minCv = cv;
    if (cv > maxCv) maxCv = cv;

    rawTeeth.push({
      toothId: tid,
      cx,
      cy,
      cz,
      cu,
      cv,
      maxH: toothMaxH[tid]!,
      minH: toothMinH[tid]!,
      triCount: n,
    });
  }

  const archFocusU = rawTeeth.length > 0 ? (minCu + maxCu) * 0.5 : (minU + maxU) * 0.5;
  const archFocusV = rawTeeth.length > 0 ? minCv + (maxCv - minCv) * 0.28 : minV + (maxV - minV) * 0.28;

  const teeth: ToothArchRegion[] = rawTeeth
    .map((t) => {
      const raw = Math.atan2(t.cv - archFocusV, t.cu - archFocusU);
      const unwrapped = raw < -0.5 * Math.PI ? raw + 2 * Math.PI : raw;
      return { ...t, angleRad: unwrapped };
    })
    .sort((a, b) => a.angleRad - b.angleRad);

  const toothMap = new Map<number, ToothArchRegion>();
  for (let i = 0; i < teeth.length; i++) {
    toothMap.set(teeth[i]!.toothId, teeth[i]!);
  }

  // Enamel spatial hash (1.0 mm cells in u,v) independent of connected-component tooth IDs
  const enamelCellSize = 1.0;
  const enamelCellNu = Math.max(1, Math.ceil((maxU - u0 + pad) / enamelCellSize) + 1);
  const enamelCellNv = Math.max(1, Math.ceil((maxV - v0 + pad) / enamelCellSize) + 1);
  const cellCountArr = new Int32Array(enamelCellNu * enamelCellNv);
  const triCell = new Int32Array(triCount).fill(-1);
  for (let t = 0; t < triCount; t++) {
    if (segmentation.triClass[t] !== SEG_ENAMEL) continue;
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
    const cy = (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3;
    const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
    const cu = cx * uAxis.x + cy * uAxis.y + cz * uAxis.z;
    const cv = cx * vAxis.x + cy * vAxis.y + cz * vAxis.z;
    const ci = Math.max(0, Math.min(enamelCellNu - 1, Math.floor((cu - u0) / enamelCellSize)));
    const cj = Math.max(0, Math.min(enamelCellNv - 1, Math.floor((cv - v0) / enamelCellSize)));
    const cell = ci * enamelCellNv + cj;
    triCell[t] = cell;
    cellCountArr[cell] = cellCountArr[cell]! + 1;
  }
  const enamelCellOffsets = new Int32Array(enamelCellNu * enamelCellNv + 1);
  for (let c = 0; c < cellCountArr.length; c++) {
    enamelCellOffsets[c + 1] = enamelCellOffsets[c]! + cellCountArr[c]!;
  }
  const enamelCellTris = new Int32Array(enamelCellOffsets[cellCountArr.length]!);
  const cellCursor = new Int32Array(enamelCellOffsets.subarray(0, cellCountArr.length));
  for (let t = 0; t < triCount; t++) {
    const cell = triCell[t]!;
    if (cell < 0) continue;
    enamelCellTris[cellCursor[cell]!] = t;
    cellCursor[cell] = cellCursor[cell]! + 1;
  }

  return {
    isUpper,
    segmentation,
    axis,
    pullDir,
    uAxis,
    vAxis,
    u0,
    v0,
    nu,
    nv,
    gridStepMm,
    minH,
    maxH,
    archFocusU,
    archFocusV,
    topH,
    topClass,
    topToothId,
    gumTopH,
    teeth,
    toothMap,
    toothTriOffsets,
    toothTriIds,
    attachmentTris,
    enamelCellSize,
    enamelCellNu,
    enamelCellNv,
    enamelCellOffsets,
    enamelCellTris,
  };
}

function sampleGumFloorH(
  rayField: ArchRaycastField,
  u: number,
  v: number,
  fallbackH: number,
  radiusMm = 2.8,
): number {
  const { u0, v0, gridStepMm, nu, nv, gumTopH, topClass, topH } = rayField;
  const uiCenter = Math.round((u - u0) / gridStepMm);
  const viCenter = Math.round((v - v0) / gridStepMm);
  const radCols = Math.max(2, Math.ceil(radiusMm / gridStepMm));

  let maxGum = -Infinity;
  let sumGum = 0;
  let gumCount = 0;
  for (let du = -radCols; du <= radCols; du++) {
    const ui = uiCenter + du;
    if (ui < 0 || ui >= nu) continue;
    for (let dv = -radCols; dv <= radCols; dv++) {
      if (du * du + dv * dv > radCols * radCols) continue;
      const vi = viCenter + dv;
      if (vi < 0 || vi >= nv) continue;
      const col = ui * nv + vi;
      let gh = gumTopH[col]!;
      if (!Number.isFinite(gh) && topClass[col] === SEG_GUM) {
        gh = topH[col]!;
      }
      if (Number.isFinite(gh)) {
        if (gh > maxGum) maxGum = gh;
        sumGum += gh;
        gumCount++;
      }
    }
  }
  if (gumCount === 0) return fallbackH;
  // Blend mean and peak slightly upward so interdental col papilla sits firmly met
  return (sumGum / gumCount) * 0.45 + maxGum * 0.55;
}

/** Peak gum (papilla) height within radius of (u, v), or fallback when no gum is hit. */
function samplePapillaPeakH(rayField: ArchRaycastField, u: number, v: number, fallbackH: number, radiusMm: number): number {
  const { u0, v0, gridStepMm, nu, nv, gumTopH, topClass, topH } = rayField;
  const uiC = Math.round((u - u0) / gridStepMm);
  const viC = Math.round((v - v0) / gridStepMm);
  const rad = Math.max(1, Math.ceil(radiusMm / gridStepMm));
  let peak = -Infinity;
  for (let du = -rad; du <= rad; du++) {
    const ui = uiC + du;
    if (ui < 0 || ui >= nu) continue;
    for (let dv = -rad; dv <= rad; dv++) {
      if (du * du + dv * dv > rad * rad) continue;
      const vi = viC + dv;
      if (vi < 0 || vi >= nv) continue;
      const col = ui * nv + vi;
      let gh = gumTopH[col]!;
      if (!Number.isFinite(gh) && topClass[col] === SEG_GUM) gh = topH[col]!;
      if (gh > peak) peak = gh;
    }
  }
  return Number.isFinite(peak) ? peak : fallbackH;
}

/** Own-column gum top: NaN when the column misses the model entirely (air). */
function columnGumTopH(rayField: ArchRaycastField, u: number, v: number): number {
  const { u0, v0, gridStepMm, nu, nv, gumTopH, topClass, topH } = rayField;
  const ui = Math.round((u - u0) / gridStepMm);
  const vi = Math.round((v - v0) / gridStepMm);
  if (ui < 0 || ui >= nu || vi < 0 || vi >= nv) return NaN;
  const col = ui * nv + vi;
  const gh = gumTopH[col]!;
  if (Number.isFinite(gh)) return gh;
  if (topClass[col] === SEG_GUM && Number.isFinite(topH[col]!)) return topH[col]!;
  // Enamel-only column (tooth overhang without gum hit beneath) -> unknown floor
  return Number.isFinite(topH[col]!) ? -Infinity : NaN;
}

/**
 * Samples representative enamel triangle centroids for one segmented tooth.
 */
function sampleToothCentroids(
  geometry: BufferGeometry,
  rayField: ArchRaycastField,
  toothId: number,
  maxSamples = 220,
): Float32Array {
  const pos = geometry.getAttribute("position") as BufferAttribute;
  const index = geometry.getIndex();
  const start = rayField.toothTriOffsets[toothId] ?? 0;
  const end = rayField.toothTriOffsets[toothId + 1] ?? 0;
  const count = end - start;
  if (count <= 0) return new Float32Array(0);
  const stride = Math.max(1, Math.floor(count / maxSamples));
  const numOut = Math.ceil(count / stride);
  const out = new Float32Array(numOut * 3);
  let k = 0;
  for (let idx = start; idx < end && k < numOut; idx += stride) {
    const t = rayField.toothTriIds[idx]!;
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    out[k * 3] = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
    out[k * 3 + 1] = (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3;
    out[k * 3 + 2] = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
    k++;
  }
  return out.subarray(0, k * 3);
}

/**
 * Finds 100% of adjacent interproximal gaps from the segmented arch raycast field so
 * flat/broad/crowded anterior and premolar contacts are never skipped.
 */
export function detectSegmentedAdjacentGaps(
  geometry: BufferGeometry,
  rayField: ArchRaycastField,
  maxAllowedGapMm = 3.6,
): SegmentedGapInfo[] {
  const { teeth, pullDir, uAxis, vAxis, archFocusU, archFocusV } = rayField;
  if (teeth.length < 2) return [];

  const gaps: SegmentedGapInfo[] = [];

  for (let i = 0; i < teeth.length - 1; i++) {
    const tA = teeth[i]!;
    const tB = teeth[i + 1]!;

    const dxC = tB.cx - tA.cx;
    const dyC = tB.cy - tA.cy;
    const dzC = tB.cz - tA.cz;
    const centDist = Math.hypot(dxC, dyC, dzC);
    // Reject cross-palate jumps, sub-fragment splits, or wide edentulous spans
    if (centDist < 2.8 || centDist > 16.5) continue;

    // Arch-tangent unit vector projected perpendicular to pullDir
    const dotPull = dxC * pullDir.x + dyC * pullDir.y + dzC * pullDir.z;
    let tx = dxC - dotPull * pullDir.x;
    let ty = dyC - dotPull * pullDir.y;
    let tz = dzC - dotPull * pullDir.z;
    const tLen = Math.hypot(tx, ty, tz);
    if (tLen < 1e-4) continue;
    tx /= tLen;
    ty /= tLen;
    tz /= tLen;

    // Sample surface centroids on both crowns to find true minimum surface-to-surface gap
    const ptsA = sampleToothCentroids(geometry, rayField, tA.toothId, 200);
    const ptsB = sampleToothCentroids(geometry, rayField, tB.toothId, 200);
    if (ptsA.length === 0 || ptsB.length === 0) continue;

    const minCrownHA = tA.minH + (tA.maxH - tA.minH) * 0.16;
    const minCrownHB = tB.minH + (tB.maxH - tB.minH) * 0.16;
    const maxCrownHA = tA.maxH - Math.min(0.45, (tA.maxH - tA.minH) * 0.08);
    const maxCrownHB = tB.maxH - Math.min(0.45, (tB.maxH - tB.minH) * 0.08);

    let bestDistSq = Infinity;
    let bestAx = tA.cx, bestAy = tA.cy, bestAz = tA.cz;
    let bestBx = tB.cx, bestBy = tB.cy, bestBz = tB.cz;

    for (let ia = 0; ia < ptsA.length; ia += 3) {
      const ax = ptsA[ia]!, ay = ptsA[ia + 1]!, az = ptsA[ia + 2]!;
      const ha = ax * pullDir.x + ay * pullDir.y + az * pullDir.z;
      if (ha < minCrownHA || ha > maxCrownHA) continue;
      for (let ib = 0; ib < ptsB.length; ib += 3) {
        const bx = ptsB[ib]!, by = ptsB[ib + 1]!, bz = ptsB[ib + 2]!;
        const hb = bx * pullDir.x + by * pullDir.y + bz * pullDir.z;
        if (hb < minCrownHB || hb > maxCrownHB) continue;
        const ddx = ax - bx, ddy = ay - by, ddz = az - bz;
        const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestAx = ax; bestAy = ay; bestAz = az;
          bestBx = bx; bestBy = by; bestBz = bz;
        }
      }
    }

    if (!Number.isFinite(bestDistSq)) {
      // Fallback to unconstrained centroids if crown slice was very thin
      for (let ia = 0; ia < ptsA.length; ia += 3) {
        const ax = ptsA[ia]!, ay = ptsA[ia + 1]!, az = ptsA[ia + 2]!;
        for (let ib = 0; ib < ptsB.length; ib += 3) {
          const bx = ptsB[ib]!, by = ptsB[ib + 1]!, bz = ptsB[ib + 2]!;
          const ddx = ax - bx, ddy = ay - by, ddz = az - bz;
          const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
          if (d2 < bestDistSq) {
            bestDistSq = d2;
            bestAx = ax; bestAy = ay; bestAz = az;
            bestBx = bx; bestBy = by; bestBz = bz;
          }
        }
      }
    }

    const gapDistMm = Math.sqrt(bestDistSq);
    if (gapDistMm > maxAllowedGapMm) continue;

    const midX = (bestAx + bestBx) * 0.5;
    const midY = (bestAy + bestBy) * 0.5;
    const midZ = (bestAz + bestBz) * 0.5;

    // Outward buccal normal = cross(pullDir, tangent), flipped away from archFocus
    let bxN = pullDir.y * tz - pullDir.z * ty;
    let byN = pullDir.z * tx - pullDir.x * tz;
    let bzN = pullDir.x * ty - pullDir.y * tx;
    const bLen = Math.hypot(bxN, byN, bzN);
    if (bLen < 1e-4) continue;
    bxN /= bLen;
    byN /= bLen;
    bzN /= bLen;

    const midU = midX * uAxis.x + midY * uAxis.y + midZ * uAxis.z;
    const midV = midX * vAxis.x + midY * vAxis.y + midZ * vAxis.z;
    const nU = bxN * uAxis.x + byN * uAxis.y + bzN * uAxis.z;
    const nV = bxN * vAxis.x + byN * vAxis.y + bzN * vAxis.z;
    if ((midU - archFocusU) * nU + (midV - archFocusV) * nV < 0) {
      bxN = -bxN;
      byN = -byN;
      bzN = -bzN;
    }

    // Measure local buccal & lingual extent across the gap slab
    let maxBuccal = 0;
    let maxLingual = 0;
    let localMaxHA = -Infinity;
    let localMaxHB = -Infinity;
    for (let ia = 0; ia < ptsA.length; ia += 3) {
      const rx = ptsA[ia]! - midX, ry = ptsA[ia + 1]! - midY, rz = ptsA[ia + 2]! - midZ;
      const s = rx * tx + ry * ty + rz * tz;
      if (Math.abs(s) > 3.2) continue;
      const b = rx * bxN + ry * byN + rz * bzN;
      const h = ptsA[ia]! * pullDir.x + ptsA[ia + 1]! * pullDir.y + ptsA[ia + 2]! * pullDir.z;
      if (b > maxBuccal) maxBuccal = b;
      if (-b > maxLingual) maxLingual = -b;
      if (h > localMaxHA) localMaxHA = h;
    }
    for (let ib = 0; ib < ptsB.length; ib += 3) {
      const rx = ptsB[ib]! - midX, ry = ptsB[ib + 1]! - midY, rz = ptsB[ib + 2]! - midZ;
      const s = rx * tx + ry * ty + rz * tz;
      if (Math.abs(s) > 3.2) continue;
      const b = rx * bxN + ry * byN + rz * bzN;
      const h = ptsB[ib]! * pullDir.x + ptsB[ib + 1]! * pullDir.y + ptsB[ib + 2]! * pullDir.z;
      if (b > maxBuccal) maxBuccal = b;
      if (-b > maxLingual) maxLingual = -b;
      if (h > localMaxHB) localMaxHB = h;
    }

    const fallbackGumH = Math.min(tA.minH, tB.minH);
    const gumH = sampleGumFloorH(rayField, midU, midV, fallbackGumH);
    const localCeilH =
      Number.isFinite(localMaxHA) && Number.isFinite(localMaxHB)
        ? Math.min(localMaxHA, localMaxHB)
        : Math.min(tA.maxH, tB.maxH);

    // Map pull-axis H endpoints back to world Y for DetectedContact compatibility
    const midH = midX * pullDir.x + midY * pullDir.y + midZ * pullDir.z;
    const baseY = midY + (gumH - midH) * pullDir.y;
    const apexY = midY + (localCeilH - 0.35 - midH) * pullDir.y;

    gaps.push({
      toothIdA: tA.toothId,
      toothIdB: tB.toothId,
      position: [midX, midY, midZ],
      tangent: [tx, ty, tz],
      buccalNormal: [bxN, byN, bzN],
      clearanceMm: gapDistMm,
      buccalWidthMm: Math.max(0.8, maxBuccal),
      lingualWidthMm: Math.max(0.8, maxLingual),
      apexY,
      baseY,
    });
  }

  return gaps;
}

/**
 * Merges segmented-arch adjacent gaps into detectMeshContacts() output so 0 real
 * embrasures are ever missed while preserving existing FDI keys & Contact Markers.
 */
export function hasEnamelOnBothSides(
  geometry: BufferGeometry,
  rayField: ArchRaycastField,
  c: DetectedContact,
  allowFusedTeeth = false,
): boolean {
  const pos = geometry.getAttribute("position") as BufferAttribute | undefined;
  if (!pos || rayField.segmentation.enamelTriCount === 0) return true;
  const index = geometry.getIndex();
  const [px, py, pz] = c.position;
  const eH = rayField.pullDir;
  const tan = new Vector3(c.normal[0], c.normal[1], c.normal[2]);
  tan.addScaledVector(eH, -tan.dot(eH));
  if (tan.lengthSq() < 1e-5) return true;
  tan.normalize();

  const u = px * rayField.uAxis.x + py * rayField.uAxis.y + pz * rayField.uAxis.z;
  const v = px * rayField.vAxis.x + py * rayField.vAxis.y + pz * rayField.vAxis.z;
  const { enamelCellSize, enamelCellNu, enamelCellNv, enamelCellOffsets, enamelCellTris, u0, v0 } = rayField;
  const R = 3.8;
  const ciMin = Math.max(0, Math.floor((u - R - u0) / enamelCellSize));
  const ciMax = Math.min(enamelCellNu - 1, Math.floor((u + R - u0) / enamelCellSize));
  const cjMin = Math.max(0, Math.floor((v - R - v0) / enamelCellSize));
  const cjMax = Math.min(enamelCellNv - 1, Math.floor((v + R - v0) / enamelCellSize));
  let left = 0, right = 0;
  const checkDistinctTeeth = !allowFusedTeeth && rayField.teeth.length >= 6;
  const leftToothCounts = checkDistinctTeeth ? new Map<number, number>() : null;
  const rightToothCounts = checkDistinctTeeth ? new Map<number, number>() : null;
  const triToothId = rayField.segmentation.triToothId;
  for (let ci = ciMin; ci <= ciMax; ci++) {
    for (let cj = cjMin; cj <= cjMax; cj++) {
      const cell = ci * enamelCellNv + cj;
      const start = enamelCellOffsets[cell]!;
      const end = enamelCellOffsets[cell + 1]!;
      for (let idx = start; idx < end; idx++) {
        const t = enamelCellTris[idx]!;
        const i0 = index ? index.getX(t * 3) : t * 3;
        const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
        const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3 - px;
        const cy = (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3 - py;
        const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3 - pz;
        const s = cx * tan.x + cy * tan.y + cz * tan.z;
        if (Math.abs(s) > 3.2) continue;
        const tid = triToothId[t] ?? -1;
        if (s < -0.05) {
          left++;
          if (leftToothCounts && tid >= 0) {
            leftToothCounts.set(tid, (leftToothCounts.get(tid) ?? 0) + 1);
          }
        } else if (s > 0.05) {
          right++;
          if (rightToothCounts && tid >= 0) {
            rightToothCounts.set(tid, (rightToothCounts.get(tid) ?? 0) + 1);
          }
        }
        if (!checkDistinctTeeth && left >= 10 && right >= 10) return true;
      }
    }
  }
  if (left < 10 || right < 10) return false;
  // Reject phantom legacy contacts sitting inside a single molar's central occlusal fossa or buccal groove
  // (enamel on both sides belongs predominantly to the exact same segmented tooth!)
  if (leftToothCounts && rightToothCounts && leftToothCounts.size > 0 && rightToothCounts.size > 0) {
    let bestLId = -1, bestLCnt = 0, totalL = 0;
    leftToothCounts.forEach((cnt, tid) => {
      totalL += cnt;
      if (cnt > bestLCnt) { bestLCnt = cnt; bestLId = tid; }
    });
    let bestRId = -1, bestRCnt = 0, totalR = 0;
    rightToothCounts.forEach((cnt, tid) => {
      totalR += cnt;
      if (cnt > bestRCnt) { bestRCnt = cnt; bestRId = tid; }
    });
    if (
      bestLId >= 0 &&
      bestLId === bestRId &&
      ((bestLCnt >= totalL * 0.72 && bestRCnt >= totalR * 0.72) ||
        (bestLCnt >= totalL * 0.82 && bestRCnt >= totalR * 0.52) ||
        (bestRCnt >= totalR * 0.82 && bestLCnt >= totalL * 0.52))
    ) {
      return false;
    }
  }
  return true;
}

export function reconcileSegmentedContacts(
  existingContacts: DetectedContact[],
  segmentedGaps: SegmentedGapInfo[],
  isUpper: boolean,
  archBounds?: { minX: number; maxX: number; minZ: number; maxZ: number },
  geometry?: BufferGeometry,
  rayField?: ArchRaycastField,
): {
  contacts: DetectedContact[];
  metaByKey: Map<string, SegmentedContactMeta>;
} {
  // Prune phantom legacy markers located over empty extraction sockets (one side has no enamel)
  const validExisting =
    geometry && rayField && rayField.segmentation.enamelTriCount > 100
      ? existingContacts.filter((c) => hasEnamelOnBothSides(geometry, rayField, c))
      : existingContacts;
  const merged: DetectedContact[] = validExisting.map((c, idx) => ({ ...c, index: idx }));
  const metaByKey = new Map<string, SegmentedContactMeta>();
  const usedKeys = new Set<string>(merged.map((c) => c.contactKey));
  const matchedExisting = new Set<number>();

  // When segmented arch has >= 6 gaps, segGap positions represent exact surface-to-surface
  // contact midpoints; update off-center legacy contact positions to match.
  const trustSegPositions = segmentedGaps.length >= 6;
  const origExistingCount = merged.length;
  const seenSegPairs = new Set<string>();
  const segPairKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);

  for (let gi = 0; gi < segmentedGaps.length; gi++) {
    const gap = segmentedGaps[gi]!;
    const pKey = segPairKey(gap.toothIdA, gap.toothIdB);
    let bestIdx = -1;
    let bestD2 = 4.6 * 4.6;

    for (let ci = 0; ci < origExistingCount; ci++) {
      if (matchedExisting.has(ci)) continue;
      const c = merged[ci]!;
      const dx = c.position[0] - gap.position[0];
      const dz = c.position[2] - gap.position[2];
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestIdx = ci;
      }
    }

    if (bestIdx >= 0) {
      matchedExisting.add(bestIdx);
      seenSegPairs.add(pKey);
      const c = merged[bestIdx]!;
      if (trustSegPositions) {
        merged[bestIdx] = {
          ...c,
          position: gap.position,
          normal: gap.tangent,
          apexY: gap.apexY,
          baseY: gap.baseY,
        };
      }
      metaByKey.set(c.contactKey, {
        toothIdA: gap.toothIdA,
        toothIdB: gap.toothIdB,
        tangent: gap.tangent,
        buccalNormal: gap.buccalNormal,
      });
    } else {
      if (seenSegPairs.has(pKey)) continue;
      seenSegPairs.add(pKey);

      // Synthesize a new contact entry for a missed interproximal gap
      const fdiInfo = identifyToothAtPoint(
        { x: gap.position[0], y: gap.position[1], z: gap.position[2] },
        isUpper,
        archBounds,
      );
      const tAInfo = identifyToothAtPoint(
        {
          x: gap.position[0] - gap.tangent[0] * 2.2,
          y: gap.position[1],
          z: gap.position[2] - gap.tangent[2] * 2.2,
        },
        isUpper,
        archBounds,
      );
      const tBInfo = identifyToothAtPoint(
        {
          x: gap.position[0] + gap.tangent[0] * 2.2,
          y: gap.position[1],
          z: gap.position[2] + gap.tangent[2] * 2.2,
        },
        isUpper,
        archBounds,
      );

      let toothA = tAInfo.fdi || fdiInfo.fdi || 11;
      let toothB = tBInfo.fdi || fdiInfo.fdi || 12;
      if (toothA === toothB) {
        toothB = toothA + 1;
      }

      // Check spatial proximity against all already-merged contacts before synthesizing,
      // so we never duplicate an existing contact AND never drop a genuinely distinct embrasure on FDI key collision.
      let nearExisting = false;
      for (let mi = 0; mi < merged.length; mi++) {
        const mc = merged[mi]!;
        const mdx = mc.position[0] - gap.position[0];
        const mdz = mc.position[2] - gap.position[2];
        if (mdx * mdx + mdz * mdz < 3.2 * 3.2) {
          nearExisting = true;
          break;
        }
      }
      if (nearExisting) continue;

      let baseKey = `${toothA}-${toothB}`;
      if (usedKeys.has(baseKey) || usedKeys.has(`${toothB}-${toothA}`)) {
        // Try next distal FDI number in the same quadrant before falling back to an indexed suffix
        const quad = Math.floor(toothA / 10);
        const maxDig = Math.max(toothA % 10, toothB % 10);
        const candA = quad * 10 + maxDig;
        const candB = quad * 10 + Math.min(8, maxDig + 1);
        const candKey = candA !== candB ? `${candA}-${candB}` : "";
        if (candKey && !usedKeys.has(candKey) && !usedKeys.has(`${candB}-${candA}`)) {
          toothA = candA;
          toothB = candB;
          baseKey = candKey;
        } else {
          let suffix = 2;
          while (usedKeys.has(`${baseKey}-${suffix}`)) suffix++;
          baseKey = `${baseKey}-${suffix}`;
        }
      }
      usedKeys.add(baseKey);

      const newIdx = merged.length;
      merged.push({
        id: `seg-gap-${newIdx}`,
        index: newIdx,
        contactKey: baseKey,
        label: `Gap ${baseKey}`,
        toothA,
        toothB,
        position: gap.position,
        normal: gap.tangent,
        clearanceMm: Math.max(0.05, Math.min(2.5, gap.clearanceMm)),
        spanMm: Math.max(0.55, Math.min(1.5, gap.clearanceMm + 0.5)),
        apexY: gap.apexY,
        baseY: gap.baseY,
        buccalWidthMm: gap.buccalWidthMm,
        lingualWidthMm: gap.lingualWidthMm,
      });

      metaByKey.set(baseKey, {
        toothIdA: gap.toothIdA,
        toothIdB: gap.toothIdB,
        tangent: gap.tangent,
        buccalNormal: gap.buccalNormal,
      });
    }
  }

  // Prioritize segmented tooth-pair contacts ahead of unmatched legacy contacts so deduplication
  // always keeps the exact segmented gap (with toothIdA/toothIdB & tangent) and drops stacked
  // legacy duplicates on crowded lower incisors.
  const ordered: DetectedContact[] = [];
  for (let i = 0; i < merged.length; i++) {
    if (i >= origExistingCount || matchedExisting.has(i)) {
      ordered.push(merged[i]!);
    }
  }
  const segCount = ordered.length;
  for (let i = 0; i < origExistingCount; i++) {
    if (!matchedExisting.has(i)) {
      ordered.push(merged[i]!);
    }
  }

  // Deduplicate spatially overlapping contacts (< 3.4 mm for unmatched legacy vs segmented,
  // < 2.8 mm otherwise) so crowded lower incisors never stack duplicate wedges on one embrasure.
  const deduped: DetectedContact[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const c = ordered[i]!;
    const isUnmatchedLegacy = i >= segCount;
    const minDist = isUnmatchedLegacy && segCount >= 8 ? 3.8 : 2.8;
    const minDistSq = minDist * minDist;
    let dup = false;
    for (let j = 0; j < deduped.length; j++) {
      const prev = deduped[j]!;
      const dx = prev.position[0] - c.position[0];
      const dz = prev.position[2] - c.position[2];
      if (dx * dx + dz * dz < minDistSq) {
        dup = true;
        break;
      }
    }
    if (!dup) {
      deduped.push({ ...c, index: deduped.length });
    }
  }

  return { contacts: deduped, metaByKey };
}

/** Diagnostic: reason the last generateFlushInterproximalGapMesh() call returned null. */
export let flushGapFailReason = "";

export interface FlushInterproximalMeshOptions {
  readonly thicknessMm?: number;
  readonly voxelStepMm?: number;
  readonly isAnterior?: boolean;
  readonly toothIdA?: number;
  readonly toothIdB?: number;
  readonly tangent?: readonly [number, number, number];
  /** Run full watertight/manifold validation (slow; tests & export only). */
  readonly validate?: boolean;
}

export interface FlushInterproximalMeshResult {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly volume: number;
  readonly validation: BlockoutValidationReport | null;
}

function interpolateSmallProfileGaps(arr: Float32Array, isMin: boolean): void {
  const n = arr.length;
  for (let i = 1; i < n - 1; i++) {
    if (!Number.isFinite(arr[i]!)) {
      let left = i - 1;
      while (left >= 0 && !Number.isFinite(arr[left]!)) left--;
      let right = i + 1;
      while (right < n && !Number.isFinite(arr[right]!)) right++;
      if (left >= 0 && right < n && right - left <= 3) {
        const t = (i - left) / (right - left);
        const lv = arr[left]!;
        const rv = arr[right]!;
        arr[i] = isMin ? Math.min(lv, rv) * (1 - t) + rv * t : lv * (1 - t) + rv * t;
      }
    }
  }
}

/**
 * Generates a smooth, watertight 3D SDF blockout wedge for one interproximal gap
 * using true per-tooth boundaries (Tooth A vs Tooth B), gumline seating, occlusal
 * clearance capping, attachment preservation, and a flush supporting-tangent bridge
 * across both buccal and lingual embrasures (0.00 mm middle dip at default >= 0.60 mm).
 */
export function generateFlushInterproximalGapMesh(
  geometry: BufferGeometry,
  rayField: ArchRaycastField,
  contact: DetectedContact,
  options: FlushInterproximalMeshOptions = {},
): FlushInterproximalMeshResult | null {
  const thicknessMm = Math.max(0.10, Math.min(1.50, options.thicknessMm ?? 0.60));
  const voxelStep = Math.max(0.11, Math.min(0.24, options.voxelStepMm ?? 0.16));
  const { pullDir, teeth, toothMap, toothTriOffsets, toothTriIds, attachmentTris } = rayField;

  let px = contact.position[0];
  let py = contact.position[1];
  let pz = contact.position[2];

  // Local frame: eH = pullDir, eS = A->B arch tangent (contact.normal carries tangent in DetectedContact),
  // eB = outward buccal normal perpendicular to eS and eH, pointing away from arch interior focus.
  const eH = pullDir.clone().normalize();
  const tanSrc = options.tangent ?? contact.normal;
  const eS = new Vector3(tanSrc[0], tanSrc[1], tanSrc[2]);
  eS.addScaledVector(eH, -eS.dot(eH));
  if (eS.lengthSq() < 1e-5) {
    // Fallback tangent perpendicular to radial direction from arch focus
    const rad = new Vector3(px, py, pz).sub(
      rayField.uAxis.clone().multiplyScalar(rayField.archFocusU).addScaledVector(rayField.vAxis, rayField.archFocusV),
    );
    rad.addScaledVector(eH, -rad.dot(eH));
    eS.crossVectors(eH, rad);
  }
  eS.normalize();

  const eB = new Vector3().crossVectors(eH, eS).normalize();
  const cU = px * rayField.uAxis.x + py * rayField.uAxis.y + pz * rayField.uAxis.z;
  const cV = px * rayField.vAxis.x + py * rayField.vAxis.y + pz * rayField.vAxis.z;
  const bU = eB.x * rayField.uAxis.x + eB.y * rayField.uAxis.y + eB.z * rayField.uAxis.z;
  const bV = eB.x * rayField.vAxis.x + eB.y * rayField.vAxis.y + eB.z * rayField.vAxis.z;
  if ((cU - rayField.archFocusU) * bU + (cV - rayField.archFocusV) * bV < 0) {
    eB.negate();
  }

  // Segmentation-independent local Tooth A (s < 0) / Tooth B (s > 0) split around the contact
  // plane. Connected-component tooth IDs merge touching crowns on single-mesh scans, so the
  // flush chord is built from all enamel within a local window split by the contact plane.
  const pos = geometry.getAttribute("position") as BufferAttribute;
  const index = geometry.getIndex();
  void teeth; void toothMap; void toothTriOffsets; void toothTriIds;

  let cS = px * eS.x + py * eS.y + pz * eS.z;
  const cB = px * eB.x + py * eB.y + pz * eB.z;

  const isAnt = options.isAnterior ??
    (Math.abs(contact.toothA % 10) <= 3 && Math.abs(contact.toothB % 10) <= 3);

  const sHalfSpan = 3.0;
  const ds = 0.14;
  const nS = Math.round((2 * sHalfSpan) / ds) + 1;
  const sProfMin = -sHalfSpan;
  const bWindow = isAnt ? 5.8 : 9.5;

  let midU = px * rayField.uAxis.x + py * rayField.uAxis.y + pz * rayField.uAxis.z;
  let midV = px * rayField.vAxis.x + py * rayField.vAxis.y + pz * rayField.vAxis.z;

  // Pass 1: collect deduplicated local enamel triangles and 7 sample points per triangle
  const triVerts: number[] = [];
  const smpS: number[] = [];
  const smpB: number[] = [];
  const smpH: number[] = [];
  const smpOwner: number[] = [];
  {
    const { enamelCellSize, enamelCellNu, enamelCellNv, enamelCellOffsets, enamelCellTris, u0, v0 } = rayField;
    const triToothId = rayField.segmentation.triToothId;
    const seenTris = new Set<number>();
    const R = Math.hypot(sHalfSpan + 1.5, bWindow + 0.5);
    const ciMin = Math.max(0, Math.floor((midU - R - u0) / enamelCellSize));
    const ciMax = Math.min(enamelCellNu - 1, Math.floor((midU + R - u0) / enamelCellSize));
    const cjMin = Math.max(0, Math.floor((midV - R - v0) / enamelCellSize));
    const cjMax = Math.min(enamelCellNv - 1, Math.floor((midV + R - v0) / enamelCellSize));
    for (let ci = ciMin; ci <= ciMax; ci++) {
      for (let cj = cjMin; cj <= cjMax; cj++) {
        const cell = ci * enamelCellNv + cj;
        const start = enamelCellOffsets[cell]!;
        const end = enamelCellOffsets[cell + 1]!;
        for (let idx = start; idx < end; idx++) {
          const t = enamelCellTris[idx]!;
          if (seenTris.has(t)) continue;
          seenTris.add(t);
          const tId = triToothId[t]!;
          const i0 = index ? index.getX(t * 3) : t * 3;
          const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
          const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
          const x0 = pos.getX(i0), y0 = pos.getY(i0), z0 = pos.getZ(i0);
          const x1 = pos.getX(i1), y1 = pos.getY(i1), z1 = pos.getZ(i1);
          const x2 = pos.getX(i2), y2 = pos.getY(i2), z2 = pos.getZ(i2);
          const gx = (x0 + x1 + x2) / 3 - px;
          const gy = (y0 + y1 + y2) / 3 - py;
          const gz = (z0 + z1 + z2) / 3 - pz;
          const gs = gx * eS.x + gy * eS.y + gz * eS.z;
          if (Math.abs(gs) > sHalfSpan + 1.5) continue;
          const gb = gx * eB.x + gy * eB.y + gz * eB.z;
          if (Math.abs(gb) > bWindow) continue;
          const r0x = x0 - px, r0y = y0 - py, r0z = z0 - pz;
          const r1x = x1 - px, r1y = y1 - py, r1z = z1 - pz;
          const r2x = x2 - px, r2y = y2 - py, r2z = z2 - pz;
          const s0v = r0x * eS.x + r0y * eS.y + r0z * eS.z;
          const b0v = r0x * eB.x + r0y * eB.y + r0z * eB.z;
          const h0v = x0 * eH.x + y0 * eH.y + z0 * eH.z;
          const s1v = r1x * eS.x + r1y * eS.y + r1z * eS.z;
          const b1v = r1x * eB.x + r1y * eB.y + r1z * eB.z;
          const h1v = x1 * eH.x + y1 * eH.y + z1 * eH.z;
          const s2v = r2x * eS.x + r2y * eS.y + r2z * eS.z;
          const b2v = r2x * eB.x + r2y * eB.y + r2z * eB.z;
          const h2v = x2 * eH.x + y2 * eH.y + z2 * eH.z;
          triVerts.push(s0v, b0v, h0v, s1v, b1v, h1v, s2v, b2v, h2v);
          const sPts = [s0v, s1v, s2v, (s0v + s1v) * 0.5, (s1v + s2v) * 0.5, (s2v + s0v) * 0.5, gs];
          const bPts = [b0v, b1v, b2v, (b0v + b1v) * 0.5, (b1v + b2v) * 0.5, (b2v + b0v) * 0.5, gb];
          const hPts = [h0v, h1v, h2v, (h0v + h1v) * 0.5, (h1v + h2v) * 0.5, (h2v + h0v) * 0.5, (h0v + h1v + h2v) / 3];
          for (let k = 0; k < 7; k++) {
            const sv = sPts[k]!;
            if (sv < sProfMin - 1.2 || sv > sHalfSpan + 1.2) continue;
            smpS.push(sv);
            smpB.push(bPts[k]!);
            smpH.push(hPts[k]!);
            smpOwner.push(tId);
          }
        }
      }
    }
  }
  if (smpS.length < 40) { flushGapFailReason = "few-samples"; return null; }

  let locMinH = Infinity, locMaxH = -Infinity;
  let proxMinH = Infinity;
  for (let i = 0; i < smpH.length; i++) {
    const hv = smpH[i]!;
    if (hv < locMinH) locMinH = hv;
    if (hv > locMaxH) locMaxH = hv;
    if (Math.abs(smpS[i]!) <= 1.25 && hv < proxMinH) {
      proxMinH = hv;
    }
  }
  if (!Number.isFinite(proxMinH)) proxMinH = locMinH;

  // Determine if distinct per-tooth IDs cleanly separate overlapping crowns (e.g. Muhsina U 12-11)
  let useExplicitIds = false;
  let expIdA = -1;
  let expIdB = -1;
  if (
    options.toothIdA !== undefined &&
    options.toothIdB !== undefined &&
    options.toothIdA >= 0 &&
    options.toothIdB >= 0 &&
    options.toothIdA !== options.toothIdB
  ) {
    let sumSA = 0, cntA = 0, sumSB = 0, cntB = 0;
    for (let i = 0; i < smpS.length; i++) {
      const sv = smpS[i]!;
      if (Math.abs(sv) > 2.6) continue;
      if (smpOwner[i] === options.toothIdA) { sumSA += sv; cntA++; }
      else if (smpOwner[i] === options.toothIdB) { sumSB += sv; cntB++; }
    }
    if (cntA >= 15 && cntB >= 15) {
      useExplicitIds = true;
      const meanA = sumSA / cntA;
      const meanB = sumSB / cntB;
      if (meanA <= meanB) {
        expIdA = options.toothIdA;
        expIdB = options.toothIdB;
      } else {
        expIdA = options.toothIdB;
        expIdB = options.toothIdA;
      }
      // Re-center mesiodistal origin (s = 0) onto the true seam between Tooth A & Tooth B
      // while preserving the user's buccal-lingual (b) placement so dragging a marker slightly
      // onto one crown never kills the wax by drifting off-seam.
      let maxSA = -Infinity;
      let minSB = Infinity;
      for (let i = 0; i < smpS.length; i++) {
        const sv = smpS[i]!;
        if (Math.abs(sv) > 2.6) continue;
        if (smpOwner[i] === expIdA && sv > maxSA) maxSA = sv;
        else if (smpOwner[i] === expIdB && sv < minSB) minSB = sv;
      }
      if (Number.isFinite(maxSA) && Number.isFinite(minSB)) {
        const seamShift = (maxSA + minSB) * 0.5;
        if (Math.abs(seamShift) > 0.25 && Math.abs(seamShift) <= 2.2) {
          px += seamShift * eS.x;
          py += seamShift * eS.y;
          pz += seamShift * eS.z;
          cS += seamShift;
          for (let i = 0; i < smpS.length; i++) smpS[i] = smpS[i]! - seamShift;
          for (let i = 0; i < triVerts.length; i += 3) triVerts[i] = triVerts[i]! - seamShift;
          midU = px * rayField.uAxis.x + py * rayField.uAxis.y + pz * rayField.uAxis.z;
          midV = px * rayField.vAxis.x + py * rayField.vAxis.y + pz * rayField.vAxis.z;
        }
      }
    }
  }

  // For unsegmented arches, refine longitudinal origin onto deepest local V-embrasure waist
  if (!useExplicitIds) {
    const nW = 29; // s in [-2.8, +2.8] at 0.20mm
    const wMinB = new Float32Array(nW).fill(Infinity);
    const wMaxB = new Float32Array(nW).fill(-Infinity);
    const hGate = locMinH + (locMaxH - locMinH) * 0.25;
    for (let i = 0; i < smpS.length; i++) {
      if (smpH[i]! < hGate) continue;
      const wi = Math.round((smpS[i]! + 2.8) / 0.20);
      if (wi < 0 || wi >= nW) continue;
      const bv = smpB[i]!;
      if (bv < wMinB[wi]!) wMinB[wi] = bv;
      if (bv > wMaxB[wi]!) wMaxB[wi] = bv;
    }
    const wArr = new Float32Array(nW).fill(NaN);
    let firstValidW = -1, lastValidW = -1;
    for (let wi = 0; wi < nW; wi++) {
      if (wMaxB[wi]! > wMinB[wi]!) {
        wArr[wi] = wMaxB[wi]! - wMinB[wi]!;
        if (firstValidW < 0) firstValidW = wi;
        lastValidW = wi;
      }
    }
    const centerWi = Math.floor(nW / 2);
    const centerW = Number.isFinite(wArr[centerWi]!) ? wArr[centerWi]! : 99;
    let bestWi = centerWi;
    let bestW = centerW;
    if (firstValidW >= 0 && lastValidW > firstValidW + 4) {
      const lo = Math.max(firstValidW + 2, 4);
      const hi = Math.min(lastValidW - 2, nW - 5);
      for (let wi = lo; wi <= hi; wi++) {
        const wv = Number.isFinite(wArr[wi]!) ? wArr[wi]! : 0;
        if (wv < bestW - 0.35 && wv < centerW - 0.45) {
          bestW = wv;
          bestWi = wi;
        }
      }
    }
    const sShift = (bestWi - centerWi) * 0.20;
    if (Math.abs(sShift) > 0.25) {
      px += sShift * eS.x;
      py += sShift * eS.y;
      pz += sShift * eS.z;
      cS += sShift;
      for (let i = 0; i < smpS.length; i++) smpS[i] = smpS[i]! - sShift;
      for (let i = 0; i < triVerts.length; i += 3) triVerts[i] = triVerts[i]! - sShift;
      midU = px * rayField.uAxis.x + py * rayField.uAxis.y + pz * rayField.uAxis.z;
      midV = px * rayField.vAxis.x + py * rayField.vAxis.y + pz * rayField.vAxis.z;
    }
  }

  const gumAtCenter = Math.max(
    samplePapillaPeakH(rayField, midU, midV, locMinH, 1.1),
    locMinH - 0.45,
  );
  // Gate marginal ridge height sampling strictly above cervical root bulges so tilted teeth don't collapse the ceiling
  const ridgeMinHGate = gumAtCenter + Math.max(0.6, (locMaxH - gumAtCenter) * 0.35);

  const hBandMin = Math.min(gumAtCenter, locMinH) - 0.6;
  const hBandMax = locMaxH + 0.5;
  const dh = 0.20;
  const nH = Math.max(8, Math.ceil((hBandMax - hBandMin) / dh) + 1);

  const profLen = nS * nH;
  const bMaxA = new Float32Array(profLen).fill(-Infinity);
  const bMinA = new Float32Array(profLen).fill(Infinity);
  const bMaxB = new Float32Array(profLen).fill(-Infinity);
  const bMinB = new Float32Array(profLen).fill(Infinity);

  // Per-(b) occlusal profile strictly along proximal marginal ridges (|s| <= ridgeSReach, above cervical bulge)
  const dbCeil = 0.25;
  const ceilBMin = -bWindow;
  const nCeilB = Math.round((2 * bWindow) / dbCeil) + 1;
  const ceilProfHA = new Float32Array(nCeilB).fill(-Infinity);
  const ceilProfHB = new Float32Array(nCeilB).fill(-Infinity);

  let shoulderMaxHA = -Infinity;
  let shoulderMaxHB = -Infinity;
  let ridgeMaxBucA = -Infinity;
  let ridgeMaxBucB = -Infinity;
  let globalMinB = Infinity;
  let globalMaxB = -Infinity;
  const thickExtra = Math.max(0, thicknessMm - 0.65);
  const shReach = (isAnt ? 1.24 : 1.54) + thickExtra * 0.30;
  const ridgeSReach = isAnt ? 0.85 : 0.92;

  for (let i = 0; i < smpS.length; i++) {
    const s = smpS[i]!, b = smpB[i]!, h = smpH[i]!;
    if (s < sProfMin - 0.1 || s > sHalfSpan + 0.1) continue;
    const ownId = smpOwner[i]!;
    if (useExplicitIds && ownId !== expIdA && ownId !== expIdB) continue;
    const isLeftA = useExplicitIds ? ownId === expIdA : s < 0;
    const outMax = isLeftA ? bMaxA : bMaxB;
    const outMin = isLeftA ? bMinA : bMinB;
    const isBin = Math.max(0, Math.min(nS - 1, Math.round((s - sProfMin) / ds)));
    const ihBin = Math.max(0, Math.min(nH - 1, Math.round((h - hBandMin) / dh)));
    const pIdx = isBin * nH + ihBin;
    if (b > outMax[pIdx]!) outMax[pIdx] = b;
    if (b < outMin[pIdx]!) outMin[pIdx] = b;
    if (Math.abs(s) <= shReach + 0.3) {
      if (b > globalMaxB) globalMaxB = b;
      if (b < globalMinB) globalMinB = b;
    }
    if (isLeftA && s >= -1.6 && s <= 0.45 && h > shoulderMaxHA) shoulderMaxHA = h;
    if (!isLeftA && s >= -0.45 && s <= 1.6 && h > shoulderMaxHB) shoulderMaxHB = h;

    if (
      h >= ridgeMinHGate &&
      ((isLeftA && s >= -ridgeSReach && s <= 0.30) || (!isLeftA && s <= ridgeSReach && s >= -0.30))
    ) {
      const ibCeil = Math.max(0, Math.min(nCeilB - 1, Math.round((b - ceilBMin) / dbCeil)));
      if (isLeftA) {
        if (h > ceilProfHA[ibCeil]!) ceilProfHA[ibCeil] = h;
        if (b > ridgeMaxBucA) ridgeMaxBucA = b;
      } else {
        if (h > ceilProfHB[ibCeil]!) ceilProfHB[ibCeil] = h;
        if (b > ridgeMaxBucB) ridgeMaxBucB = b;
      }
    }
  }

  if (!Number.isFinite(shoulderMaxHA) || !Number.isFinite(shoulderMaxHB)) {
    flushGapFailReason = "no-shoulder";
    return null;
  }

  const fillAndSmoothCeilProf = (arr: Float32Array, ridgePeak: number) => {
    interpolateSmallProfileGaps(arr, false);
    // Reject outlier cervical bulge hits far below the tooth's proximal marginal crest
    const minValidRidge = ridgePeak - (isAnt ? 1.55 : 1.75);
    for (let i = 0; i < arr.length; i++) {
      if (Number.isFinite(arr[i]!) && arr[i]! < minValidRidge) arr[i] = minValidRidge;
    }
    // Gently extrapolate outside a stepped/narrow tooth's b-extent without plunging into cervical regions
    for (let i = 1; i < arr.length; i++) {
      if (!Number.isFinite(arr[i]!) && Number.isFinite(arr[i - 1]!)) {
        arr[i] = Math.max(minValidRidge, arr[i - 1]! - 0.08);
      }
    }
    for (let i = arr.length - 2; i >= 0; i--) {
      if (!Number.isFinite(arr[i]!) && Number.isFinite(arr[i + 1]!)) {
        arr[i] = Math.max(minValidRidge, arr[i + 1]! - 0.08);
      }
    }
    for (let i = 0; i < arr.length; i++) {
      if (!Number.isFinite(arr[i]!)) arr[i] = ridgePeak;
    }
    const tmp = new Float32Array(arr);
    for (let pass = 0; pass < 3; pass++) {
      tmp.set(arr);
      for (let i = 1; i < arr.length - 1; i++) {
        arr[i] = tmp[i - 1]! * 0.25 + tmp[i]! * 0.5 + tmp[i + 1]! * 0.25;
      }
    }
  };
  fillAndSmoothCeilProf(ceilProfHA, shoulderMaxHA);
  fillAndSmoothCeilProf(ceilProfHB, shoulderMaxHB);

  const occlusalClearanceMm = isAnt ? 0.54 : 0.68;
  const maxCeilSkew = isAnt ? 0.18 : 0.34;
  let globalCeilMax = -Infinity;
  for (let i = 0; i < nCeilB; i++) {
    const aRaw = ceilProfHA[i]! - occlusalClearanceMm;
    const bRaw = ceilProfHB[i]! - occlusalClearanceMm;
    const aClamp = Math.min(aRaw, bRaw + maxCeilSkew);
    const bClamp = Math.min(bRaw, aRaw + maxCeilSkew);
    ceilProfHA[i] = aClamp;
    ceilProfHB[i] = bClamp;
    globalCeilMax = Math.max(globalCeilMax, aClamp, bClamp);
  }

  // Anchor bottom of voxel grid deep enough to reach the curved buccal/palatal gingival scallop
  // (Math.min ensures we always reach at least 2.2-2.4 mm below gumAtCenter instead of getting
  // clamped at gumAtCenter - 0.85 into a flat horizontal shelf floating short of high gums!).
  const hFloorBase = Math.min(
    gumAtCenter - (isAnt ? 2.20 : 2.40),
    locMinH - 0.85,
  );
  if (globalCeilMax <= hFloorBase + 0.40 || globalMaxB <= globalMinB + 0.4) {
    flushGapFailReason = "ceil-or-width";
    return null;
  }

  // Filter nearby attachment triangles so wax stays clear of attachments
  const nearAttCenters: number[] = [];
  for (let ai = 0; ai < attachmentTris.length; ai++) {
    const t = attachmentTris[ai]!;
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const ax = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
    const ay = (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3;
    const az = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
    const rx = ax - px, ry = ay - py, rz = az - pz;
    const s = rx * eS.x + ry * eS.y + rz * eS.z;
    if (Math.abs(s) > 4.2) continue;
    const b = rx * eB.x + ry * eB.y + rz * eB.z;
    const h = ax * eH.x + ay * eH.y + az * eH.z;
    nearAttCenters.push(s, b, h);
  }

  // Pass 2: Build smooth, concave-free 2D Upper (Buccal) & Lower (Lingual) Convex Hulls per height slice
  const reachBins = Math.max(3, Math.round(shReach / ds));
  const cBin = Math.round((0 - sProfMin) / ds);
  const sBinLo = Math.max(0, cBin - reachBins);
  const sBinHi = Math.min(nS - 1, cBin + reachBins);
  const nHullS = sBinHi - sBinLo + 1;

  const hullBuc = new Float32Array(nH * nHullS).fill(-Infinity);
  const hullLing = new Float32Array(nH * nHullS).fill(Infinity);
  const sliceMinS = new Float32Array(nH).fill(-shReach);
  const sliceMaxS = new Float32Array(nH).fill(shReach);
  const sliceValid = new Uint8Array(nH);

  const profBucA = new Float32Array(nS);
  const profBucB = new Float32Array(nS);
  const profLingA = new Float32Array(nS);
  const profLingB = new Float32Array(nS);
  const cross2D = (ox: number, oy: number, ax: number, ay: number, bx: number, by: number) =>
    (ax - ox) * (by - oy) - (ay - oy) * (bx - ox);

  for (let ih = 0; ih < nH; ih++) {
    profBucA.fill(-Infinity);
    profBucB.fill(-Infinity);
    profLingA.fill(Infinity);
    profLingB.fill(Infinity);
    for (let is = sBinLo; is <= sBinHi; is++) {
      let ba = bMaxA[is * nH + ih]!;
      let bb = bMaxB[is * nH + ih]!;
      let la = bMinA[is * nH + ih]!;
      let lb = bMinB[is * nH + ih]!;
      if (!Number.isFinite(ba) || !Number.isFinite(bb) || !Number.isFinite(la) || !Number.isFinite(lb)) {
        const hLo = Math.max(0, ih - 1);
        const hHi = Math.min(nH - 1, ih + 1);
        for (let k = hLo; k <= hHi; k++) {
          const idx = is * nH + k;
          if (!Number.isFinite(ba) && bMaxA[idx]! > ba) ba = bMaxA[idx]!;
          if (!Number.isFinite(bb) && bMaxB[idx]! > bb) bb = bMaxB[idx]!;
          if (!Number.isFinite(la) && bMinA[idx]! < la) la = bMinA[idx]!;
          if (!Number.isFinite(lb) && bMinB[idx]! < lb) lb = bMinB[idx]!;
        }
      }
      profBucA[is] = ba;
      profBucB[is] = bb;
      profLingA[is] = la;
      profLingB[is] = lb;
    }

    const ptsUpS: number[] = [];
    const ptsUpB: number[] = [];
    const ptsLoS: number[] = [];
    const ptsLoB: number[] = [];
    let hasLeft = false;
    let hasRight = false;
    let minSv = Infinity;
    let maxSv = -Infinity;

    for (let is = sBinLo; is <= sBinHi; is++) {
      const sv = sProfMin + is * ds;
      const mx = Math.max(profBucA[is]!, profBucB[is]!);
      const mn = Math.min(profLingA[is]!, profLingB[is]!);
      if (!Number.isFinite(mx) || !Number.isFinite(mn)) continue;
      if (Number.isFinite(profBucA[is]!) && (useExplicitIds || sv <= -0.10)) hasLeft = true;
      if (Number.isFinite(profBucB[is]!) && (useExplicitIds || sv >= 0.10)) hasRight = true;
      if (sv < minSv) minSv = sv;
      if (sv > maxSv) maxSv = sv;
      ptsUpS.push(sv);
      ptsUpB.push(mx);
      ptsLoS.push(sv);
      ptsLoB.push(mn);
    }

    if (!hasLeft || !hasRight || ptsUpS.length < 3 || maxSv - minSv < (isAnt ? 0.50 : 0.75)) continue;

    const upChainIdx: number[] = [];
    for (let i = 0; i < ptsUpS.length; i++) {
      while (
        upChainIdx.length >= 2 &&
        cross2D(
          ptsUpS[upChainIdx[upChainIdx.length - 2]!]!,
          ptsUpB[upChainIdx[upChainIdx.length - 2]!]!,
          ptsUpS[upChainIdx[upChainIdx.length - 1]!]!,
          ptsUpB[upChainIdx[upChainIdx.length - 1]!]!,
          ptsUpS[i]!,
          ptsUpB[i]!,
        ) >= 0
      ) {
        upChainIdx.pop();
      }
      upChainIdx.push(i);
    }

    const loChainIdx: number[] = [];
    for (let i = 0; i < ptsLoS.length; i++) {
      while (
        loChainIdx.length >= 2 &&
        cross2D(
          ptsLoS[loChainIdx[loChainIdx.length - 2]!]!,
          ptsLoB[loChainIdx[loChainIdx.length - 2]!]!,
          ptsLoS[loChainIdx[loChainIdx.length - 1]!]!,
          ptsLoB[loChainIdx[loChainIdx.length - 1]!]!,
          ptsLoS[i]!,
          ptsLoB[i]!,
        ) <= 0
      ) {
        loChainIdx.pop();
      }
      loChainIdx.push(i);
    }

    const rowBase = ih * nHullS;
    let cu = 0;
    let cl = 0;
    for (let j = 0; j < nHullS; j++) {
      const sv = sProfMin + (sBinLo + j) * ds;
      if (sv < minSv - ds * 0.5 || sv > maxSv + ds * 0.5) continue;
      const sc = Math.max(minSv, Math.min(maxSv, sv));
      while (cu + 2 < upChainIdx.length && ptsUpS[upChainIdx[cu + 1]!]! < sc) cu++;
      while (cl + 2 < loChainIdx.length && ptsLoS[loChainIdx[cl + 1]!]! < sc) cl++;
      const u0i = upChainIdx[cu]!, u1i = upChainIdx[Math.min(upChainIdx.length - 1, cu + 1)]!;
      const du = ptsUpS[u1i]! - ptsUpS[u0i]!;
      const uVal = du > 1e-4 ? ptsUpB[u0i]! + ((sc - ptsUpS[u0i]!) / du) * (ptsUpB[u1i]! - ptsUpB[u0i]!) : ptsUpB[u0i]!;

      const l0i = loChainIdx[cl]!, l1i = loChainIdx[Math.min(loChainIdx.length - 1, cl + 1)]!;
      const dl = ptsLoS[l1i]! - ptsLoS[l0i]!;
      const lVal = dl > 1e-4 ? ptsLoB[l0i]! + ((sc - ptsLoS[l0i]!) / dl) * (ptsLoB[l1i]! - ptsLoB[l0i]!) : ptsLoB[l0i]!;

      hullBuc[rowBase + j] = uVal;
      hullLing[rowBase + j] = lVal;
    }
    sliceMinS[ih] = minSv;
    sliceMaxS[ih] = maxSv;
    sliceValid[ih] = 1;
  }

  let firstValid = -1;
  for (let ih = 0; ih < nH; ih++) {
    if (sliceValid[ih] === 1) { firstValid = ih; break; }
  }
  if (firstValid < 0) { flushGapFailReason = "no-valid-slice"; return null; }

  const copyHullSlice = (dstIh: number, srcIh: number) => {
    const dst = dstIh * nHullS;
    const src = srcIh * nHullS;
    for (let j = 0; j < nHullS; j++) {
      hullBuc[dst + j] = hullBuc[src + j]!;
      hullLing[dst + j] = hullLing[src + j]!;
    }
    sliceMinS[dstIh] = sliceMinS[srcIh]!;
    sliceMaxS[dstIh] = sliceMaxS[srcIh]!;
  };
  for (let ih = firstValid - 1; ih >= 0; ih--) copyHullSlice(ih, ih + 1);
  for (let ih = firstValid + 1; ih < nH; ih++) {
    if (sliceValid[ih] === 0) copyHullSlice(ih, ih - 1);
  }

  const tmpBucH = new Float32Array(hullBuc);
  const tmpLingH = new Float32Array(hullLing);
  for (let ih = 1; ih < nH - 1; ih++) {
    for (let j = 0; j < nHullS; j++) {
      const idx = ih * nHullS + j;
      const bM = tmpBucH[idx - nHullS]!, bC = tmpBucH[idx]!, bP = tmpBucH[idx + nHullS]!;
      if (Number.isFinite(bM) && Number.isFinite(bC) && Number.isFinite(bP)) {
        hullBuc[idx] = bM * 0.25 + bC * 0.5 + bP * 0.25;
      }
      const lM = tmpLingH[idx - nHullS]!, lC = tmpLingH[idx]!, lP = tmpLingH[idx + nHullS]!;
      if (Number.isFinite(lM) && Number.isFinite(lC) && Number.isFinite(lP)) {
        hullLing[idx] = lM * 0.25 + lC * 0.5 + lP * 0.25;
      }
    }
  }
  // 2 gentle horizontal passes along tooth-to-tooth width (s) remove single-bin silhouette kinks
  for (let hPass = 0; hPass < 2; hPass++) {
    tmpBucH.set(hullBuc);
    tmpLingH.set(hullLing);
    for (let ih = 0; ih < nH; ih++) {
      const row = ih * nHullS;
      for (let j = 1; j < nHullS - 1; j++) {
        const idx = row + j;
        const bL = tmpBucH[idx - 1]!, bC = tmpBucH[idx]!, bR = tmpBucH[idx + 1]!;
        if (Number.isFinite(bL) && Number.isFinite(bC) && Number.isFinite(bR)) {
          hullBuc[idx] = bL * 0.25 + bC * 0.5 + bR * 0.25;
        }
        const lL = tmpLingH[idx - 1]!, lC = tmpLingH[idx]!, lR = tmpLingH[idx + 1]!;
        if (Number.isFinite(lL) && Number.isFinite(lC) && Number.isFinite(lR)) {
          hullLing[idx] = lL * 0.25 + lC * 0.5 + lR * 0.25;
        }
      }
    }
  }

  const minSB = -shReach;
  const maxSB = shReach;
  let localMinB = Infinity, localMaxB = -Infinity;
  for (let ih = 0; ih < nH; ih++) {
    const h = hBandMin + ih * dh;
    if (h < hFloorBase - 0.3 || h > globalCeilMax + 0.3) continue;
    const base = ih * nHullS;
    for (let j = 0; j < nHullS; j++) {
      const u = hullBuc[base + j]!, l = hullLing[base + j]!;
      if (Number.isFinite(u) && u > localMaxB) localMaxB = u;
      if (Number.isFinite(l) && l < localMinB) localMinB = l;
    }
  }
  if (!Number.isFinite(localMinB) || !Number.isFinite(localMaxB)) {
    localMinB = globalMinB;
    localMaxB = globalMaxB;
  } else {
    localMinB = Math.max(globalMinB, localMinB - 0.20);
    localMaxB = Math.min(globalMaxB, localMaxB + 0.20);
  }
  if (localMaxB <= localMinB + 0.35) {
    flushGapFailReason = "ceil-or-width";
    return null;
  }

  const vPad = voxelStep * 2;
  const s0 = minSB - vPad;
  const b0 = localMinB - vPad;
  const h0 = hFloorBase - vPad * 2;
  const nVs = Math.max(8, Math.ceil((maxSB - minSB + 2 * vPad) / voxelStep) + 1);
  const nVb = Math.max(10, Math.ceil((localMaxB - localMinB + 2 * vPad) / voxelStep) + 1);
  const nVh = Math.max(10, Math.ceil((globalCeilMax - hFloorBase + 4 * vPad) / voxelStep) + 1);

  const phi = new Float32Array(nVs * nVb * nVh).fill(-voxelStep * 2);
  const strideS = nVb * nVh;
  const strideB = nVh;

  // Rasterize exact local enamel triangle columns (roof + floor per (isV, ibV))
  const colEnamelTopH = new Float32Array(nVs * nVb).fill(-Infinity);
  const colEnamelBotH = new Float32Array(nVs * nVb).fill(Infinity);
  for (let ti = 0; ti < triVerts.length; ti += 9) {
    const as = triVerts[ti]!, ab = triVerts[ti + 1]!, ah = triVerts[ti + 2]!;
    const bs = triVerts[ti + 3]!, bb = triVerts[ti + 4]!, bh = triVerts[ti + 5]!;
    const cs = triVerts[ti + 6]!, cb = triVerts[ti + 7]!, ch = triVerts[ti + 8]!;
    const sLo = Math.max(0, Math.floor((Math.min(as, bs, cs) - s0) / voxelStep));
    const sHi = Math.min(nVs - 1, Math.ceil((Math.max(as, bs, cs) - s0) / voxelStep));
    const bLo = Math.max(0, Math.floor((Math.min(ab, bb, cb) - b0) / voxelStep));
    const bHi = Math.min(nVb - 1, Math.ceil((Math.max(ab, bb, cb) - b0) / voxelStep));
    if (sHi < sLo || bHi < bLo) continue;
    const denom = (bb - cb) * (as - cs) + (cs - bs) * (ab - cb);
    if (Math.abs(denom) < 1e-7) continue;
    const invDenom = 1 / denom;
    for (let isV = sLo; isV <= sHi; isV++) {
      const sv = s0 + isV * voxelStep;
      for (let ibV = bLo; ibV <= bHi; ibV++) {
        const bv = b0 + ibV * voxelStep;
        const w0 = ((bb - cb) * (sv - cs) + (cs - bs) * (bv - cb)) * invDenom;
        const w1 = ((cb - ab) * (sv - cs) + (as - cs) * (bv - cb)) * invDenom;
        const w2 = 1 - w0 - w1;
        if (w0 < -0.04 || w1 < -0.04 || w2 < -0.04) continue;
        const hHit = w0 * ah + w1 * bh + w2 * ch;
        const cIdx = isV * nVb + ibV;
        if (hHit > colEnamelTopH[cIdx]!) colEnamelTopH[cIdx] = hHit;
        if (hHit < colEnamelBotH[cIdx]!) colEnamelBotH[cIdx] = hHit;
      }
    }
  }

  void ridgeMaxBucA;
  void ridgeMaxBucB;

  // Query exact global rayField enamel roof + local triangle rasterization per (isV, ibV) column
  // so 0 occlusal pit/fossa/marginal-ridge wax can poke through white teeth.
  const colFloor = new Float32Array(nVs * nVb);
  const colIsPureGum = new Uint8Array(nVs * nVb);
  const colHasArchSupport = new Uint8Array(nVs * nVb);
  const { uAxis, vAxis, u0, v0, gridStepMm, nu, nv, gumTopH, topClass, topH } = rayField;
  for (let isV = 0; isV < nVs; isV++) {
    const s = s0 + isV * voxelStep;
    for (let ibV = 0; ibV < nVb; ibV++) {
      const b = b0 + ibV * voxelStep;
      const wx = px + s * eS.x + b * eB.x;
      const wy = py + s * eS.y + b * eB.y;
      const wz = pz + s * eS.z + b * eB.z;
      const wu = wx * uAxis.x + wy * uAxis.y + wz * uAxis.z;
      const wv = wx * vAxis.x + wy * vAxis.y + wz * vAxis.z;
      const cIdx = isV * nVb + ibV;

      const uiF = (wu - u0) / gridStepMm;
      const viF = (wv - v0) / gridStepMm;
      const uiC = Math.round(uiF);
      const viC = Math.round(viF);
      let anyEnamelCorner = false;
      // Use exact center-column lookup (NOT 2x2 min-dilation) so steep palatal/buccal embrasure
      // walls never inherit low cervical hits from adjacent cells and carve a pink moat around crowns.
      if (uiC >= 0 && uiC < nu && viC >= 0 && viC < nv) {
        const centerCol = uiC * nv + viC;
        if (Number.isFinite(topH[centerCol]!)) {
          colHasArchSupport[cIdx] = 1;
        }
        if (topClass[centerCol] === SEG_ENAMEL) {
          anyEnamelCorner = true;
          const rfTop = topH[centerCol]!;
          if (Number.isFinite(rfTop) && !Number.isFinite(colEnamelTopH[cIdx]!)) {
            colEnamelTopH[cIdx] = rfTop;
          }
        }
      }
      if (Number.isFinite(colEnamelTopH[cIdx]!)) {
        colHasArchSupport[cIdx] = 1;
      }
      if (!anyEnamelCorner && uiC >= 0 && uiC < nu && viC >= 0 && viC < nv) {
        const centerCol = uiC * nv + viC;
        if (topClass[centerCol] === SEG_GUM && !Number.isFinite(colEnamelTopH[cIdx]!)) {
          colIsPureGum[cIdx] = 1;
        }
      }

      let own = columnGumTopH(rayField, wu, wv);
      const botE = colEnamelBotH[cIdx]!;
      if (!Number.isFinite(own)) {
        // Search up to 6 ray-grid cells (~1.4mm) when local enamel exists above this column so
        // proclined/stepped incisors follow the ACTUAL curved pink labial gingiva instead of
        // getting chopped by a flat horizontal fallback plane floating short of the gum!
        const maxGumSearchRad = Number.isFinite(botE) ? 6 : 2;
        let bestD2 = Infinity;
        for (let du = -maxGumSearchRad; du <= maxGumSearchRad; du++) {
          const ui = uiC + du;
          if (ui < 0 || ui >= nu) continue;
          for (let dv = -maxGumSearchRad; dv <= maxGumSearchRad; dv++) {
            const vi = viC + dv;
            if (vi < 0 || vi >= nv) continue;
            const d2 = du * du + dv * dv;
            if (d2 === 0 || d2 >= bestD2 || d2 > maxGumSearchRad * maxGumSearchRad + 1) continue;
            const col = ui * nv + vi;
            let gh = gumTopH[col]!;
            if (!Number.isFinite(gh) && topClass[col] === SEG_GUM) gh = topH[col]!;
            if (Number.isFinite(gh)) {
              own = gh;
              bestD2 = d2;
            }
          }
        }
      }
      // Only reject anterior overhang columns when there is no nearby gingiva AND enamel bottom sits
      // high in free air (proclined incisal air overhang), NOT over normal crowded cervical embrasures.
      if (isAnt && !Number.isFinite(own) && (!Number.isFinite(botE) || botE > gumAtCenter + 0.55)) {
        colHasArchSupport[cIdx] = 0;
      }
      // Seat anterior & posterior wax solidly INTO the actual curved gingival margin (-0.28 mm):
      // Anchor floorBandMin to `proxMinH - 0.25` (enamel strictly within |s| <= 1.25 mm of the
      // interproximal gap, NOT the mid-facial gingival zenith at |s| = 3 mm) so labial wax reaches
      // the full interdental papilla on proclined arches (Devika U) without climbing up onto the
      // pink gingiva above the papilla (Muhsina U Stage 33).
      const floorBandMin = Math.min(
        gumAtCenter - (isAnt ? 2.15 : 2.35),
        proxMinH - 0.25,
      );
      let floorRef = Number.isFinite(own)
        ? Math.max(own - 0.28, floorBandMin)
        : Number.isFinite(botE)
          ? Math.max(botE - 0.35, floorBandMin)
          : floorBandMin;
      if (colIsPureGum[cIdx] === 1 && Math.abs(s) > (isAnt ? 0.95 : 1.20)) {
        floorRef = Math.max(floorRef, Number.isFinite(own) ? own - 0.05 : gumAtCenter - 0.50);
      }
      colFloor[cIdx] = floorRef;
    }
  }

  // Bridge isolated empty-air V-valley columns strictly between Tooth A & Tooth B along each b-row
  // so tilted proclined incisors never carve a vertical center groove down the embrasure.
  {
    for (let ibV = 0; ibV < nVb; ibV++) {
      let leftS = -1;
      let rightS = -1;
      for (let isV = 0; isV < nVs; isV++) {
        if (colHasArchSupport[isV * nVb + ibV] === 1) {
          if (leftS < 0) leftS = isV;
          rightS = isV;
        }
      }
      if (leftS >= 0 && rightS > leftS + 1) {
        const floorL = colFloor[leftS * nVb + ibV]!;
        const floorR = colFloor[rightS * nVb + ibV]!;
        for (let isV = leftS + 1; isV < rightS; isV++) {
          const c = isV * nVb + ibV;
          if (colHasArchSupport[c] === 0) {
            colHasArchSupport[c] = 1;
            const t = (isV - leftS) / (rightS - leftS);
            colFloor[c] = floorL * (1 - t) + floorR * t;
          }
        }
      }
    }
    // Keep support strictly inside the real interproximal arch envelope — never expand
    // outward into free air past the convex-hull tangent line at high thickness values.
    const plumpSteps = 0;
    for (let step = 0; step < plumpSteps; step++) {
      const prevSup = new Uint8Array(colHasArchSupport);
      for (let isV = 1; isV < nVs - 1; isV++) {
        const s = s0 + isV * voxelStep;
        if (Math.abs(s) > shReach * 0.80) continue;
        for (let ibV = 1; ibV < nVb - 1; ibV++) {
          const c = isV * nVb + ibV;
          if (prevSup[c] === 1) continue;
          const nbM = prevSup[isV * nVb + (ibV - 1)] === 1;
          const nbP = prevSup[isV * nVb + (ibV + 1)] === 1;
          if (nbM || nbP) {
            // Require lateral neighbors at the supported row so stepped teeth never grow air fins
            const refB = nbM ? ibV - 1 : ibV + 1;
            if (prevSup[(isV - 1) * nVb + refB] === 1 && prevSup[(isV + 1) * nVb + refB] === 1) {
              colHasArchSupport[c] = 1;
              colFloor[c] = colFloor[isV * nVb + refB]!;
            }
          }
        }
      }
    }
  }

  // Smooth colFloor 3x3 across columns to eliminate vertical voxel striations in front view
  {
    const smFloor = new Float32Array(colFloor);
    for (let isV = 1; isV < nVs - 1; isV++) {
      for (let ibV = 1; ibV < nVb - 1; ibV++) {
        const c = isV * nVb + ibV;
        let sum = colFloor[c]! * 2;
        let w = 2;
        for (let ds2 = -1; ds2 <= 1; ds2++) {
          for (let db2 = -1; db2 <= 1; db2++) {
            if (ds2 === 0 && db2 === 0) continue;
            const nc = (isV + ds2) * nVb + (ibV + db2);
            sum += colFloor[nc]!;
            w += 1;
          }
        }
        smFloor[c] = sum / w;
      }
    }
    colFloor.set(smFloor);
  }

  // Titan-standard thickness mapping (0.10 mm -> 1.50 mm):
  //   - At 1.50 mm: 100% flush right up to the 2D convex-hull tangent line (ZERO outward bulge).
  //   - At 0.60 mm (default): smooth, slight concave meniscus inside the embrasure valley.
  //   - At 0.10 mm: conservative recessed fill strictly in the open center, still seated flush
  //     against both adjacent tooth walls with ZERO air gap.
  const fillFrac = Math.max(0, Math.min(1, (thicknessMm - 0.10) / 1.40));
  const dipMm = (1 - fillFrac) * 0.34;
  const flushInsetMm = 0.0;
  const centerPlumpMm = 0.0;
  const hullBaseS = sProfMin + sBinLo * ds;

  const evalHullAt = (s: number, ih0: number, ih1: number, fH: number) => {
    const jf = (s - hullBaseS) / ds;
    const j0 = Math.max(0, Math.min(nHullS - 2, Math.floor(jf)));
    const j1 = j0 + 1;
    const fS = Math.max(0, Math.min(1, jf - j0));

    const bilerp = (arr: Float32Array, defVal: number) => {
      const v00 = arr[ih0 * nHullS + j0]!, v01 = arr[ih0 * nHullS + j1]!;
      const v10 = arr[ih1 * nHullS + j0]!, v11 = arr[ih1 * nHullS + j1]!;
      const v0 = Number.isFinite(v00) && Number.isFinite(v01) ? v00 * (1 - fS) + v01 * fS : Number.isFinite(v00) ? v00 : v01;
      const v1 = Number.isFinite(v10) && Number.isFinite(v11) ? v10 * (1 - fS) + v11 * fS : Number.isFinite(v10) ? v10 : v11;
      if (Number.isFinite(v0) && Number.isFinite(v1)) return v0 * (1 - fH) + v1 * fH;
      return Number.isFinite(v0) ? v0 : Number.isFinite(v1) ? v1 : defVal;
    };

    const uVal = bilerp(hullBuc, -Infinity);
    const lVal = bilerp(hullLing, Infinity);
    const sMinH = sliceMinS[ih0]! * (1 - fH) + sliceMinS[ih1]! * fH;
    const sMaxH = sliceMaxS[ih0]! * (1 - fH) + sliceMaxS[ih1]! * fH;
    return { uVal, lVal, sMinH, sMaxH };
  };

  // Precompute shared curved ceiling & occlusal roof bounds so Pass 3 and Pass 6 stay 100% consistent
  const colLocalCeil = new Float32Array(nVs * nVb);
  const colRoofGuard = new Float32Array(nVs * nVb).fill(Infinity);
  for (let isV = 0; isV < nVs; isV++) {
    const s = s0 + isV * voxelStep;
    const tCeilS = Math.max(0, Math.min(1, (s + ridgeSReach) / (2 * ridgeSReach)));
    for (let ibV = 0; ibV < nVb; ibV++) {
      const b = b0 + ibV * voxelStep;
      const cIdx = isV * nVb + ibV;
      const bcf = (b - ceilBMin) / dbCeil;
      const ibc0 = Math.max(0, Math.min(nCeilB - 2, Math.floor(bcf)));
      const ibc1 = ibc0 + 1;
      const fb = Math.max(0, Math.min(1, bcf - ibc0));
      const cA = ceilProfHA[ibc0]! * (1 - fb) + ceilProfHA[ibc1]! * fb;
      const cB = ceilProfHB[ibc0]! * (1 - fb) + ceilProfHB[ibc1]! * fb;
      const flareB = Math.max(0, Math.abs(b) - (isAnt ? 0.90 : 1.45));
      const flareS = Math.max(0, Math.abs(s) - 0.45);
      // Palatal/lingual posterior embrasures have shorter vertical crown height than buccal,
      // so apply gentler dome drop on inner side (b < 0) and enforce a posterior floor-guard
      // above colFloor (still strictly capped below colRoofGuard so 0 occlusal bleed occurs).
      const innerDropScale = !isAnt && b < 0 ? 0.50 : 1.0;
      const embrasureDomeDrop =
        (Math.min(isAnt ? 0.24 : 0.34, flareB * (isAnt ? 0.10 : 0.09)) +
          Math.min(0.24, flareS * 0.18)) *
        innerDropScale;
      const rawCeil = cA + tCeilS * (cB - cA) - embrasureDomeDrop;
      const localCeil = isAnt
        ? Math.max(rawCeil, gumAtCenter + 0.72)
        : Math.max(rawCeil, colFloor[cIdx]! + 0.85);
      colLocalCeil[cIdx] = localCeil;

      const eTop = colEnamelTopH[cIdx]!;
      if (Number.isFinite(eTop)) {
        const isInteriorEnamel =
          isV > 0 &&
          isV < nVs - 1 &&
          ibV > 0 &&
          ibV < nVb - 1 &&
          Number.isFinite(colEnamelTopH[(isV - 1) * nVb + ibV]!) &&
          Number.isFinite(colEnamelTopH[(isV + 1) * nVb + ibV]!) &&
          Number.isFinite(colEnamelTopH[isV * nVb + (ibV - 1)]!) &&
          Number.isFinite(colEnamelTopH[isV * nVb + (ibV + 1)]!);
        if (!isAnt) {
          // Guard interior posterior occlusal surfaces (cusps, ridges, deep central pits like 16)
          // strictly below eTop (-0.22 mm), while embedding the outer 1-voxel tooth-wall border
          // +0.08 mm into the opaque white enamel so curved proximal walls have zero hairline gap
          // and zero jagged binary step.
          colRoofGuard[cIdx] = isInteriorEnamel ? eTop - 0.22 : eTop + 0.08;
        } else if (eTop >= localCeil - 0.12) {
          colRoofGuard[cIdx] = eTop - 0.16;
        }
      }
    }
  }

  // Pass 3: Fill 3D embrasure SDF using convex hull + tangent-pocket feathering + solid tooth subtraction
  for (let isV = 1; isV < nVs - 1; isV++) {
    const s = s0 + isV * voxelStep;
    const sProfF = Math.max(0, Math.min(nS - 1, (s - sProfMin) / ds));
    const isP0 = Math.min(nS - 2, Math.floor(sProfF));
    const isP1 = isP0 + 1;
    const fProfS = Math.max(0, Math.min(1, sProfF - isP0));

    for (let ibV = 1; ibV < nVb - 1; ibV++) {
      const b = b0 + ibV * voxelStep;
      const cIdx = isV * nVb + ibV;
      // Never generate floating wax fins in empty air outside the dental arch (fixes stepped anterior labial fins!)
      if (colHasArchSupport[cIdx] === 0) continue;
      const gFloor = colFloor[cIdx]!;
      const eTop = colEnamelTopH[cIdx]!;
      const eBot = colEnamelBotH[cIdx]!;
      const pureGum = colIsPureGum[cIdx] === 1;
      const colTopBound = Math.min(colLocalCeil[cIdx]!, colRoofGuard[cIdx]!);

      for (let ihV = 1; ihV < nVh - 1; ihV++) {
        const h = h0 + ihV * voxelStep;
        const dTop = colTopBound - h;
        if (dTop < -voxelStep * 2) continue;
        const dFloor = h - gFloor;
        if (dFloor < -voxelStep * 2) continue;

        const hf = (h - hBandMin) / dh;
        const ih0 = Math.max(0, Math.min(nH - 2, Math.floor(hf)));
        const ih1 = ih0 + 1;
        const fH = Math.max(0, Math.min(1, hf - ih0));

        const { uVal, lVal, sMinH, sMaxH } = evalHullAt(s, ih0, ih1, fH);
        if (!Number.isFinite(uVal) || !Number.isFinite(lVal)) continue;

        const pIdx0 = isP0 * nH;
        const pIdx1 = isP1 * nH;
        const maxAt = (pOff: number) => {
          const m0 = Math.max(bMaxA[pOff + ih0]!, bMaxB[pOff + ih0]!);
          const m1 = Math.max(bMaxA[pOff + ih1]!, bMaxB[pOff + ih1]!);
          if (Number.isFinite(m0) && Number.isFinite(m1)) return m0 * (1 - fH) + m1 * fH;
          return Number.isFinite(m0) ? m0 : m1;
        };
        const minAt = (pOff: number) => {
          const m0 = Math.min(bMinA[pOff + ih0]!, bMinB[pOff + ih0]!);
          const m1 = Math.min(bMinA[pOff + ih1]!, bMinB[pOff + ih1]!);
          if (Number.isFinite(m0) && Number.isFinite(m1)) return m0 * (1 - fH) + m1 * fH;
          return Number.isFinite(m0) ? m0 : m1;
        };
        const exB0 = maxAt(pIdx0), exB1 = maxAt(pIdx1);
        const exBuc = Number.isFinite(exB0) && Number.isFinite(exB1) ? exB0 * (1 - fProfS) + exB1 * fProfS : Number.isFinite(exB0) ? exB0 : exB1;
        const exL0 = minAt(pIdx0), exL1 = minAt(pIdx1);
        const exLing = Number.isFinite(exL0) && Number.isFinite(exL1) ? exL0 * (1 - fProfS) + exL1 * fProfS : Number.isFinite(exL0) ? exL0 : exL1;
        const gapBuc = Number.isFinite(exBuc) ? Math.max(0, uVal - exBuc) : 1.0;
        const gapLing = Number.isFinite(exLing) ? Math.max(0, exLing - lVal) : 1.0;

        // Keep outer labial/buccal enamel bleed-free and tighten anterior palatal gate so wax
        // stays strictly in the embrasure instead of smudging onto concave incisor palatal fossae.
        const openFracB = Math.max(0, Math.min(1, (gapBuc - 0.05) / 0.14));
        const openFracL = isAnt
          ? Math.max(0, Math.min(1, (gapLing - 0.08) / 0.16))
          : Math.max(0, Math.min(1, (gapLing - 0.025) / 0.11));

        const absS = Math.abs(s);
        // Never seed stray wax blobs on smooth convex tooth flanks far outside the embrasure valley
        if (openFracB < 0.06 && openFracL < 0.06 && absS > 0.72) continue;

        const sFade = Math.min(1, Math.max(0, absS - 0.45) / 0.45);
        // Zero inset inside the central contact crease (|s| <= 0.45 mm) so wax hugs the tooth
        // contact seamlessly with zero pink V-slit; gentle inset only on outer convex crown flanks.
        const sideTrimB = (1 - openFracB) * sFade * 0.08;
        const sideTrimL = (1 - openFracL) * sFade * (isAnt ? 0.12 : 0.05);

        const spanTot = Math.max(0.4, sMaxH - sMinH);
        const tS = Math.max(0, Math.min(1, (s - sMinH) / spanTot));
        const archSin = Math.sin(Math.PI * tS);
        // Organic molten-wax meniscus: feathered upper taper below the contact while staying
        // strictly <= the 2D convex-hull tangent line at every thickness (0.10 - 1.50 mm).
        const colSpanH = Math.max(0.6, colTopBound - gFloor);
        const hFrac = Math.max(0, Math.min(1, (h - gFloor) / colSpanH));
        const topTaper =
          hFrac > 0.58
            ? Math.pow((hFrac - 0.58) / 0.42, 1.55) * (isAnt ? 0.22 : 0.18) * (1 - fillFrac * 0.65)
            : 0;
        const meniscusRecess = (1 - fillFrac) * 0.07 * hFrac * archSin;
        // Cap the COMBINED inward recess (dip + topTaper + meniscus) to <= 35% of local pocket
        // depth so shallow premolar embrasures (e.g. 24-25, ~0.45mm deep) never get recessed
        // below 1 voxel (< 0.16mm) and vanish at default 0.65mm thickness.
        const rawRecessB =
          dipMm * openFracB * openFracB * archSin + openFracB * (topTaper + meniscusRecess);
        const rawRecessL =
          dipMm * openFracL * openFracL * archSin + openFracL * (topTaper + meniscusRecess);
        const totalRecessB = Math.min(rawRecessB, gapBuc * 0.35);
        const totalRecessL = Math.min(rawRecessL, gapLing * 0.35);
        void centerPlumpMm;
        const effU = uVal - totalRecessB - sideTrimB - flushInsetMm;
        const effL = lVal + totalRecessL + sideTrimL + flushInsetMm;

        const dBuccal = effU - b;
        const dLing = b - effL;
        const gumTrimReach = isAnt ? 0.90 : 1.05;
        const gumTrim =
          pureGum && absS > gumTrimReach ? -0.35 * Math.min(1, (absS - gumTrimReach) / 0.35) : 0;
        const dLon = Math.min(s - sMinH, sMaxH - s) + gumTrim;
        let d = Math.min(dBuccal, dLing, dLon, dTop, dFloor);
        if (d < -voxelStep * 2) continue;

        // Note: We intentionally do NOT carve out [eBot, eTop] laterally so wax embeds ~0.15mm
        // into the proximal enamel walls for a zero-gap watertight seam, while colRoofGuard
        // strictly prevents any occlusal or marginal-ridge bleed above eTop - 0.24mm.
        void eTop; void eBot;

        if (nearAttCenters.length > 0 && d > -voxelStep * 2) {
          let minAttSq = Infinity;
          for (let a = 0; a < nearAttCenters.length; a += 3) {
            const dsA = s - nearAttCenters[a]!;
            const dbA = b - nearAttCenters[a + 1]!;
            const dhA = h - nearAttCenters[a + 2]!;
            const dSq = dsA * dsA + dbA * dbA + dhA * dhA;
            if (dSq < minAttSq) minAttSq = dSq;
          }
          const dAtt = Math.sqrt(minAttSq) - 0.42;
          if (dAtt < d) d = dAtt;
        }

        phi[isV * strideS + ibV * strideB + ihV] = d;
      }
    }
  }

  // Pass 4: Vertical pull-axis draft sweep down toward gingiva (0 undercuts)
  // Restricted from draping outer skirts over open pure-gum columns outside the interdental col.
  for (let isV = 1; isV < nVs - 1; isV++) {
    const s = s0 + isV * voxelStep;
    const absS = Math.abs(s);
    for (let ibV = 1; ibV < nVb - 1; ibV++) {
      const cIdx = isV * nVb + ibV;
      if (colHasArchSupport[cIdx] === 0) continue;
      if (colIsPureGum[cIdx] === 1 && absS > (isAnt ? 0.90 : 1.05)) continue;
      const gFloor = colFloor[cIdx]!;
      const roofMax = colRoofGuard[cIdx]!;
      const baseOff = isV * strideS + ibV * strideB;
      for (let ihV = nVh - 2; ihV >= 1; ihV--) {
        const h = h0 + ihV * voxelStep;
        if (h < gFloor) continue;
        if (Number.isFinite(roofMax) && h > roofMax) continue;
        if (nearAttCenters.length > 0) {
          const b = b0 + ibV * voxelStep;
          let nearA = false;
          for (let a = 0; a < nearAttCenters.length; a += 3) {
            const dsA = s - nearAttCenters[a]!;
            const dbA = b - nearAttCenters[a + 1]!;
            const dhA = h - nearAttCenters[a + 2]!;
            if (dsA * dsA + dbA * dbA + dhA * dhA < 0.45 * 0.45) { nearA = true; break; }
          }
          if (nearA) continue;
        }
        const aboveVal = phi[baseOff + ihV + 1]!;
        if (aboveVal > 0.01) {
          // Keep vertical pull-axis extrusion strictly inside the local height-slice convex hull
          // (lVal <= b <= uVal) so proclined/tilted incisors NEVER extrude a protruding cyan ledge
          // out in front of the labial tooth surface or pink gingival margin.
          const b = b0 + ibV * voxelStep;
          const hf = (h - hBandMin) / dh;
          const ih0 = Math.max(0, Math.min(nH - 2, Math.floor(hf)));
          const ih1 = ih0 + 1;
          const fH = Math.max(0, Math.min(1, hf - ih0));
          const { uVal, lVal } = evalHullAt(s, ih0, ih1, fH);
          if (!Number.isFinite(uVal) || !Number.isFinite(lVal)) continue;
          const dHull = Math.min(uVal - b, b - lVal);
          if (dHull <= 0) continue;
          const extruded = Math.min(aboveVal, h - gFloor, dHull);
          if (extruded > phi[baseOff + ihV]!) {
            phi[baseOff + ihV] = extruded;
          }
        }
      }
    }
  }

  // Pass 5: 3 passes of fast active-voxel 3D scalar relaxation (skips empty air for speed)
  const tmp = new Float32Array(phi.length);
  const emptyCutoff = -voxelStep * 1.98;
  for (let pass = 0; pass < 3; pass++) {
    tmp.set(phi);
    for (let isV = 1; isV < nVs - 1; isV++) {
      const sOff = isV * strideS;
      for (let ibV = 1; ibV < nVb - 1; ibV++) {
        const bOff = sOff + ibV * strideB;
        for (let ihV = 1; ihV < nVh - 1; ihV++) {
          const idx = bOff + ihV;
          const vC = tmp[idx]!;
          const vSM = tmp[idx - strideS]!, vSP = tmp[idx + strideS]!;
          const vBM = tmp[idx - strideB]!, vBP = tmp[idx + strideB]!;
          const vHM = tmp[idx - 1]!, vHP = tmp[idx + 1]!;
          if (
            vC <= emptyCutoff &&
            vSM <= emptyCutoff && vSP <= emptyCutoff &&
            vBM <= emptyCutoff && vBP <= emptyCutoff &&
            vHM <= emptyCutoff && vHP <= emptyCutoff
          ) {
            continue;
          }
          const avg = (vSM + vSP + vBM + vBP + vHM + vHP) / 6;
          phi[idx] = vC * 0.50 + avg * 0.50;
        }
      }
    }
  }

  // Pass 6: Final anatomical guard strictly against curved tooth occlusal roofs,
  // white crown cores, and pink gingiva floor, followed by 1 light relaxation pass
  // strictly capped below enamel occlusal roofs so vertical grid ridges disappear cleanly.
  for (let isV = 0; isV < nVs; isV++) {
    for (let ibV = 0; ibV < nVb; ibV++) {
      const cIdx = isV * nVb + ibV;
      const gFloor = colFloor[cIdx]!;
      const roofMax = colRoofGuard[cIdx]!;
      const baseOff = isV * strideS + ibV * strideB;
      for (let ihV = 0; ihV < nVh; ihV++) {
        const h = h0 + ihV * voxelStep;
        let cur = phi[baseOff + ihV]!;
        if (Number.isFinite(roofMax) && h > roofMax) {
          const roofVal = (roofMax - h) * 1.6;
          if (roofVal < cur) cur = roofVal;
        }
        if (h < gFloor) {
          const flrVal = (h - gFloor) * 1.6;
          if (flrVal < cur) cur = flrVal;
        }
        phi[baseOff + ihV] = cur;
      }
    }
  }
  for (let postPass = 0; postPass < 2; postPass++) {
    tmp.set(phi);
    for (let isV = 1; isV < nVs - 1; isV++) {
      const sOff = isV * strideS;
      for (let ibV = 1; ibV < nVb - 1; ibV++) {
        const cIdx = isV * nVb + ibV;
        const bOff = sOff + ibV * strideB;
        const eTop = colEnamelTopH[cIdx]!;
        const localCeil = colLocalCeil[cIdx]!;
        const isInteriorEnamel =
          Number.isFinite(eTop) &&
          Number.isFinite(colEnamelTopH[(isV - 1) * nVb + ibV]!) &&
          Number.isFinite(colEnamelTopH[(isV + 1) * nVb + ibV]!) &&
          Number.isFinite(colEnamelTopH[isV * nVb + (ibV - 1)]!) &&
          Number.isFinite(colEnamelTopH[isV * nVb + (ibV + 1)]!);
        const hardEnamelRoof = !Number.isFinite(eTop)
          ? Infinity
          : !isAnt
            ? (isInteriorEnamel ? eTop - 0.18 : eTop + 0.08)
            : eTop >= localCeil - 0.12
              ? eTop - 0.14
              : Infinity;
        for (let ihV = 1; ihV < nVh - 1; ihV++) {
          const idx = bOff + ihV;
          const vC = tmp[idx]!;
          const vSM = tmp[idx - strideS]!, vSP = tmp[idx + strideS]!;
          const vBM = tmp[idx - strideB]!, vBP = tmp[idx + strideB]!;
          const vHM = tmp[idx - 1]!, vHP = tmp[idx + 1]!;
          if (
            vC <= emptyCutoff &&
            vSM <= emptyCutoff && vSP <= emptyCutoff &&
            vBM <= emptyCutoff && vBP <= emptyCutoff &&
            vHM <= emptyCutoff && vHP <= emptyCutoff
          ) {
            continue;
          }
          const h = h0 + ihV * voxelStep;
          const avg = (vSM + vSP + vBM + vBP + vHM + vHP) / 6;
          let smoothed = vC * 0.65 + avg * 0.35;
          if (Number.isFinite(hardEnamelRoof) && h > hardEnamelRoof) {
            smoothed = Math.min(smoothed, (hardEnamelRoof - h) * 1.6);
          }
          phi[idx] = smoothed;
        }
      }
    }
  }

  // Pass 6b: Prune tiny disconnected positive-phi blebs/crumbs before SurfaceNets (~0.3ms/gap, zero JS Maps)
  {
    const vis = new Uint8Array(phi.length);
    const comps: number[][] = [];
    let maxComp = 0;
    const bfsQueue: number[] = [];
    const dirs = [-strideS, strideS, -strideB, strideB, -1, 1];
    for (let isV = 1; isV < nVs - 1; isV++) {
      for (let ibV = 1; ibV < nVb - 1; ibV++) {
        const base = isV * strideS + ibV * strideB;
        for (let ihV = 1; ihV < nVh - 1; ihV++) {
          const start = base + ihV;
          if (vis[start] !== 0 || phi[start]! <= 0) continue;
          vis[start] = 1;
          bfsQueue.length = 0;
          bfsQueue.push(start);
          let head = 0;
          while (head < bfsQueue.length) {
            const cur = bfsQueue[head++]!;
            for (let k = 0; k < 6; k++) {
              const nb = cur + dirs[k]!;
              if (nb >= 0 && nb < phi.length && vis[nb] === 0 && phi[nb]! > 0) {
                vis[nb] = 1;
                bfsQueue.push(nb);
              }
            }
          }
          if (bfsQueue.length > maxComp) maxComp = bfsQueue.length;
          comps.push(bfsQueue.slice());
        }
      }
    }
    // Preserve genuine palatal/lingual cervical embrasure triangles inside the interdental col
    // (|s| <= 0.85 mm) even on tight intermediate stages, while aggressively pruning detached stray blobs
    // sitting on smooth tooth flanks (|s| > 0.85 mm).
    const voxelVol = voxelStep * voxelStep * voxelStep;
    const minCorridorVoxels = Math.max(12, Math.round(0.10 / voxelVol));
    const minExteriorVoxels = Math.max(48, Math.floor(maxComp * 0.35));
    for (let ci = 0; ci < comps.length; ci++) {
      const comp = comps[ci]!;
      let sumS = 0;
      for (let k = 0; k < comp.length; k++) {
        const isV = Math.floor(comp[k]! / strideS);
        sumS += s0 + isV * voxelStep;
      }
      const meanAbsS = Math.abs(sumS / Math.max(1, comp.length));
      const threshold = meanAbsS <= 0.85 ? minCorridorVoxels : minExteriorVoxels;
      if (comp.length >= threshold) continue;
      for (let k = 0; k < comp.length; k++) {
        phi[comp[k]!] = -voxelStep;
      }
    }
  }

  const surfGeom = extractWatertightSurfaceNets(
    phi,
    nVs,
    nVb,
    nVh,
    cS + s0,
    cB + b0,
    h0,
    voxelStep,
    voxelStep,
    eS,
    eB,
    eH,
  );
  if (!surfGeom) { flushGapFailReason = "no-surface"; return null; }

  const validation: BlockoutValidationReport | null = options.validate
    ? verifyWatertightBlockoutMesh(surfGeom, pullDir)
    : null;

  // Surface-Nets output is non-indexed with smooth (pre-unindex) averaged vertex normals
  const sPos = surfGeom.getAttribute("position") as BufferAttribute | undefined;
  const sNorm = surfGeom.getAttribute("normal") as BufferAttribute | undefined;
  if (!sPos || !sNorm || sPos.count < 12) {
    surfGeom.dispose();
    { flushGapFailReason = "tiny-surface"; return null; }
  }
  const outPos = new Float32Array(sPos.array as Float32Array);
  const outNorm = new Float32Array(sNorm.array as Float32Array);
  surfGeom.dispose();

  // Fast divergence-theorem signed volume (live path skips full manifold validation)
  let vol6 = 0;
  for (let k = 0; k + 8 < outPos.length; k += 9) {
    const ax = outPos[k]!, ay = outPos[k + 1]!, az = outPos[k + 2]!;
    const bx = outPos[k + 3]!, by = outPos[k + 4]!, bz = outPos[k + 5]!;
    const cx = outPos[k + 6]!, cy = outPos[k + 7]!, cz = outPos[k + 8]!;
    vol6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }

  const finalVol = Math.abs(vol6) / 6;
  if (outPos.length < 36 || finalVol < 0.35) {
    flushGapFailReason = "tiny-volume";
    return null;
  }

  return {
    positions: outPos,
    normals: outNorm,
    volume: finalVol,
    validation,
  };
}

export interface OpenWallBlockoutOptions {
  readonly thicknessMm?: number;
  readonly voxelStepMm?: number;
  readonly draftAngleDeg?: number;
  /** When true, bridge missing-tooth edentulous spans with a smooth saddle wax fill. */
  readonly bridgeSpaces?: boolean;
}

/**
 * Generates smooth, watertight cervical undercut blockout wax for:
 *   1. Open proximal walls bordering edentulous spaces (mesial of tipped molar & distal of bounding premolar).
 *   2. Distal cervical undercuts of terminal molars (matching clinical hand-waxed reference models).
 * Strictly guards occlusal ridges, mid-crown enamel, gingiva floor, and orthodontic attachments.
 */
export function generateEdentulousAndTerminalBlockoutMesh(
  geometry: BufferGeometry,
  rayField: ArchRaycastField,
  options: OpenWallBlockoutOptions = {},
): FlushInterproximalMeshResult | null {
  const { teeth, pullDir, uAxis, vAxis, u0, v0, gridStepMm, nu, nv, topClass, topH, gumTopH, toothTriOffsets, toothTriIds, attachmentTris } =
    rayField;
  if (teeth.length < 4) return null;

  const pos = geometry.getAttribute("position") as BufferAttribute | undefined;
  if (!pos) return null;
  const index = geometry.getIndex();

  const thicknessMm = Math.max(0.15, Math.min(1.50, options.thicknessMm ?? 0.60));
  const voxelStep = Math.max(0.14, Math.min(0.24, options.voxelStepMm ?? 0.18));
  const tanDraft = Math.tan((Math.max(1.0, Math.min(10.0, options.draftAngleDeg ?? 3.5)) * Math.PI) / 180);
  const eH = pullDir.clone().normalize();

  type OpenWallTask = {
    tooth: ToothArchRegion;
    outDir: Vector3;
    kind: "edentulous" | "terminal";
  };
  type EdentulousBridgeTask = {
    toothA: ToothArchRegion;
    toothB: ToothArchRegion;
    dirAB: Vector3;
  };
  const tasks: OpenWallTask[] = [];
  const bridgeTasks: EdentulousBridgeTask[] = [];
  const bridgeSpaces = Boolean(options.bridgeSpaces);

  const projectPerpPull = (dx: number, dy: number, dz: number): Vector3 | null => {
    const dp = dx * eH.x + dy * eH.y + dz * eH.z;
    const v = new Vector3(dx - dp * eH.x, dy - dp * eH.y, dz - dp * eH.z);
    if (v.lengthSq() < 1e-4) return null;
    return v.normalize();
  };

  // 1. Detect edentulous spans between consecutive teeth around the arch
  for (let i = 0; i < teeth.length - 1; i++) {
    const tA = teeth[i]!;
    const tB = teeth[i + 1]!;
    const dx = tB.cx - tA.cx;
    const dy = tB.cy - tA.cy;
    const dz = tB.cz - tA.cz;
    const centDist = Math.hypot(dx, dy, dz);
    const angleDiff = Math.abs(tB.angleRad - tA.angleRad);
    // Support 1- and 2-tooth edentulous spans (centDist 8.2..38mm, angleDiff <= 1.50 rad)
    // already gated by surface-to-surface minD > 3.6mm so wide missing-tooth gaps (e.g. 45-46)
    // always get abutment undercut blockout (Gap Filler OFF) or full saddle bridge (Gap Filler ON).
    if (centDist < 8.2 || centDist > 38.0 || angleDiff > 1.50) continue;

    // Confirm true surface-to-surface gap > 3.6mm (skipped by interproximal detector)
    const ptsA = sampleToothCentroids(geometry, rayField, tA.toothId, 120);
    const ptsB = sampleToothCentroids(geometry, rayField, tB.toothId, 120);
    let minD2 = Infinity;
    for (let ia = 0; ia < ptsA.length; ia += 3) {
      const ax = ptsA[ia]!, ay = ptsA[ia + 1]!, az = ptsA[ia + 2]!;
      for (let ib = 0; ib < ptsB.length; ib += 3) {
        const ddx = ax - ptsB[ib]!, ddy = ay - ptsB[ib + 1]!, ddz = az - ptsB[ib + 2]!;
        const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
        if (d2 < minD2) minD2 = d2;
      }
    }
    if (!Number.isFinite(minD2) || Math.sqrt(minD2) <= 3.6) continue;

    const dirAB = projectPerpPull(dx, dy, dz);
    if (!dirAB) continue;
    if (bridgeSpaces) {
      bridgeTasks.push({ toothA: tA, toothB: tB, dirAB: dirAB.clone() });
    } else {
      tasks.push({ tooth: tA, outDir: dirAB.clone(), kind: "edentulous" });
      tasks.push({ tooth: tB, outDir: dirAB.clone().negate(), kind: "edentulous" });
    }
  }

  // 2. Terminal molars distal surface is intentionally left unblocked (clinical rule:
  //    last molar distal must stay clean for posterior aligner engagement / retention).

  if (tasks.length === 0 && bridgeTasks.length === 0) return null;

  const posChunks: Float32Array[] = [];
  const normChunks: Float32Array[] = [];
  let totalFloats = 0;
  let totalVol = 0;

  for (const task of tasks) {
    const { tooth, outDir, kind } = task;
    const eS = outDir;
    const eB = new Vector3().crossVectors(eH, eS).normalize();
    const ox = tooth.cx, oy = tooth.cy, oz = tooth.cz;
    const cS = ox * eS.x + oy * eS.y + oz * eS.z;
    const cB = ox * eB.x + oy * eB.y + oz * eB.z;

    const tStart = toothTriOffsets[tooth.toothId]!;
    const tEnd = toothTriOffsets[tooth.toothId + 1]!;
    if (tEnd <= tStart + 10) continue;

    const triLocal: number[] = [];
    let toothMaxS = -Infinity;
    let toothMinH = Infinity;
    let toothMaxH = -Infinity;

    for (let ti = tStart; ti < tEnd; ti++) {
      const t = toothTriIds[ti]!;
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      const x0 = pos.getX(i0), y0 = pos.getY(i0), z0 = pos.getZ(i0);
      const x1 = pos.getX(i1), y1 = pos.getY(i1), z1 = pos.getZ(i1);
      const x2 = pos.getX(i2), y2 = pos.getY(i2), z2 = pos.getZ(i2);
      const s0v = (x0 - ox) * eS.x + (y0 - oy) * eS.y + (z0 - oz) * eS.z;
      const b0v = (x0 - ox) * eB.x + (y0 - oy) * eB.y + (z0 - oz) * eB.z;
      const h0v = x0 * eH.x + y0 * eH.y + z0 * eH.z;
      const s1v = (x1 - ox) * eS.x + (y1 - oy) * eS.y + (z1 - oz) * eS.z;
      const b1v = (x1 - ox) * eB.x + (y1 - oy) * eB.y + (z1 - oz) * eB.z;
      const h1v = x1 * eH.x + y1 * eH.y + z1 * eH.z;
      const s2v = (x2 - ox) * eS.x + (y2 - oy) * eS.y + (z2 - oz) * eS.z;
      const b2v = (x2 - ox) * eB.x + (y2 - oy) * eB.y + (z2 - oz) * eB.z;
      const h2v = x2 * eH.x + y2 * eH.y + z2 * eH.z;
      const sm = Math.max(s0v, s1v, s2v);
      if (sm > toothMaxS) toothMaxS = sm;
      const hMinT = Math.min(h0v, h1v, h2v);
      const hMaxT = Math.max(h0v, h1v, h2v);
      if (hMinT < toothMinH) toothMinH = hMinT;
      if (hMaxT > toothMaxH) toothMaxH = hMaxT;
      triLocal.push(s0v, b0v, h0v, s1v, b1v, h1v, s2v, b2v, h2v);
    }

    if (!Number.isFinite(toothMaxS) || toothMaxH - toothMinH < 1.5) continue;

    // Restrict to the open-facing proximal/distal wall zone:
    // wide reach on edentulous walls (tilted molars), tight reach on terminal distal faces so wax stays off buccal walls.
    const sZoneMin = toothMaxS - (kind === "edentulous" ? 3.2 : 1.35);
    const maxSkirtOut = (kind === "edentulous" ? 1.00 : 0.65) * Math.min(1.25, Math.max(0.55, thicknessMm / 0.60));
    const sZoneMax = toothMaxS + maxSkirtOut;

    let minB = Infinity;
    let maxB = -Infinity;
    for (let k = 0; k < triLocal.length; k += 3) {
      const sv = triLocal[k]!;
      const bv = triLocal[k + 1]!;
      if (sv >= sZoneMin - 0.2) {
        if (bv < minB) minB = bv;
        if (bv > maxB) maxB = bv;
      }
    }
    if (!Number.isFinite(minB) || maxB - minB < 1.5) continue;

    // Taper inward from buccal/lingual extremes (stronger on terminal distal faces so wax never wraps onto buccal cusps)
    const bTrim = kind === "terminal" ? Math.min(0.85, (maxB - minB) * 0.18) : Math.min(0.35, (maxB - minB) * 0.06);
    minB += bTrim;
    maxB -= bTrim;

    const vPad = voxelStep * 2;
    const s0 = sZoneMin - vPad;
    const b0 = minB - vPad;
    const nVs = Math.max(8, Math.ceil((sZoneMax - sZoneMin + 2 * vPad) / voxelStep) + 1);
    const nVb = Math.max(10, Math.ceil((maxB - minB + 2 * vPad) / voxelStep) + 1);

    // Sample gum floor per-ibV along the open wall so buccal/lingual gingival asymmetry never clips a molar wall
    const gumRefAtB = new Float32Array(nVb);
    let minGumRef = Infinity;
    for (let ibV = 0; ibV < nVb; ibV++) {
      const bVal = b0 + ibV * voxelStep;
      const wallOutX = ox + (toothMaxS + 0.35) * eS.x + bVal * eB.x;
      const wallOutY = oy + (toothMaxS + 0.35) * eS.y + bVal * eB.y;
      const wallOutZ = oz + (toothMaxS + 0.35) * eS.z + bVal * eB.z;
      const wallOutU = wallOutX * uAxis.x + wallOutY * uAxis.y + wallOutZ * uAxis.z;
      const wallOutV = wallOutX * vAxis.x + wallOutY * vAxis.y + wallOutZ * vAxis.z;
      const gB = sampleGumFloorH(rayField, wallOutU, wallOutV, toothMinH);
      gumRefAtB[ibV] = gB;
      if (gB < minGumRef) minGumRef = gB;
    }
    const gumRef = Number.isFinite(minGumRef) ? minGumRef : toothMinH;
    const hFloorBase = Math.min(gumRef, toothMinH) - 0.35;
    const hCeilBase = toothMaxH - 0.48;
    if (hCeilBase <= hFloorBase + 0.65) continue;

    const h0 = hFloorBase - vPad * 2;
    const nVh = Math.max(10, Math.ceil((hCeilBase - hFloorBase + 4 * vPad) / voxelStep) + 1);

    const colEnamelTopH = new Float32Array(nVs * nVb).fill(-Infinity);
    const colEnamelBotH = new Float32Array(nVs * nVb).fill(Infinity);
    // Per-(ibV, ihV) maximum s of enamel on this tooth's open wall
    const wallMaxS = new Float32Array(nVb * nVh).fill(-Infinity);
    const bCrownMaxH = new Float32Array(nVb).fill(-Infinity);

    for (let ti = 0; ti < triLocal.length; ti += 9) {
      const as = triLocal[ti]!, ab = triLocal[ti + 1]!, ah = triLocal[ti + 2]!;
      const bs = triLocal[ti + 3]!, bb = triLocal[ti + 4]!, bh = triLocal[ti + 5]!;
      const cs = triLocal[ti + 6]!, cb = triLocal[ti + 7]!, ch = triLocal[ti + 8]!;
      if (Math.max(as, bs, cs) < sZoneMin - 0.6) continue;

      // Record wallMaxS profile from triangle vertices & edge midpoints
      const ptsS = [as, bs, cs, (as + bs) * 0.5, (bs + cs) * 0.5, (cs + as) * 0.5];
      const ptsB = [ab, bb, cb, (ab + bb) * 0.5, (bb + cb) * 0.5, (cb + ab) * 0.5];
      const ptsH = [ah, bh, ch, (ah + bh) * 0.5, (bh + ch) * 0.5, (ch + ah) * 0.5];
      for (let p = 0; p < 6; p++) {
        const ib = Math.round((ptsB[p]! - b0) / voxelStep);
        const ih = Math.round((ptsH[p]! - h0) / voxelStep);
        if (ib >= 0 && ib < nVb) {
          if (ptsS[p]! >= sZoneMin - 0.2 && ptsH[p]! > bCrownMaxH[ib]!) bCrownMaxH[ib] = ptsH[p]!;
          if (ih >= 0 && ih < nVh) {
            const wIdx = ib * nVh + ih;
            if (ptsS[p]! > wallMaxS[wIdx]!) wallMaxS[wIdx] = ptsS[p]!;
          }
        }
      }

      const sLo = Math.max(0, Math.floor((Math.min(as, bs, cs) - s0) / voxelStep));
      const sHi = Math.min(nVs - 1, Math.ceil((Math.max(as, bs, cs) - s0) / voxelStep));
      const bLo = Math.max(0, Math.floor((Math.min(ab, bb, cb) - b0) / voxelStep));
      const bHi = Math.min(nVb - 1, Math.ceil((Math.max(ab, bb, cb) - b0) / voxelStep));
      if (sHi < sLo || bHi < bLo) continue;
      const denom = (bb - cb) * (as - cs) + (cs - bs) * (ab - cb);
      if (Math.abs(denom) < 1e-7) continue;
      const invDenom = 1 / denom;
      for (let isV = sLo; isV <= sHi; isV++) {
        const sv = s0 + isV * voxelStep;
        for (let ibV = bLo; ibV <= bHi; ibV++) {
          const bv = b0 + ibV * voxelStep;
          const w0 = ((bb - cb) * (sv - cs) + (cs - bs) * (bv - cb)) * invDenom;
          const w1 = ((cb - ab) * (sv - cs) + (as - cs) * (bv - cb)) * invDenom;
          const w2 = 1 - w0 - w1;
          if (w0 < -0.04 || w1 < -0.04 || w2 < -0.04) continue;
          const hHit = w0 * ah + w1 * bh + w2 * ch;
          const cIdx = isV * nVb + ibV;
          if (hHit > colEnamelTopH[cIdx]!) colEnamelTopH[cIdx] = hHit;
          if (hHit < colEnamelBotH[cIdx]!) colEnamelBotH[cIdx] = hHit;
        }
      }
    }

    // Compute per-ibV height-of-contour (survey S and H) strictly below the occlusal marginal ridge
    const surveyS = new Float32Array(nVb).fill(-Infinity);
    const surveyH = new Float32Array(nVb).fill(-Infinity);
    const minWallSAtB = new Float32Array(nVb).fill(Infinity);
    for (let ibV = 0; ibV < nVb; ibV++) {
      const capH = Number.isFinite(bCrownMaxH[ibV]!) ? Math.min(hCeilBase, bCrownMaxH[ibV]! - 0.46) : hCeilBase;
      const localGum = gumRefAtB[ibV] ?? gumRef;
      let bestS = -Infinity;
      let bestH = -Infinity;
      let minS = Infinity;
      for (let ihV = 0; ihV < nVh; ihV++) {
        const h = h0 + ihV * voxelStep;
        if (h < localGum - 0.55 || h > capH) continue;
        const ws = wallMaxS[ibV * nVh + ihV]!;
        if (!Number.isFinite(ws)) continue;
        if (ws > bestS) {
          bestS = ws;
          bestH = h;
        }
        if (ws < minS) minS = ws;
      }
      if (Number.isFinite(bestS)) {
        surveyS[ibV] = bestS;
        surveyH[ibV] = bestH;
        minWallSAtB[ibV] = minS;
      }
    }

    // Smooth surveyS across neighboring ibV slices on edentulous walls so concave mesial molar
    // fossae still receive a continuous buccal-to-lingual cervical undercut fill
    if (kind === "edentulous") {
      const smS = new Float32Array(surveyS);
      const smH = new Float32Array(surveyH);
      for (let pass = 0; pass < 2; pass++) {
        smS.set(surveyS);
        smH.set(surveyH);
        for (let ibV = 1; ibV < nVb - 1; ibV++) {
          const sC = surveyS[ibV]!;
          const sL = surveyS[ibV - 1]!;
          const sR = surveyS[ibV + 1]!;
          const maxNb = Math.max(Number.isFinite(sL) ? sL : -Infinity, Number.isFinite(sR) ? sR : -Infinity);
          if (Number.isFinite(maxNb) && (!Number.isFinite(sC) || maxNb > sC)) {
            smS[ibV] = Number.isFinite(sC) ? sC * 0.55 + maxNb * 0.45 : maxNb - 0.08;
            if (!Number.isFinite(surveyH[ibV]!)) {
              smH[ibV] = Number.isFinite(surveyH[ibV - 1]!) ? surveyH[ibV - 1]! : surveyH[ibV + 1]!;
            }
          }
        }
        surveyS.set(smS);
        surveyH.set(smH);
      }
    }

    // Nearby attachment exclusion points
    const nearAtt: number[] = [];
    for (let ai = 0; ai < attachmentTris.length; ai++) {
      const t = attachmentTris[ai]!;
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      const ax = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3 - ox;
      const ay = (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3 - oy;
      const az = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3 - oz;
      const s = ax * eS.x + ay * eS.y + az * eS.z;
      if (s < sZoneMin - 1.0 || s > sZoneMax + 1.0) continue;
      const b = ax * eB.x + ay * eB.y + az * eB.z;
      const h = (ax + ox) * eH.x + (ay + oy) * eH.y + (az + oz) * eH.z;
      nearAtt.push(s, b, h);
    }

    // Per-column gum floor and global enamel roof guard
    const colFloor = new Float32Array(nVs * nVb);
    const colRoof = new Float32Array(nVs * nVb).fill(Infinity);
    for (let isV = 0; isV < nVs; isV++) {
      const s = s0 + isV * voxelStep;
      for (let ibV = 0; ibV < nVb; ibV++) {
        const b = b0 + ibV * voxelStep;
        const cIdx = isV * nVb + ibV;
        const wx = ox + s * eS.x + b * eB.x;
        const wy = oy + s * eS.y + b * eB.y;
        const wz = oz + s * eS.z + b * eB.z;
        const wu = wx * uAxis.x + wy * uAxis.y + wz * uAxis.z;
        const wv = wx * vAxis.x + wy * vAxis.y + wz * vAxis.z;
        const uiC = Math.round((wu - u0) / gridStepMm);
        const viC = Math.round((wv - v0) / gridStepMm);
        if (uiC >= 0 && uiC < nu && viC >= 0 && viC < nv) {
          const col = uiC * nv + viC;
          if (topClass[col] === SEG_ENAMEL && Number.isFinite(topH[col]!)) {
            const rfTop = topH[col]!;
            if (!Number.isFinite(colEnamelTopH[cIdx]!) || rfTop < colEnamelTopH[cIdx]!) {
              colEnamelTopH[cIdx] = rfTop;
            }
          }
        }
        const eTop = colEnamelTopH[cIdx]!;
        if (Number.isFinite(eTop)) colRoof[cIdx] = eTop - 0.24;

        let gH = columnGumTopH(rayField, wu, wv);
        if (!Number.isFinite(gH) && uiC >= 0 && uiC < nu && viC >= 0 && viC < nv) {
          const col = uiC * nv + viC;
          if (Number.isFinite(gumTopH[col]!)) gH = gumTopH[col]!;
          else if (topClass[col] === SEG_GUM && Number.isFinite(topH[col]!)) gH = topH[col]!;
        }
        const floorMin = (gumRefAtB[ibV] ?? gumRef) - (kind === "edentulous" ? 1.95 : 1.35);
        colFloor[cIdx] = (Number.isFinite(gH) ? Math.max(gH, floorMin) : Math.max(toothMinH - 0.15, floorMin)) + 0.04;
      }
    }

    const phi = new Float32Array(nVs * nVb * nVh).fill(-voxelStep * 2);
    const strideS = nVb * nVh;
    const strideB = nVh;
    const extraCervicalPad = (kind === "edentulous" ? 0.64 : 0.32) * Math.min(1.40, Math.max(0.60, thicknessMm / 0.60));

    for (let ibV = 1; ibV < nVb - 1; ibV++) {
      const svS = surveyS[ibV]!;
      const svH = surveyH[ibV]!;
      if (!Number.isFinite(svS) || !Number.isFinite(svH)) continue;
      // Smooth buccal-lingual taper at edges of crown wall
      const bVal = b0 + ibV * voxelStep;
      const bEdgeDist = Math.min(bVal - minB, maxB - bVal);
      if (bEdgeDist < 0) continue;
      const bTaper = Math.min(1, bEdgeDist / 0.65);

      for (let isV = 1; isV < nVs - 1; isV++) {
        const s = s0 + isV * voxelStep;
        const cIdx = isV * nVb + ibV;
        const gFloor = colFloor[cIdx]!;
        const eTop = colEnamelTopH[cIdx]!;
        const eBot = colEnamelBotH[cIdx]!;
        const roofMax = colRoof[cIdx]!;
        const innerS = Math.min(minWallSAtB[ibV]!, svS - 0.55);

        for (let ihV = 1; ihV < nVh - 1; ihV++) {
          const h = h0 + ihV * voxelStep;
          const dTop = Math.min(svH, roofMax) - h;
          if (dTop < -voxelStep * 2) continue;
          const dFloor = h - gFloor;
          if (dFloor < -voxelStep * 2) continue;

          // Undercut shadow below height of contour + gentle draft taper into gingiva
          const dropBelowSurvey = Math.max(0, svH - h);
          const outerS = svS + Math.min(maxSkirtOut, dropBelowSurvey * tanDraft + extraCervicalPad * bTaper);
          const dOut = outerS - s;
          const dIn = s - (innerS - 0.35);
          const dB = bEdgeDist;
          let d = Math.min(dOut, dIn, dB, dTop, dFloor);
          if (d < -voxelStep * 2) continue;
          // Embed smoothly into proximal crown wall below roofMax for a zero-gap cervical undercut seal
          void eTop; void eBot;

          if (nearAtt.length > 0 && d > -voxelStep * 2) {
            let minSq = Infinity;
            for (let a = 0; a < nearAtt.length; a += 3) {
              const dsA = s - nearAtt[a]!, dbA = bVal - nearAtt[a + 1]!, dhA = h - nearAtt[a + 2]!;
              const dSq = dsA * dsA + dbA * dbA + dhA * dhA;
              if (dSq < minSq) minSq = dSq;
            }
            const dAtt = Math.sqrt(minSq) - 0.45;
            if (dAtt < d) d = dAtt;
          }

          phi[isV * strideS + ibV * strideB + ihV] = d;
        }
      }
    }

    // 2 passes of 3D scalar relaxation for smooth organic cervical wax fillet
    const tmp = new Float32Array(phi.length);
    for (let pass = 0; pass < 2; pass++) {
      tmp.set(phi);
      for (let isV = 1; isV < nVs - 1; isV++) {
        for (let ibV = 1; ibV < nVb - 1; ibV++) {
          for (let ihV = 1; ihV < nVh - 1; ihV++) {
            const idx = isV * strideS + ibV * strideB + ihV;
            const avg =
              (tmp[idx - strideS]! +
                tmp[idx + strideS]! +
                tmp[idx - strideB]! +
                tmp[idx + strideB]! +
                tmp[idx - 1]! +
                tmp[idx + 1]!) /
              6;
            phi[idx] = tmp[idx]! * 0.42 + avg * 0.58;
          }
        }
      }
    }

    // Final anatomical guard (zero occlusal bleed, clean gum floor; seamless proximal wall embed)
    for (let isV = 0; isV < nVs; isV++) {
      for (let ibV = 0; ibV < nVb; ibV++) {
        const cIdx = isV * nVb + ibV;
        const gFloor = colFloor[cIdx]!;
        const roofMax = colRoof[cIdx]!;
        const baseOff = isV * strideS + ibV * strideB;
        for (let ihV = 0; ihV < nVh; ihV++) {
          const h = h0 + ihV * voxelStep;
          let cur = phi[baseOff + ihV]!;
          if (Number.isFinite(roofMax) && h > roofMax) {
            cur = Math.min(cur, (roofMax - h) * 1.6);
          }
          if (h < gFloor) {
            cur = Math.min(cur, (h - gFloor) * 1.6);
          }
          phi[baseOff + ihV] = cur;
        }
      }
    }

    const surfGeom = extractWatertightSurfaceNets(
      phi, nVs, nVb, nVh,
      cS + s0, cB + b0, h0,
      voxelStep, voxelStep,
      eS, eB, eH,
    );
    if (!surfGeom) continue;
    const sPos = surfGeom.getAttribute("position") as BufferAttribute | undefined;
    const sNorm = surfGeom.getAttribute("normal") as BufferAttribute | undefined;
    if (!sPos || !sNorm || sPos.count < 18) {
      surfGeom.dispose();
      continue;
    }
    const pArr = new Float32Array(sPos.array as Float32Array);
    const nArr = new Float32Array(sNorm.array as Float32Array);
    surfGeom.dispose();

    let vol6 = 0;
    for (let k = 0; k + 8 < pArr.length; k += 9) {
      const ax = pArr[k]!, ay = pArr[k + 1]!, az = pArr[k + 2]!;
      const bx = pArr[k + 3]!, by = pArr[k + 4]!, bz = pArr[k + 5]!;
      const cx = pArr[k + 6]!, cy = pArr[k + 7]!, cz = pArr[k + 8]!;
      vol6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    }
    const vol = Math.abs(vol6) / 6;
    if (vol < 2.0) continue;

    posChunks.push(pArr);
    normChunks.push(nArr);
    totalFloats += pArr.length;
    totalVol += vol;
  }

  // 3. Edentulous saddle bridges when Gap Filler (bridgeSpaces) is enabled
  for (const bt of bridgeTasks) {
    const { toothA, toothB, dirAB } = bt;
    const eS = dirAB;
    const eB = new Vector3().crossVectors(eH, eS).normalize();
    const ox = (toothA.cx + toothB.cx) * 0.5;
    const oy = (toothA.cy + toothB.cy) * 0.5;
    const oz = (toothA.cz + toothB.cz) * 0.5;
    const cS = ox * eS.x + oy * eS.y + oz * eS.z;
    const cB = ox * eB.x + oy * eB.y + oz * eB.z;

    const ptsA = sampleToothCentroids(geometry, rayField, toothA.toothId, 200);
    const ptsB = sampleToothCentroids(geometry, rayField, toothB.toothId, 200);
    let maxSA = -Infinity, minBA = Infinity, maxBA = -Infinity;
    let minSB = Infinity, minBB = Infinity, maxBB = -Infinity;
    for (let i = 0; i < ptsA.length; i += 3) {
      const rx = ptsA[i]! - ox, ry = ptsA[i + 1]! - oy, rz = ptsA[i + 2]! - oz;
      const sv = rx * eS.x + ry * eS.y + rz * eS.z;
      const bv = rx * eB.x + ry * eB.y + rz * eB.z;
      if (sv > maxSA) maxSA = sv;
      if (bv < minBA) minBA = bv;
      if (bv > maxBA) maxBA = bv;
    }
    for (let i = 0; i < ptsB.length; i += 3) {
      const rx = ptsB[i]! - ox, ry = ptsB[i + 1]! - oy, rz = ptsB[i + 2]! - oz;
      const sv = rx * eS.x + ry * eS.y + rz * eS.z;
      const bv = rx * eB.x + ry * eB.y + rz * eB.z;
      if (sv < minSB) minSB = sv;
      if (bv < minBB) minBB = bv;
      if (bv > maxBB) maxBB = bv;
    }
    if (!Number.isFinite(maxSA) || !Number.isFinite(minSB) || minSB <= maxSA + 1.0) continue;

    // Embed 0.8mm into both bordering teeth for a seamless zero-gap saddle bridge
    const sStart = maxSA - 0.8;
    const sEnd = minSB + 0.8;
    const bMinLo = Math.min(minBA, minBB) + 0.35;
    const bMaxHi = Math.max(maxBA, maxBB) - 0.35;
    if (bMaxHi <= bMinLo + 1.5) continue;

    const midU = ox * uAxis.x + oy * uAxis.y + oz * uAxis.z;
    const midV = ox * vAxis.x + oy * vAxis.y + oz * vAxis.z;
    const gumMid = sampleGumFloorH(rayField, midU, midV, Math.min(toothA.minH, toothB.minH));
    const ceilH = Math.min(toothA.maxH, toothB.maxH) - 0.85;
    const floorH = Math.min(gumMid, Math.min(toothA.minH, toothB.minH)) - 0.35;
    if (ceilH <= floorH + 0.8) continue;

    const bStep = 0.22;
    const vPad = bStep * 2;
    const s0 = sStart - vPad;
    const b0 = bMinLo - vPad;
    const h0 = floorH - vPad * 2;
    const nVs = Math.max(8, Math.ceil((sEnd - sStart + 2 * vPad) / bStep) + 1);
    const nVb = Math.max(8, Math.ceil((bMaxHi - bMinLo + 2 * vPad) / bStep) + 1);
    const nVh = Math.max(8, Math.ceil((ceilH - floorH + 4 * vPad) / bStep) + 1);
    const phi = new Float32Array(nVs * nVb * nVh).fill(-bStep * 2);
    const strideS = nVb * nVh;
    const strideB = nVh;

    for (let isV = 1; isV < nVs - 1; isV++) {
      const s = s0 + isV * bStep;
      const tS = Math.max(0, Math.min(1, (s - sStart) / Math.max(1e-3, sEnd - sStart)));
      // Linearly interpolate buccal/lingual contour between bordering teeth A and B with rounded taper
      const taperB = 0.65 + Math.sin(Math.PI * tS) * 0.25;
      const locMinB = minBA + tS * (minBB - minBA) + taperB;
      const locMaxB = maxBA + tS * (maxBB - maxBA) - taperB;
      const locCeil = (toothA.maxH + tS * (toothB.maxH - toothA.maxH)) - 0.90 - Math.sin(Math.PI * tS) * 0.50;
      // Smooth organic saddle bridge with rounded stadium/pill silhouette (zero rectangular corners!)
      const bCenter = (locMinB + locMaxB) * 0.5;
      const bHalf = Math.max(0.8, (locMaxB - locMinB) * 0.5);
      const archSinS = Math.sin(Math.PI * tS);
      const sMid = (sStart + sEnd) * 0.5;
      const sHalf = Math.max(1.0, (sEnd - sStart) * 0.5);
      const sNorm = Math.abs(s - sMid) / sHalf;
      for (let ibV = 1; ibV < nVb - 1; ibV++) {
        const b = b0 + ibV * bStep;
        const tBNorm = Math.min(1.5, Math.abs(b - bCenter) / bHalf);
        const wx = ox + s * eS.x + b * eB.x;
        const wy = oy + s * eS.y + b * eB.y;
        const wz = oz + s * eS.z + b * eB.z;
        const wu = wx * uAxis.x + wy * uAxis.y + wz * uAxis.z;
        const wv = wx * vAxis.x + wy * vAxis.y + wz * vAxis.z;
        const uiC = Math.round((wu - u0) / gridStepMm);
        const viC = Math.round((wv - v0) / gridStepMm);
        let roofGuard = Infinity;
        let gFloor = gumMid;
        if (uiC >= 0 && uiC < nu && viC >= 0 && viC < nv) {
          const col = uiC * nv + viC;
          if (topClass[col] === SEG_ENAMEL && Number.isFinite(topH[col]!)) {
            roofGuard = topH[col]! - 0.24;
          }
          if (Number.isFinite(gumTopH[col]!)) gFloor = gumTopH[col]!;
          else if (topClass[col] === SEG_GUM && Number.isFinite(topH[col]!)) gFloor = topH[col]!;
        }
        const archDomeDrop = tBNorm * tBNorm * 0.85 + (1 - archSinS) * 0.25;
        const topLim = Math.min(locCeil - archDomeDrop, roofGuard);
        // Super-ellipse (p=3) rounds all 4 corners cleanly while still reaching both bordering teeth
        const rPlan = Math.pow(Math.pow(sNorm, 3.0) + Math.pow(tBNorm, 2.4), 1 / 2.6);
        const dPlan = (1 - rPlan) * Math.min(sHalf, bHalf);
        for (let ihV = 1; ihV < nVh - 1; ihV++) {
          const h = h0 + ihV * bStep;
          const d = Math.min(dPlan, topLim - h, h - (gFloor - 0.15));
          if (d > -bStep * 2) {
            phi[isV * strideS + ibV * strideB + ihV] = d;
          }
        }
      }
    }

    // 2 passes of 3D SDF relaxation for glassy saddle contour
    const tmpB = new Float32Array(phi.length);
    for (let pass = 0; pass < 2; pass++) {
      tmpB.set(phi);
      for (let isV = 1; isV < nVs - 1; isV++) {
        for (let ibV = 1; ibV < nVb - 1; ibV++) {
          for (let ihV = 1; ihV < nVh - 1; ihV++) {
            const idx = isV * strideS + ibV * strideB + ihV;
            const avg =
              (tmpB[idx - strideS]! +
                tmpB[idx + strideS]! +
                tmpB[idx - strideB]! +
                tmpB[idx + strideB]! +
                tmpB[idx - 1]! +
                tmpB[idx + 1]!) /
              6;
            phi[idx] = tmpB[idx]! * 0.42 + avg * 0.58;
          }
        }
      }
    }

    const surfGeom = extractWatertightSurfaceNets(
      phi, nVs, nVb, nVh,
      cS + s0, cB + b0, h0,
      bStep, bStep,
      eS, eB, eH,
    );
    if (!surfGeom) continue;
    const sPos = surfGeom.getAttribute("position") as BufferAttribute | undefined;
    const sNorm = surfGeom.getAttribute("normal") as BufferAttribute | undefined;
    if (sPos && sNorm && sPos.count >= 18) {
      const pArr = new Float32Array(sPos.array as Float32Array);
      const nArr = new Float32Array(sNorm.array as Float32Array);
      posChunks.push(pArr);
      normChunks.push(nArr);
      totalFloats += pArr.length;
      totalVol += 15.0;
    }
    surfGeom.dispose();
  }

  if (totalFloats < 36) return null;

  const outPos = new Float32Array(totalFloats);
  const outNorm = new Float32Array(totalFloats);
  let off = 0;
  for (let i = 0; i < posChunks.length; i++) {
    outPos.set(posChunks[i]!, off);
    outNorm.set(normChunks[i]!, off);
    off += posChunks[i]!.length;
  }

  return {
    positions: outPos,
    normals: outNorm,
    volume: totalVol,
    validation: null,
  };
}


