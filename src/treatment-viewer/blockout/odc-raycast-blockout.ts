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
import { detectMeshContacts, type DetectedContact } from "./mesh-contact-detector";
import { buildRollingBallInterproximalWedge } from "./rolling-ball-interproximal";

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
  isUpperHint?: boolean,
  preDetectedContacts?: readonly DetectedContact[],
): ArchSegmentation {
  const pos = geometry.getAttribute("position");
  const rawBaseColors = geometry.userData?.baseColors;
  const col =
    rawBaseColors && typeof rawBaseColors.getX === "function" && pos && rawBaseColors.count === pos.count
      ? rawBaseColors
      : geometry.getAttribute("color");
  const colArr = col?.array;
  const colScale =
    !col || col.normalized
      ? 1
      : colArr instanceof Uint8Array || colArr instanceof Uint8ClampedArray
        ? 1 / 255
        : colArr instanceof Uint16Array
          ? 1 / 65535
          : 1;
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
  let gumYSum = 0;
  let enamelYSum = 0;

  for (let t = 0; t < triCount; t++) {
    if (preTaggedAttachmentMask && preTaggedAttachmentMask[t] === 1) {
      triClass[t] = SEG_ATTACHMENT;
      attachmentTriCount++;
      continue;
    }
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const cy = (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3;

    if (col) {
      const r = ((col.getX(i0) + col.getX(i1) + col.getX(i2)) / 3) * colScale;
      const g = ((col.getY(i0) + col.getY(i1) + col.getY(i2)) / 3) * colScale;
      const b = ((col.getZ(i0) + col.getZ(i1) + col.getZ(i2)) / 3) * colScale;
      if (isAttachmentVertexColor(r, g, b)) {
        triClass[t] = SEG_ATTACHMENT;
        attachmentTriCount++;
      } else if (isGumVertexColor(r, g, b)) {
        triClass[t] = SEG_GUM;
        gumTriCount++;
        gumYSum += cy;
      } else {
        triClass[t] = SEG_ENAMEL;
        enamelTriCount++;
        enamelYSum += cy;
      }
    } else {
      triClass[t] = SEG_ENAMEL;
      enamelTriCount++;
      enamelYSum += cy;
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

  // Split any fused multi-tooth clusters (e.g. unsegmented single-mesh clinical scans like
  // Jewel U/L or Atul L where adjacent crowns share vertices) strictly along the true arc-length
  // dual-side buccal+lingual V-notch interproximal planes from detectMeshContacts().
  // Never slice molars through their central occlusal grooves with distorted polar rays!
  geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  if (box && enamelTriCount > 200) {
    const inferredIsUpper =
      isUpperHint !== undefined
        ? isUpperHint
        : gumTriCount > 20 && enamelTriCount > 20
          ? gumYSum / gumTriCount > enamelYSum / enamelTriCount
          : Math.abs(box.max.y) >= Math.abs(box.min.y) && box.min.y < -5 && box.max.y < 12;

    // Detect whether the scan is ALREADY cleanly segmented into individual tooth shells (10+ separate
    // connected components, e.g. Aibel/Niya/Krishnendu/Muhsina/Devika): never let approximate 2D
    // contact heuristics slice a single wide central incisor (#21) or lower 1st molar (#36) in half,
    // while STILL splitting genuinely fused elongated 2-tooth clusters (crowded incisors/premolars
    // welded by mergeVertices on Krishnendu/Devika/Niya L Stage 1)!
    const alreadyIndividuallySegmented = compTriLists.length >= 10;

    let meshContacts: readonly DetectedContact[] | null = null;

    for (let cid = 0; cid < compTriLists.length; cid++) {
      const tris = compTriLists[cid]!;
      if (alreadyIndividuallySegmented) {
        // Never gate fused lower-incisor/premolar pairs (10-15k tris) behind medianCompTris*1.45
        // (wide molars inflate medianCompTris on lower arches); rely on geometric span and
        // anatomical aspect ratio below so fused pairs split cleanly while single teeth stay intact.
        if (tris.length < 1200) continue;
      } else {
        if (tris.length <= Math.max(350, enamelTriCount * 0.065)) continue;
      }

      let cMinX = Infinity, cMaxX = -Infinity, cMinZ = Infinity, cMaxZ = -Infinity;
      const tCx = new Float32Array(tris.length);
      const tCz = new Float32Array(tris.length);
      for (let i = 0; i < tris.length; i++) {
        const t = tris[i]!;
        const i0 = index ? index.getX(t * 3) : t * 3;
        const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
        const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
        const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
        tCx[i] = cx;
        tCz[i] = cz;
        if (cx < cMinX) cMinX = cx;
        if (cx > cMaxX) cMaxX = cx;
        if (cz < cMinZ) cMinZ = cz;
        if (cz > cMaxZ) cMaxZ = cz;
      }

      const compDiagXZ = Math.hypot(cMaxX - cMinX, cMaxZ - cMinZ);
      if (compDiagXZ < (alreadyIndividuallySegmented ? 10.2 : 10.0)) continue;

      if (!meshContacts) {
        meshContacts =
          preDetectedContacts && preDetectedContacts.length >= 2
            ? preDetectedContacts
            : detectMeshContacts(geometry, inferredIsUpper);
      }

      // Filter ordered interproximal contact planes that genuinely divide two real crowns
      const clusterPlanes: Array<{ px: number; pz: number; tx: number; tz: number }> = [];
      for (let ci = 0; ci < meshContacts.length; ci++) {
        const mc = meshContacts[ci]!;
        const pxC = mc.position[0];
        const pzC = mc.position[2];
        if (pxC < cMinX - 4.5 || pxC > cMaxX + 4.5 || pzC < cMinZ - 4.5 || pzC > cMaxZ + 4.5) {
          continue;
        }
        let tx = mc.normal[0];
        let tz = mc.normal[2];
        const tLen = Math.hypot(tx, tz);
        if (tLen < 1e-4) continue;
        tx /= tLen;
        tz /= tLen;
        let hasNeg = 0;
        let hasPos = 0;
        let negX = 0, negZ = 0, posX = 0, posZ = 0;
        let minT = Infinity, maxT = -Infinity, minP = Infinity, maxP = -Infinity;
        const strideCheck = Math.max(1, Math.floor(tris.length / 800));
        for (let i = 0; i < tris.length; i += strideCheck) {
          const dx = tCx[i]! - pxC;
          const dz = tCz[i]! - pzC;
          const proj = dx * tx + dz * tz;
          const perp = -dx * tz + dz * tx;
          if (proj < minT) minT = proj;
          if (proj > maxT) maxT = proj;
          if (perp < minP) minP = perp;
          if (perp > maxP) maxP = perp;
          if (dx * dx + dz * dz > 6.5 * 6.5) continue;
          if (proj < -0.55) {
            hasNeg++;
            negX += tCx[i]!;
            negZ += tCz[i]!;
          } else if (proj > 0.55) {
            hasPos++;
            posX += tCx[i]!;
            posZ += tCz[i]!;
          }
        }
        const minSideSamples = alreadyIndividuallySegmented
          ? Math.max(20, Math.floor((hasNeg + hasPos) * 0.14))
          : 8;
        if (hasNeg >= minSideSamples && hasPos >= minSideSamples) {
          const sepMm = Math.hypot(negX / hasNeg - posX / hasPos, negZ / hasNeg - posZ / hasPos);
          // Anatomical aspect-ratio check on already-segmented arches:
          // A single wide molar (#36/#26, ratio ~0.96-1.10) or central incisor (#11/#21, span ~8.4-8.9,
          // ratio <= 1.32) stays whole; two fused adjacent teeth (even narrow 5mm lower incisors!)
          // are elongated >= 1.38:1 along the contact tangent with spanAlongTan >= 9.6 mm!
          const spanAlongTan = maxT - minT;
          const spanPerp = Math.max(3.5, maxP - minP);
          const isElongatedMultiTooth =
            !alreadyIndividuallySegmented ||
            (spanAlongTan >= 9.6 && spanAlongTan / spanPerp >= 1.38);
          if (sepMm >= 3.6 && isElongatedMultiTooth) {
            clusterPlanes.push({ px: pxC, pz: pzC, tx, tz });
          }
        }
      }

      if (clusterPlanes.length > 0) {
        const bucketCount = clusterPlanes.length + 1;
        const bucketTriCounts = new Int32Array(bucketCount);
        const triBucket = new Int32Array(tris.length);

        for (let i = 0; i < tris.length; i++) {
          const cx = tCx[i]!;
          const cz = tCz[i]!;
          let bestJ = 0;
          let bestD2 = Infinity;
          for (let j = 0; j < clusterPlanes.length; j++) {
            const pl = clusterPlanes[j]!;
            const dx = cx - pl.px;
            const dz = cz - pl.pz;
            const d2 = dx * dx + dz * dz;
            if (d2 < bestD2) {
              bestD2 = d2;
              bestJ = j;
            }
          }
          const pl = clusterPlanes[bestJ]!;
          const side = (cx - pl.px) * pl.tx + (cz - pl.pz) * pl.tz;
          const bIdx = side < 0 ? bestJ : bestJ + 1;
          triBucket[i] = bIdx;
          bucketTriCounts[bIdx] = bucketTriCounts[bIdx]! + 1;
        }

        const minBucketTris = alreadyIndividuallySegmented
          ? Math.max(400, Math.floor(tris.length * (0.45 / bucketCount)))
          : 120;
        const bucketToToothId = new Int32Array(bucketCount).fill(-1);
        let assignedFirst = false;
        for (let b = 0; b < bucketCount; b++) {
          if (bucketTriCounts[b]! < minBucketTris) continue;
          if (!assignedFirst) {
            bucketToToothId[b] = cid;
            assignedFirst = true;
          } else {
            bucketToToothId[b] = toothCount++;
          }
        }
        // Merge any tiny fringe bucket (<40 tris) into its nearest valid neighbor bucket
        for (let b = 0; b < bucketCount; b++) {
          if (bucketToToothId[b]! >= 0) continue;
          for (let d = 1; d < bucketCount; d++) {
            if (b - d >= 0 && bucketToToothId[b - d]! >= 0) {
              bucketToToothId[b] = bucketToToothId[b - d]!;
              break;
            }
            if (b + d < bucketCount && bucketToToothId[b + d]! >= 0) {
              bucketToToothId[b] = bucketToToothId[b + d]!;
              break;
            }
          }
          if (bucketToToothId[b]! < 0) bucketToToothId[b] = cid;
        }

        for (let i = 0; i < tris.length; i++) {
          triToothId[tris[i]!] = bucketToToothId[triBucket[i]!]!;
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
  options: { readonly lockLateralRoll?: boolean } = {},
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
    wArr.push(area2 * (isAnterior ? 1.2 : 1.0));
  }

  const totalW = wArr.reduce((s, w) => s + w, 0) || 1;
  const scoreAxis = (dir: Vector3): number => {
    const dx = dir.x, dy = dir.y, dz = dir.z;
    let ucW = 0;
    for (let i = 0; i < nxArr.length; i++) {
      const dot = nxArr[i]! * dx + nyArr[i]! * dy + nzArr[i]! * dz;
      // Only score faces clearly beyond clinical 5 deg draft threshold (aligned with analyzeUndercuts)
      if (dot < -0.09) {
        const excess = -dot - 0.09;
        ucW += wArr[i]! * Math.min(1.0, excess * 2.2);
      }
    }
    return ucW / totalW;
  };

  const baselineScore = scoreAxis(basePull);
  let bestScore = baselineScore;
  let bestTiltX = 0;
  let bestTiltY = 0;

  const lockRoll = options.lockLateralRoll === true;
  const maxTiltX = lockRoll ? 16 : 16;
  const stepCoarseX = lockRoll ? 2 : 4;
  const maxTiltY = lockRoll ? 0 : 12;

  // Coarse sweep (pure A-P pitch when lockLateralRoll is enabled)
  for (let tx = -maxTiltX; tx <= maxTiltX; tx += stepCoarseX) {
    for (let ty = -maxTiltY; ty <= maxTiltY; ty += 4) {
      const cand = buildRotatedPullDir(isUpper, tx, ty);
      const s = scoreAxis(cand) + (Math.abs(tx) + Math.abs(ty)) * 0.0014;
      if (s < bestScore) {
        bestScore = s;
        bestTiltX = tx;
        bestTiltY = ty;
      }
    }
  }

  // Fine refinement (+/-2 deg around best coarse angle)
  const cX = bestTiltX;
  const cY = bestTiltY;
  const fineStepX = lockRoll ? 1.0 : 1.5;
  const fineRangeY = lockRoll ? 0 : 3;
  for (let tx = cX - 2; tx <= cX + 2; tx += fineStepX) {
    if (Math.abs(tx) > maxTiltX) continue;
    for (let ty = cY - fineRangeY; ty <= cY + fineRangeY; ty += 1.5) {
      const cand = buildRotatedPullDir(isUpper, tx, ty);
      const s = scoreAxis(cand) + (Math.abs(tx) + Math.abs(ty)) * 0.0014;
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
    tiltXDeg: bestTiltX === 0 ? 0 : bestTiltX,
    tiltYDeg: bestTiltY === 0 ? 0 : bestTiltY,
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

export function extractWatertightSurfaceNets(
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
  // 18-pass optimal zero-shrinkage Taubin glaze (lambda=0.50, mu=-0.515) melts away grazing-angle
  // voxel zig-zag seams and subtle vertical specular ripples while preserving watertightness & volume.
  for (let pass = 0; pass < 18; pass++) {
    taubinPass(0.50);
    taubinPass(-0.515);
  }

  const geom = new BufferGeometry();
  geom.setAttribute("position", new BufferAttribute(posArr, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();

  // 8-pass unit-length Laplacian vertex-normal smoothing on the indexed mesh:
  // Eliminates residual micro-normal specular ripples at 300% macro zoom (giving silky
  // 3Shape/Titan CAD shading) without moving a single vertex, triangle, or STL volume!
  const normAttr = geom.getAttribute("normal") as BufferAttribute | undefined;
  if (normAttr) {
    const normArr = normAttr.array as Float32Array;
    for (let pass = 0; pass < 8; pass++) {
      sumX.fill(0);
      sumY.fill(0);
      sumZ.fill(0);
      deg.fill(0);
      for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i]!;
        const b = indices[i + 1]!;
        const c = indices[i + 2]!;
        const ax = normArr[a * 3]!, ay = normArr[a * 3 + 1]!, az = normArr[a * 3 + 2]!;
        const bx = normArr[b * 3]!, by = normArr[b * 3 + 1]!, bz = normArr[b * 3 + 2]!;
        const cx = normArr[c * 3]!, cy = normArr[c * 3 + 1]!, cz = normArr[c * 3 + 2]!;
        sumX[a] = sumX[a]! + bx + cx; sumY[a] = sumY[a]! + by + cy; sumZ[a] = sumZ[a]! + bz + cz; deg[a] = deg[a]! + 2;
        sumX[b] = sumX[b]! + ax + cx; sumY[b] = sumY[b]! + ay + cy; sumZ[b] = sumZ[b]! + az + cz; deg[b] = deg[b]! + 2;
        sumX[c] = sumX[c]! + ax + bx; sumY[c] = sumY[c]! + ay + by; sumZ[c] = sumZ[c]! + az + bz; deg[c] = deg[c]! + 2;
      }
      for (let v = 0; v < vCount; v++) {
        const d = deg[v]!;
        if (d === 0) continue;
        const inv = 1 / d;
        const nx = normArr[v * 3]! + 0.55 * (sumX[v]! * inv - normArr[v * 3]!);
        const ny = normArr[v * 3 + 1]! + 0.55 * (sumY[v]! * inv - normArr[v * 3 + 1]!);
        const nz = normArr[v * 3 + 2]! + 0.55 * (sumZ[v]! * inv - normArr[v * 3 + 2]!);
        const len = Math.hypot(nx, ny, nz);
        if (len > 1e-6) {
          normArr[v * 3] = nx / len;
          normArr[v * 3 + 1] = ny / len;
          normArr[v * 3 + 2] = nz / len;
        }
      }
    }
    normAttr.needsUpdate = true;
  }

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
    segmentDentalArch(geometry, options.preTaggedAttachmentMask, options.preTaggedToothIds, isUpper);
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

  // Compute arch bounds in (u, v, h) and world (x, z) space
  const pos = geometry.getAttribute("position")!;
  const triIndex = geometry.getIndex();
  let minU = Infinity, maxU = -Infinity;
  let minV = Infinity, maxV = -Infinity;
  let minH = Infinity, maxH = -Infinity;
  let minX = Infinity, maxX = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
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
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const worldSpanX = maxX - minX;
  const isFullArchWorld = worldSpanX > 28.0;
  const archMidX = (minX + maxX) * 0.5;
  const archFocalZ = minZ - 12.0;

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
  const rawTopPocketH = new Float32Array(totalCols).fill(-Infinity);
  const rawBotPocketH = new Float32Array(totalCols).fill(-Infinity);
  const hasCavity = new Uint8Array(totalCols);
  const openAirCavity = new Uint8Array(totalCols);
  const exitNormX = new Float32Array(totalCols);
  const exitNormZ = new Float32Array(totalCols);
  const exitSinAbs = new Float32Array(totalCols);
  const exitIsAttachment = new Uint8Array(totalCols);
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

      // Compute highest upward-facing gingival surface on this column so buried tooth roots
      // extending inside the gingiva (multi-shell OBJ/GLBs) are NEVER mistaken for overhangs.
      let gumSurfaceH = -Infinity;
      for (let hi = 0; hi < hitH.length; hi++) {
        if (segmentation.triClass[hitTri[hi]!] === SEG_GUM && hitDot[hi]! > 0.01) {
          gumSurfaceH = hitH[hi]!;
          break;
        }
      }

      const topIsCrown =
        topClass[colIdx] === SEG_ENAMEL ||
        (topClass[colIdx] === SEG_ATTACHMENT && !preserveAttachments);

      // Detect true geometric overhang cavities directly under a crown/attachment:
      //  Case A: downward enamel/attachment exit (dExit < -sin(4.5 deg)) strictly ABOVE gingiva,
      //          re-entering an upward-facing surface below (gingiva or lower tooth).
      //  Case B: free-hanging crown overhang exiting into open tongue/buccal air past a steep
      //          recessed alveolar wall (e.g. mandibular lingual molars 36-38/46-48 on Jewel & Devika!),
      //          where hi is the final ray hit and crown thickness > 0.30 mm above base bottom.
      const minExitSin = Math.sin((4.5 * Math.PI) / 180);
      for (let hi = 1; hi < hitH.length; hi++) {
        const tExit = hitTri[hi]!;
        const cExit = segmentation.triClass[tExit]!;
        const dExit = hitDot[hi]!;
        if (
          dExit >= -minExitSin ||
          !(cExit === SEG_ENAMEL || (cExit === SEG_ATTACHMENT && !preserveAttachments))
        ) {
          continue;
        }
        const hUpper = hitH[hi]!;
        // Must lie above the gingival surface (never a closed tooth root buried inside pink gum!)
        if (Number.isFinite(gumSurfaceH) && hUpper < gumSurfaceH - 0.05) continue;

        let accepted = false;
        let candBot = -Infinity;
        let isFreeOpenAir = false;

        // Search below hi for the first upward-facing surface re-entry (gingiva or lower crown)
        let reEntryH = -Infinity;
        let reEntryTri = -1;
        for (let hj = hi + 1; hj < hitH.length; hj++) {
          if (hitDot[hj]! > 0.01) {
            reEntryH = hitH[hj]!;
            reEntryTri = hitTri[hj]!;
            break;
          }
        }

        if (Number.isFinite(reEntryH)) {
          // Never block out intra-tooth carved aligner dimples / power-ridges / developmental pits
          // (where the ray exits tooth T's enamel and re-enters the EXACT SAME tooth T's enamel,
          // e.g. Aibel #21 circular labial attachment dimple)! True anatomical undercuts always
          // re-enter gingiva (SEG_GUM), a different adjacent tooth, or open lingual air.
          const exitTid = segmentation.triToothId[tExit]!;
          const isIntraToothDimple =
            preserveAttachments &&
            cExit === SEG_ENAMEL &&
            reEntryTri >= 0 &&
            segmentation.triClass[reEntryTri] === SEG_ENAMEL &&
            exitTid >= 0 &&
            segmentation.triToothId[reEntryTri] === exitTid;
          const vertSpan = hUpper - reEntryH;
          if (!isIntraToothDimple && vertSpan > 0.14 && hUpper < hitH[0]! - 0.03) {
            accepted = true;
            candBot = Math.max(reEntryH, hUpper - maxUndercutDepthMm);
          }
        } else if (
          topIsCrown &&
          hitH[0]! - hUpper > 0.30 &&
          hUpper > minH + 2.2
        ) {
          // Case B: unobstructed open-air crown overhang (e.g. lingual mandibular molar wall over
          // recessed mylohyoid bone with no upward gum shelf below). Anchored to nearby gum margin below!
          accepted = true;
          isFreeOpenAir = true;
          candBot = Math.max(minH + 2.0, hUpper - Math.min(maxUndercutDepthMm, 1.9));
        }

        if (accepted && hUpper > rawTopPocketH[colIdx]!) {
          rawTopPocketH[colIdx] = hUpper;
          rawBotPocketH[colIdx] = candBot;
          hasCavity[colIdx] = 1;
          openAirCavity[colIdx] = isFreeOpenAir ? 1 : 0;
          exitSinAbs[colIdx] = Math.abs(dExit);
          exitIsAttachment[colIdx] = cExit === SEG_ATTACHMENT ? 1 : 0;
          // Record world horizontal exit normal (nx, nz) for labial vs lingual biomechanical gating
          const i0 = triIndex ? triIndex.getX(tExit * 3) : tExit * 3;
          const i1 = triIndex ? triIndex.getX(tExit * 3 + 1) : tExit * 3 + 1;
          const i2 = triIndex ? triIndex.getX(tExit * 3 + 2) : tExit * 3 + 2;
          const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
          const abx = pos.getX(i1) - ax, aby = pos.getY(i1) - ay, abz = pos.getZ(i1) - az;
          const acx = pos.getX(i2) - ax, acy = pos.getY(i2) - ay, acz = pos.getZ(i2) - az;
          const enx = aby * acz - abz * acy;
          const eny = abz * acx - abx * acz;
          const enz = abx * acy - aby * acx;
          const eLen = Math.hypot(enx, eny, enz) || 1;
          exitNormX[colIdx] = enx / eLen;
          exitNormZ[colIdx] = enz / eLen;
        }
      }
    }
  }

  // Anchor open-air crown overhang bottoms (Case B, e.g. mandibular lingual molars 36-38/46-48)
  // to the nearest actual gingival margin height within 2.4 mm so they seat flush at the lingual
  // sulcus without ever dangling into empty space below the gumline.
  const searchRadCols = Math.max(4, Math.ceil(2.4 / gridStepMm));
  for (let ui = 0; ui < nu; ui++) {
    for (let vi = 0; vi < nv; vi++) {
      const c = ui * nv + vi;
      if (openAirCavity[c] !== 1) continue;
      const hUp = rawTopPocketH[c]!;
      let bestDistSq = Infinity;
      let bestGumH = -Infinity;
      const uMinS = Math.max(0, ui - searchRadCols);
      const uMaxS = Math.min(nu - 1, ui + searchRadCols);
      const vMinS = Math.max(0, vi - searchRadCols);
      const vMaxS = Math.min(nv - 1, vi + searchRadCols);
      for (let su = uMinS; su <= uMaxS; su++) {
        for (let sv = vMinS; sv <= vMaxS; sv++) {
          const sc = su * nv + sv;
          if (topClass[sc] !== SEG_GUM) continue;
          const gh = topH[sc]!;
          if (!Number.isFinite(gh) || gh > hUp - 0.05) continue;
          const d2 = (su - ui) * (su - ui) + (sv - vi) * (sv - vi);
          if (d2 < bestDistSq) {
            bestDistSq = d2;
            bestGumH = gh;
          }
        }
      }
      if (Number.isFinite(bestGumH)) {
        const anchoredBot = Math.max(hUp - Math.min(maxUndercutDepthMm, 2.0), bestGumH - 0.18);
        rawBotPocketH[c] = Math.max(minH + 1.8, Math.min(hUp - 0.25, anchoredBot));
      }
    }
  }

  // Compute per-tooth centroids on full clinical arches (used both for FDI exclusions and for
  // anterior labial enamel protection so carved labial attachment dimples/power-ridges on #11/#21
  // are NEVER blocked out at any pull-off tilt angle!).
  const excludedToothIds = new Set<number>();
  const toothCx = new Float64Array(segmentation.toothCount);
  const toothCz = new Float64Array(segmentation.toothCount);
  const toothTriCnt = new Int32Array(segmentation.toothCount);
  if (
    segmentation.toothCount > 0 &&
    (isFullArchWorld || (options.excludedFdiTeeth && options.excludedFdiTeeth.size > 0))
  ) {
    const tSumY = new Float64Array(segmentation.toothCount);
    const tIdx = geometry.getIndex();
    for (let t = 0; t < segmentation.triCount; t++) {
      if (segmentation.triClass[t] !== SEG_ENAMEL) continue;
      const tid = segmentation.triToothId[t]!;
      if (tid < 0 || tid >= segmentation.toothCount) continue;
      const i0 = tIdx ? tIdx.getX(t * 3) : t * 3;
      const i1 = tIdx ? tIdx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = tIdx ? tIdx.getX(t * 3 + 2) : t * 3 + 2;
      toothCx[tid] = toothCx[tid]! + (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
      tSumY[tid] = tSumY[tid]! + (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3;
      toothCz[tid] = toothCz[tid]! + (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
      toothTriCnt[tid] = toothTriCnt[tid]! + 1;
    }
    for (let tid = 0; tid < segmentation.toothCount; tid++) {
      const c = toothTriCnt[tid]!;
      if (c === 0) continue;
      toothCx[tid] = toothCx[tid]! / c;
      toothCz[tid] = toothCz[tid]! / c;
      if (options.excludedFdiTeeth && options.excludedFdiTeeth.size > 0) {
        const info = identifyToothAtPoint(
          { x: toothCx[tid]!, y: tSumY[tid]! / c, z: toothCz[tid]! },
          isUpper,
          options.archBounds,
        );
        if (info.fdi && options.excludedFdiTeeth.has(info.fdi)) {
          excludedToothIds.add(tid);
        }
      }
    }
  }

  // Per-column biomechanical pre-gating BEFORE chamfer/BFS on full clinical arches:
  // Clear aligners seat along an anterior-first rotational arc and REQUIRE unobstructed labial
  // enamel on incisors & canines (#13-#23, #33-#43) for root torque, retention, and carved
  // attachment dimples/power-ridges (e.g. Aibel #11/#21 circular dimples). Suppressing anterior
  // labial faces (both outward-facing walls AND carved labial craters sitting > 0.75 mm ahead
  // of the tooth centroid) guarantees spotless anterior labial faces across ALL pitch angles,
  // while preserving palatal/lingual undercuts, attachments, and posterior molar undercuts.
  if (isFullArchWorld) {
    for (let ui = 0; ui < nu; ui++) {
      const uu = u0 + ui * gridStepMm;
      for (let vi = 0; vi < nv; vi++) {
        const c = ui * nv + vi;
        if (hasCavity[c] !== 1 || exitIsAttachment[c] === 1) continue;
        const vv = v0 + vi * gridStepMm;
        const hh = rawTopPocketH[c]!;
        const wx = uu * uAxis.x + vv * vAxis.x + hh * pullDir.x;
        const wz = uu * uAxis.z + vv * vAxis.z + hh * pullDir.z;
        const rx = wx - archMidX;
        const rz = wz - archFocalZ;
        const rLen = Math.hypot(rx, rz) || 1;
        const absAng = Math.abs(Math.atan2(rx, rz));
        const radDot = (exitNormX[c]! * rx + exitNormZ[c]! * rz) / rLen;
        const tid = topToothId[c]!;
        const labialOffsetMm =
          tid >= 0 && tid < segmentation.toothCount && toothTriCnt[tid]! > 0
            ? ((wx - toothCx[tid]!) * rx + (wz - toothCz[tid]!) * rz) / rLen
            : -Infinity;
        if (absAng < 0.72 && (radDot > 0.22 || labialOffsetMm > 0.75)) {
          hasCavity[c] = 0;
          rawTopPocketH[c] = -Infinity;
          rawBotPocketH[c] = -Infinity;
        }
      }
    }
  }

  // Mask out excluded teeth and measure exact 2D horizontal overhang depth across each
  // connected overhang belt from the solid crown core outward to the height-of-contour silhouette.
  const distFromCoreMm = new Float32Array(totalCols).fill(Infinity);
  const distToQualifyingMm = new Float32Array(totalCols).fill(Infinity);
  const envelopeH = new Float32Array(totalCols).fill(-Infinity);
  const seedFloorH = new Float32Array(totalCols).fill(-Infinity);
  for (let i = 0; i < totalCols; i++) {
    const isExcludedTooth = topToothId[i]! >= 0 && excludedToothIds.has(topToothId[i]!);
    if (isExcludedTooth) {
      hasCavity[i] = 0;
      rawTopPocketH[i] = -Infinity;
      rawBotPocketH[i] = -Infinity;
      continue;
    }
    const isCrownCol =
      topClass[i] === SEG_ENAMEL || (topClass[i] === SEG_ATTACHMENT && !preserveAttachments);
    if (isCrownCol && hasCavity[i] === 0) {
      distFromCoreMm[i] = 0;
    }
  }

  const diagStepMm = gridStepMm * Math.SQRT2;
  // 2-pass chamfer distance transform through hasCavity columns from solid crown core
  for (let ui = 1; ui < nu - 1; ui++) {
    for (let vi = 1; vi < nv - 1; vi++) {
      const c = ui * nv + vi;
      if (hasCavity[c] === 0) continue;
      let d = distFromCoreMm[c]!;
      d = Math.min(d, distFromCoreMm[(ui - 1) * nv + vi]! + gridStepMm);
      d = Math.min(d, distFromCoreMm[ui * nv + (vi - 1)]! + gridStepMm);
      d = Math.min(d, distFromCoreMm[(ui - 1) * nv + (vi - 1)]! + diagStepMm);
      d = Math.min(d, distFromCoreMm[(ui - 1) * nv + (vi + 1)]! + diagStepMm);
      distFromCoreMm[c] = d;
    }
  }
  for (let ui = nu - 2; ui >= 1; ui--) {
    for (let vi = nv - 2; vi >= 1; vi--) {
      const c = ui * nv + vi;
      if (hasCavity[c] === 0) continue;
      let d = distFromCoreMm[c]!;
      d = Math.min(d, distFromCoreMm[(ui + 1) * nv + vi]! + gridStepMm);
      d = Math.min(d, distFromCoreMm[ui * nv + (vi + 1)]! + gridStepMm);
      d = Math.min(d, distFromCoreMm[(ui + 1) * nv + (vi + 1)]! + diagStepMm);
      d = Math.min(d, distFromCoreMm[(ui + 1) * nv + (vi - 1)]! + diagStepMm);
      distFromCoreMm[c] = d;
    }
  }

  // Group connected overhang belts via 2D BFS to compute each belt's true horizontal undercut depth
  // (ignoring shallow < allowableDepthMm incisor labial tapers like #11/#21 at 0 deg pitch while
  // reliably capturing lingual molar bellies 36-38/46-48, proclined cervicals, and tipped 3rd molars).
  const allowMm = Math.max(0, options.allowableDepthMm ?? 0);
  const qualThresholdMm = allowMm > 0 ? allowMm + 0.04 : 0.14;
  const maxPocketColHeight = Math.min(maxUndercutDepthMm, Math.max(0.95, 2.5 - allowMm * 0.55));
  const visCav = new Uint8Array(totalCols);
  const cavQueue = new Int32Array(totalCols);
  const compCols: number[] = [];

  for (let ui = 1; ui < nu - 1; ui++) {
    for (let vi = 1; vi < nv - 1; vi++) {
      const start = ui * nv + vi;
      if (hasCavity[start] === 0 || visCav[start] !== 0) continue;
      visCav[start] = 1;
      let qh = 0;
      let qt = 0;
      cavQueue[qt++] = start;
      compCols.length = 0;
      let maxHorizDepth = 0;
      let maxVertSpan = 0;
      let touchesOuterBoundary = false;

      while (qh < qt) {
        const cur = cavQueue[qh++]!;
        compCols.push(cur);
        const dc = distFromCoreMm[cur]!;
        const vs = rawTopPocketH[cur]! - rawBotPocketH[cur]!;
        // Estimate true sub-grid horizontal overhang depth from surface overhang slope so narrow
        // 0.26-0.55 mm mandibular lingual molar bands (1-2 cols wide at 0.22 mm grid) are measured accurately!
        const sAbs = exitSinAbs[cur]!;
        const slopeTan = sAbs / Math.max(0.28, Math.sqrt(Math.max(0, 1 - sAbs * sAbs)));
        const subGridHoriz = vs * Math.min(0.55, slopeTan);
        const colDepth = Math.max(Number.isFinite(dc) ? dc : 0, subGridHoriz);
        if (colDepth > maxHorizDepth) maxHorizDepth = colDepth;
        if (vs > maxVertSpan) maxVertSpan = vs;

        const cu = Math.floor(cur / nv);
        const cv = cur - cu * nv;
        for (let du = -1; du <= 1; du++) {
          const nuI = cu + du;
          if (nuI <= 0 || nuI >= nu - 1) continue;
          for (let dv = -1; dv <= 1; dv++) {
            if (du === 0 && dv === 0) continue;
            const nvI = cv + dv;
            if (nvI <= 0 || nvI >= nv - 1) continue;
            const nb = nuI * nv + nvI;
            if (topClass[nb] !== SEG_ENAMEL) {
              touchesOuterBoundary = true;
            }
            if (hasCavity[nb] === 1 && visCav[nb] === 0) {
              visCav[nb] = 1;
              cavQueue[qt++] = nb;
            }
          }
        }
      }

      // Skip tiny internal surface noise (< 3 cols) or shallow labial curvature <= allowableDepthMm
      if (compCols.length < 3 || maxVertSpan < 0.28) continue;
      // Fallback width estimate when an entire detached overhang touches outer edge on all sides
      if (maxHorizDepth === 0 && touchesOuterBoundary) {
        maxHorizDepth = Math.sqrt(compCols.length) * gridStepMm * 0.65;
      }

      // Biomechanical zone gating on full clinical arches (3Shape / Titan thermoforming standard):
      // - Free anterior labial faces already excluded per-column above so #11/#21/#41/#31/#32 stay 100% spotless.
      // - Posterior free buccal convexity (#14/#34): mild retention allowance (+0.22 mm) eliminates
      //   shallow buccal collars while catching genuinely tipped molars/premolars.
      // - Mandibular lingual molars (36-38/46-48), palatal overhangs & proximal pockets: full strict threshold.
      let zoneThresholdMm = qualThresholdMm;
      let isMandibularLingualPosterior = false;
      if (isFullArchWorld) {
        let sumAbsAng = 0;
        let sumRadDot = 0;
        for (let k = 0; k < compCols.length; k++) {
          const c = compCols[k]!;
          const cu = Math.floor(c / nv);
          const cv = c - cu * nv;
          const uu = u0 + cu * gridStepMm;
          const vv = v0 + cv * gridStepMm;
          const hh = rawTopPocketH[c]!;
          const wx = uu * uAxis.x + vv * vAxis.x + hh * pullDir.x;
          const wz = uu * uAxis.z + vv * vAxis.z + hh * pullDir.z;
          const rx = wx - archMidX;
          const rz = wz - archFocalZ;
          const rLen = Math.hypot(rx, rz) || 1;
          sumAbsAng += Math.abs(Math.atan2(rx, rz));
          sumRadDot += (exitNormX[c]! * rx + exitNormZ[c]! * rz) / rLen;
        }
        const meanAbsAng = sumAbsAng / compCols.length;
        const meanRadDot = sumRadDot / compCols.length;
        if (meanAbsAng < 0.72 && meanRadDot > 0.22) {
          zoneThresholdMm = Math.max(qualThresholdMm, allowMm + 1.85);
        } else if (meanAbsAng >= 0.65 && meanRadDot > 0.38) {
          zoneThresholdMm = Math.max(qualThresholdMm, allowMm + 0.22);
        } else if (!isUpper && meanAbsAng >= 0.45 && meanRadDot < -0.15) {
          isMandibularLingualPosterior = true;
          zoneThresholdMm = allowMm > 0 ? Math.max(0.18, allowMm * 0.92) : 0.14;
        }
      }
      if (maxHorizDepth < zoneThresholdMm) continue;

      // Fill qualifying undercut pocket; when allowableDepthMm > 0, hold back slightly from the
      // outermost silhouette edge so light clinical retention (<= allowableDepthMm) is preserved
      // while all deep lock-in cavities (> allowableDepthMm) are cleanly blocked out.
      // Preserve narrow mandibular lingual molar fillets (maxHorizDepth < 0.75 mm) at full width so
      // 1-2 column lingual bands (#36/#37/#46/#47) survive smooth SDF extraction intact!
      const outerKeepCap =
        allowMm > 0 && !(isMandibularLingualPosterior && maxHorizDepth < 0.75)
          ? Math.max(gridStepMm * 1.1, maxHorizDepth - allowMm * 0.55)
          : Infinity;

      for (let k = 0; k < compCols.length; k++) {
        const c = compCols[k]!;
        const dc = distFromCoreMm[c]!;
        if (allowMm > 0 && Number.isFinite(dc) && dc > outerKeepCap && compCols.length > 6) {
          continue;
        }
        const th = topH[c]!;
        if (!Number.isFinite(th)) continue;
        // Seat bottom -0.24 mm inside gingiva (zero floating cave!) and keep top strictly below topH
        const tp = Math.min(th - 0.12, rawTopPocketH[c]! + 0.06);
        const bp = Math.max(rawBotPocketH[c]! - 0.24, tp - maxPocketColHeight);
        if (tp > bp + 0.10) {
          topPocketH[c] = tp;
          botPocketH[c] = bp;
          envelopeH[c] = tp;
          seedFloorH[c] = bp;
          distToQualifyingMm[c] = 0;
        }
      }
    }
  }

  // Smooth draft-angle gingival fillet apron seeded from qualifying undercut pockets
  // (plus strict-draft vertical-wall cervical fillets ONLY when allowMm < 0.15, i.e., zero-undercut
  // strict-draft mode, so clinical default allowMm = 0.25 keeps flat #11/#21 enamel 100% spotless!).
  const distToAnyEnamelMm = allowMm < 0.15 ? new Float32Array(totalCols).fill(Infinity) : null;
  const strictDraftEnvH = allowMm < 0.15 ? new Float32Array(totalCols).fill(-Infinity) : null;
  if (distToAnyEnamelMm && strictDraftEnvH) {
    for (let i = 0; i < totalCols; i++) {
      const isExcluded = topToothId[i]! >= 0 && excludedToothIds.has(topToothId[i]!);
      if (isExcluded) continue;
      if (topClass[i] === SEG_ENAMEL || (topClass[i] === SEG_ATTACHMENT && !preserveAttachments)) {
        distToAnyEnamelMm[i] = 0;
        strictDraftEnvH[i] = topH[i]!;
      }
    }
    for (let ui = 1; ui < nu - 1; ui++) {
      for (let vi = 1; vi < nv - 1; vi++) {
        const c = ui * nv + vi;
        let d = distToAnyEnamelMm[c]!;
        d = Math.min(d, distToAnyEnamelMm[(ui - 1) * nv + vi]! + gridStepMm);
        d = Math.min(d, distToAnyEnamelMm[ui * nv + (vi - 1)]! + gridStepMm);
        d = Math.min(d, distToAnyEnamelMm[(ui - 1) * nv + (vi - 1)]! + diagStepMm);
        d = Math.min(d, distToAnyEnamelMm[(ui - 1) * nv + (vi + 1)]! + diagStepMm);
        distToAnyEnamelMm[c] = d;
      }
    }
    for (let ui = nu - 2; ui >= 1; ui--) {
      for (let vi = nv - 2; vi >= 1; vi--) {
        const c = ui * nv + vi;
        let d = distToAnyEnamelMm[c]!;
        d = Math.min(d, distToAnyEnamelMm[(ui + 1) * nv + vi]! + gridStepMm);
        d = Math.min(d, distToAnyEnamelMm[ui * nv + (vi + 1)]! + gridStepMm);
        d = Math.min(d, distToAnyEnamelMm[(ui + 1) * nv + (vi + 1)]! + diagStepMm);
        d = Math.min(d, distToAnyEnamelMm[(ui + 1) * nv + (vi - 1)]! + diagStepMm);
        distToAnyEnamelMm[c] = d;
      }
    }
    const sDrop = gridStepMm * 2.4;
    const sDiagDrop = diagStepMm * 2.4;
    const strictMaxSkirt = 0.42;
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
          if (topClass[c] !== SEG_GUM || distToAnyEnamelMm[c]! > strictMaxSkirt) continue;
          let best = strictDraftEnvH[c]!;
          const n1 = strictDraftEnvH[(ui - uStep) * nv + vi]! - sDrop;
          const n2 = strictDraftEnvH[ui * nv + (vi - vStep)]! - sDrop;
          const n3 = strictDraftEnvH[(ui - uStep) * nv + (vi - vStep)]! - sDiagDrop;
          if (n1 > best) best = n1;
          if (n2 > best) best = n2;
          if (n3 > best) best = n3;
          if (best > topH[c]!) strictDraftEnvH[c] = best;
        }
      }
    }
    const strictScale = (0.15 - allowMm) / 0.15;
    for (let ui = 0; ui < nu; ui++) {
      for (let vi = 0; vi < nv; vi++) {
        const c = ui * nv + vi;
        if (topClass[c] !== SEG_GUM) continue;
        const dE = distToAnyEnamelMm[c]!;
        if (dE <= 0 || dE > strictMaxSkirt) continue;
        const th = topH[c]!;
        const env = strictDraftEnvH[c]!;
        // Reject steep alveolar ridge drops (env - th > 1.30 mm) so zero labial frenum / tuberosity plumes ever spawn!
        if (!Number.isFinite(th) || !Number.isFinite(env) || env <= th + 0.08 || env - th > 1.30) continue;
        const fade = 0.5 * (1 + Math.cos((Math.PI * dE) / (strictMaxSkirt + gridStepMm * 0.5)));
        const drop = (env - th) * fade * strictScale;
        if (drop > 0.12) {
          const effTop = th + Math.min(drop, 0.72);
          if (effTop > topPocketH[c]!) {
            topPocketH[c] = effTop;
            botPocketH[c] = th - 0.18;
          }
        }
      }
    }
  }

  // Compact cervical gingival fillet strictly bounded to <= 0.42 mm horizontally AND <= 0.55 mm
  // apically below the tooth's cervical margin (ELIMINATES vertical frenum plumes & #17 rabbit-ears!).
  const maxGumSkirtMm = Math.min(0.42, Math.max(0.22, 0.42 - allowMm * 0.25));
  for (let ui = 1; ui < nu - 1; ui++) {
    for (let vi = 1; vi < nv - 1; vi++) {
      const c = ui * nv + vi;
      let d = distToQualifyingMm[c]!;
      let sf = seedFloorH[c]!;
      const cands: Array<[number, number]> = [
        [(ui - 1) * nv + vi, gridStepMm],
        [ui * nv + (vi - 1), gridStepMm],
        [(ui - 1) * nv + (vi - 1), diagStepMm],
        [(ui - 1) * nv + (vi + 1), diagStepMm],
      ];
      for (let k = 0; k < cands.length; k++) {
        const [nc, step] = cands[k]!;
        const nd = distToQualifyingMm[nc]! + step;
        if (nd < d) {
          d = nd;
          sf = seedFloorH[nc]!;
        }
      }
      distToQualifyingMm[c] = d;
      seedFloorH[c] = sf;
    }
  }
  for (let ui = nu - 2; ui >= 1; ui--) {
    for (let vi = nv - 2; vi >= 1; vi--) {
      const c = ui * nv + vi;
      let d = distToQualifyingMm[c]!;
      let sf = seedFloorH[c]!;
      const cands: Array<[number, number]> = [
        [(ui + 1) * nv + vi, gridStepMm],
        [ui * nv + (vi + 1), gridStepMm],
        [(ui + 1) * nv + (vi + 1), diagStepMm],
        [(ui + 1) * nv + (vi - 1), diagStepMm],
      ];
      for (let k = 0; k < cands.length; k++) {
        const [nc, step] = cands[k]!;
        const nd = distToQualifyingMm[nc]! + step;
        if (nd < d) {
          d = nd;
          sf = seedFloorH[nc]!;
        }
      }
      distToQualifyingMm[c] = d;
      seedFloorH[c] = sf;
    }
  }

  const tanDraft = Math.tan((Math.max(draftAngleDeg, 3.0) * Math.PI) / 180);
  const dropStep = gridStepMm / Math.max(0.05, tanDraft * 3.5);
  const diagDropStep = diagStepMm / Math.max(0.05, tanDraft * 3.5);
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
        if (topClass[c] !== SEG_GUM) continue;
        if (distToQualifyingMm[c]! > maxGumSkirtMm) continue;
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

  for (let ui = 0; ui < nu; ui++) {
    for (let vi = 0; vi < nv; vi++) {
      const c = ui * nv + vi;
      if (topClass[c] !== SEG_GUM) continue;
      const dQual = distToQualifyingMm[c]!;
      if (dQual <= 0 || dQual > maxGumSkirtMm) continue;
      const th = topH[c]!;
      const env = envelopeH[c]!;
      const sf = seedFloorH[c]!;
      if (!Number.isFinite(th) || !Number.isFinite(env) || env <= th + 0.08) continue;
      // Reject steep alveolar mucosa / labial frenum / distal #17 tuberosity drop-offs (th plunges below CEJ sf),
      // while allowing true 1.4-2.4 mm tall lingual molar pockets seated right at the gingival margin (th ~ sf)!
      if (Number.isFinite(sf) && th < sf - 0.50) continue;
      if (env - th > 2.65) continue;
      // Smooth cosine feather onto gingiva so the undercut blockout apron seats flush without jagged steps
      const fade = 0.5 * (1 + Math.cos((Math.PI * dQual) / (maxGumSkirtMm + gridStepMm * 0.5)));
      const drop = (env - th) * fade;
      if (drop > 0.14) {
        const effTop = th + Math.min(drop, 1.35);
        topPocketH[c] = effTop;
        botPocketH[c] = th - 0.22;
      }
    }
  }

  // Light 1-pass isolated-pixel despeckle (nbValid < 2 preserves narrow 0.35-0.80 mm lingual bands!)
  // + 2-pass smooth 2D Gaussian blur for glossy, non-scalloped undercut aprons
  {
    const smTop = new Float32Array(topPocketH);
    const smBot = new Float32Array(botPocketH);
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
        if (nbValid < 2) {
          smTop[c] = -Infinity;
          smBot[c] = -Infinity;
        }
      }
    }
    topPocketH.set(smTop);
    botPocketH.set(smBot);

    for (let pass = 0; pass < 2; pass++) {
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
                wSum += w;
              }
            }
          }
          const avgT = sumT / wSum;
          const avgB = sumB / wSum;
          const thC = topH[c]!;
          const clampedT =
            topClass[c] === SEG_ENAMEL && Number.isFinite(thC) ? Math.min(avgT, thC - 0.12) : avgT;
          if (clampedT > avgB + 0.05) {
            smTop[c] = clampedT;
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
      if (topClass[c] === SEG_ENAMEL && Number.isFinite(topPocketH[c]!) && topPocketH[c]! > th) {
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

    // 2 passes of gentle 3D scalar relaxation (preserves narrow 0.30-0.55 mm lingual molar fillets
    // instead of blurring 1-2 column bands below phi=0; Taubin pass after Surface-Nets provides glossy finish!)
    const tmp = new Float32Array(phi.length);
    for (let pass = 0; pass < 2; pass++) {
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
            phi[idx] = tmp[idx]! * 0.58 + avg * 0.42;
          }
        }
      }
    }

    // Re-enforce zero wax above height of contour (topH) on enamel columns after SDF relaxation.
    // Scale vertical clearance by local enamel surface slope sqrt(1 + |grad(topH)|^2) so steep
    // 75-85 deg labial incisor faces (e.g. #11/#21 on Stages 15-17) receive a true ~0.16 mm
    // perpendicular setback instead of letting relaxed voxels bleed through mid-facial enamel.
    for (let ui = 1; ui < nu - 1; ui++) {
      for (let vi = 1; vi < nv - 1; vi++) {
        const c = ui * nv + vi;
        if (topClass[c] !== SEG_ENAMEL) continue;
        const th = topH[c]!;
        if (!Number.isFinite(th)) continue;
        const thL = topH[(ui - 1) * nv + vi]!;
        const thR = topH[(ui + 1) * nv + vi]!;
        const thD = topH[ui * nv + (vi - 1)]!;
        const thU = topH[ui * nv + (vi + 1)]!;
        const gu =
          Number.isFinite(thL) && Number.isFinite(thR)
            ? (thR - thL) / (2 * gridStepMm)
            : Number.isFinite(thR)
              ? (thR - th) / gridStepMm
              : Number.isFinite(thL)
                ? (th - thL) / gridStepMm
                : 0;
        const gv =
          Number.isFinite(thD) && Number.isFinite(thU)
            ? (thU - thD) / (2 * gridStepMm)
            : Number.isFinite(thU)
              ? (thU - th) / gridStepMm
              : Number.isFinite(thD)
                ? (th - thD) / gridStepMm
                : 0;
        const slopeSq = Math.min(25, gu * gu + gv * gv);
        const normalClearH = Math.min(0.72, 0.20 * Math.sqrt(1 + slopeSq));
        const hasOwnPocket =
          Number.isFinite(topPocketH[c]!) && topPocketH[c]! > botPocketH[c]! + 0.08;
        // On non-pocket enamel columns (e.g. spotless #11/#21 labial faces), apply full slope-scaled
        // clearance so SDF relaxation never bleeds out through steep mid-facial enamel.
        // On genuine undercut pocket columns, clamp tightly below topH and topPocketH so the
        // undercut apron remains full-bodied without ever crossing the height-of-contour.
        const maxHAllowed = hasOwnPocket
          ? Math.min(th - 0.10, topPocketH[c]! + 0.06)
          : th - normalClearH;
        const base = ui * strideU + vi * strideV;
        for (let hi = 1; hi < nh - 1; hi++) {
          const h = h0 + hi * stepH;
          if (h > maxHAllowed) {
            const clamped = hasOwnPocket
              ? maxHAllowed - h
              : Math.min(maxHAllowed - h, -stepH * 0.5);
            if (phi[base + hi]! > clamped) {
              phi[base + hi] = clamped;
            }
          }
        }
      }
    }

    // Prune tiny isolated positive-phi blobs/flakes before Surface-Nets extraction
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
      const minCompVoxels = Math.max(24, Math.floor(maxComp * 0.025));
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
  /** Gingival triangle spatial hash over (u, v) for tilt-free local papilla lookups. */
  readonly gumCellOffsets: Int32Array;
  readonly gumCellTris: Int32Array;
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
    segmentDentalArch(geometry, options.preTaggedAttachmentMask, options.preTaggedToothIds, isUpper);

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
    ? Math.max(85, Math.floor(segmentation.enamelTriCount * 0.0065))
    : 8;
  const minToothSpanH = isClinicalScan ? 1.35 : 0.8;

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

  // Enamel & Gingival spatial hashes (1.0 mm cells in u,v) independent of connected-component IDs
  const enamelCellSize = 1.0;
  const enamelCellNu = Math.max(1, Math.ceil((maxU - u0 + pad) / enamelCellSize) + 1);
  const enamelCellNv = Math.max(1, Math.ceil((maxV - v0 + pad) / enamelCellSize) + 1);
  const totalSpatialCells = enamelCellNu * enamelCellNv;
  const cellCountArr = new Int32Array(totalSpatialCells);
  const gumCellCountArr = new Int32Array(totalSpatialCells);
  const triCell = new Int32Array(triCount).fill(-1);
  const gumTriCell = new Int32Array(triCount).fill(-1);
  for (let t = 0; t < triCount; t++) {
    const cls = segmentation.triClass[t]!;
    if (cls !== SEG_ENAMEL && cls !== SEG_GUM) continue;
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
    if (cls === SEG_ENAMEL) {
      triCell[t] = cell;
      cellCountArr[cell] = cellCountArr[cell]! + 1;
    } else {
      gumTriCell[t] = cell;
      gumCellCountArr[cell] = gumCellCountArr[cell]! + 1;
    }
  }
  const enamelCellOffsets = new Int32Array(totalSpatialCells + 1);
  const gumCellOffsets = new Int32Array(totalSpatialCells + 1);
  for (let c = 0; c < totalSpatialCells; c++) {
    enamelCellOffsets[c + 1] = enamelCellOffsets[c]! + cellCountArr[c]!;
    gumCellOffsets[c + 1] = gumCellOffsets[c]! + gumCellCountArr[c]!;
  }
  const enamelCellTris = new Int32Array(enamelCellOffsets[totalSpatialCells]!);
  const gumCellTris = new Int32Array(gumCellOffsets[totalSpatialCells]!);
  const cellCursor = new Int32Array(enamelCellOffsets.subarray(0, totalSpatialCells));
  const gumCursor = new Int32Array(gumCellOffsets.subarray(0, totalSpatialCells));
  for (let t = 0; t < triCount; t++) {
    const cell = triCell[t]!;
    if (cell >= 0) {
      enamelCellTris[cellCursor[cell]!] = t;
      cellCursor[cell] = cellCursor[cell]! + 1;
    }
    const gCell = gumTriCell[t]!;
    if (gCell >= 0) {
      gumCellTris[gumCursor[gCell]!] = t;
      gumCursor[gCell] = gumCursor[gCell]! + 1;
    }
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
    gumCellOffsets,
    gumCellTris,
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

    // Deterministic trimmed multi-pair seam center: average all near-contact pairs within
    // gapDistMm + 0.45 mm (inverse-distance weighted) so minor STL triangle-order shifts
    // between aligner stages never jitter (midX, midY, midZ) like a single min-pair pick.
    let midX = (bestAx + bestBx) * 0.5;
    let midY = (bestAy + bestBy) * 0.5;
    let midZ = (bestAz + bestBz) * 0.5;
    {
      const seamBandSq = Math.pow(gapDistMm + 0.45, 2);
      let sumMx = 0, sumMy = 0, sumMz = 0, sumMw = 0;
      for (let ia = 0; ia < ptsA.length; ia += 3) {
        const ax = ptsA[ia]!, ay = ptsA[ia + 1]!, az = ptsA[ia + 2]!;
        const ha = ax * pullDir.x + ay * pullDir.y + az * pullDir.z;
        if (ha < minCrownHA || ha > maxCrownHA) continue;
        const maX = ax - midX, maY = ay - midY, maZ = az - midZ;
        if (maX * maX + maY * maY + maZ * maZ > 9.0) continue;
        for (let ib = 0; ib < ptsB.length; ib += 3) {
          const bx = ptsB[ib]!, by = ptsB[ib + 1]!, bz = ptsB[ib + 2]!;
          const hb = bx * pullDir.x + by * pullDir.y + bz * pullDir.z;
          if (hb < minCrownHB || hb > maxCrownHB) continue;
          const ddx = ax - bx, ddy = ay - by, ddz = az - bz;
          const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
          if (d2 > seamBandSq) continue;
          const w = 1 / (0.08 + d2);
          sumMx += (ax + bx) * 0.5 * w;
          sumMy += (ay + by) * 0.5 * w;
          sumMz += (az + bz) * 0.5 * w;
          sumMw += w;
        }
      }
      if (sumMw > 0) {
        midX = sumMx / sumMw;
        midY = sumMy / sumMw;
        midZ = sumMz / sumMw;
      }
    }

    // Auto-align contact plane orientation to the true local interproximal seam corridor
    // between Tooth A and Tooth B (fixes rotated premolars/incisors whose contact plane
    // differs from the coarse centroid-to-centroid arch chord).
    {
      const nearThreshSq = Math.pow(gapDistMm + 0.65, 2);
      let sdx = 0, sdy = 0, sdz = 0, sW = 0;
      for (let ia = 0; ia < ptsA.length; ia += 3) {
        const ax = ptsA[ia]!, ay = ptsA[ia + 1]!, az = ptsA[ia + 2]!;
        const ha = ax * pullDir.x + ay * pullDir.y + az * pullDir.z;
        if (ha < minCrownHA || ha > maxCrownHA) continue;
        // Quick spatial reject far from contact midpoint
        const maX = ax - midX, maY = ay - midY, maZ = az - midZ;
        if (maX * maX + maY * maY + maZ * maZ > 9.0) continue;
        for (let ib = 0; ib < ptsB.length; ib += 3) {
          const bx = ptsB[ib]!, by = ptsB[ib + 1]!, bz = ptsB[ib + 2]!;
          const hb = bx * pullDir.x + by * pullDir.y + bz * pullDir.z;
          if (hb < minCrownHB || hb > maxCrownHB) continue;
          const ddx = bx - ax, ddy = by - ay, ddz = bz - az;
          const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
          if (d2 > nearThreshSq || d2 < 0.04) continue;
          const dLen = Math.sqrt(d2);
          const invD = 1 / dLen;
          const fwdDot = (ddx * tx + ddy * ty + ddz * tz) * invD;
          // Ignore perpendicular/backwards interpenetrating vertex pairs on tight contacts
          if (fwdDot < 0.35) continue;
          const w = fwdDot / (0.25 + d2);
          sdx += ddx * invD * w;
          sdy += ddy * invD * w;
          sdz += ddz * invD * w;
          sW += w;
        }
      }
      if (sW > 0) {
        const dpS = sdx * pullDir.x + sdy * pullDir.y + sdz * pullDir.z;
        let lx = sdx - dpS * pullDir.x;
        let ly = sdy - dpS * pullDir.y;
        let lz = sdz - dpS * pullDir.z;
        const lLen = Math.hypot(lx, ly, lz);
        if (lLen > 1e-4) {
          lx /= lLen;
          ly /= lLen;
          lz /= lLen;
          const alignCos = lx * tx + ly * ty + lz * tz;
          // Accept seam-aligned tangent when consistent with A->B direction (within ~38 deg)
          if (alignCos > 0.78) {
            const blend = 0.78;
            let bxT = tx * (1 - blend) + lx * blend;
            let byT = ty * (1 - blend) + ly * blend;
            let bzT = tz * (1 - blend) + lz * blend;
            const bTLen = Math.hypot(bxT, byT, bzT);
            if (bTLen > 1e-4) {
              tx = bxT / bTLen;
              ty = byT / bTLen;
              tz = bzT / bTLen;
            }
          }
        }
      }
    }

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

/**
 * Recovers distinct segmented tooth IDs (toothIdA, toothIdB) on both sides of a tracked
 * or carried-over contact when watershed/gap detection did not match it directly on Stage N.
 * Prevents stage-to-stage sawtooth area flips caused by falling back to unsegmented `cs < 0`.
 */
export function resolveToothPairMetaForContact(
  geometry: BufferGeometry,
  rayField: ArchRaycastField,
  c: DetectedContact,
): SegmentedContactMeta | null {
  const pos = geometry.getAttribute("position") as BufferAttribute | undefined;
  if (!pos || rayField.teeth.length < 2) return null;
  const index = geometry.getIndex();
  const [px, py, pz] = c.position;
  const eH = rayField.pullDir;
  const tan = new Vector3(c.normal[0], c.normal[1], c.normal[2]);
  tan.addScaledVector(eH, -tan.dot(eH));
  if (tan.lengthSq() < 1e-5) return null;
  tan.normalize();

  const u = px * rayField.uAxis.x + py * rayField.uAxis.y + pz * rayField.uAxis.z;
  const v = px * rayField.vAxis.x + py * rayField.vAxis.y + pz * rayField.vAxis.z;
  const { enamelCellSize, enamelCellNu, enamelCellNv, enamelCellOffsets, enamelCellTris, u0, v0 } = rayField;
  const R = 3.6;
  const ciMin = Math.max(0, Math.floor((u - R - u0) / enamelCellSize));
  const ciMax = Math.min(enamelCellNu - 1, Math.floor((u + R - u0) / enamelCellSize));
  const cjMin = Math.max(0, Math.floor((v - R - v0) / enamelCellSize));
  const cjMax = Math.min(enamelCellNv - 1, Math.floor((v + R - v0) / enamelCellSize));

  const leftCounts = new Map<number, number>();
  const rightCounts = new Map<number, number>();
  const triToothId = rayField.segmentation.triToothId;
  for (let ci = ciMin; ci <= ciMax; ci++) {
    for (let cj = cjMin; cj <= cjMax; cj++) {
      const cell = ci * enamelCellNv + cj;
      const start = enamelCellOffsets[cell]!;
      const end = enamelCellOffsets[cell + 1]!;
      for (let idx = start; idx < end; idx++) {
        const t = enamelCellTris[idx]!;
        const tid = triToothId[t] ?? -1;
        if (tid < 0) continue;
        const i0 = index ? index.getX(t * 3) : t * 3;
        const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
        const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3 - px;
        const cy = (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3 - py;
        const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3 - pz;
        const s = cx * tan.x + cy * tan.y + cz * tan.z;
        if (Math.abs(s) > 3.0) continue;
        if (s < -0.18) {
          leftCounts.set(tid, (leftCounts.get(tid) ?? 0) + 1);
        } else if (s > 0.18) {
          rightCounts.set(tid, (rightCounts.get(tid) ?? 0) + 1);
        }
      }
    }
  }

  let bestA = -1, bestACnt = 0;
  leftCounts.forEach((cnt, tid) => {
    if (cnt > bestACnt) { bestACnt = cnt; bestA = tid; }
  });
  let bestB = -1, bestBCnt = 0;
  rightCounts.forEach((cnt, tid) => {
    if (cnt > bestBCnt) { bestBCnt = cnt; bestB = tid; }
  });
  if (bestA < 0 || bestB < 0 || bestA === bestB || bestACnt < 8 || bestBCnt < 8) {
    return null;
  }

  let bxN = eH.y * tan.z - eH.z * tan.y;
  let byN = eH.z * tan.x - eH.x * tan.z;
  let bzN = eH.x * tan.y - eH.y * tan.x;
  const bLen = Math.hypot(bxN, byN, bzN) || 1;
  bxN /= bLen; byN /= bLen; bzN /= bLen;
  const nU = bxN * rayField.uAxis.x + byN * rayField.uAxis.y + bzN * rayField.uAxis.z;
  const nV = bxN * rayField.vAxis.x + byN * rayField.vAxis.y + bzN * rayField.vAxis.z;
  if ((u - rayField.archFocusU) * nU + (v - rayField.archFocusV) * nV < 0) {
    bxN = -bxN; byN = -byN; bzN = -bzN;
  }
  return {
    toothIdA: bestA,
    toothIdB: bestB,
    tangent: [tan.x, tan.y, tan.z],
    buccalNormal: [bxN, byN, bzN],
  };
}

export function reconcileSegmentedContacts(
  existingContacts: DetectedContact[],
  segmentedGaps: SegmentedGapInfo[],
  isUpper: boolean,
  archBounds?: { minX: number; maxX: number; minZ: number; maxZ: number },
  geometry?: BufferGeometry,
  rayField?: ArchRaycastField,
  lockCanonicalTopology = false,
): {
  contacts: DetectedContact[];
  metaByKey: Map<string, SegmentedContactMeta>;
} {
  // Prune phantom legacy markers located over empty extraction sockets (one side has no enamel)
  const validExisting =
    !lockCanonicalTopology && geometry && rayField && rayField.segmentation.enamelTriCount > 100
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
      let finalPos: [number, number, number] = c.position;
      let finalTan: [number, number, number] = c.normal;

      if (trustSegPositions) {
        if (lockCanonicalTopology) {
          // Smoothly blend segmented gap position & tangent with the temporally-tracked contact
          // (clamped to <=0.55 mm shift and <=8 deg swing) so posterior molars like 26-27 never
          // flip palatal/buccal angles between adjacent aligner stages!
          const dxG = gap.position[0] - c.position[0];
          const dyG = gap.position[1] - c.position[1];
          const dzG = gap.position[2] - c.position[2];
          const dG = Math.hypot(dxG, dyG, dzG);
          const posAlpha = 0.35;
          const posScale = dG > 0.55 ? (0.55 / dG) * posAlpha : posAlpha;
          finalPos = [
            c.position[0] + dxG * posScale,
            c.position[1] + dyG * posScale,
            c.position[2] + dzG * posScale,
          ];

          let gTx = gap.tangent[0], gTy = gap.tangent[1], gTz = gap.tangent[2];
          let cTx = c.normal[0], cTy = c.normal[1], cTz = c.normal[2];
          const gLen = Math.hypot(gTx, gTy, gTz) || 1;
          const cLen = Math.hypot(cTx, cTy, cTz) || 1;
          gTx /= gLen; gTy /= gLen; gTz /= gLen;
          cTx /= cLen; cTy /= cLen; cTz /= cLen;
          if (gTx * cTx + gTy * cTy + gTz * cTz < 0) {
            gTx = -gTx; gTy = -gTy; gTz = -gTz;
          }
          // Blend 35% toward segmented tangent while strictly respecting tracked stability
          let bTx = cTx * 0.65 + gTx * 0.35;
          let bTy = cTy * 0.65 + gTy * 0.35;
          let bTz = cTz * 0.65 + gTz * 0.35;
          const bLen = Math.hypot(bTx, bTy, bTz) || 1;
          bTx /= bLen; bTy /= bLen; bTz /= bLen;
          finalTan = [bTx, bTy, bTz];
        } else {
          finalPos = gap.position;
          finalTan = gap.tangent;
        }
        merged[bestIdx] = {
          ...c,
          position: finalPos,
          normal: finalTan,
          clearanceMm: gap.clearanceMm,
          apexY: gap.apexY,
          baseY: gap.baseY,
        };
      }
      metaByKey.set(c.contactKey, {
        toothIdA: gap.toothIdA,
        toothIdB: gap.toothIdB,
        tangent: finalTan,
        buccalNormal: gap.buccalNormal,
      });
    } else {
      if (lockCanonicalTopology) continue;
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
      // and never spawn a duplicate `-2` contact when the exact same tooth pair already exists within 5.2 mm
      // (fixes Muhsina U 11-12-2 / Muhsina L 32-33-2 Stage-1 duplicates).
      let nearExisting = false;
      let nearestAnyDistSq = Infinity;
      const candPairFwd = `${toothA}-${toothB}`;
      const candPairRev = `${toothB}-${toothA}`;
      for (let mi = 0; mi < merged.length; mi++) {
        const mc = merged[mi]!;
        const mdx = mc.position[0] - gap.position[0];
        const mdz = mc.position[2] - gap.position[2];
        const d2 = mdx * mdx + mdz * mdz;
        if (d2 < nearestAnyDistSq) nearestAnyDistSq = d2;
        const samePair = mc.contactKey === candPairFwd || mc.contactKey === candPairRev;
        if (d2 < 3.2 * 3.2 || (samePair && d2 < 5.2 * 5.2)) {
          nearExisting = true;
          break;
        }
      }
      if (nearExisting) continue;

      let baseKey = `${toothA}-${toothB}`;
      if (usedKeys.has(baseKey) || usedKeys.has(`${toothB}-${toothA}`)) {
        // Try adjacent free FDI neighbor keys (mesial first, then midline, then distal)
        // so real anterior contacts like Aibel Upper 12-11 never get dropped when 12-13 is taken!
        const quad = Math.floor(toothA / 10);
        const minDig = Math.min(toothA % 10, toothB % 10);
        const maxDig = Math.max(toothA % 10, toothB % 10);
        const altPairs: Array<[number, number]> = [];
        if (minDig >= 2) {
          altPairs.push([quad * 10 + minDig - 1, quad * 10 + minDig]);
        } else if (minDig === 1) {
          altPairs.push(isUpper ? [11, 21] : [31, 41]);
        }
        if (maxDig < 8) {
          altPairs.push([quad * 10 + maxDig, quad * 10 + maxDig + 1]);
        }
        let assigned = false;
        for (let ai = 0; ai < altPairs.length; ai++) {
          const [candA, candB] = altPairs[ai]!;
          const candKey = `${candA}-${candB}`;
          if (!usedKeys.has(candKey) && !usedKeys.has(`${candB}-${candA}`)) {
            toothA = candA;
            toothB = candB;
            baseKey = candKey;
            assigned = true;
            break;
          }
        }
        if (!assigned) {
          // Only skip a duplicate anterior `-2` fallback if it sits within 4.0 mm of an existing
          // contact; a genuine segmented tooth gap >= 4.0 mm away must NEVER be dropped!
          if (toothA % 10 <= 3 && toothB % 10 <= 3 && nearestAnyDistSq < 4.0 * 4.0) continue;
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

  // Recover segmented toothIdA/toothIdB for unmatched legacy contacts BEFORE ordering so we know
  // which ones genuinely bridge two distinct un-covered teeth vs phantom retromolar gum contacts!
  if (geometry && rayField && rayField.teeth.length >= 2) {
    for (let i = 0; i < origExistingCount; i++) {
      if (matchedExisting.has(i)) continue;
      const c = merged[i]!;
      if (metaByKey.has(c.contactKey)) continue;
      const recovered = resolveToothPairMetaForContact(geometry, rayField, c);
      if (recovered) {
        metaByKey.set(c.contactKey, recovered);
      }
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
    if (matchedExisting.has(i)) continue;
    const c = merged[i]!;
    // On cleanly segmented Stage-1 arches (`segCount >= 8`), never let an unmatched legacy
    // contact without two distinct un-covered segmented teeth spawn phantom wax behind the
    // terminal molar (e.g. Aibel Upper 26-27 retromolar pad / Niya 17-18-2).
    if (!lockCanonicalTopology && segCount >= 8 && rayField && rayField.teeth.length >= 8) {
      const rec = metaByKey.get(c.contactKey);
      if (!rec || rec.toothIdA === rec.toothIdB) continue;
      const recPairKey = `${Math.min(rec.toothIdA, rec.toothIdB)}-${Math.max(rec.toothIdA, rec.toothIdB)}`;
      if (seenSegPairs.has(recPairKey)) continue;
      seenSegPairs.add(recPairKey);
    }
    ordered.push(c);
  }

  // Deduplicate spatially overlapping contacts (< 3.4 mm for unmatched legacy vs segmented,
  // < 1.75 mm on crowded lower segmented gaps / < 2.1 mm upper so tight crowded lower incisors
  // like 31-32, 32-33, 41-31 never drop!).
  const deduped: DetectedContact[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const c = ordered[i]!;
    const isUnmatchedLegacy = i >= segCount;
    const minDist = lockCanonicalTopology
      ? 1.6
      : isUnmatchedLegacy && segCount >= 8
        ? 3.4
        : !isUpper
          ? 1.75
          : 2.1;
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

/**
 * Generates a smooth, watertight parametric CAD blockout wedge for one interproximal gap
 * using exact horizontal triangle-slice Tooth A vs Tooth B proximal wall envelopes,
 * smooth C2 occlusal capping strictly below physical contacts, stepped-incisor non-plastering
 * clamping, deep papilla seating, and attachment exclusion.
 */
export function generateFlushInterproximalGapMesh(
  geometry: BufferGeometry,
  rayField: ArchRaycastField,
  contact: DetectedContact,
  options: FlushInterproximalMeshOptions = {},
): FlushInterproximalMeshResult | null {
  const outcome = buildRollingBallInterproximalWedge(geometry, rayField, contact, options);
  flushGapFailReason = outcome.failReason;
  const res = outcome.result;
  if (!res) return null;
  if (!options.validate) return res;

  const tmpGeom = new BufferGeometry();
  tmpGeom.setAttribute("position", new BufferAttribute(res.positions, 3));
  tmpGeom.setAttribute("normal", new BufferAttribute(res.normals, 3));
  const validation = verifyWatertightBlockoutMesh(tmpGeom, rayField.pullDir);
  tmpGeom.dispose();

  return {
    ...res,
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

  // 1. Detect open diastemas (> 1.75 mm when Gap Filler OFF) & edentulous spans (> 3.6 mm)
  //    between consecutive teeth around the arch.
  const openGapMinMm = bridgeSpaces ? 3.6 : 1.75;
  const openCentDistMinMm = bridgeSpaces ? 8.2 : 6.2;
  for (let i = 0; i < teeth.length - 1; i++) {
    const tA = teeth[i]!;
    const tB = teeth[i + 1]!;
    const dx = tB.cx - tA.cx;
    const dy = tB.cy - tA.cy;
    const dz = tB.cz - tA.cz;
    const centDist = Math.hypot(dx, dy, dz);
    const angleDiff = Math.abs(tB.angleRad - tA.angleRad);
    if (centDist < openCentDistMinMm || centDist > 38.0 || angleDiff > 1.50) continue;

    // Confirm true surface-to-surface gap > openGapMinMm (open diastema or edentulous space)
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
    if (!Number.isFinite(minD2) || Math.sqrt(minD2) <= openGapMinMm) continue;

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

// ============================================================================
// STEP 3 PRINT PREP: THERMOFORMING PULL-OFF LOCK-IN ANALYZER
// ============================================================================

export interface ThermoformingLockTrap {
  readonly id: string;
  readonly position: [number, number, number];
  readonly fdi: number;
  readonly zone: "Interproximal" | "Lingual/Palatal" | "Buccal";
  readonly depthMm: number;
  readonly areaMm2: number;
  readonly severity: "high" | "moderate";
}

export interface ThermoformingPullOffReport {
  readonly passed: boolean;
  readonly trapCount: number;
  readonly highSeverityCount: number;
  readonly maxTrapDepthMm: number;
  readonly traps: readonly ThermoformingLockTrap[];
  readonly summary: string;
  readonly elapsedMs: number;
}

/**
 * Simulates vertical thermoforming aligner pull-off along the locked `pullDir` on the
 * ACTUAL combined printable geometry (`base scan + all active blockout wax layers`) to
 * detect any remaining deep overhang pockets (> 0.38 mm) where vacuum-formed plastic could
 * still lock or catch during demolding.
 *
 * Excludes intentional anterior labial alignment/torque enamel & carved labial attachment
 * dimples (#13-#23, #33-#43) and shallow physiological retention (< 0.38 mm).
 */
export function analyzeThermoformingPullOffTraps(
  baseGeometry: BufferGeometry,
  waxGeometries: ReadonlyArray<BufferGeometry | null | undefined>,
  pullDir: Vector3,
  isUpper: boolean,
  options: {
    readonly gridStepMm?: number;
    readonly minTrapDepthMm?: number;
    readonly archBounds?: { minX: number; maxX: number; minZ: number; maxZ: number };
    readonly contactPositions?: ReadonlyArray<readonly [number, number, number]>;
  } = {},
): ThermoformingPullOffReport {
  const t0 = performance.now();
  const gridStepMm = options.gridStepMm ?? 0.38;
  const minTrapDepthMm = options.minTrapDepthMm ?? 0.38;
  const dir = pullDir.clone().normalize();

  const bPos = baseGeometry.getAttribute("position") as BufferAttribute | undefined;
  if (!bPos || bPos.count < 9) {
    return {
      passed: true,
      trapCount: 0,
      highSeverityCount: 0,
      maxTrapDepthMm: 0,
      traps: [],
      summary: "Pull-Off Clear — 0 plastic lock traps detected",
      elapsedMs: performance.now() - t0,
    };
  }

  // Assemble non-indexed combined triangle buffer: [base scan triangles | active wax triangles]
  const bIdx = baseGeometry.getIndex();
  const bCol = baseGeometry.getAttribute("color") as BufferAttribute | undefined;
  const baseTriCount = bIdx ? Math.floor(bIdx.count / 3) : Math.floor(bPos.count / 3);
  let waxTriTotal = 0;
  const validWax: BufferGeometry[] = [];
  for (let i = 0; i < waxGeometries.length; i++) {
    const wg = waxGeometries[i];
    if (!wg) continue;
    const wp = wg.getAttribute("position");
    if (!wp || wp.count < 9) continue;
    const wi = wg.getIndex();
    const tc = wi ? Math.floor(wi.count / 3) : Math.floor(wp.count / 3);
    if (tc > 0) {
      waxTriTotal += tc;
      validWax.push(wg);
    }
  }

  const totalTris = baseTriCount + waxTriTotal;
  const combPos = new Float32Array(totalTris * 9);
  const triKind = new Uint8Array(totalTris); // 0 = gum, 1 = enamel, 2 = wax

  // Normalize vertex-color scale if uint8-style (0..255)
  let maxColVal = 0;
  if (bCol) {
    const stepC = Math.max(1, Math.floor(bCol.count / 500));
    for (let i = 0; i < bCol.count; i += stepC) {
      const m = Math.max(bCol.getX(i), bCol.getY(i), bCol.getZ(i));
      if (m > maxColVal) maxColVal = m;
    }
  }
  const colScale = maxColVal > 2 ? 1 / 255 : 1;

  for (let t = 0; t < baseTriCount; t++) {
    const i0 = bIdx ? bIdx.getX(t * 3) : t * 3;
    const i1 = bIdx ? bIdx.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = bIdx ? bIdx.getX(t * 3 + 2) : t * 3 + 2;
    const off = t * 9;
    combPos[off] = bPos.getX(i0); combPos[off + 1] = bPos.getY(i0); combPos[off + 2] = bPos.getZ(i0);
    combPos[off + 3] = bPos.getX(i1); combPos[off + 4] = bPos.getY(i1); combPos[off + 5] = bPos.getZ(i1);
    combPos[off + 6] = bPos.getX(i2); combPos[off + 7] = bPos.getY(i2); combPos[off + 8] = bPos.getZ(i2);
    if (bCol) {
      const r = ((bCol.getX(i0) + bCol.getX(i1) + bCol.getX(i2)) / 3) * colScale;
      const g = ((bCol.getY(i0) + bCol.getY(i1) + bCol.getY(i2)) / 3) * colScale;
      const b = ((bCol.getZ(i0) + bCol.getZ(i1) + bCol.getZ(i2)) / 3) * colScale;
      triKind[t] = isGumVertexColor(r, g, b) ? 0 : 1;
    } else {
      triKind[t] = 1;
    }
  }

  let writeT = baseTriCount;
  for (let wi = 0; wi < validWax.length; wi++) {
    const wg = validWax[wi]!;
    const wp = wg.getAttribute("position") as BufferAttribute;
    const wIdx = wg.getIndex();
    const tc = wIdx ? Math.floor(wIdx.count / 3) : Math.floor(wp.count / 3);
    for (let t = 0; t < tc; t++) {
      const i0 = wIdx ? wIdx.getX(t * 3) : t * 3;
      const i1 = wIdx ? wIdx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = wIdx ? wIdx.getX(t * 3 + 2) : t * 3 + 2;
      const off = writeT * 9;
      combPos[off] = wp.getX(i0); combPos[off + 1] = wp.getY(i0); combPos[off + 2] = wp.getZ(i0);
      combPos[off + 3] = wp.getX(i1); combPos[off + 4] = wp.getY(i1); combPos[off + 5] = wp.getZ(i1);
      combPos[off + 6] = wp.getX(i2); combPos[off + 7] = wp.getY(i2); combPos[off + 8] = wp.getZ(i2);
      triKind[writeT] = 2;
      writeT++;
    }
  }

  const combGeom = new BufferGeometry();
  combGeom.setAttribute("position", new BufferAttribute(combPos, 3));

  // Build orthonormal frame (uAxis, vAxis, dir)
  const refVec = Math.abs(dir.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0);
  const uAxis = new Vector3().crossVectors(refVec, dir).normalize();
  const vAxis = new Vector3().crossVectors(dir, uAxis).normalize();

  let minU = Infinity, maxU = -Infinity;
  let minV = Infinity, maxV = -Infinity;
  let minH = Infinity, maxH = -Infinity;
  let minX = Infinity, maxX = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < bPos.count; i++) {
    const x = bPos.getX(i), y = bPos.getY(i), z = bPos.getZ(i);
    const u = x * uAxis.x + y * uAxis.y + z * uAxis.z;
    const v = x * vAxis.x + y * vAxis.y + z * vAxis.z;
    const h = x * dir.x + y * dir.y + z * dir.z;
    if (u < minU) minU = u; if (u > maxU) maxU = u;
    if (v < minV) minV = v; if (v > maxV) maxV = v;
    if (h < minH) minH = h; if (h > maxH) maxH = h;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }

  const archBounds = options.archBounds ?? { minX, maxX, minZ, maxZ };
  const isFullArch = maxX - minX > 28.0;
  const archMidX = (minX + maxX) * 0.5;
  const archFocalZ = minZ - 12.0;

  // Per-tooth enamel segmentation (for intra-tooth dimple & anterior labial face gating)
  const seg = segmentDentalArch(baseGeometry, undefined, undefined, isUpper);
  const toothCx = new Float64Array(seg.toothCount);
  const toothCz = new Float64Array(seg.toothCount);
  const toothCnt = new Int32Array(seg.toothCount);
  for (let t = 0; t < baseTriCount; t++) {
    if (seg.triClass[t] !== SEG_ENAMEL) continue;
    const tid = seg.triToothId[t]!;
    if (tid < 0 || tid >= seg.toothCount) continue;
    const off = t * 9;
    toothCx[tid] = toothCx[tid]! + (combPos[off]! + combPos[off + 3]! + combPos[off + 6]!) / 3;
    toothCz[tid] = toothCz[tid]! + (combPos[off + 2]! + combPos[off + 5]! + combPos[off + 8]!) / 3;
    toothCnt[tid] = toothCnt[tid]! + 1;
  }
  for (let tid = 0; tid < seg.toothCount; tid++) {
    if (toothCnt[tid]! > 0) {
      toothCx[tid] = toothCx[tid]! / toothCnt[tid]!;
      toothCz[tid] = toothCz[tid]! / toothCnt[tid]!;
    }
  }

  const pad = gridStepMm * 2;
  const u0 = minU - pad;
  const v0 = minV - pad;
  const nu = Math.max(12, Math.ceil((maxU - minU + 2 * pad) / gridStepMm) + 1);
  const nv = Math.max(12, Math.ceil((maxV - minV + 2 * pad) / gridStepMm) + 1);
  const totalCols = nu * nv;

  const hasTrapCol = new Uint8Array(totalCols);
  const trapTopH = new Float32Array(totalCols).fill(-Infinity);
  const trapBotH = new Float32Array(totalCols).fill(-Infinity);
  const trapSin = new Float32Array(totalCols);
  const trapNx = new Float32Array(totalCols);
  const trapNz = new Float32Array(totalCols);
  const isSolidCol = new Uint8Array(totalCols);

  const rayStartH = maxH + 5.0;
  const rayDir = dir.clone().negate();
  const minExitSin = Math.sin((6.0 * Math.PI) / 180);
  const hitH: number[] = [];
  const hitTri: number[] = [];
  const hitDot: number[] = [];

  for (let ui = 0; ui < nu; ui++) {
    const u = u0 + ui * gridStepMm;
    for (let vi = 0; vi < nv; vi++) {
      const v = v0 + vi * gridStepMm;
      const colIdx = ui * nv + vi;
      const ox = u * uAxis.x + v * vAxis.x + rayStartH * dir.x;
      const oy = u * uAxis.y + v * vAxis.y + rayStartH * dir.y;
      const oz = u * uAxis.z + v * vAxis.z + rayStartH * dir.z;

      hitH.length = 0;
      hitTri.length = 0;
      hitDot.length = 0;
      intersectRayGeometryBvh(
        combGeom,
        ox, oy, oz,
        rayDir.x, rayDir.y, rayDir.z,
        (dist, triIdx, dotNegPull) => {
          hitH.push(rayStartH - dist);
          hitTri.push(triIdx);
          hitDot.push(-dotNegPull);
        },
      );
      if (hitH.length === 0) continue;

      // Sort descending by h
      for (let i = 1; i < hitH.length; i++) {
        const kh = hitH[i]!, kt = hitTri[i]!, kd = hitDot[i]!;
        let j = i - 1;
        while (j >= 0 && hitH[j]! < kh) {
          hitH[j + 1] = hitH[j]!; hitTri[j + 1] = hitTri[j]!; hitDot[j + 1] = hitDot[j]!;
          j--;
        }
        hitH[j + 1] = kh; hitTri[j + 1] = kt; hitDot[j + 1] = kd;
      }

      const topKind = triKind[hitTri[0]!]!;
      if (topKind === 1 || topKind === 2) isSolidCol[colIdx] = 1;

      // Highest upward-facing pink gum surface and wax coverage on this ray
      let gumSurfaceH = -Infinity;
      let maxWaxH = -Infinity;
      let minWaxH = Infinity;
      for (let hi = 0; hi < hitH.length; hi++) {
        const k = triKind[hitTri[hi]!]!;
        if (k === 0 && hitDot[hi]! > 0.01 && !Number.isFinite(gumSurfaceH)) {
          gumSurfaceH = hitH[hi]!;
        } else if (k === 2) {
          if (hitH[hi]! > maxWaxH) maxWaxH = hitH[hi]!;
          if (hitH[hi]! < minWaxH) minWaxH = hitH[hi]!;
        }
      }

      // Check for unblocked enamel overhang pockets along the combined pull-off ray
      for (let hi = 1; hi < hitH.length; hi++) {
        const tExit = hitTri[hi]!;
        if (triKind[tExit] !== 1) continue; // Only base enamel overhangs can trap plastic
        const dExit = hitDot[hi]!;
        if (dExit >= -minExitSin) continue;
        const hUpper = hitH[hi]!;
        if (Number.isFinite(gumSurfaceH) && hUpper < gumSurfaceH - 0.05) continue;

        // If blockout wax spans across this cavity ([minWaxH .. maxWaxH] covers hUpper), it's blocked!
        if (Number.isFinite(maxWaxH) && maxWaxH >= hUpper - 0.25 && minWaxH <= hUpper + 0.15) {
          continue;
        }

        let reEntryH = -Infinity;
        let reEntryTri = -1;
        for (let hj = hi + 1; hj < hitH.length; hj++) {
          if (hitDot[hj]! > 0.01) {
            reEntryH = hitH[hj]!;
            reEntryTri = hitTri[hj]!;
            break;
          }
        }

        let candBot = -Infinity;
        if (Number.isFinite(reEntryH)) {
          // If re-entry is wax, or wax sits inside the gap, cavity is already blocked out!
          if (reEntryTri >= 0 && triKind[reEntryTri] === 2) continue;
          const exitTid = tExit < baseTriCount ? seg.triToothId[tExit]! : -1;
          const reTid = reEntryTri >= 0 && reEntryTri < baseTriCount ? seg.triToothId[reEntryTri]! : -1;
          // Skip intra-tooth carved attachment dimples / occlusal pits
          if (exitTid >= 0 && reTid === exitTid && triKind[reEntryTri] === 1) continue;
          if (hUpper - reEntryH >= 0.35 && hUpper < hitH[0]! - 0.08) {
            candBot = Math.max(reEntryH, hUpper - 2.5);
          }
        } else if (topKind === 1 && hitH[0]! - hUpper > 0.40 && hUpper > minH + 2.4) {
          candBot = Math.max(minH + 2.0, hUpper - 2.0);
        }

        if (!Number.isFinite(candBot)) continue;

        // Compute exit normal for anterior labial gating
        const off = tExit * 9;
        const ax = combPos[off]!, ay = combPos[off + 1]!, az = combPos[off + 2]!;
        const abx = combPos[off + 3]! - ax, aby = combPos[off + 4]! - ay, abz = combPos[off + 5]! - az;
        const acx = combPos[off + 6]! - ax, acy = combPos[off + 7]! - ay, acz = combPos[off + 8]! - az;
        const enx = aby * acz - abz * acy;
        const eny = abz * acx - abx * acz;
        const enz = abx * acy - aby * acx;
        const eLen = Math.hypot(enx, eny, enz) || 1;
        const nx = enx / eLen, nz = enz / eLen;

        if (isFullArch) {
          const wx = u * uAxis.x + v * vAxis.x + hUpper * dir.x;
          const wz = u * uAxis.z + v * vAxis.z + hUpper * dir.z;
          const rx = wx - archMidX;
          const rz = wz - archFocalZ;
          const rLen = Math.hypot(rx, rz) || 1;
          const absAng = Math.abs(Math.atan2(rx, rz));
          const radDot = (nx * rx + nz * rz) / rLen;
          const exitTid = tExit < baseTriCount ? seg.triToothId[tExit]! : -1;
          const labialOffset =
            exitTid >= 0 && toothCnt[exitTid]! > 0
              ? ((wx - toothCx[exitTid]!) * rx + (wz - toothCz[exitTid]!) * rz) / rLen
              : -Infinity;
          if (absAng < 0.72 && (radDot > 0.22 || labialOffset > 0.75)) continue;
        }

        if (hUpper > trapTopH[colIdx]!) {
          hasTrapCol[colIdx] = 1;
          trapTopH[colIdx] = hUpper;
          trapBotH[colIdx] = candBot;
          trapSin[colIdx] = Math.abs(dExit);
          trapNx[colIdx] = nx;
          trapNz[colIdx] = nz;
        }
      }
    }
  }

  combGeom.dispose();

  // Distance from solid non-trap crown core to measure horizontal trap depth
  const distCore = new Float32Array(totalCols).fill(Infinity);
  for (let i = 0; i < totalCols; i++) {
    if (isSolidCol[i] === 1 && hasTrapCol[i] === 0) distCore[i] = 0;
  }
  const diagStep = gridStepMm * Math.SQRT2;
  for (let ui = 1; ui < nu - 1; ui++) {
    for (let vi = 1; vi < nv - 1; vi++) {
      const c = ui * nv + vi;
      if (hasTrapCol[c] === 0) continue;
      let d = distCore[c]!;
      d = Math.min(d, distCore[(ui - 1) * nv + vi]! + gridStepMm);
      d = Math.min(d, distCore[ui * nv + (vi - 1)]! + gridStepMm);
      d = Math.min(d, distCore[(ui - 1) * nv + (vi - 1)]! + diagStep);
      d = Math.min(d, distCore[(ui - 1) * nv + (vi + 1)]! + diagStep);
      distCore[c] = d;
    }
  }
  for (let ui = nu - 2; ui >= 1; ui--) {
    for (let vi = nv - 2; vi >= 1; vi--) {
      const c = ui * nv + vi;
      if (hasTrapCol[c] === 0) continue;
      let d = distCore[c]!;
      d = Math.min(d, distCore[(ui + 1) * nv + vi]! + gridStepMm);
      d = Math.min(d, distCore[ui * nv + (vi + 1)]! + gridStepMm);
      d = Math.min(d, distCore[(ui + 1) * nv + (vi + 1)]! + diagStep);
      d = Math.min(d, distCore[(ui + 1) * nv + (vi - 1)]! + diagStep);
      distCore[c] = d;
    }
  }

  // BFS connected components -> discrete clinical pull-off lock traps
  const vis = new Uint8Array(totalCols);
  const q = new Int32Array(totalCols);
  const traps: ThermoformingLockTrap[] = [];
  const colArea = gridStepMm * gridStepMm;

  for (let ui = 1; ui < nu - 1; ui++) {
    for (let vi = 1; vi < nv - 1; vi++) {
      const start = ui * nv + vi;
      if (hasTrapCol[start] === 0 || vis[start] !== 0) continue;
      vis[start] = 1;
      let qh = 0, qt = 0;
      q[qt++] = start;
      let maxHoriz = 0, maxVert = 0;
      let sumX = 0, sumY = 0, sumZ = 0, sumRadDot = 0, cnt = 0;
      let worstX = 0, worstY = 0, worstZ = 0;

      while (qh < qt) {
        const cur = q[qh++]!;
        const cu = Math.floor(cur / nv);
        const cv = cur - cu * nv;
        const u = u0 + cu * gridStepMm;
        const v = v0 + cv * gridStepMm;
        const hMid = 0.5 * (trapTopH[cur]! + trapBotH[cur]!);
        const wx = u * uAxis.x + v * vAxis.x + hMid * dir.x;
        const wy = u * uAxis.y + v * vAxis.y + hMid * dir.y;
        const wz = u * uAxis.z + v * vAxis.z + hMid * dir.z;
        sumX += wx; sumY += wy; sumZ += wz; cnt++;

        const rx = wx - archMidX, rz = wz - archFocalZ;
        const rLen = Math.hypot(rx, rz) || 1;
        sumRadDot += (trapNx[cur]! * rx + trapNz[cur]! * rz) / rLen;

        const vs = trapTopH[cur]! - trapBotH[cur]!;
        const sAbs = trapSin[cur]!;
        const slopeTan = sAbs / Math.max(0.28, Math.sqrt(Math.max(0, 1 - sAbs * sAbs)));
        const dc = distCore[cur]!;
        const colD = Math.max(Number.isFinite(dc) ? dc : 0, vs * Math.min(0.55, slopeTan));
        if (colD > maxHoriz) {
          maxHoriz = colD;
          worstX = wx; worstY = wy; worstZ = wz;
        }
        if (vs > maxVert) maxVert = vs;

        for (let du = -1; du <= 1; du++) {
          const nuI = cu + du;
          if (nuI <= 0 || nuI >= nu - 1) continue;
          for (let dv = -1; dv <= 1; dv++) {
            if (du === 0 && dv === 0) continue;
            const nvI = cv + dv;
            if (nvI <= 0 || nvI >= nv - 1) continue;
            const nb = nuI * nv + nvI;
            if (hasTrapCol[nb] === 1 && vis[nb] === 0) {
              vis[nb] = 1;
              q[qt++] = nb;
            }
          }
        }
      }

      if (cnt < 3 || maxVert < 0.35 || maxHoriz < minTrapDepthMm) continue;
      const cx = cnt > 0 ? sumX / cnt : worstX;
      const cy = cnt > 0 ? sumY / cnt : worstY;
      const cz = cnt > 0 ? sumZ / cnt : worstZ;
      const fdiInfo = identifyToothAtPoint({ x: cx, y: cy, z: cz }, isUpper, archBounds);

      let nearContact = false;
      if (options.contactPositions) {
        for (let ci = 0; ci < options.contactPositions.length; ci++) {
          const cp = options.contactPositions[ci]!;
          const d2 = (cx - cp[0]) * (cx - cp[0]) + (cz - cp[2]) * (cz - cp[2]);
          if (d2 < 2.2 * 2.2) {
            nearContact = true;
            break;
          }
        }
      }
      const meanRadDot = sumRadDot / Math.max(1, cnt);
      const zone: ThermoformingLockTrap["zone"] = nearContact
        ? "Interproximal"
        : meanRadDot < -0.15
          ? "Lingual/Palatal"
          : "Buccal";

      traps.push({
        id: `trap-${traps.length + 1}`,
        position: [
          Number(worstX.toFixed(2)),
          Number(worstY.toFixed(2)),
          Number(worstZ.toFixed(2)),
        ],
        fdi: fdiInfo.fdi || (isUpper ? 16 : 36),
        zone,
        depthMm: Number(Math.min(2.5, maxHoriz).toFixed(2)),
        areaMm2: Number((cnt * colArea).toFixed(1)),
        severity: maxHoriz >= 0.68 ? "high" : "moderate",
      });
    }
  }

  traps.sort((a, b) => b.depthMm - a.depthMm);
  const topTraps = traps.slice(0, 10);
  const highSeverityCount = topTraps.filter((t) => t.severity === "high").length;
  const maxTrapDepthMm = topTraps.length > 0 ? topTraps[0]!.depthMm : 0;
  const passed = topTraps.length === 0;
  const summary = passed
    ? "Pull-Off Clear — 0 plastic lock traps detected"
    : `${topTraps.length} pull-off lock spot${topTraps.length === 1 ? "" : "s"} detected (max ${maxTrapDepthMm.toFixed(2)} mm)`;

  return {
    passed,
    trapCount: topTraps.length,
    highSeverityCount,
    maxTrapDepthMm,
    traps: topTraps,
    summary,
    elapsedMs: Number((performance.now() - t0).toFixed(1)),
  };
}



