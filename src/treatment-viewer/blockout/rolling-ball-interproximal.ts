/**
 * Marker-Mapped 3D Rolling-Ball Interproximal Wax Generator (Titan / 3Shape Standard).
 *
 * Strictly fenced inside a tight upright local box around each valid yellow contact marker:
 *   1. Upright Anatomical Frame: uses vertical arch up `(0, isUpper ? -1 : 1, 0)` instead of
 *      the tilted pull-off axis so buccal & palatal/lingual fill stay 100% symmetric even under
 *      Auto-Suggest pitch tilt (`-11 deg`, `+11.5 deg`).
 *   2. Hollow-Shell Solid Fill: conservative watertight triangle-to-voxel rasterization of
 *      Tooth A + Tooth B + local pink gum, plus 3D exterior-air flood-fill from open buccal,
 *      lingual, and occlusal faces so hollow scan shells never leak internally, and vertical
 *      root extension below the pink papilla so gingival margins seat deeply with zero flaps.
 *   3. Exact Linear-Time 3D Euclidean Rolling-Ball Closing (Felzenszwalb-Huttenlocher EDT):
 *      Computes Close(Tooth A U Tooth B, R) where R scales monotonically with Wax Thickness
 *      (0.10 -> 0.60 -> 1.50 mm). Because gum is NOT dilated, zero free-face CEJ collars form;
 *      only the true interproximal buccal & palatal/lingual embrasures receive a G1-smooth
 *      constant-curvature meniscus.
 *   4. Smooth C2 Occlusal Ceiling & Deep Cookie-Cutter Embedding:
 *      Caps wax smoothly strictly below the physical contact crest & lower marginal ridge,
 *      embeds cleanly ~0.38 mm into Tooth A, Tooth B, and -0.85 mm into pink papilla so the
 *      teeth & gums slice razor-sharp smooth seams with zero Z-fighting or jagged edges.
 *   5. Watertight Sub-Voxel Surface-Nets + 8-Pass Volume-Preserving Taubin Fairing.
 */

import { BufferAttribute, BufferGeometry, Vector3 } from "three";
import type { DetectedContact } from "./mesh-contact-detector";
import {
  extractWatertightSurfaceNets,
  type ArchRaycastField,
  type FlushInterproximalMeshOptions,
  type FlushInterproximalMeshResult,
} from "./odc-raycast-blockout";

export interface RollingBallBuildOutcome {
  readonly result: FlushInterproximalMeshResult | null;
  readonly failReason: string;
}

const INF_DIST = 1e20;

const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;

const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp((x - e0) / Math.max(1e-5, e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Smooth C1 polynomial minimum for glassy rounded rim transitions (no knife creases). */
const smin = (a: number, b: number, k: number): number => {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
};

/** Exact squared distance from 3D point (px,py,pz) to triangle ABC (Ericson RTCD). */
function pointToTriDistSq(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
): number {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return apx * apx + apy * apy + apz * apz;

  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz;

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const dx = apx - v * abx, dy = apy - v * aby, dz = apz - v * abz;
    return dx * dx + dy * dy + dz * dz;
  }

  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz;

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const dx = apx - w * acx, dy = apy - w * acy, dz = apz - w * acz;
    return dx * dx + dy * dy + dz * dz;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    const dx = bpx - w * (cx - bx);
    const dy = bpy - w * (cy - by);
    const dz = bpz - w * (cz - bz);
    return dx * dx + dy * dy + dz * dz;
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const dx = apx - abx * v - acx * w;
  const dy = apy - aby * v - acy * w;
  const dz = apz - abz * v - acz * w;
  return dx * dx + dy * dy + dz * dz;
}

/** Exact O(N) 1D squared Euclidean Distance Transform (Felzenszwalb & Huttenlocher). */
function edt1d(
  f: Float32Array,
  n: number,
  d: Float32Array,
  v: Int32Array,
  z: Float32Array,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = -INF_DIST;
  z[1] = INF_DIST;
  for (let q = 1; q < n; q++) {
    const fq = f[q]!;
    if (fq >= INF_DIST * 0.5) continue;
    while (true) {
      const vk = v[k]!;
      const fvk = f[vk]!;
      if (fvk >= INF_DIST * 0.5) {
        v[k] = q;
        break;
      }
      const s = (fq + q * q - (fvk + vk * vk)) / (2 * (q - vk));
      if (s <= z[k]!) {
        k--;
      } else {
        k++;
        v[k] = q;
        z[k] = s;
        z[k + 1] = INF_DIST;
        break;
      }
    }
  }
  if (f[v[0]!]! >= INF_DIST * 0.5) {
    for (let q = 0; q < n; q++) d[q] = INF_DIST;
    return;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const dq = q - v[k]!;
    d[q] = dq * dq + f[v[k]!]!;
  }
}

/**
 * Exact O(N) 2D Horizontal Per-Slice squared Euclidean Distance Transform (in voxel^2 units).
 * Runs exact Felzenszwalb-Huttenlocher EDT independently on every horizontal (s, b) slice `ih`,
 * so rolling-ball closing fillets ONLY the horizontal buccal & palatal/lingual interproximal
 * embrasures between Tooth A & Tooth B — with ZERO vertical overhang bleed over proclined
 * incisors or bulging molars!
 */
function computeEdt2dPerSliceSq(
  zeroMask: Uint8Array,
  ns: number,
  nb: number,
  nh: number,
  outSq: Float32Array,
): void {
  const strideS = nb * nh;
  const strideB = nh;
  const maxDim = Math.max(ns, nb);
  const f = new Float32Array(maxDim);
  const d = new Float32Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float32Array(maxDim + 1);

  for (let ih = 0; ih < nh; ih++) {
    // Pass 1: along b
    for (let is = 0; is < ns; is++) {
      const offSH = is * strideS + ih;
      for (let ib = 0; ib < nb; ib++) {
        f[ib] = zeroMask[offSH + ib * strideB] === 1 ? 0 : INF_DIST;
      }
      edt1d(f, nb, d, v, z);
      for (let ib = 0; ib < nb; ib++) {
        outSq[offSH + ib * strideB] = d[ib]!;
      }
    }

    // Pass 2: along s
    for (let ib = 0; ib < nb; ib++) {
      const offBH = ib * strideB + ih;
      for (let is = 0; is < ns; is++) {
        f[is] = outSq[is * strideS + offBH]!;
      }
      edt1d(f, ns, d, v, z);
      for (let is = 0; is < ns; is++) {
        outSq[is * strideS + offBH] = d[is]!;
      }
    }
  }
}

/**
 * Exact O(N) 3D squared Euclidean Distance Transform (in voxel^2 units).
 * `zeroMask[idx] === 1` denotes distance-0 seed voxels.
 */
function computeEdt3dSq(
  zeroMask: Uint8Array,
  ns: number,
  nb: number,
  nh: number,
  outSq: Float32Array,
): void {
  const strideS = nb * nh;
  const strideB = nh;
  const maxDim = Math.max(ns, nb, nh);
  const f = new Float32Array(maxDim);
  const d = new Float32Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float32Array(maxDim + 1);

  // Pass 1: along h
  for (let is = 0; is < ns; is++) {
    const offS = is * strideS;
    for (let ib = 0; ib < nb; ib++) {
      const base = offS + ib * strideB;
      for (let ih = 0; ih < nh; ih++) {
        f[ih] = zeroMask[base + ih] === 1 ? 0 : INF_DIST;
      }
      edt1d(f, nh, d, v, z);
      for (let ih = 0; ih < nh; ih++) {
        outSq[base + ih] = d[ih]!;
      }
    }
  }

  // Pass 2: along b
  for (let is = 0; is < ns; is++) {
    const offS = is * strideS;
    for (let ih = 0; ih < nh; ih++) {
      for (let ib = 0; ib < nb; ib++) {
        f[ib] = outSq[offS + ib * strideB + ih]!;
      }
      edt1d(f, nb, d, v, z);
      for (let ib = 0; ib < nb; ib++) {
        outSq[offS + ib * strideB + ih] = d[ib]!;
      }
    }
  }

  // Pass 3: along s
  for (let ib = 0; ib < nb; ib++) {
    const offB = ib * strideB;
    for (let ih = 0; ih < nh; ih++) {
      const offBH = offB + ih;
      for (let is = 0; is < ns; is++) {
        f[is] = outSq[is * strideS + offBH]!;
      }
      edt1d(f, ns, d, v, z);
      for (let is = 0; is < ns; is++) {
        outSq[is * strideS + offBH] = d[is]!;
      }
    }
  }
}

function fillAndSmooth1D(arr: Float32Array, valid: Uint8Array, passes: number): boolean {
  const n = arr.length;
  let first = -1;
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (valid[i] === 1 && Number.isFinite(arr[i]!)) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) return false;
  let prev = first;
  for (let i = first + 1; i <= last; i++) {
    if (valid[i] === 1 && Number.isFinite(arr[i]!)) {
      if (i > prev + 1) {
        const a = arr[prev]!, b = arr[i]!;
        for (let k = prev + 1; k < i; k++) {
          const t = (k - prev) / (i - prev);
          arr[k] = a * (1 - t) + b * t;
        }
      }
      prev = i;
    }
  }
  for (let i = 0; i < first; i++) arr[i] = arr[first]!;
  for (let i = last + 1; i < n; i++) arr[i] = arr[last]!;

  const tmp = new Float32Array(n);
  for (let p = 0; p < passes; p++) {
    tmp.set(arr);
    for (let i = 1; i < n - 1; i++) {
      arr[i] = tmp[i - 1]! * 0.25 + tmp[i]! * 0.5 + tmp[i + 1]! * 0.25;
    }
  }
  return true;
}

function computeSignedVolumeMm3(positions: Float32Array): number {
  let vol6 = 0;
  for (let i = 0; i + 8 < positions.length; i += 9) {
    const ax = positions[i]!, ay = positions[i + 1]!, az = positions[i + 2]!;
    const bx = positions[i + 3]!, by = positions[i + 4]!, bz = positions[i + 5]!;
    const cx = positions[i + 6]!, cy = positions[i + 7]!, cz = positions[i + 8]!;
    vol6 +=
      ax * (by * cz - bz * cy) +
      ay * (bz * cx - bx * cz) +
      az * (bx * cy - by * cx);
  }
  return Math.abs(vol6) / 6;
}

interface CachedContactVoxelField {
  readonly px: number;
  readonly py: number;
  readonly pz: number;
  readonly eS: Vector3;
  readonly eB: Vector3;
  readonly eH: Vector3;
  readonly isAnt: boolean;
  readonly isLowerAnt: boolean;
  readonly isUpper: boolean;
  readonly widthScale: number;
  readonly step: number;
  readonly shellPad: number;
  readonly sMinBox: number;
  readonly bMinBox: number;
  readonly hMinBox: number;
  readonly ns: number;
  readonly nb: number;
  readonly nh: number;
  readonly minB_A: number;
  readonly maxB_A: number;
  readonly minB_B: number;
  readonly maxB_B: number;
  readonly maxHTooth: number;
  readonly fallbackGumH: number;
  readonly gumCollarRef: number;
  readonly bContactCenter: number;
  readonly overallMinGap: number;
  readonly pairContactH: number;
  readonly inGumSpan2D: Uint8Array;
  readonly gumWallFloor: Float32Array;
  readonly gumAtB: Float32Array;
  readonly enamelTop2D: Float32Array;
  readonly ridgeHA: Float32Array;
  readonly ridgeHB: Float32Array;
  readonly solidTooth: Uint8Array;
  readonly innerTooth: Uint8Array;
  readonly toothOwnerShell: Uint8Array;
  readonly solidGum: Uint8Array | null;
  readonly maxBA_h: Float32Array;
  readonly minBA_h: Float32Array;
  readonly maxBB_h: Float32Array;
  readonly minBB_h: Float32Array;
  readonly validA_h: Uint8Array;
  readonly validB_h: Uint8Array;
  readonly dToAttSqVox: Float32Array | null;
  readonly dSolidSqVox: Float32Array;
  readonly crownSpanRef: number;
  readonly minExposedPairH: number;
}

const contactVoxelCache = new WeakMap<BufferGeometry, Map<string, CachedContactVoxelField>>();
const MAX_CACHED_CONTACTS_PER_GEOM = 36;

/**
 * Generates a smooth, watertight, Titan-grade interproximal digital wax solid strictly inside
 * a local upright bounding box around one contact marker using 3D Rolling-Ball Morphological Closing.
 *
 * Caches the thickness-independent voxelized tooth/gum/attachment geometry per stage contact so
 * live Wax Thickness slider adjustments (`0.10 -> 1.50 mm`) recompute real geometry ~5x faster!
 */
export function buildRollingBallInterproximalWedge(
  geometry: BufferGeometry,
  rayField: ArchRaycastField,
  contact: DetectedContact,
  options: FlushInterproximalMeshOptions = {},
): RollingBallBuildOutcome {
  const thicknessMm = clamp(options.thicknessMm ?? 0.60, 0.10, 1.50);
  const {
    isUpper,
    uAxis,
    vAxis,
    u0,
    v0,
    attachmentTris,
    enamelCellSize,
    enamelCellNu,
    enamelCellNv,
    enamelCellOffsets,
    enamelCellTris,
    gumCellOffsets,
    gumCellTris,
  } = rayField;

  const pos = geometry.getAttribute("position") as BufferAttribute | undefined;
  if (!pos) return { result: null, failReason: "no-positions" };
  const index = geometry.getIndex();

  const rawPx = contact.position[0];
  const rawPy = contact.position[1];
  const rawPz = contact.position[2];

  // -------------------------------------------------------------------------
  // 0. Upright Anatomical Contact Frame (eS, eB, eH) — Immune to Pull-Off Tilt!
  // -------------------------------------------------------------------------
  const eH = new Vector3(0, isUpper ? -1 : 1, 0);
  const tanSrc = options.tangent ?? contact.normal;
  const eS = new Vector3(tanSrc[0], tanSrc[1], tanSrc[2]);
  eS.addScaledVector(eH, -eS.dot(eH));
  if (eS.lengthSq() < 1e-5) {
    const focusWorld = uAxis
      .clone()
      .multiplyScalar(rayField.archFocusU)
      .addScaledVector(vAxis, rayField.archFocusV);
    const rad = new Vector3(rawPx - focusWorld.x, 0, rawPz - focusWorld.z);
    eS.crossVectors(eH, rad);
  }
  if (eS.lengthSq() < 1e-5) eS.set(1, 0, 0);
  eS.normalize();

  const eB = new Vector3().crossVectors(eH, eS).normalize();
  const cU0 = rawPx * uAxis.x + rawPy * uAxis.y + rawPz * uAxis.z;
  const cV0 = rawPx * vAxis.x + rawPy * vAxis.y + rawPz * vAxis.z;
  const bU = eB.x * uAxis.x + eB.y * uAxis.y + eB.z * uAxis.z;
  const bV = eB.x * vAxis.x + eB.y * vAxis.y + eB.z * vAxis.z;
  const dU = cU0 - rayField.archFocusU;
  const dV = cV0 - rayField.archFocusV;
  // On real horseshoe arches (|c - focus| >> 2.5 mm), point eB radially outward away from archFocus.
  // On degenerate 2-tooth straight segments where focus lies directly on the contact line, keep
  // eB stably oriented toward +Z (anterior labial) so tiny movements never flip buccal <-> lingual!
  if (Math.hypot(dU, dV) >= 2.5) {
    if (dU * bU + dV * bV < 0) eB.negate();
  } else if (eB.z < 0) {
    eB.negate();
  }

  const isAnt =
    options.isAnterior ??
    (Math.abs(contact.toothA % 10) <= 3 && Math.abs(contact.toothB % 10) <= 3);
  const isLowerAnt = !isUpper && isAnt;

  // Lookup or build thickness-independent cached voxel field for this contact on this geometry
  const voxelCacheKey = `${contact.contactKey}|${isUpper ? "U" : "L"}|${isAnt ? "A" : "P"}|${rawPx.toFixed(2)},${rawPy.toFixed(2)},${rawPz.toFixed(2)}|${eS.x.toFixed(3)},${eS.z.toFixed(3)}|${options.toothIdA ?? -1}:${options.toothIdB ?? -1}|${attachmentTris.length}`;
  let geomCache = contactVoxelCache.get(geometry);
  if (!geomCache) {
    geomCache = new Map();
    contactVoxelCache.set(geometry, geomCache);
  }
  let cached = geomCache.get(voxelCacheKey);
  if (!cached) {
    let px = rawPx;
    let py = rawPy;
    let pz = rawPz;
    const sWindow = isAnt ? 3.4 : 4.4;
    const bWindow = isAnt ? 6.5 : 10.5;

  // -------------------------------------------------------------------------
  // 1. Collect Local Enamel Triangles (Tooth A + Tooth B) & Align Seam Origin
  // -------------------------------------------------------------------------
  const enamelTris: number[] = []; // 9 floats per tri: s0,b0,h0, s1,b1,h1, s2,b2,h2
  const enamelOwner: number[] = [];
  {
    const triToothId = rayField.segmentation.triToothId;
    const seen = new Set<number>();
    const Rcol = Math.hypot(sWindow + 1.6, bWindow + 0.6);
    const ciMin = Math.max(0, Math.floor((cU0 - Rcol - u0) / enamelCellSize));
    const ciMax = Math.min(enamelCellNu - 1, Math.floor((cU0 + Rcol - u0) / enamelCellSize));
    const cjMin = Math.max(0, Math.floor((cV0 - Rcol - v0) / enamelCellSize));
    const cjMax = Math.min(enamelCellNv - 1, Math.floor((cV0 + Rcol - v0) / enamelCellSize));

    for (let ci = ciMin; ci <= ciMax; ci++) {
      for (let cj = cjMin; cj <= cjMax; cj++) {
        const cell = ci * enamelCellNv + cj;
        const start = enamelCellOffsets[cell]!;
        const end = enamelCellOffsets[cell + 1]!;
        for (let idx = start; idx < end; idx++) {
          const t = enamelCellTris[idx]!;
          if (seen.has(t)) continue;
          seen.add(t);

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
          if (Math.abs(gs) > sWindow + 1.4) continue;
          const gb = gx * eB.x + gy * eB.y + gz * eB.z;
          if (Math.abs(gb) > bWindow) continue;

          const r0x = x0 - px, r0y = y0 - py, r0z = z0 - pz;
          const r1x = x1 - px, r1y = y1 - py, r1z = z1 - pz;
          const r2x = x2 - px, r2y = y2 - py, r2z = z2 - pz;

          enamelTris.push(
            r0x * eS.x + r0y * eS.y + r0z * eS.z,
            r0x * eB.x + r0y * eB.y + r0z * eB.z,
            x0 * eH.x + y0 * eH.y + z0 * eH.z,
            r1x * eS.x + r1y * eS.y + r1z * eS.z,
            r1x * eB.x + r1y * eB.y + r1z * eB.z,
            x1 * eH.x + y1 * eH.y + z1 * eH.z,
            r2x * eS.x + r2y * eS.y + r2z * eS.z,
            r2x * eB.x + r2y * eB.y + r2z * eB.z,
            x2 * eH.x + y2 * eH.y + z2 * eH.z,
          );
          enamelOwner.push(triToothId[t]!);
        }
      }
    }
  }

  const nEnamel = enamelOwner.length;
  if (nEnamel < 12) return { result: null, failReason: "few-samples" };

  // Identify Tooth A (s < 0) vs Tooth B (s > 0)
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
    for (let ti = 0; ti < nEnamel; ti++) {
      const own = enamelOwner[ti]!;
      if (own !== options.toothIdA && own !== options.toothIdB) continue;
      const off = ti * 9;
      const cs = (enamelTris[off]! + enamelTris[off + 3]! + enamelTris[off + 6]!) / 3;
      if (Math.abs(cs) > 3.4) continue;
      if (own === options.toothIdA) { sumSA += cs; cntA++; }
      else { sumSB += cs; cntB++; }
    }
    if (cntA >= 6 && cntB >= 6) {
      useExplicitIds = true;
      if (sumSA / cntA <= sumSB / cntB) {
        expIdA = options.toothIdA;
        expIdB = options.toothIdB;
      } else {
        expIdA = options.toothIdB;
        expIdB = options.toothIdA;
      }
    }
  }

  // Smoothly re-center origin onto the physical contact plane between Tooth A and Tooth B
  if (useExplicitIds) {
    let maxSA = -Infinity;
    let minSB = Infinity;
    for (let ti = 0; ti < nEnamel; ti++) {
      const own = enamelOwner[ti]!;
      if (own !== expIdA && own !== expIdB) continue;
      const off = ti * 9;
      for (let k = 0; k < 3; k++) {
        const sv = enamelTris[off + k * 3]!;
        if (Math.abs(sv) > 2.8) continue;
        if (own === expIdA && sv > maxSA) maxSA = sv;
        else if (own === expIdB && sv < minSB) minSB = sv;
      }
    }
    if (Number.isFinite(maxSA) && Number.isFinite(minSB)) {
      const rawShift = (maxSA + minSB) * 0.5;
      const absShift = Math.abs(rawShift);
      if (absShift <= 2.2) {
        const seamShift = rawShift * smoothstep(0.04, 0.30, absShift);
        if (Math.abs(seamShift) > 0.01) {
          px += seamShift * eS.x;
          py += seamShift * eS.y;
          pz += seamShift * eS.z;
          for (let i = 0; i < enamelTris.length; i += 3) {
            enamelTris[i] = enamelTris[i]! - seamShift;
          }
        }
      }
    }
  }

  // Filter strictly to Tooth A & Tooth B triangles (never include 3rd neighbor teeth!)
  const pairTris: number[] = [];
  const pairSide: number[] = []; // 0 = Tooth A, 1 = Tooth B
  let minBTooth = Infinity, maxBTooth = -Infinity;
  let minB_A = Infinity, maxB_A = -Infinity;
  let minB_B = Infinity, maxB_B = -Infinity;
  let minHTooth = Infinity, maxHTooth = -Infinity;
  let minSA = Infinity, maxSA = -Infinity;
  let minSB = Infinity, maxSB = -Infinity;
  let cntPairA = 0, cntPairB = 0;

  for (let ti = 0; ti < nEnamel; ti++) {
    const off = ti * 9;
    const s0 = enamelTris[off]!, b0 = enamelTris[off + 1]!, h0 = enamelTris[off + 2]!;
    const s1 = enamelTris[off + 3]!, b1 = enamelTris[off + 4]!, h1 = enamelTris[off + 5]!;
    const s2 = enamelTris[off + 6]!, b2 = enamelTris[off + 7]!, h2 = enamelTris[off + 8]!;
    let side = -1;
    if (useExplicitIds) {
      const own = enamelOwner[ti]!;
      if (own === expIdA) side = 0;
      else if (own === expIdB) side = 1;
      else continue;
    } else {
      const cs = (s0 + s1 + s2) / 3;
      if (Math.abs(cs) > sWindow) continue;
      side = cs < 0 ? 0 : 1;
    }

    pairTris.push(s0, b0, h0, s1, b1, h1, s2, b2, h2);
    pairSide.push(side);
    if (side === 0) cntPairA++;
    else cntPairB++;

    const tMinS = Math.min(s0, s1, s2), tMaxS = Math.max(s0, s1, s2);
    const tMinB = Math.min(b0, b1, b2), tMaxB = Math.max(b0, b1, b2);
    const tMinH = Math.min(h0, h1, h2), tMaxH = Math.max(h0, h1, h2);
    if (Math.max(Math.abs(tMinS), Math.abs(tMaxS)) <= sWindow + 0.6) {
      if (tMinB < minBTooth) minBTooth = tMinB;
      if (tMaxB > maxBTooth) maxBTooth = tMaxB;
      if (tMinH < minHTooth) minHTooth = tMinH;
      if (tMaxH > maxHTooth) maxHTooth = tMaxH;
      if (side === 0) {
        if (tMinB < minB_A) minB_A = tMinB;
        if (tMaxB > maxB_A) maxB_A = tMaxB;
      } else {
        if (tMinB < minB_B) minB_B = tMinB;
        if (tMaxB > maxB_B) maxB_B = tMaxB;
      }
    }
    if (side === 0) {
      if (tMinS < minSA) minSA = tMinS;
      if (tMaxS > maxSA) maxSA = tMaxS;
    } else {
      if (tMinS < minSB) minSB = tMinS;
      if (tMaxS > maxSB) maxSB = tMaxS;
    }
  }

  if (cntPairA < 4 || cntPairB < 4 || !Number.isFinite(minBTooth) || !Number.isFinite(minHTooth)) {
    return { result: null, failReason: "missing-side" };
  }
  if (!Number.isFinite(minB_A)) { minB_A = minBTooth; maxB_A = maxBTooth; }
  if (!Number.isFinite(minB_B)) { minB_B = minBTooth; maxB_B = maxBTooth; }

  // Collect local pink gum triangles from rayField's gum spatial hash (exact upright frame!)
  const gumTris: number[] = [];
  if (gumCellOffsets && gumCellTris) {
    const cU = px * uAxis.x + py * uAxis.y + pz * uAxis.z;
    const cV = px * vAxis.x + py * vAxis.y + pz * vAxis.z;
    const seenGum = new Set<number>();
    const Rgum = Math.hypot(sWindow + 2.0, bWindow + 2.0);
    const ciMin = Math.max(0, Math.floor((cU - Rgum - u0) / enamelCellSize));
    const ciMax = Math.min(enamelCellNu - 1, Math.floor((cU + Rgum - u0) / enamelCellSize));
    const cjMin = Math.max(0, Math.floor((cV - Rgum - v0) / enamelCellSize));
    const cjMax = Math.min(enamelCellNv - 1, Math.floor((cV + Rgum - v0) / enamelCellSize));
    for (let ci = ciMin; ci <= ciMax; ci++) {
      for (let cj = cjMin; cj <= cjMax; cj++) {
        const cell = ci * enamelCellNv + cj;
        const start = gumCellOffsets[cell]!;
        const end = gumCellOffsets[cell + 1]!;
        for (let idx = start; idx < end; idx++) {
          const t = gumCellTris[idx]!;
          if (seenGum.has(t)) continue;
          seenGum.add(t);
          const i0 = index ? index.getX(t * 3) : t * 3;
          const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
          const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
          const x0 = pos.getX(i0), y0 = pos.getY(i0), z0 = pos.getZ(i0);
          const x1 = pos.getX(i1), y1 = pos.getY(i1), z1 = pos.getZ(i1);
          const x2 = pos.getX(i2), y2 = pos.getY(i2), z2 = pos.getZ(i2);
          const r0x = x0 - px, r0y = y0 - py, r0z = z0 - pz;
          const r1x = x1 - px, r1y = y1 - py, r1z = z1 - pz;
          const r2x = x2 - px, r2y = y2 - py, r2z = z2 - pz;
          const s0 = r0x * eS.x + r0y * eS.y + r0z * eS.z;
          const s1 = r1x * eS.x + r1y * eS.y + r1z * eS.z;
          const s2 = r2x * eS.x + r2y * eS.y + r2z * eS.z;
          if (Math.max(s0, s1, s2) < -sWindow - 1.5 || Math.min(s0, s1, s2) > sWindow + 1.5) continue;
          const b0 = r0x * eB.x + r0y * eB.y + r0z * eB.z;
          const b1 = r1x * eB.x + r1y * eB.y + r1z * eB.z;
          const b2 = r2x * eB.x + r2y * eB.y + r2z * eB.z;
          if (Math.max(b0, b1, b2) < minBTooth - 3.5 || Math.min(b0, b1, b2) > maxBTooth + 3.5) continue;
          gumTris.push(
            s0, b0, x0 * eH.x + y0 * eH.y + z0 * eH.z,
            s1, b1, x1 * eH.x + y1 * eH.y + z1 * eH.z,
            s2, b2, x2 * eH.x + y2 * eH.y + z2 * eH.z,
          );
        }
      }
    }
  }

  // Collect local orthodontic attachment triangles for clean carving exclusion
  const attTrisLocal: number[] = [];
  if (attachmentTris.length > 0) {
    for (let ai = 0; ai < attachmentTris.length; ai++) {
      const t = attachmentTris[ai]!;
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
      const gb = gx * eB.x + gy * eB.y + gz * eB.z;
      if (Math.abs(gs) > sWindow + 1.0 || gb < minBTooth - 2.0 || gb > maxBTooth + 2.0) continue;
      const r0x = x0 - px, r0y = y0 - py, r0z = z0 - pz;
      const r1x = x1 - px, r1y = y1 - py, r1z = z1 - pz;
      const r2x = x2 - px, r2y = y2 - py, r2z = z2 - pz;
      attTrisLocal.push(
        r0x * eS.x + r0y * eS.y + r0z * eS.z, r0x * eB.x + r0y * eB.y + r0z * eB.z, x0 * eH.x + y0 * eH.y + z0 * eH.z,
        r1x * eS.x + r1y * eS.y + r1z * eS.z, r1x * eB.x + r1y * eB.y + r1z * eB.z, x1 * eH.x + y1 * eH.y + z1 * eH.z,
        r2x * eS.x + r2y * eS.y + r2z * eS.z, r2x * eB.x + r2y * eB.y + r2z * eB.z, x2 * eH.x + y2 * eH.y + z2 * eH.z,
      );
    }
  }

  // -------------------------------------------------------------------------
  // 2. Thickness-Independent Fixed Voxel Box (Enables 5x Faster Live Slider!)
  // -------------------------------------------------------------------------
  const blSpan = clamp(maxBTooth - minBTooth, 4.5, 13.0);
  const widthScale = clamp(blSpan / 7.8, 0.82, 1.44);

  // Mesiodistal box spans strictly inside Tooth A core .. Tooth B core
  const sHalfCap = isAnt ? 2.45 : 3.35;
  const sMinRaw = Math.max(-sHalfCap, Number.isFinite(minSA) ? Math.min(-1.0, minSA) : -sHalfCap);
  const sMaxRaw = Math.min(sHalfCap, Number.isFinite(maxSB) ? Math.max(1.0, maxSB) : sHalfCap);

  // Determine the true visible gingival floor from local gum triangles near the crown collar
  // (prevents buried root stumps & deep alveolar skirts from creating underground wax icebergs!).
  let minCollarGumH = Infinity;
  let maxCollarGumH = -Infinity;
  const collarCutH = Number.isFinite(contact.baseY)
    ? Math.min(minHTooth, contact.baseY * (isUpper ? -1 : 1)) - 2.6
    : minHTooth - 2.6;
  for (let ti = 0; ti < gumTris.length; ti += 9) {
    const h0 = gumTris[ti + 2]!, h1 = gumTris[ti + 5]!, h2 = gumTris[ti + 8]!;
    const triMaxH = Math.max(h0, h1, h2);
    if (triMaxH < collarCutH) continue;
    const triMinH = Math.min(h0, h1, h2);
    const sMid = (gumTris[ti]! + gumTris[ti + 3]! + gumTris[ti + 6]!) / 3;
    const bMid = (gumTris[ti + 1]! + gumTris[ti + 4]! + gumTris[ti + 7]!) / 3;
    if (Math.abs(sMid) <= sHalfCap + 0.6 && bMid >= minBTooth - 1.2 && bMid <= maxBTooth + 1.2) {
      if (triMaxH > maxCollarGumH) maxCollarGumH = triMaxH;
      if (triMinH < minCollarGumH) minCollarGumH = triMinH;
    }
  }
  const effectiveMinH = Number.isFinite(maxCollarGumH)
    ? Math.max(minHTooth - 1.35, Math.min(minCollarGumH, maxCollarGumH - 2.4) - 1.15)
    : minHTooth - 1.35;

  // Fixed buccolingual padding sized for maximum 1.50 mm rolling-ball radius so the ENTIRE
  // voxelized tooth/gum/attachment grid is 100% identical across 0.10 -> 0.60 -> 1.50 mm:
  // guarantees both strict mathematical monotonicity AND instant slider caching!
  const maxBuccR = isLowerAnt
    ? 2.25 * widthScale
    : isAnt
      ? 2.35 * widthScale
      : 4.30 * widthScale;
  const maxLingR = isAnt ? (isUpper ? 4.25 : 2.90) * widthScale : maxBuccR;
  const estSpanS = Math.max(2.0, sMaxRaw - sMinRaw + 0.4);
  const estSpanH = Math.max(3.0, (maxHTooth - effectiveMinH) + 0.6);
  const estSpanBRef = Math.max(4.0, (maxBTooth - minBTooth) + maxBuccR + maxLingR + 0.8);
  // Higher-precision grid (0.125 mm ant / 0.14 mm post) for crisp v26-grade CAD edges
  const minStepForCap = Math.cbrt((estSpanS * estSpanBRef * estSpanH) / 210_000);
  const step = clamp(Math.max(isAnt ? 0.125 : 0.14, minStepForCap), 0.125, 0.185);

  const sMinBox = sMinRaw - step;
  const sMaxBox = sMaxRaw + step;

  const bPadBucc = maxBuccR + step * 2.0;
  const bPadLing = maxLingR + step * 2.0;
  const bMinBox = Math.floor((minBTooth - bPadLing) / step) * step;
  const bMaxBox = Math.ceil((maxBTooth + bPadBucc) / step) * step;

  const hMinBox = effectiveMinH;
  const hMaxBox = maxHTooth + step * 3.0;

  const ns = Math.max(16, Math.ceil((sMaxBox - sMinBox) / step) + 1);
  const nb = Math.max(24, Math.ceil((bMaxBox - bMinBox) / step) + 1);
  const nh = Math.max(18, Math.ceil((hMaxBox - hMinBox) / step) + 1);
  const totalVox = ns * nb * nh;
  const strideS = nb * nh;
  const strideB = nh;

  // -------------------------------------------------------------------------
  // 3. Smooth C2 Occlusal Ceiling hRoof(b), Enamel Tops, & Local Papilla Floor
  // -------------------------------------------------------------------------
  const gumTop2D = new Float32Array(ns * nb).fill(-Infinity);
  const enamelTop2D = new Float32Array(ns * nb).fill(-Infinity);

  // Rasterize gum triangles -> highest visible gingival surface per (is, ib) column.
  // Skip deep baseplate floor / carved tooth-socket bottom triangles (> 6.5 mm below collar crest
  // or below the voxel box) so interior socket cutouts interpolate smoothly from real papilla rims!
  const minValidGumH = Math.max(
    hMinBox - 0.15,
    Number.isFinite(maxCollarGumH) ? maxCollarGumH - 6.5 : -Infinity,
  );
  for (let ti = 0; ti < gumTris.length; ti += 9) {
    const as = gumTris[ti]!, ab = gumTris[ti + 1]!, ah = gumTris[ti + 2]!;
    const bs = gumTris[ti + 3]!, bb = gumTris[ti + 4]!, bh = gumTris[ti + 5]!;
    const cs = gumTris[ti + 6]!, cb = gumTris[ti + 7]!, ch = gumTris[ti + 8]!;
    if (Math.max(ah, bh, ch) < minValidGumH) continue;
    const is0 = Math.max(0, Math.floor((Math.min(as, bs, cs) - sMinBox) / step));
    const is1 = Math.min(ns - 1, Math.ceil((Math.max(as, bs, cs) - sMinBox) / step));
    const ib0 = Math.max(0, Math.floor((Math.min(ab, bb, cb) - bMinBox) / step));
    const ib1 = Math.min(nb - 1, Math.ceil((Math.max(ab, bb, cb) - bMinBox) / step));
    if (is1 < is0 || ib1 < ib0) continue;
    const denom = (bb - cb) * (as - cs) + (cs - bs) * (ab - cb);
    if (Math.abs(denom) < 1e-7) continue;
    const invD = 1 / denom;
    for (let is = is0; is <= is1; is++) {
      const sv = sMinBox + is * step;
      for (let ib = ib0; ib <= ib1; ib++) {
        const bv = bMinBox + ib * step;
        const w0 = ((bb - cb) * (sv - cs) + (cs - bs) * (bv - cb)) * invD;
        const w1 = ((cb - ab) * (sv - cs) + (as - cs) * (bv - cb)) * invD;
        const w2 = 1 - w0 - w1;
        if (w0 < -0.05 || w1 < -0.05 || w2 < -0.05) continue;
        const hh = w0 * ah + w1 * bh + w2 * ch;
        if (hh < minValidGumH) continue;
        const cIdx = is * nb + ib;
        if (hh > gumTop2D[cIdx]!) gumTop2D[cIdx] = hh;
      }
    }
  }

  // Track exact physical pink-gum coverage vs empty open air outside the arch ridge!
  // Never propagate gumTop2D outward into empty black space in front of proclined incisors
  // (eliminates floating blue icicles hanging off tilted front teeth!).
  const hasRealGum2D = new Uint8Array(ns * nb);
  const inGumSpan2D = new Uint8Array(ns * nb);
  let gumSum = 0, gumCnt = 0;
  for (let i = 0; i < ns * nb; i++) {
    if (Number.isFinite(gumTop2D[i]!)) {
      hasRealGum2D[i] = 1;
      gumSum += gumTop2D[i]!;
      gumCnt++;
    }
  }
  const hasAnyGum = gumCnt >= 8;
  if (hasAnyGum) {
    // Per mesiodistal column `is`, mark interior [minGumB, maxGumB] (plus 1-voxel safety seam)
    // so tooth-socket holes inside the gum ridge get filled, while open air outside the gum stays 0!
    for (let is = 0; is < ns; is++) {
      let loB = nb, hiB = -1;
      for (let ib = 0; ib < nb; ib++) {
        if (hasRealGum2D[is * nb + ib] === 1) {
          if (ib < loB) loB = ib;
          if (ib > hiB) hiB = ib;
        }
      }
      if (loB <= hiB) {
        const pLo = Math.max(0, loB - 1);
        const pHi = Math.min(nb - 1, hiB + 1);
        for (let ib = pLo; ib <= pHi; ib++) inGumSpan2D[is * nb + ib] = 1;
      }
    }
  } else {
    inGumSpan2D.fill(1);
  }

  const fallbackGumH = Number.isFinite(maxCollarGumH)
    ? maxCollarGumH - 0.6
    : gumCnt > 0
      ? gumSum / gumCnt
      : minHTooth + 0.25;
  // Fill ONLY interior missing gumTop2D columns (tooth-socket cutouts inside inGumSpan2D!)
  if (gumCnt > 0 && gumCnt < ns * nb) {
    const prevG = new Float32Array(ns * nb);
    for (let pass = 0; pass < 28; pass++) {
      prevG.set(gumTop2D);
      let changed = false;
      for (let is = 0; is < ns; is++) {
        for (let ib = 0; ib < nb; ib++) {
          const c = is * nb + ib;
          if (Number.isFinite(prevG[c]!)) continue;
          let sum = 0, w = 0;
          if (is > 0 && Number.isFinite(prevG[(is - 1) * nb + ib]!)) { sum += prevG[(is - 1) * nb + ib]!; w++; }
          if (is + 1 < ns && Number.isFinite(prevG[(is + 1) * nb + ib]!)) { sum += prevG[(is + 1) * nb + ib]!; w++; }
          if (ib > 0 && Number.isFinite(prevG[is * nb + ib - 1]!)) { sum += prevG[is * nb + ib - 1]!; w++; }
          if (ib + 1 < nb && Number.isFinite(prevG[is * nb + ib + 1]!)) { sum += prevG[is * nb + ib + 1]!; w++; }
          if (w > 0) {
            gumTop2D[c] = sum / w;
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
  }
  for (let i = 0; i < ns * nb; i++) {
    if (!Number.isFinite(gumTop2D[i]!)) gumTop2D[i] = fallbackGumH;
  }

  // Non-cliff-dropping interproximal papilla floor `gumWallFloor[is, ib]`:
  // The labial/lingual alveolar gingiva drops sharply apically (-4..-8 mm) right past the
  // tooth-gum collar. A raw 2D heightmap `gumTop2D` interprets that vertical gum wall cliff
  // as open air, letting wax climb up over the pink gingiva as two-pronged U-forks / bunny ears
  // and scalloped cervical drips! Sweeping outward from the interdental papilla crest along `b`
  // and `s` with an anatomical slope cap preserves the true curved gingival collar (including
  // buccal/lingual molar CEJs) while 100% blocking vertical alveolar wall cliff-drops.
  const gumWallFloor = new Float32Array(gumTop2D);
  if (hasAnyGum) {
    // Two-zone anterior labial sweep:
    //   - On upper anteriors, follow the true interdental papilla arch up to 0.80 slope inside the
    //     embrasure and clamp to 0.20 at the vertical alveolar cliff (zero bunny ears!).
    //   - On lower anteriors (`isLowerAnt`), keep the labial papilla slope tight (`0.42 -> 0.16`)
    //     so prominent root necks (#42/#41/#43) never pull wax downward into cervical drips!
    // Palatal/lingual (-b) gum naturally slopes ~40 deg toward palate/floor of mouth -> 0.90.
    const maxSlopeBuccInner = isLowerAnt ? 0.42 : 0.80;
    const maxSlopeBuccCliff = isLowerAnt ? 0.16 : 0.20;
    const maxSlopeLing = 0.90;
    // Flat-crest mesiodistal papilla floor (`0.08` on BOTH fronts & premolars/molars):
    // runs smoothly straight across the pink papilla crest into Tooth A & Tooth B, eliminating
    // flanking U-mitten ears on upper premolars AND bottom papilla V-notches!
    const maxSlopeS = 0.08;
    const stepDropLing = maxSlopeLing * step;
    const stepDropS = maxSlopeS * step;
    const ibInner0 = Math.max(0, Math.floor((minBTooth - 0.35 - bMinBox) / step));
    const ibInner1 = Math.min(nb - 1, Math.floor((maxBTooth - 0.30 - bMinBox) / step));
    const ibFallback = clamp(Math.round((0 - bMinBox) / step), 0, nb - 1);

    // 1. Buccolingual sweep outward from each column's true interdental papilla peak:
    //    - Anteriors: C1-smooth ramp 0.85 -> 0.20 at the labial gum wall (zero bunny ears!).
    //    - Posteriors: stay open across curved buccal molar collars while capping steep outer
    //      alveolar cliffs past `maxBTooth - 0.85` so terminal molar tabs never climb onto pink gum!
    for (let is = 0; is < ns; is++) {
      const rowOff = is * nb;
      let ibPeak = ibFallback;
      let bestH = -Infinity;
      const lo = ibInner0 <= ibInner1 ? ibInner0 : 0;
      const hi = ibInner0 <= ibInner1 ? ibInner1 : nb - 1;
      for (let ib = lo; ib <= hi; ib++) {
        if (inGumSpan2D[rowOff + ib] === 0) continue;
        const gh = gumWallFloor[rowOff + ib]!;
        if (gh > bestH) {
          bestH = gh;
          ibPeak = ib;
        }
      }
      if (!Number.isFinite(bestH)) continue;
      if (isAnt) {
        for (let ib = ibPeak + 1; ib < nb; ib++) {
          const bv = bMinBox + ib * step;
          const tCliff = smoothstep(maxBTooth - 1.35, maxBTooth - 0.65, bv);
          const dropStep = (maxSlopeBuccInner * (1 - tCliff) + maxSlopeBuccCliff * tCliff) * step;
          const floorCap = gumWallFloor[rowOff + ib - 1]! - dropStep;
          if (gumWallFloor[rowOff + ib]! < floorCap) gumWallFloor[rowOff + ib] = floorCap;
        }
        for (let ib = ibPeak - 1; ib >= 0; ib--) {
          const floorCap = gumWallFloor[rowOff + ib + 1]! - stepDropLing;
          if (gumWallFloor[rowOff + ib]! < floorCap) gumWallFloor[rowOff + ib] = floorCap;
        }
      } else {
        for (let ib = ibPeak + 1; ib < nb; ib++) {
          const bv = bMinBox + ib * step;
          if (bv < maxBTooth - 0.85) continue;
          const floorCap = gumWallFloor[rowOff + ib - 1]! - 0.35 * step;
          if (gumWallFloor[rowOff + ib]! < floorCap) gumWallFloor[rowOff + ib] = floorCap;
        }
      }
    }

    // 2. Mesiodistal sweep outward from central papilla seam (s = 0) so sculpted tooth necks
    //    & carved OBJ tooth sockets never plunge into deep buccal/apical bunny-ear forks
    const isMid = clamp(Math.round((0 - sMinBox) / step), 0, ns - 1);
    const isCenter0 = Math.max(0, Math.floor((-0.30 - sMinBox) / step));
    const isCenter1 = Math.min(ns - 1, Math.ceil((0.30 - sMinBox) / step));
    for (let ib = 0; ib < nb; ib++) {
      let seamPeak = gumWallFloor[isMid * nb + ib]!;
      for (let is = isCenter0; is <= isCenter1; is++) {
        const gh = gumWallFloor[is * nb + ib]!;
        if (gh > seamPeak) seamPeak = gh;
      }
      gumWallFloor[isMid * nb + ib] = seamPeak;
      for (let is = isMid + 1; is < ns; is++) {
        const floorCap = gumWallFloor[(is - 1) * nb + ib]! - stepDropS;
        if (gumWallFloor[is * nb + ib]! < floorCap) gumWallFloor[is * nb + ib] = floorCap;
      }
      for (let is = isMid - 1; is >= 0; is--) {
        const floorCap = gumWallFloor[(is + 1) * nb + ib]! - stepDropS;
        if (gumWallFloor[is * nb + ib]! < floorCap) gumWallFloor[is * nb + ib] = floorCap;
      }
    }

    // 3. Light 2-pass 3x3 smoothing for a C1 curved smile-line gingival floor
    const tmpG = new Float32Array(ns * nb);
    for (let pass = 0; pass < 2; pass++) {
      tmpG.set(gumWallFloor);
      for (let is = 1; is < ns - 1; is++) {
        for (let ib = 1; ib < nb - 1; ib++) {
          const c = is * nb + ib;
          gumWallFloor[c] =
            (tmpG[c]! * 4 +
              tmpG[c - 1]! +
              tmpG[c + 1]! +
              tmpG[c - nb]! +
              tmpG[c + nb]!) /
            8;
        }
      }
    }
  }

  // Per-b local gingival height near the interproximal seam (|s| <= 1.2) from non-cliff-dropping floor
  const gumAtB = new Float32Array(nb);
  const gumAtBValid = new Uint8Array(nb);
  for (let ib = 0; ib < nb; ib++) {
    let gSum = 0, gCnt = 0;
    for (let is = 0; is < ns; is++) {
      const sv = sMinBox + is * step;
      if (Math.abs(sv) > 1.25) continue;
      if (hasAnyGum && inGumSpan2D[is * nb + ib] === 0) continue;
      gSum += gumWallFloor[is * nb + ib]!;
      gCnt++;
    }
    if (gCnt > 0) {
      gumAtB[ib] = gSum / gCnt;
      gumAtBValid[ib] = 1;
    } else {
      gumAtB[ib] = fallbackGumH;
    }
  }
  fillAndSmooth1D(gumAtB, gumAtBValid, 5);

  // -------------------------------------------------------------------------
  // 4. Watertight Triangle-to-Voxel Shell Rasterization (Tooth A + Tooth B)
  //    + Simultaneous Proximal Ridge / Contact Crest Extraction
  // -------------------------------------------------------------------------
  const toothShell = new Uint8Array(totalVox);
  const toothOwnerShell = new Uint8Array(totalVox); // bit 1 = Tooth A, bit 2 = Tooth B
  const shellPad = step * 0.90;
  const shellPadSq = shellPad * shellPad;

  const sWallA = new Float32Array(nb * nh).fill(-Infinity);
  const sWallB = new Float32Array(nb * nh).fill(Infinity);
  const ridgeHA = new Float32Array(nb).fill(-Infinity);
  const ridgeHB = new Float32Array(nb).fill(-Infinity);
  const ridgeReach = 1.05;
  const palatalRidgeReach = isAnt ? 1.95 : ridgeReach;

  for (let ti = 0; ti < pairSide.length; ti++) {
    const off = ti * 9;
    const side = pairSide[ti]!;
    const sideBit = side === 0 ? 1 : 2;
    const as = pairTris[off]!, ab = pairTris[off + 1]!, ah = pairTris[off + 2]!;
    const bs = pairTris[off + 3]!, bb = pairTris[off + 4]!, bh = pairTris[off + 5]!;
    const cs = pairTris[off + 6]!, cb = pairTris[off + 7]!, ch = pairTris[off + 8]!;

    const tMinS = Math.min(as, bs, cs), tMaxS = Math.max(as, bs, cs);
    if (tMaxS < sMinBox - shellPad || tMinS > sMaxBox + shellPad) continue;
    const tMinB = Math.min(ab, bb, cb), tMaxB = Math.max(ab, bb, cb);
    if (tMaxB < bMinBox - shellPad || tMinB > bMaxBox + shellPad) continue;
    const tMinH = Math.min(ah, bh, ch), tMaxH = Math.max(ah, bh, ch);
    if (tMaxH < hMinBox - shellPad || tMinH > hMaxBox + shellPad) continue;

    // Update enamelTop2D
    const isT0 = Math.max(0, Math.floor((tMinS - sMinBox) / step));
    const isT1 = Math.min(ns - 1, Math.ceil((tMaxS - sMinBox) / step));
    const ibT0 = Math.max(0, Math.floor((tMinB - bMinBox) / step));
    const ibT1 = Math.min(nb - 1, Math.ceil((tMaxB - bMinBox) / step));
    if (isT1 >= isT0 && ibT1 >= ibT0) {
      const denom = (bb - cb) * (as - cs) + (cs - bs) * (ab - cb);
      if (Math.abs(denom) >= 1e-7) {
        const invD = 1 / denom;
        for (let is = isT0; is <= isT1; is++) {
          const sv = sMinBox + is * step;
          for (let ib = ibT0; ib <= ibT1; ib++) {
            const bv = bMinBox + ib * step;
            const w0 = ((bb - cb) * (sv - cs) + (cs - bs) * (bv - cb)) * invD;
            const w1 = ((cb - ab) * (sv - cs) + (as - cs) * (bv - cb)) * invD;
            const w2 = 1 - w0 - w1;
            if (w0 < -0.05 || w1 < -0.05 || w2 < -0.05) continue;
            const hh = w0 * ah + w1 * bh + w2 * ch;
            const cIdx = is * nb + ib;
            if (hh > enamelTop2D[cIdx]!) enamelTop2D[cIdx] = hh;
          }
        }
      }
    }

    // Precompute unit triangle plane normal for fast O(1) plane-distance rejection
    const e1s = bs - as, e1b = bb - ab, e1h = bh - ah;
    const e2s = cs - as, e2b = cb - ab, e2h = ch - ah;
    let nsN = e1b * e2h - e1h * e2b;
    let nbN = e1h * e2s - e1s * e2h;
    let nhN = e1s * e2b - e1b * e2s;
    const nLenSq = nsN * nsN + nbN * nbN + nhN * nhN;
    const hasPlane = nLenSq > 1e-10;
    if (hasPlane) {
      const invLen = 1 / Math.sqrt(nLenSq);
      nsN *= invLen;
      nbN *= invLen;
      nhN *= invLen;
    }

    // Conservative 3D shell voxelization (6-connected watertight — zero flood-fill pinholes!)
    const is0 = Math.max(0, Math.floor((tMinS - shellPad - sMinBox) / step));
    const is1 = Math.min(ns - 1, Math.ceil((tMaxS + shellPad - sMinBox) / step));
    const ib0 = Math.max(0, Math.floor((tMinB - shellPad - bMinBox) / step));
    const ib1 = Math.min(nb - 1, Math.ceil((tMaxB + shellPad - bMinBox) / step));
    const ih0 = Math.max(0, Math.floor((tMinH - shellPad - hMinBox) / step));
    const ih1 = Math.min(nh - 1, Math.ceil((tMaxH + shellPad - hMinBox) / step));

    for (let is = is0; is <= is1; is++) {
      const sv = sMinBox + is * step;
      const offS = is * strideS;
      const dsA = sv - as;
      for (let ib = ib0; ib <= ib1; ib++) {
        const bv = bMinBox + ib * step;
        const offSB = offS + ib * strideB;
        const dbA = bv - ab;
        const rReach = isAnt && bv < -0.15 ? palatalRidgeReach : ridgeReach;
        const dpBase = dsA * nsN + dbA * nbN;
        for (let ih = ih0; ih <= ih1; ih++) {
          const vIdx = offSB + ih;
          // Exact early-out: this voxel already recorded for this tooth side!
          if ((toothOwnerShell[vIdx]! & sideBit) !== 0) continue;
          const hv = hMinBox + ih * step;
          if (hasPlane) {
            const dp = dpBase + (hv - ah) * nhN;
            if (dp * dp > shellPadSq) continue;
          }
          const d2 = pointToTriDistSq(sv, bv, hv, as, ab, ah, bs, bb, bh, cs, cb, ch);
          if (d2 <= shellPadSq) {
            toothShell[vIdx] = 1;
            toothOwnerShell[vIdx] = (toothOwnerShell[vIdx]! | sideBit);
            const bhIdx = ib * nh + ih;
            if (side === 0) {
              if (sv > sWallA[bhIdx]!) sWallA[bhIdx] = sv;
              if (sv >= -rReach && hv > ridgeHA[ib]!) ridgeHA[ib] = hv;
            } else {
              if (sv < sWallB[bhIdx]!) sWallB[bhIdx] = sv;
              if (sv <= rReach && hv > ridgeHB[ib]!) ridgeHB[ib] = hv;
            }
          }
        }
      }
    }
  }

  // Compute true gingival contact ceiling & smooth Titan C2 roof curve roofProf[ib]
  // CRITICAL: Scan BOTTOM-UP (from papilla crest upward) to find the GINGIVAL BASE of the
  // contact zone (where the undercut actually ends!), NEVER top-down to the incisal biting edge!
  const minGapAtB = new Float32Array(nb).fill(Infinity);
  const contactGingivalH = new Float32Array(nb).fill(-Infinity);
  let overallMinGap = Infinity;
  let bWeightSum = 0, bWeightCoord = 0;
  for (let ib = 0; ib < nb; ib++) {
    const bv = bMinBox + ib * step;
    const gLocal = gumAtB[ib]!;
    for (let ih = 0; ih < nh; ih++) {
      const hv = hMinBox + ih * step;
      if (hv < gLocal + 0.35) continue;
      const sa = sWallA[ib * nh + ih]!;
      const sb = sWallB[ib * nh + ih]!;
      if (Number.isFinite(sa) && Number.isFinite(sb)) {
        const g = Math.max(0, sb - sa);
        if (g < minGapAtB[ib]!) minGapAtB[ib] = g;
        if (g < overallMinGap) overallMinGap = g;
      }
    }
    if (Number.isFinite(minGapAtB[ib]!)) {
      // Smooth weight (0.65 floor prevents sudden 0.5+ mm jump when two curved crowns first touch!)
      const w = 1 / (0.65 + minGapAtB[ib]! * minGapAtB[ib]!);
      bWeightCoord += bv * w;
      bWeightSum += w;
    }
  }
  const bCrownMid = (minBTooth + maxBTooth) * 0.5;
  const bGapWeighted = bWeightSum > 0 ? bWeightCoord / bWeightSum : bCrownMid;
  const bContactCenter = 0.65 * bCrownMid + 0.35 * clamp(bGapWeighted, minBTooth + 0.8, maxBTooth - 0.8);
  // Never clamp touchTol below overallMinGap + 0.24 (avoids binary roof jumps across stages!)
  const touchTol = (Number.isFinite(overallMinGap) ? overallMinGap : 0.20) + 0.24;
  let pairContactH = Infinity;
  for (let ib = 0; ib < nb; ib++) {
    const gLocal = gumAtB[ib]!;
    for (let ih = 0; ih < nh; ih++) {
      const hv = hMinBox + ih * step;
      if (hv < gLocal + 0.45) continue;
      const sa = sWallA[ib * nh + ih]!;
      const sb = sWallB[ib * nh + ih]!;
      if (Number.isFinite(sa) && Number.isFinite(sb) && Math.max(0, sb - sa) <= touchTol) {
        contactGingivalH[ib] = hv;
        if (hv < pairContactH) pairContactH = hv;
        break;
      }
    }
  }

  // Reference gingival collar height (median/local interproximal papilla height)
  let gumMedSum = 0, gumMedCnt = 0;
  for (let ib = 0; ib < nb; ib++) {
    const bv = bMinBox + ib * step;
    if (bv >= minBTooth && bv <= maxBTooth && Number.isFinite(gumAtB[ib]!)) {
      gumMedSum += gumAtB[ib]!;
      gumMedCnt++;
    }
  }
  const gumCollarRef = gumMedCnt > 0 ? gumMedSum / gumMedCnt : fallbackGumH;

  // -------------------------------------------------------------------------
  // 5. Bulletproof 2D Per-Slice Hollow-Shell Solid Fill + Downward Root Extrusion
  // -------------------------------------------------------------------------
  // Flood-fill exterior air independently inside EVERY horizontal (s, b) slice `ih`
  // seeded strictly from the outer buccal (ib=nb-1) and lingual (ib=0) walls.
  // Because air NEVER enters from below a scalloped/open-bottom crown rim, every tooth
  // interior is guaranteed 100% solid (zero hollow-cavity closing explosions at large R!).
  const solidTooth = new Uint8Array(totalVox);
  const sliceAir = new Uint8Array(ns * nb);
  const sliceQueue = new Int32Array(ns * nb);

  for (let ih = 0; ih < nh; ih++) {
    sliceAir.fill(0);
    let qh = 0;
    let qt = 0;
    const seedSlice = (is: number, ib: number) => {
      const c2 = is * nb + ib;
      if (sliceAir[c2] !== 0) return;
      if (toothShell[is * strideS + ib * strideB + ih] !== 0) return;
      sliceAir[c2] = 1;
      sliceQueue[qt++] = c2;
    };
    for (let is = 0; is < ns; is++) {
      seedSlice(is, 0);
      seedSlice(is, nb - 1);
    }
    while (qh < qt) {
      const c2 = sliceQueue[qh++]!;
      const is = Math.floor(c2 / nb);
      const ib = c2 - is * nb;
      if (is > 0) seedSlice(is - 1, ib);
      if (is + 1 < ns) seedSlice(is + 1, ib);
      if (ib > 0) seedSlice(is, ib - 1);
      if (ib + 1 < nb) seedSlice(is, ib + 1);
    }
    for (let is = 0; is < ns; is++) {
      const offS = is * strideS;
      const off2 = is * nb;
      for (let ib = 0; ib < nb; ib++) {
        if (sliceAir[off2 + ib] === 0) {
          solidTooth[offS + ib * strideB + ih] = 1;
        }
      }
      // Per-tooth buccolingual scanline fill: seals open-C scalloped cervical margins where
      // buccal & lingual walls of Tooth A (or Tooth B) remain intact after the proximal wall ends,
      // without ever bridging across the interproximal air space between Tooth A and Tooth B!
      let minBA = nb, maxBA = -1;
      let minBB = nb, maxBB = -1;
      for (let ib = 0; ib < nb; ib++) {
        const own = toothOwnerShell[offS + ib * strideB + ih]!;
        if (own & 1) {
          if (ib < minBA) minBA = ib;
          if (ib > maxBA) maxBA = ib;
        }
        if (own & 2) {
          if (ib < minBB) minBB = ib;
          if (ib > maxBB) maxBB = ib;
        }
      }
      for (let ib = minBA; ib <= maxBA; ib++) {
        const vIdx = offS + ib * strideB + ih;
        solidTooth[vIdx] = 1;
        toothOwnerShell[vIdx] = toothOwnerShell[vIdx]! | 1;
      }
      for (let ib = minBB; ib <= maxBB; ib++) {
        const vIdx = offS + ib * strideB + ih;
        solidTooth[vIdx] = 1;
        toothOwnerShell[vIdx] = toothOwnerShell[vIdx]! | 2;
      }
      // Guarantee every interior flood-filled solidTooth voxel carries its true tooth owner bit
      // (so downward extrusion & post-SDF two-tooth bridge checks never misread solid enamel as owner=0!)
      let carryOwn = 0;
      for (let ib = 0; ib < nb; ib++) {
        const vIdx = offS + ib * strideB + ih;
        if (solidTooth[vIdx] === 0) {
          carryOwn = 0;
        } else if (toothOwnerShell[vIdx] !== 0) {
          carryOwn = toothOwnerShell[vIdx]!;
        } else if (carryOwn !== 0) {
          toothOwnerShell[vIdx] = carryOwn;
        }
      }
      carryOwn = 0;
      for (let ib = nb - 1; ib >= 0; ib--) {
        const vIdx = offS + ib * strideB + ih;
        if (solidTooth[vIdx] === 0) {
          carryOwn = 0;
        } else if (toothOwnerShell[vIdx] !== 0) {
          carryOwn = toothOwnerShell[vIdx]!;
        } else if (carryOwn !== 0) {
          toothOwnerShell[vIdx] = carryOwn;
        }
      }
    }
  }

  // Compute per-slice per-tooth true buccal/lingual envelopes STRICTLY from the proximal
  // shoulder zone (|s| <= 1.55 mm ant / 2.10 mm post) of real un-extruded enamel crowns so a
  // wide central incisor's far middle belly (#21) never inflates maxBA_h at its curving corner!
  const maxBA_h = new Float32Array(nh).fill(-Infinity);
  const minBA_h = new Float32Array(nh).fill(Infinity);
  const maxBB_h = new Float32Array(nh).fill(-Infinity);
  const minBB_h = new Float32Array(nh).fill(Infinity);
  const validA_h = new Uint8Array(nh);
  const validB_h = new Uint8Array(nh);
  const sEnvZone = isAnt ? 0.78 : 2.10;
  for (let ih = 0; ih < nh; ih++) {
    for (let is = 0; is < ns; is++) {
      const sv = sMinBox + is * step;
      if (Math.abs(sv) > sEnvZone) continue;
      const offS = is * strideS + ih;
      for (let ib = 0; ib < nb; ib++) {
        const own = toothOwnerShell[offS + ib * strideB]!;
        if (own === 0) continue;
        const bv = bMinBox + ib * step;
        if (own & 1) {
          if (bv > maxBA_h[ih]!) maxBA_h[ih] = bv;
          if (bv < minBA_h[ih]!) minBA_h[ih] = bv;
          validA_h[ih] = 1;
        }
        if (own & 2) {
          if (bv > maxBB_h[ih]!) maxBB_h[ih] = bv;
          if (bv < minBB_h[ih]!) minBB_h[ih] = bv;
          validB_h[ih] = 1;
        }
      }
    }
    // Fallback to full-box scan on a slice only if no proximal voxels were found for A or B
    if (validA_h[ih] === 0 || validB_h[ih] === 0) {
      for (let is = 0; is < ns; is++) {
        const offS = is * strideS + ih;
        for (let ib = 0; ib < nb; ib++) {
          const own = toothOwnerShell[offS + ib * strideB]!;
          if (own === 0) continue;
          const bv = bMinBox + ib * step;
          if ((own & 1) && validA_h[ih] === 0) {
            if (bv > maxBA_h[ih]!) maxBA_h[ih] = bv;
            if (bv < minBA_h[ih]!) minBA_h[ih] = bv;
          }
          if ((own & 2) && validB_h[ih] === 0) {
            if (bv > maxBB_h[ih]!) maxBB_h[ih] = bv;
            if (bv < minBB_h[ih]!) minBB_h[ih] = bv;
          }
        }
      }
      if (Number.isFinite(maxBA_h[ih]!)) validA_h[ih] = 1;
      if (Number.isFinite(maxBB_h[ih]!)) validB_h[ih] = 1;
    }
  }
  if (!fillAndSmooth1D(maxBA_h, validA_h, 3)) maxBA_h.fill(maxB_A);
  if (!fillAndSmooth1D(minBA_h, validA_h, 3)) minBA_h.fill(minB_A);
  if (!fillAndSmooth1D(maxBB_h, validB_h, 3)) maxBB_h.fill(maxB_B);
  if (!fillAndSmooth1D(minBB_h, validB_h, 3)) minBB_h.fill(minB_B);

  // Extrude each tooth's solid cervical silhouette ONLY down to `gumWallFloor - 0.85` (never
  // 6 mm down to `ih = 0` in front of sloping pink gingiva!): seals carved OBJ tooth sockets
  // and keeps tight 0.10mm molar bridges 100% solid with ZERO fake root pillars on pink gum!
  const collarTopRef = Number.isFinite(maxCollarGumH) ? maxCollarGumH : gumCollarRef;
  for (let is = 0; is < ns; is++) {
    const offS = is * strideS;
    for (let ib = 0; ib < nb; ib++) {
      const c2d = is * nb + ib;
      if (inGumSpan2D[c2d] === 0) continue;
      const bv = bMinBox + ib * step;
      const offSB = offS + ib * strideB;
      const gFloor = gumWallFloor[c2d]!;
      const isAntExposedLabial = isAnt && hasRealGum2D[c2d] === 1 && bv > bContactCenter;
      const ghCheck = isAntExposedLabial
        ? gFloor
        : Math.max(gFloor, collarTopRef - 1.2);
      const maxGapAboveGum = isAntExposedLabial ? 0.65 : 1.45;
      let lowestToothIh = nh;
      for (let ih = 0; ih < nh; ih++) {
        if (solidTooth[offSB + ih] === 1) {
          lowestToothIh = ih;
          break;
        }
      }
      if (lowestToothIh < nh && lowestToothIh > 0) {
        const lowH = hMinBox + lowestToothIh * step;
        if (lowH <= ghCheck + maxGapAboveGum) {
          const ihMinEx = Math.max(0, Math.floor((gFloor - 0.85 - hMinBox) / step));
          const lowOwner = toothOwnerShell[offSB + lowestToothIh]!;
          for (let ih = ihMinEx; ih < lowestToothIh; ih++) {
            solidTooth[offSB + ih] = 1;
            if (lowOwner !== 0) toothOwnerShell[offSB + ih] = lowOwner;
          }
        }
      }
    }
  }

  // Rasterize the real 3D pink papilla (`gumTris`) into `solidGum` on ALL teeth (anteriors AND
  // premolars/molars!) strictly below `gumTop2D - step * 0.35` so pink papillae carve cleanly out
  // of wax (eliminates premolar two-horn U-mittens & bottom V-notches while staying molar-scallop safe!).
  let solidGum: Uint8Array | null = null;
  if (gumTris.length >= 9) {
    solidGum = new Uint8Array(totalVox);
    const gumShell = new Uint8Array(totalVox);
    for (let ti = 0; ti < gumTris.length; ti += 9) {
      const as = gumTris[ti]!, ab = gumTris[ti + 1]!, ah = gumTris[ti + 2]!;
      const bs = gumTris[ti + 3]!, bb = gumTris[ti + 4]!, bh = gumTris[ti + 5]!;
      const cs = gumTris[ti + 6]!, cb = gumTris[ti + 7]!, ch = gumTris[ti + 8]!;
      const tMinS = Math.min(as, bs, cs), tMaxS = Math.max(as, bs, cs);
      if (tMaxS < sMinBox - shellPad || tMinS > sMaxBox + shellPad) continue;
      const tMinB = Math.min(ab, bb, cb), tMaxB = Math.max(ab, bb, cb);
      if (tMaxB < bMinBox - shellPad || tMinB > bMaxBox + shellPad) continue;
      const tMinH = Math.min(ah, bh, ch), tMaxH = Math.max(ah, bh, ch);
      if (tMaxH < hMinBox - shellPad || tMinH > hMaxBox + shellPad) continue;

      const e1s = bs - as, e1b = bb - ab, e1h = bh - ah;
      const e2s = cs - as, e2b = cb - ab, e2h = ch - ah;
      let nsN = e1b * e2h - e1h * e2b;
      let nbN = e1h * e2s - e1s * e2h;
      let nhN = e1s * e2b - e1b * e2s;
      const nLenSq = nsN * nsN + nbN * nbN + nhN * nhN;
      const hasPlane = nLenSq > 1e-10;
      if (hasPlane) {
        const invLen = 1 / Math.sqrt(nLenSq);
        nsN *= invLen; nbN *= invLen; nhN *= invLen;
      }

      const is0 = Math.max(0, Math.floor((tMinS - shellPad - sMinBox) / step));
      const is1 = Math.min(ns - 1, Math.ceil((tMaxS + shellPad - sMinBox) / step));
      const ib0 = Math.max(0, Math.floor((tMinB - shellPad - bMinBox) / step));
      const ib1 = Math.min(nb - 1, Math.ceil((tMaxB + shellPad - bMinBox) / step));
      const ih0 = Math.max(0, Math.floor((tMinH - shellPad - hMinBox) / step));
      const ih1 = Math.min(nh - 1, Math.ceil((tMaxH + shellPad - hMinBox) / step));
      for (let is = is0; is <= is1; is++) {
        const sv = sMinBox + is * step;
        const offS = is * strideS;
        const dsA = sv - as;
        for (let ib = ib0; ib <= ib1; ib++) {
          const bv = bMinBox + ib * step;
          const offSB = offS + ib * strideB;
          const dpBase = dsA * nsN + (bv - ab) * nbN;
          for (let ih = ih0; ih <= ih1; ih++) {
            const vIdx = offSB + ih;
            if (gumShell[vIdx] !== 0) continue;
            const hv = hMinBox + ih * step;
            if (hasPlane) {
              const dp = dpBase + (hv - ah) * nhN;
              if (dp * dp > shellPadSq) continue;
            }
            if (pointToTriDistSq(sv, bv, hv, as, ab, ah, bs, bb, bh, cs, cb, ch) <= shellPadSq) {
              gumShell[vIdx] = 1;
            }
          }
        }
      }
    }
    // Fill each horizontal slice's [minBGum..maxBGum] strictly inside the interdental tooth
    // envelope so prominent alveolar bone ledges sticking out past recessed teeth never bridge!
    const sGumHalf = isLowerAnt ? 1.25 : isAnt ? 1.45 : 2.25;
    for (let ih = 0; ih < nh; ih++) {
      const mBA = isAnt ? Math.max(maxBA_h[ih]!, maxB_A - 1.4) : maxB_A;
      const mBB = isAnt ? Math.max(maxBB_h[ih]!, maxB_B - 1.4) : maxB_B;
      const nBA = isAnt ? Math.min(minBA_h[ih]!, minB_A + 1.4) : minB_A;
      const nBB = isAnt ? Math.min(minBB_h[ih]!, minB_B + 1.4) : minB_B;
      for (let is = 0; is < ns; is++) {
        const sv = sMinBox + is * step;
        if (Math.abs(sv) > sGumHalf) continue;
        const tBucc =
          mBB < mBA - 0.20
            ? smoothstep(-0.55, 0.05, sv)
            : mBA < mBB - 0.20
              ? smoothstep(-0.05, 0.55, sv)
              : smoothstep(-0.30, 0.30, sv);
        const tLing =
          nBB > nBA + 0.20
            ? smoothstep(-0.55, 0.05, sv)
            : nBA > nBB + 0.20
              ? smoothstep(-0.05, 0.55, sv)
              : smoothstep(-0.30, 0.30, sv);
        const maxBAllowed = mBA * (1 - tBucc) + mBB * tBucc - 0.12;
        const minBAllowed = nBA * (1 - tLing) + nBB * tLing + 0.12;
        const offS = is * strideS + ih;
        let loB = nb, hiB = -1;
        for (let ib = 0; ib < nb; ib++) {
          if (gumShell[offS + ib * strideB] !== 0) {
            if (ib < loB) loB = ib;
            if (ib > hiB) hiB = ib;
          }
        }
        for (let ib = loB; ib <= hiB; ib++) {
          const bv = bMinBox + ib * step;
          const hv = hMinBox + ih * step;
          const ghSurf = gumTop2D[is * nb + ib]!;
          // On upper anterior palatal embrasures (e.g. Jewel U #13-#12/#21-#22/#22-#23 where high
          // palatal papillae climb up into the V-trough), seat the palatal gum cut 0.22 mm deeper
          // so sloping palatal papillae never choke out inner front blockout wax!
          const gumCut =
            isAnt && isUpper && bv < bContactCenter - 0.10
              ? ghSurf - step * 0.35 - 0.22
              : ghSurf - step * 0.35;
          if (bv >= minBAllowed && bv <= maxBAllowed && hv <= gumCut) {
            solidGum[offS + ib * strideB] = 1;
          }
        }
      }
    }
  }

  // Optional attachment clearance distance field (cached across thickness changes!)
  let dToAttSqVox: Float32Array | null = null;
  if (attTrisLocal.length >= 9) {
    const attMask = new Uint8Array(totalVox);
    let anyAtt = false;
    for (let ti = 0; ti < attTrisLocal.length; ti += 9) {
      const as = attTrisLocal[ti]!, ab = attTrisLocal[ti + 1]!, ah = attTrisLocal[ti + 2]!;
      const bs = attTrisLocal[ti + 3]!, bb = attTrisLocal[ti + 4]!, bh = attTrisLocal[ti + 5]!;
      const cs = attTrisLocal[ti + 6]!, cb = attTrisLocal[ti + 7]!, ch = attTrisLocal[ti + 8]!;
      const is0 = Math.max(0, Math.floor((Math.min(as, bs, cs) - shellPad - sMinBox) / step));
      const is1 = Math.min(ns - 1, Math.ceil((Math.max(as, bs, cs) + shellPad - sMinBox) / step));
      const ib0 = Math.max(0, Math.floor((Math.min(ab, bb, cb) - shellPad - bMinBox) / step));
      const ib1 = Math.min(nb - 1, Math.ceil((Math.max(ab, bb, cb) + shellPad - bMinBox) / step));
      const ih0 = Math.max(0, Math.floor((Math.min(ah, bh, ch) - shellPad - hMinBox) / step));
      const ih1 = Math.min(nh - 1, Math.ceil((Math.max(ah, bh, ch) + shellPad - hMinBox) / step));
      for (let is = is0; is <= is1; is++) {
        const sv = sMinBox + is * step;
        for (let ib = ib0; ib <= ib1; ib++) {
          const bv = bMinBox + ib * step;
          for (let ih = ih0; ih <= ih1; ih++) {
            const hv = hMinBox + ih * step;
            if (pointToTriDistSq(sv, bv, hv, as, ab, ah, bs, bb, bh, cs, cb, ch) <= shellPadSq) {
              attMask[is * strideS + ib * strideB + ih] = 1;
              anyAtt = true;
            }
          }
        }
      }
    }
    if (anyAtt) {
      dToAttSqVox = new Float32Array(totalVox);
      computeEdt3dSq(attMask, ns, nb, nh, dToAttSqVox);
    }
  }

  // Compute thickness-independent reference crown span (for strictly monotonic vertical taper)
  // and cached 2D per-slice thermoforming pull-off shadow EDT (`dSolidSqVox`):
  // Using the true full-crown overhang (up to 80% crown height / marginal ridge - 0.16 mm)
  // reflects real physical vertical pull-off shadow AND cuts warm slider recomputes by ~50%!
  let crownSpanSum = 0, crownSpanCnt = 0;
  const maxRoofShadow = new Float32Array(nb).fill(-Infinity);
  const maxRoofValid = new Uint8Array(nb);
  const minBCrown = Math.min(minB_A, minB_B);
  const maxBCrown = Math.max(maxB_A, maxB_B);
  for (let ib = 0; ib < nb; ib++) {
    const rA = ridgeHA[ib]!;
    const rB = ridgeHB[ib]!;
    if (!Number.isFinite(rA) && !Number.isFinite(rB)) continue;
    const gLocal = gumAtB[ib]!;
    const pairRidge =
      Number.isFinite(rA) && Number.isFinite(rB)
        ? Math.min(rA, rB) + Math.min(isAnt ? 0.10 : 0.16, Math.abs(rA - rB) * 0.10)
        : Number.isFinite(rA)
          ? rA
          : rB;
    const crownH = Math.max(0.8, pairRidge - gLocal);
    maxRoofShadow[ib] = Math.min(pairRidge - 0.16, gLocal + crownH * 0.80);
    maxRoofValid[ib] = 1;
    const bv = bMinBox + ib * step;
    if (bv >= minBCrown && bv <= maxBCrown) {
      crownSpanSum += crownH;
      crownSpanCnt++;
    }
  }
  const crownSpanRef = crownSpanCnt > 0 ? crownSpanSum / crownSpanCnt : 3.2;
  fillAndSmooth1D(maxRoofShadow, maxRoofValid, 8);

  // Use true 3D tooth crowns (`solidTooth`) directly for the rolling-ball distance transform:
  // Projecting vertical pull-off curtains downward (`toothShadow`) onto proclined incisors
  // caused bloated rectangular pillows at the cervical gumline even at 0.10 mm (`14.7 mm³` on
  // Aibel #11-#21!) and leaked shadow blobs above attachment dimples (#21). Our 2D rolling ball
  // + Pass A vertical self-heal + Pass B seam self-heal already bridge tilted/proclined anteriors
  // cleanly while keeping front labial wax slim, tapered, and 100% monotonic from 0.10 -> 1.50 mm!
  const toothShadow = solidTooth;
  // 1-voxel 6-connected erosion of `solidTooth` -> `innerTooth`:
  // Because `toothShell` is padded outward by `shellPad = 0.90 * step`, eroding 1 voxel inward
  // separates the TRUE enamel interior (`innerTooth`, strictly inside the real white tooth) from
  // the outer `0..0.14 mm` skin (`solidTooth && !innerTooth`), completely eliminating grazing-angle
  // voxel-staircase halos crawling onto visible white tooth faces!
  const innerTooth = new Uint8Array(totalVox);
  for (let is = 1; is < ns - 1; is++) {
    const offS = is * strideS;
    for (let ib = 1; ib < nb - 1; ib++) {
      const offSB = offS + ib * strideB;
      for (let ih = 1; ih < nh - 1; ih++) {
        const idx = offSB + ih;
        if (
          solidTooth[idx] === 1 &&
          solidTooth[idx - strideS] === 1 &&
          solidTooth[idx + strideS] === 1 &&
          solidTooth[idx - strideB] === 1 &&
          solidTooth[idx + strideB] === 1 &&
          solidTooth[idx - 1] === 1 &&
          solidTooth[idx + 1] === 1
        ) {
          innerTooth[idx] = 1;
        }
      }
    }
  }

  // Compute the lowest height where BOTH Tooth A AND Tooth B have exposed above-gum enamel
  // in the proximal embrasure zone (|s| <= 1.8 mm): prevents waxing onto one tall tooth's solo
  // high cervical arch (e.g. Aibel #21 above #22's gumline!) and ensures 70-80% anterior height
  // is measured from the real shared interdental papilla rather than a solo root pocket!
  let minExposedA = Infinity;
  let minExposedB = Infinity;
  const sExpMax = isAnt ? 1.65 : 2.10;
  for (let is = 1; is < ns - 1; is++) {
    const sv = sMinBox + is * step;
    if (Math.abs(sv) > sExpMax) continue;
    const offS = is * strideS;
    for (let ib = 1; ib < nb - 1; ib++) {
      const c2d = is * nb + ib;
      const gF = gumWallFloor[c2d]!;
      const offSB = offS + ib * strideB;
      for (let ih = 1; ih < nh - 1; ih++) {
        const hv = hMinBox + ih * step;
        if (hv < gF - 0.12) continue;
        const idx = offSB + ih;
        if (solidGum !== null && solidGum[idx] !== 0) continue;
        const own = toothOwnerShell[idx]!;
        if ((own & 1) && hv < minExposedA) minExposedA = hv;
        if ((own & 2) && hv < minExposedB) minExposedB = hv;
      }
    }
  }
  const minExposedPairH =
    Number.isFinite(minExposedA) && Number.isFinite(minExposedB)
      ? Math.max(minExposedA, minExposedB)
      : gumCollarRef;

  const dSolidSqVox = new Float32Array(totalVox);
  computeEdt2dPerSliceSq(toothShadow, ns, nb, nh, dSolidSqVox);

  cached = {
    px,
    py,
    pz,
    eS: eS.clone(),
    eB: eB.clone(),
    eH: eH.clone(),
    isAnt,
    isLowerAnt,
    isUpper,
    widthScale,
    step,
    shellPad,
    sMinBox,
    bMinBox,
    hMinBox,
    ns,
    nb,
    nh,
    minB_A,
    maxB_A,
    minB_B,
    maxB_B,
    maxHTooth,
    fallbackGumH,
    gumCollarRef,
    bContactCenter,
    overallMinGap,
    pairContactH,
    inGumSpan2D,
    gumWallFloor,
    gumAtB,
    enamelTop2D,
    ridgeHA,
    ridgeHB,
    solidTooth,
    innerTooth,
    toothOwnerShell,
    solidGum,
    maxBA_h,
    minBA_h,
    maxBB_h,
    minBB_h,
    validA_h,
    validB_h,
    dToAttSqVox,
    dSolidSqVox,
    crownSpanRef,
    minExposedPairH,
  };
  if (geomCache.size >= MAX_CACHED_CONTACTS_PER_GEOM) {
    const oldestKey = geomCache.keys().next().value;
    if (oldestKey !== undefined) geomCache.delete(oldestKey);
  }
  geomCache.set(voxelCacheKey, cached);
  } // end if (!cached)

  // Unpack thickness-independent cached voxel field (instant on every Wax Thickness slider tick!)
  const {
    px,
    py,
    pz,
    widthScale,
    step,
    shellPad,
    sMinBox,
    bMinBox,
    hMinBox,
    ns,
    nb,
    nh,
    minB_A,
    maxB_A,
    minB_B,
    maxB_B,
    gumCollarRef,
    bContactCenter,
    overallMinGap,
    pairContactH,
    inGumSpan2D,
    gumWallFloor,
    gumAtB,
    enamelTop2D,
    ridgeHA,
    ridgeHB,
    solidTooth,
    innerTooth,
    toothOwnerShell,
    solidGum,
    maxBA_h,
    minBA_h,
    maxBB_h,
    minBB_h,
    validA_h,
    validB_h,
    dToAttSqVox,
    dSolidSqVox,
    crownSpanRef,
    minExposedPairH,
  } = cached;
  const totalVox = ns * nb * nh;
  const strideS = nb * nh;
  const strideB = nh;
  const bfsQueue = new Int32Array(totalVox);

  // -------------------------------------------------------------------------
  // 6. Thickness-Dependent Roof Profile & Unified Monotonic Gum-to-Ridge Taper
  // -------------------------------------------------------------------------
  const uThick = clamp((thicknessMm - 0.10) / 1.40, 0, 1);
  // Thickness-independent stepped-anterior boost: when two adjacent anterior teeth are strongly
  // stepped labio-lingually (e.g. Aibel #21-#22 where #21 sits ~1.6mm ahead of #22, or Jewel L
  // #32-#33 / #43-#42), a small standard anterior ball cannot bridge the deep L-corner overhang
  // (leaving a 0.79 mm thermoforming pull-off trap!). Scaling `ballR` smoothly with `stepDiff`
  // bridges the stepped embrasure cleanly while `rawBuccCap` keeps zero facial plastering!
  const stepDiffAnt = isAnt ? Math.abs(maxB_A - maxB_B) : 0;
  const antStepBoost = isAnt ? 1.0 + 0.65 * smoothstep(0.60, 1.70, stepDiffAnt) : 1.0;
  const ballR = isLowerAnt
    ? Math.max(0.32, (0.33 + 1.73 * Math.pow(uThick, 1.15)) * widthScale * antStepBoost)
    : isAnt
      ? Math.max(0.33, (0.34 + 1.81 * Math.pow(uThick, 1.15)) * widthScale * antStepBoost)
      : Math.max(0.46, (0.48 + 3.06 * Math.pow(uThick, 1.15)) * widthScale);

  // Explicit strictly-monotonic palatal/lingual anterior rolling-ball radius:
  // Upper incisors & canine-laterals have concave palatal fossae; keep the ball focused
  // cleanly inside the V-embrasure (0.70 + 2.05 * u^0.85) so all 5 palatal gaps fill flush
  // without splashing thin perforated patches onto the concave palatal tooth backs!
  const ballRPal = isAnt
    ? isUpper
      ? Math.max(0.68, (0.70 + 2.05 * Math.pow(uThick, 0.85)) * widthScale)
      : Math.max(0.48, (0.50 + 2.05 * Math.pow(uThick, 0.90)) * widthScale)
    : ballR;

  // Full-height Titan-grade embrasure ceiling:
  //   - At 0.10 mm: tucked delicately at ~58% height inside the narrow cleft apex.
  //   - At 0.60 mm: spans Nevin's 72-78% visible front gap height consistently across ALL incisors
  //     and canines while stopping >= 0.54 mm short of the biting tip (never 90%!).
  //   - At 1.50 mm: reaches ~82% below biting edge with strictly monotonic growth.
  const roofProf = new Float32Array(nb).fill(-Infinity);
  const roofValid = new Uint8Array(nb);
  const antVisFrac = 0.58 + 0.24 * Math.pow(uThick, 0.38); // 0.10->58%, 0.60->74.3%, 1.50->82%
  const postHeightFrac = 0.56 + 0.23 * Math.pow(uThick, 0.62); // 0.10->56%, 0.60->68%, 1.50->79%
  const ridgeClrAnt = 0.60 - 0.18 * uThick; // 0.10->0.60mm, 0.60->0.54mm, 1.50->0.42mm below biting tip!
  const ridgeClrPost = 0.58 - 0.22 * uThick; // 0.10->0.58mm, 0.60->0.50mm, 1.50->0.36mm below marginal ridge!

  // True per-tooth peak proximal incisal crest heights:
  // On stepped incisors (Aibel #21-#22) and curved canine-laterals (#13-#12, #22-#23), Tooth A
  // and Tooth B reach their incisal crests at DIFFERENT buccolingual `ib` coordinates, so raw
  // slice-wise `Math.min(rA[ib], rB[ib])` mistakenly clamped the roof down to the recessed tooth's
  // gingival collar (chopping Aibel #21-#22 & Devika #13-#12/#22-#23 to 35-50% height!).
  // Using `pairPeakRidge = Math.min(peakRidgeA, peakRidgeB)` (clamped by `Math.max(rA, rB)`)
  // keeps EVERY front embrasure consistently in Nevin's 70-78% height sweet spot!
  let peakRidgeA = -Infinity;
  let peakRidgeB = -Infinity;
  for (let ib = 0; ib < nb; ib++) {
    if (Number.isFinite(ridgeHA[ib]!) && ridgeHA[ib]! > peakRidgeA) peakRidgeA = ridgeHA[ib]!;
    if (Number.isFinite(ridgeHB[ib]!) && ridgeHB[ib]! > peakRidgeB) peakRidgeB = ridgeHB[ib]!;
  }
  const pairPeakRidge =
    Number.isFinite(peakRidgeA) && Number.isFinite(peakRidgeB)
      ? Math.min(peakRidgeA, peakRidgeB)
      : Math.max(peakRidgeA, peakRidgeB);

  for (let ib = 0; ib < nb; ib++) {
    const rA = ridgeHA[ib]!;
    const rB = ridgeHB[ib]!;
    if (!Number.isFinite(rA) && !Number.isFinite(rB)) continue;
    const bv = bMinBox + ib * step;
    const gLocal = gumAtB[ib]!;
    const rawSliceRidge =
      Number.isFinite(rA) && Number.isFinite(rB)
        ? Math.min(rA, rB) + Math.min(isAnt ? 0.12 : 0.16, Math.abs(rA - rB) * 0.12)
        : Number.isFinite(rA)
          ? rA
          : rB;
    const maxSliceEnamel = Math.max(
      Number.isFinite(rA) ? rA : -Infinity,
      Number.isFinite(rB) ? rB : -Infinity,
    );
    const pairRidge =
      isAnt && Number.isFinite(pairPeakRidge) && Number.isFinite(maxSliceEnamel)
        ? Math.max(rawSliceRidge, Math.min(maxSliceEnamel, pairPeakRidge - 0.15))
        : rawSliceRidge;
    const crownH = Math.max(0.8, pairRidge - gLocal);
    const tLingRoof = isAnt ? 1 - smoothstep(bContactCenter - 0.85, bContactCenter + 0.15, bv) : 0;
    const effRidgeClrPost = Math.min(ridgeClrPost, crownH * 0.24);

    let hRoof: number;
    if (isAnt) {
      const sharedGumBase = Math.max(gLocal, minExposedPairH);
      const visGumBase = Math.max(sharedGumBase, Math.min(pairRidge - 1.4, gumCollarRef));
      const visCrownH = Math.max(0.9, pairRidge - visGumBase);
      const effRidgeClrAnt = Math.min(ridgeClrAnt, visCrownH * 0.26);
      const lingCap = visGumBase + visCrownH * Math.min(0.90, antVisFrac + 0.12);
      const hRoofLing = Math.min(pairRidge - 0.12, lingCap);
      const hRoofLab = Math.min(pairRidge - effRidgeClrAnt, visGumBase + visCrownH * antVisFrac);
      hRoof = hRoofLab * (1 - tLingRoof) + hRoofLing * tLingRoof;
    } else {
      hRoof = Math.min(pairRidge - effRidgeClrPost, gLocal + crownH * postHeightFrac);
      if (Number.isFinite(pairContactH) && Number.isFinite(overallMinGap)) {
        const touchW = (1 - smoothstep(0.0, 2.2, overallMinGap)) * 0.16;
        const minContactFloor = gLocal + Math.max(crownH * 0.56, 2.20);
        const cCap = Math.max(minContactFloor, pairContactH + 0.34);
        if (cCap < hRoof) hRoof = hRoof * (1 - touchW) + cCap * touchW;
      }
    }

    const minVisOff = isAnt ? (1.25 + 0.35 * uThick) + 0.60 * tLingRoof : 1.45 + 0.30 * uThick;
    const minVisibleRoof = Math.min(pairRidge - (isAnt && tLingRoof > 0.4 ? 0.12 : 0.16), gLocal + minVisOff);
    if (hRoof < minVisibleRoof) hRoof = minVisibleRoof;

    roofProf[ib] = hRoof;
    roofValid[ib] = 1;
  }
  if (!fillAndSmooth1D(roofProf, roofValid, 10)) {
    return { result: null, failReason: "no-roof" };
  }

  // Smooth buccolingual palatal blend `tPalB[ib]` and corridor widths:
  // Linear ramp across `bContactCenter - 2.00 .. +0.15` (2.15 mm span) guarantees exact
  // |dR/db| <= 0.72 < 1.0 everywhere (strictly monotonic closing, zero labial bleed)!
  const sCorridorHalf = isLowerAnt
    ? 0.72 + 0.56 * uThick
    : isAnt
      ? 0.80 + 0.64 * uThick
      : 1.46 + 0.86 * uThick;
  const palCorrMult = isAnt ? (isUpper ? 1.32 : 1.30) : 1.0;
  const tPalB = new Float32Array(nb);
  const corrAtB = new Float32Array(nb);
  for (let ib = 0; ib < nb; ib++) {
    const bv = bMinBox + ib * step;
    const tPal = isAnt ? clamp((bContactCenter + 0.15 - bv) / 2.15, 0, 1) : 0;
    tPalB[ib] = tPal;
    corrAtB[ib] = isAnt ? sCorridorHalf * (1.0 + (palCorrMult - 1.0) * tPal) : sCorridorHalf;
  }

  // UNIFIED SLICE-CONSTANT MONOTONIC GUM-TO-RIDGE TAPER (`ballRSliceLab[ih]` & `ballRSlicePal[ih]`):
  // - Labial/buccal tapers strongly away from pink gums (▽ Upper / △ Lower) to a slim pointed apex.
  // - Palatal upper anterior tapers very gently (`0.16`) so high palatal papillae + wide concave
  //   palatal marginal ridges stay solidly waxed across ALL stages (including Aibel S23!).
  let roofMedSum = 0, roofMedCnt = 0;
  const minBCrown = Math.min(minB_A, minB_B);
  const maxBCrown = Math.max(maxB_A, maxB_B);
  for (let ib = 0; ib < nb; ib++) {
    const bv = bMinBox + ib * step;
    if (bv >= minBCrown && bv <= maxBCrown && Number.isFinite(roofProf[ib]!)) {
      roofMedSum += roofProf[ib]!;
      roofMedCnt++;
    }
  }
  const roofRefH = roofMedCnt > 0 ? roofMedSum / roofMedCnt : gumCollarRef + 2.5;
  const taperSpan = Math.max(1.5, roofRefH - gumCollarRef);
  const heightScale = smoothstep(1.4, 4.4, crownSpanRef);
  const maxTaperLab = (isAnt ? 0.50 : 0.80) * (0.62 + 0.38 * heightScale);
  const maxTaperPal = isAnt && isUpper ? 0.16 : isAnt ? 0.32 : maxTaperLab;
  const minTipRLab = isAnt ? Math.min(ballR * 0.42, 0.28) : Math.min(ballR * 0.22, 0.30);
  const minTipRPal = isAnt ? Math.min(ballRPal * 0.72, 0.52) : minTipRLab;
  const ballRSliceLab = new Float32Array(nh);
  const ballRSlicePal = new Float32Array(nh);
  for (let ih = 0; ih < nh; ih++) {
    const hv = hMinBox + ih * step;
    const uH = clamp((hv - gumCollarRef) / taperSpan, 0, 1);
    const taperLab = 1.0 - maxTaperLab * Math.pow(uH, isAnt ? 1.05 : 0.85);
    const taperPal = 1.0 - maxTaperPal * Math.pow(uH, 1.15);
    ballRSliceLab[ih] = Math.max(minTipRLab, ballR * taperLab);
    ballRSlicePal[ih] = Math.max(minTipRPal, ballRPal * taperPal);
  }

  // -------------------------------------------------------------------------
  // 6b. 2D Horizontal Per-Slice Rolling-Ball Closing (Uses Cached `dSolidSqVox`!)
  // -------------------------------------------------------------------------
  const outsideDilated = new Uint8Array(totalVox);
  for (let ib = 0; ib < nb; ib++) {
    const tPal = tPalB[ib]!;
    for (let ih = 0; ih < nh; ih++) {
      const rEff = ballRSliceLab[ih]! * (1 - tPal) + ballRSlicePal[ih]! * tPal;
      const rVoxH = rEff / step;
      const rVoxHSq = rVoxH * rVoxH;
      const offBH = ib * strideB + ih;
      for (let is = 0; is < ns; is++) {
        const idx = is * strideS + offBH;
        if (dSolidSqVox[idx]! > rVoxHSq) {
          outsideDilated[idx] = 1;
        }
      }
    }
  }
  // Enforce true buccal & lingual air boundary walls
  for (let is = 0; is < ns; is++) {
    const offS = is * strideS;
    for (let ih = 0; ih < nh; ih++) {
      outsideDilated[offS + ih] = 1;
      outsideDilated[offS + (nb - 1) * strideB + ih] = 1;
    }
  }

  const dAirSqVox = new Float32Array(totalVox);
  computeEdt2dPerSliceSq(outsideDilated, ns, nb, nh, dAirSqVox);

  // -------------------------------------------------------------------------
  // 6c. Monotonic 1D Self-Healing Morphological Closing (STRICTLY on Open-Air SDF!)
  // -------------------------------------------------------------------------
  const phiCloseField = new Float32Array(totalVox);
  for (let is = 0; is < ns; is++) {
    const offS = is * strideS;
    for (let ib = 0; ib < nb; ib++) {
      const offSB = offS + ib * strideB;
      const tPal = tPalB[ib]!;
      for (let ih = 0; ih < nh; ih++) {
        const idx = offSB + ih;
        const rEff = ballRSliceLab[ih]! * (1 - tPal) + ballRSlicePal[ih]! * tPal;
        phiCloseField[idx] = Math.sqrt(dAirSqVox[idx]!) * step - rEff;
      }
    }
  }

  // Pass A: Vertical Self-Heal along `h` (strictly between real open-air wax slices!)
  {
    const kH = 2;
    const coneH = step * 0.35;
    const solidSent = -step * 1.5;
    const colSrc = new Float32Array(nh);
    const colDil = new Float32Array(nh);
    const maxCorr = sCorridorHalf * palCorrMult;
    for (let is = 1; is < ns - 1; is++) {
      const sv = sMinBox + is * step;
      if (Math.abs(sv) > maxCorr) continue;
      const offS = is * strideS;
      for (let ib = 1; ib < nb - 1; ib++) {
        if (Math.abs(sv) > corrAtB[ib]!) continue;
        const offSB = offS + ib * strideB;
        let anyPos = false;
        for (let ih = 0; ih < nh; ih++) {
          const idx = offSB + ih;
          const isAir = solidTooth[idx] === 0 && (solidGum === null || solidGum[idx] === 0);
          const v = isAir ? phiCloseField[idx]! : solidSent;
          colSrc[ih] = v;
          if (v > 0.015) anyPos = true;
        }
        if (!anyPos) continue;
        for (let ih = 0; ih < nh; ih++) {
          let best = colSrc[ih]!;
          const lo = Math.max(0, ih - kH);
          const hi = Math.min(nh - 1, ih + kH);
          for (let j = lo; j <= hi; j++) {
            const v = colSrc[j]! - Math.abs(j - ih) * coneH;
            if (v > best) best = v;
          }
          colDil[ih] = best;
        }
        for (let ih = 1; ih < nh - 1; ih++) {
          const idx = offSB + ih;
          if (solidTooth[idx] !== 0 || (solidGum !== null && solidGum[idx] !== 0)) continue;
          let worst = colDil[ih]!;
          const lo = Math.max(0, ih - kH);
          const hi = Math.min(nh - 1, ih + kH);
          for (let j = lo; j <= hi; j++) {
            const v = colDil[j]! + Math.abs(j - ih) * coneH;
            if (v < worst) worst = v;
          }
          if (worst > phiCloseField[idx]!) phiCloseField[idx] = worst;
        }
      }
    }
  }

  // Pass B: Smoothly-feathered Buccal-to-Lingual Seam Self-Heal along `b` (bridges short pinches
  // inside the contact seam with C1 smoothstep feathering along `s` — zero hard vertical steps!)
  const sSeamHealInner = isAnt ? 0.22 : 0.32;
  const sSeamHealOuter = isAnt ? 0.56 : 0.84;
  const seamHealedMask = new Uint8Array(totalVox);
  {
    const seamReachMm = 0.62 + 0.72 * uThick; // 0.10mm->0.62mm, 0.60mm->0.88mm, 1.50mm->1.34mm (monotonic!)
    const kB = Math.max(3, Math.round(seamReachMm / step));
    const coneB = step * 0.12;
    const solidSent = -step * 1.5;
    const rowSrc = new Float32Array(nb);
    const rowDil = new Float32Array(nb);
    for (let is = 1; is < ns - 1; is++) {
      const absS = Math.abs(sMinBox + is * step);
      if (absS > sSeamHealOuter) continue;
      const wSeam = 1 - smoothstep(sSeamHealInner, sSeamHealOuter, absS);
      if (wSeam <= 1e-3) continue;
      const offS = is * strideS;
      for (let ih = 1; ih < nh - 1; ih++) {
        let firstPos = nb;
        let lastPos = -1;
        for (let ib = 0; ib < nb; ib++) {
          const idx = offS + ib * strideB + ih;
          const isAir = solidTooth[idx] === 0 && (solidGum === null || solidGum[idx] === 0);
          const val = isAir ? phiCloseField[idx]! : solidSent;
          rowSrc[ib] = val;
          if (val > 0.015) {
            if (ib < firstPos) firstPos = ib;
            if (ib > lastPos) lastPos = ib;
          }
        }
        if (firstPos >= lastPos - 1) continue;
        for (let ib = firstPos; ib <= lastPos; ib++) {
          let best = rowSrc[ib]!;
          const lo = Math.max(firstPos, ib - kB);
          const hi = Math.min(lastPos, ib + kB);
          for (let j = lo; j <= hi; j++) {
            const v = rowSrc[j]! - Math.abs(j - ib) * coneB;
            if (v > best) best = v;
          }
          rowDil[ib] = best;
        }
        for (let ib = firstPos + 1; ib < lastPos; ib++) {
          if (rowSrc[ib]! > 0.015) continue;
          let worst = rowDil[ib]!;
          const lo = Math.max(firstPos, ib - kB);
          const hi = Math.min(lastPos, ib + kB);
          for (let j = lo; j <= hi; j++) {
            const v = rowDil[j]! + Math.abs(j - ib) * coneB;
            if (v < worst) worst = v;
          }
          if (worst > 0.025) {
            const idx = offS + ib * strideB + ih;
            if (solidTooth[idx] === 0 && worst > phiCloseField[idx]!) {
              phiCloseField[idx] = phiCloseField[idx]! + wSeam * (worst - phiCloseField[idx]!);
            }
            if (wSeam >= 0.45) seamHealedMask[idx] = 1;
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 7. Extract Above-Gum Interproximal Wax + Clean Cookie-Cutter Embedding
  // -------------------------------------------------------------------------
  // GOLDEN RULE OF GUM SEATING:
  // Collect genuine open-air interproximal voxels (`solidTooth === 0` and outside 3D pink papilla)
  // whose self-healed rolling-ball closing is positive, plus seam-bridged pinches strictly
  // below enamel biting crests, then embed cleanly INTO real teeth & gums!
  const airWaxSeed = new Uint8Array(totalVox);
  let airWaxCount = 0;

  for (let is = 1; is < ns - 1; is++) {
    const sv = sMinBox + is * step;
    const maxCorr = sCorridorHalf * palCorrMult;
    if (Math.abs(sv) > maxCorr) continue;
    const offS = is * strideS;
    for (let ib = 1; ib < nb - 1; ib++) {
      if (Math.abs(sv) > corrAtB[ib]!) continue;
      const c2d = is * nb + ib;
      const hRoof = roofProf[ib]!;
      const gFloor = gumWallFloor[c2d]!;
      const eTop = enamelTop2D[c2d]!;
      // Seat cleanly at the non-cliff-dropping pink papilla floor:
      // - Right inside the contact throat (`|sv| <= 0.42`): ALWAYS seat flush to pink gums (`rawMinSeedH`)
      //   so gaps like Krishnendu #21-#22 never float off the interdental papilla!
      // - Out on the lateral wings (`|sv| >= 0.85`): feather in `minExposedPairH` so a tall tooth's
      //   solo high gum arch (Aibel #21 above #22) NEVER collects a cervical corner blob!
      // - On lower incisors (`isLowerAnt`) labial half: clamp above `gumCollarRef - 0.36` so wax
      //   never drips down a prominent lower incisor's curved labial root collar (#42/#41/#43)!
      const bv = bMinBox + ib * step;
      const gEffFloor =
        isLowerAnt && bv > bContactCenter
          ? Math.max(gFloor, gumCollarRef - 0.36)
          : gFloor;
      const isUpperAntPal = isAnt && isUpper && bv < bContactCenter - 0.10;
      const rawMinSeedH =
        inGumSpan2D[c2d] === 1
          ? gEffFloor - (isUpperAntPal ? 0.34 : 0.16)
          : gEffFloor + 0.05;
      // Restrict solo-tooth wing guard (`minExposedPairH`) strictly to non-stepped LABIAL wings:
      // On strongly stepped pairs (e.g. Aibel #21-#22 where #21's gingival arch overhangs #22),
      // keep the stepped cervical pocket open up to `Math.abs(sv) <= 0.72` so #21's overhanging
      // disto-cervical wall gets cleanly blocked out (zero 0.79 mm thermoforming pull-off trap!)
      // while far lateral wings (> 0.95 mm) still prevent solo mid-crown blobs!
      const wingStartS = isAnt && stepDiffAnt > 0.65 ? 0.72 : 0.42;
      const wingEndS = isAnt && stepDiffAnt > 0.65 ? 1.15 : 0.88;
      const wWing = isAnt && !isUpperAntPal ? smoothstep(wingStartS, wingEndS, Math.abs(sv)) : 0;
      const wingGuardH = minExposedPairH - 0.20;
      const minSeedH =
        wWing > 0 && wingGuardH > rawMinSeedH
          ? rawMinSeedH + wWing * (wingGuardH - rawMinSeedH)
          : rawMinSeedH;
      const offSB = offS + ib * strideB;
      for (let ih = 1; ih < nh - 1; ih++) {
        const idx = offSB + ih;
        if (solidGum !== null && solidGum[idx] !== 0) continue;
        const hv = hMinBox + ih * step;
        if (hv > hRoof + 0.06 || hv < minSeedH) continue;
        // Outside gum span, never allow wax at slices where neither Tooth A nor Tooth B exists!
        if (inGumSpan2D[c2d] === 0 && (validA_h[ih] === 0 || validB_h[ih] === 0)) continue;
        const inTooth = solidTooth[idx] !== 0;
        if (inTooth) {
          // Allow seam self-heal bridge ONLY across narrow puffed-shell contact pinches strictly
          // below the biting enamel top (fixes Image 4's tiny middle split with zero occlusal bleed!)
          if (seamHealedMask[idx] === 0) continue;
          if (Number.isFinite(eTop) && hv > eTop - 0.38) continue;
          airWaxSeed[idx] = 1;
          airWaxCount++;
        } else if (phiCloseField[idx]! > 0.015) {
          airWaxSeed[idx] = 1;
          airWaxCount++;
        }
      }
    }
  }

  if (airWaxCount < 4) {
    return { result: null, failReason: "empty-closing" };
  }

  // Filter out any isolated buccal/lingual pit pocket that lies exclusively on one tooth's free side
  // (true interproximal embrasure wax bridges near s = 0 between Tooth A and Tooth B!).
  {
    const vis = new Uint8Array(totalVox);
    let keptSeeds = 0;
    const compNodes: number[] = [];
    for (let is = 1; is < ns - 1; is++) {
      for (let ib = 1; ib < nb - 1; ib++) {
        const base = is * strideS + ib * strideB;
        for (let ih = 1; ih < nh - 1; ih++) {
          const start = base + ih;
          if (airWaxSeed[start] !== 1 || vis[start] !== 0) continue;
          vis[start] = 1;
          let h = 0, t = 0;
          bfsQueue[t++] = start;
          compNodes.length = 0;
          let cMinS = Infinity, cMaxS = -Infinity;
          let touchesA = false, touchesB = false;

          while (h < t) {
            const cur = bfsQueue[h++]!;
            compNodes.push(cur);
            const cis = Math.floor(cur / strideS);
            const csv = sMinBox + cis * step;
            if (csv < cMinS) cMinS = csv;
            if (csv > cMaxS) cMaxS = csv;

            const checkNb = (nbIdx: number) => {
              if (nbIdx < 0 || nbIdx >= totalVox) return;
              const own = toothOwnerShell[nbIdx]!;
              if (own & 1) touchesA = true;
              if (own & 2) touchesB = true;
              if (airWaxSeed[nbIdx] === 1 && vis[nbIdx] === 0) {
                vis[nbIdx] = 1;
                bfsQueue[t++] = nbIdx;
              }
            };
            checkNb(cur - strideS);
            checkNb(cur + strideS);
            checkNb(cur - strideB);
            checkNb(cur + strideB);
            checkNb(cur - 1);
            checkNb(cur + 1);
          }

          // Keep component only if it genuinely bridges Tooth A & Tooth B (or straddles near s = 0!)
          const straddlesSeam = cMinS <= 0.55 && cMaxS >= -0.55;
          const validBridge = (touchesA && touchesB) || (straddlesSeam && compNodes.length >= 4);
          if (validBridge && compNodes.length >= 3) {
            keptSeeds += compNodes.length;
          } else {
            for (let k = 0; k < compNodes.length; k++) {
              airWaxSeed[compNodes[k]!] = 0;
            }
          }
        }
      }
    }
    if (keptSeeds < 3) {
      return { result: null, failReason: "no-interprox-bridge" };
    }
  }

  // Strictly-monotonic Downward Thermoforming Pull-Off Closure inside the interproximal throat:
  // 1) Self-shadow sweep: an open-air voxel directly gingival to active `airWaxSeed` can never
  //    remain empty air (eliminates vertical overhang cavities underneath our own wax).
  // 2) Stepped-anterior proximal overhang shadow (e.g. Aibel #21-#22 where #21's disto-labial
  //    crown at y=4.47 overhangs #22's recessed gingival pocket at y=5.48): strictly inside the
  //    inner embrasure throat (|sv| <= 0.62 mm) and adjacent to active interproximal wax, extend
  //    open-air cavities directly beneath the overhanging proximal crown wall down to the gum
  //    floor so thermoformed plastic has a clean 0-undercut vertical pull-off wall!
  //    Both passes are strictly monotone set-unions in `thicknessMm` (0 monotonicity regressions)
  //    and never touch bare labial tooth faces or carved attachment dimples (|sv| > 2.5 mm).
  const overhangShadowMask = new Uint8Array(totalVox);
  {
    const baseAirSeed = new Uint8Array(airWaxSeed);
    const isSteppedAnt = isAnt && stepDiffAnt > 0.65;
    for (let is = 1; is < ns - 1; is++) {
      const sv = sMinBox + is * step;
      const absS = Math.abs(sv);
      if (absS > sCorridorHalf * palCorrMult) continue;
      const offS = is * strideS;
      for (let ib = 1; ib < nb - 1; ib++) {
        if (absS > corrAtB[ib]!) continue;
        const bv = bMinBox + ib * step;
        const c2d = is * nb + ib;
        const gFloor = gumWallFloor[c2d]!;
        const gEffFloor =
          isLowerAnt && bv > bContactCenter
            ? Math.max(gFloor, gumCollarRef - 0.36)
            : gFloor;
        const isUpperAntPal = isAnt && isUpper && bv < bContactCenter - 0.10;
        const hRoof = roofProf[ib]!;
        const offSB = offS + ib * strideB;

        // Pass 1: Sweep downward from highest `baseAirSeed` in this column:
        // - If this column carries a Pass B seam-healed bridge, sweep all the way down into
        //   `solidGum` (`gEffFloor - 0.48`) so bridged molar arches can NEVER hover over a
        //   see-through tunnel (Devika L molar bridge fix!).
        // - Otherwise restrict downward sweep strictly to the real inner interdental papilla
        //   (`inGumSpan2D === 1 && absS <= 0.48/0.88`) down to `gEffFloor - 0.08` so we NEVER
        //   extrude skinny cyan icicles/drips down curved facial gum slopes!
        let topWaxIh = -1;
        let hasSeamBridgeInCol = false;
        for (let ih = nh - 2; ih >= 1; ih--) {
          const idx = offSB + ih;
          if (seamHealedMask[idx] === 1) hasSeamBridgeInCol = true;
          if (topWaxIh < 0 && baseAirSeed[idx] === 1) {
            topWaxIh = ih;
          }
        }
        const allowDownSweep =
          topWaxIh >= 2 &&
          (hasSeamBridgeInCol ||
            (inGumSpan2D[c2d] === 1 && absS <= (isAnt ? 0.48 : 0.88)));
        if (allowDownSweep) {
          const minShadowH = hasSeamBridgeInCol
            ? gEffFloor - 0.48
            : gEffFloor - (isUpperAntPal ? 0.20 : 0.08);
          for (let ih = topWaxIh - 1; ih >= 1; ih--) {
            const hv = hMinBox + ih * step;
            if (hv < minShadowH) break;
            const idx = offSB + ih;
            if (solidGum !== null && solidGum[idx] !== 0) break;
            if (solidTooth[idx] !== 0) continue;
            if (airWaxSeed[idx] === 0) {
              airWaxSeed[idx] = 1;
              if (phiCloseField[idx]! < step * 1.15) phiCloseField[idx] = step * 1.15;
            }
          }
        }

        // Pass 2: Stepped-anterior proximal overhang pocket directly below overhanging enamel
        if (isSteppedAnt && absS <= 0.68 && bv > bContactCenter - 0.15) {
          let hasOverhangToothAbove = false;
          const minOverhangH = gEffFloor - 0.78;
          for (let ih = nh - 2; ih >= 1; ih--) {
            const hv = hMinBox + ih * step;
            if (hv > hRoof + 0.18) continue;
            const idx = offSB + ih;
            if (solidTooth[idx] !== 0) {
              hasOverhangToothAbove = true;
              continue;
            }
            if (!hasOverhangToothAbove) continue;
            if (hv < minOverhangH) break;
            if (solidGum !== null && solidGum[idx] !== 0) break;
            // Require active interproximal wax within 4 voxels along `s` (~0.56 mm) at same/nearby height
            let nearWax = airWaxSeed[idx] === 1;
            if (!nearWax) {
              const isLo = Math.max(1, is - 4);
              const isHi = Math.min(ns - 2, is + 4);
              const ihLo = Math.max(1, ih - 2);
              const ihHi = Math.min(nh - 2, ih + 4);
              for (let nis = isLo; nis <= isHi && !nearWax; nis++) {
                const nOff = nis * strideS + ib * strideB;
                for (let nih = ihLo; nih <= ihHi; nih++) {
                  if (baseAirSeed[nOff + nih] === 1) {
                    nearWax = true;
                    break;
                  }
                }
              }
            }
            if (nearWax) {
              airWaxSeed[idx] = 1;
              overhangShadowMask[idx] = 1;
              if (phiCloseField[idx]! < step * 1.25) phiCloseField[idx] = step * 1.25;
            }
          }
        }
      }
    }
  }

  // Distance from valid interproximal air-wax so we embed smoothly ~0.54 mm deep inside
  // Tooth A, Tooth B, and Pink Gum (razor-sharp cookie-cutter seam, ZERO Z-fighting!)
  const dToAirWaxSqVox = new Float32Array(totalVox);
  computeEdt3dSq(airWaxSeed, ns, nb, nh, dToAirWaxSqVox);

  // On strongly stepped anterior pairs, preserve the occlusal-to-gingival maximum labial
  // envelope (`maxBA_mono`, `maxBB_mono`) so a protruding tooth's cervical taper never clips
  // off the vertical pull-off shadow directly beneath its own overhanging proximal corner!
  const isSteppedAntCap = isAnt && stepDiffAnt > 0.65;
  const maxBA_cap = new Float32Array(nh);
  const maxBB_cap = new Float32Array(nh);
  for (let ih = 0; ih < nh; ih++) {
    maxBA_cap[ih] = isAnt ? Math.max(maxBA_h[ih]!, maxB_A - 1.4) : maxB_A;
    maxBB_cap[ih] = isAnt ? Math.max(maxBB_h[ih]!, maxB_B - 1.4) : maxB_B;
  }
  if (isSteppedAntCap) {
    for (let ih = nh - 2; ih >= 0; ih--) {
      if (maxBA_cap[ih + 1]! > maxBA_cap[ih]!) maxBA_cap[ih] = maxBA_cap[ih + 1]!;
      if (maxBB_cap[ih + 1]! > maxBB_cap[ih]!) maxBB_cap[ih] = maxBB_cap[ih + 1]!;
    }
  }

  // Assemble final smooth continuous watertight wax SDF `phiWax`
  const phiWax = new Float32Array(totalVox).fill(-step * 2);
  // Strictly monotonic embedding depth: stays >= 0.38 mm even at 0.10 mm so enamel-skin
  // cookie-cutter anchoring spans >= 2.5 voxels solidly with ZERO hairline tooth-to-wax slits!
  const embedDepthMm = 0.38 + 0.20 * Math.pow(uThick, 0.70);
  const smoothK = 0.28;
  // Monotonic gum-to-tip buccal/labial inward draft-taper recess (▽ Upper / △ Lower):
  // Wide flush base at pink gums (uH = 0 -> 0mm recess), sloping cleanly inward away from gums
  // toward the contact tip (uH = 1) — guarantees sleek tapered triangles even on parallel teeth
  // (Devika, Niya, Aibel #45-#46) with a positive thermoforming draft angle & strict monotonicity!
  const maxBuccRecess = isLowerAnt
    ? 0.76 * (1.0 - 0.66 * Math.pow(uThick, 0.85))
    : isAnt
      ? 0.90 * (1.0 - 0.66 * Math.pow(uThick, 0.85))
      : 0.82 * (1.0 - 0.65 * Math.pow(uThick, 0.85));
  let actIs0 = ns - 1, actIs1 = 0;
  let actIb0 = nb - 1, actIb1 = 0;
  let actIh0 = nh - 1, actIh1 = 0;

  for (let is = 1; is < ns - 1; is++) {
    const sv = sMinBox + is * step;
    const offS = is * strideS;
    for (let ib = 1; ib < nb - 1; ib++) {
      const bv = bMinBox + ib * step;
      const hRoof = roofProf[ib]!;
      const c2d = is * nb + ib;
      const gFloor = gumWallFloor[c2d]!;
      const gEffFloor =
        isLowerAnt && bv > bContactCenter
          ? Math.max(gFloor, gumCollarRef - 0.36)
          : gFloor;
      const isUpperAntPal = isAnt && isUpper && bv < bContactCenter - 0.10;
      const eTop = enamelTop2D[c2d]!;
      const floorDrop = isUpperAntPal
        ? 0.56
        : isSteppedAntCap && Math.abs(sv) <= 0.68 && bv > bContactCenter - 0.15
          ? 0.78
          : 0.44;
      const floorH = Math.max(hMinBox + step * 2.0, gEffFloor - floorDrop);
      const taperBaseH = isAnt ? Math.max(gEffFloor, gumCollarRef - 0.25) : gEffFloor;
      const taperSpanLocal = Math.max(1.2, hRoof - taperBaseH);
      // Use thickness-independent `crownSpanRef` (never thickness-dependent `taperSpanLocal`)
      // so `effMaxBuccRecess` stays 100% strictly decreasing with `uThick` (zero monotonicity dips!).
      const heightTaperScale = isAnt ? 0.58 + 0.42 * smoothstep(1.8, 4.0, crownSpanRef) : 1.0;
      const effMaxBuccRecess = maxBuccRecess * heightTaperScale;
      const offSB = offS + ib * strideB;

      for (let ih = 1; ih < nh - 1; ih++) {
        const idx = offSB + ih;
        const dWax = Math.sqrt(dToAirWaxSqVox[idx]!) * step;
        if (dWax > embedDepthMm + step * 2.5) continue;

        const hv = hMinBox + ih * step;
        const inTooth = solidTooth[idx] !== 0;

        // Per-tooth buccal/lingual anti-plastering envelope:
        const mBA = maxBA_cap[ih]!;
        const mBB = maxBB_cap[ih]!;
        const nBA = isAnt ? Math.min(minBA_h[ih]!, minB_A + 1.4) : minB_A;
        const nBB = isAnt ? Math.min(minBB_h[ih]!, minB_B + 1.4) : minB_B;
        const tBucc = isLowerAnt
          ? mBB < mBA - 0.20
            ? smoothstep(-0.36, 0.26, sv)
            : mBA < mBB - 0.20
              ? smoothstep(-0.26, 0.36, sv)
              : smoothstep(-0.30, 0.30, sv)
          : mBB < mBA - 0.20
            ? smoothstep(-0.22, 0.48, sv)
            : mBA < mBB - 0.20
              ? smoothstep(-0.48, 0.22, sv)
              : smoothstep(-0.30, 0.30, sv);
        const tLing =
          nBB > nBA + 0.20
            ? smoothstep(-0.22, 0.48, sv)
            : nBA > nBB + 0.20
              ? smoothstep(-0.48, 0.22, sv)
              : smoothstep(-0.30, 0.30, sv);
        const bCapBucc = isLowerAnt ? -shellPad - 0.09 : isAnt ? -shellPad - 0.08 : 0.02;
        const bCapLing = isAnt && isUpper ? 0.00 : 0.02;
        const rawBuccCap = mBA * (1 - tBucc) + mBB * tBucc + bCapBucc;
        // On strongly stepped upper anterior pairs (e.g. Aibel #21-#22), if this exact voxel
        // lies inside an overhanging proximal crown's vertical pull-off shadow (`overhangShadowMask`),
        // cap to the overhanging tooth's own silhouette (`Math.max(mBA, mBB)`) so the recessed
        // neighbor's `tBucc` never slices open a pull-off lock pocket underneath the overlap!
        const isOverhangShadow =
          overhangShadowMask[idx] === 1 ||
          (isSteppedAntCap &&
            (overhangShadowMask[idx - strideS] === 1 ||
              overhangShadowMask[idx + strideS] === 1 ||
              overhangShadowMask[idx - strideB] === 1 ||
              overhangShadowMask[idx + strideB] === 1));
        const baseBuccCap = isOverhangShadow
          ? Math.max(rawBuccCap, Math.max(mBA, mBB) + bCapBucc)
          : rawBuccCap;
        // Apply smooth monotonic gum-to-tip inward draft-taper recess + subtle gingival-collar
        // fillet roll-in (tucks the very gingival edge smoothly into the curved pink papilla so
        // side views never show a protruding lip or groove behind the wax!).
        const uHTaper = clamp((hv - taperBaseH) / taperSpanLocal, 0, 1);
        const gumFilletRecess = isOverhangShadow
          ? 0
          : (isAnt ? 0.22 : 0.16) * (1 - smoothstep(0.0, 0.24, uHTaper));
        const taperRecess = isOverhangShadow
          ? 0
          : effMaxBuccRecess * Math.pow(uHTaper, 1.38) + gumFilletRecess;
        const bBuccCap = Math.max(bContactCenter + 0.18, baseBuccCap - taperRecess);
        const bLingBase = nBA * (1 - tLing) + nBB * tLing;
        const bLingCap = bLingBase - bCapLing;

        const phiClose = phiCloseField[idx]!;
        const inGum3D = solidGum !== null && solidGum[idx] !== 0;
        let phi: number;
        if (inTooth) {
          // Exact tooth-skin cookie-cutter embedding + surgical anterior poke-through guard:
          // - On posteriors (`!isAnt`) or real mesiodistal embrasure seams (`touchesAirInS`),
          //   anchor at FULL strength (+0.36 mm) so molars & anteriors stay 100% hairline-free!
          // - ONLY on anterior interior tooth voxels NOT touching air-wax in `s` (`!touchesAirInS`)
          //   that sit 1 voxel from a bare front/back enamel face (`bareLab1 || bareLing1`), clamp
          //   negative so embedded anchors inside thin crowns (Jewel L #32!) NEVER poke out!
          const touchesAirInS =
            (is > 0 && airWaxSeed[idx - strideS] === 1) ||
            (is + 1 < ns && airWaxSeed[idx + strideS] === 1);
          const bareLabAnt =
            isAnt &&
            !touchesAirInS &&
            ((ib + 1 < nb && solidTooth[idx + strideB] === 0 && airWaxSeed[idx + strideB] === 0) ||
              (ib + 2 < nb && solidTooth[idx + strideB * 2] === 0 && airWaxSeed[idx + strideB * 2] === 0));
          const bareLingAnt =
            isAnt &&
            !touchesAirInS &&
            ((ib - 1 >= 0 && solidTooth[idx - strideB] === 0 && airWaxSeed[idx - strideB] === 0) ||
              (ib - 2 >= 0 && solidTooth[idx - strideB * 2] === 0 && airWaxSeed[idx - strideB * 2] === 0));
          if (bareLabAnt || bareLingAnt) {
            phi = -0.22;
          } else if (innerTooth[idx] !== 0) {
            phi = Math.min(embedDepthMm - dWax, Math.max(phiClose, 0.36));
          } else {
            const wSeamSkin = 1 - smoothstep(step * 1.25, step * 2.15, dWax);
            const seamPhi = Math.min(embedDepthMm - dWax, Math.max(phiClose, 0.36));
            phi = wSeamSkin * seamPhi + (1 - wSeamSkin) * -0.18;
          }
          if (Number.isFinite(eTop)) {
            phi = smin(phi, eTop - 0.34 - hv, 0.22);
          }
        } else if (inGum3D || hv < gFloor - 0.14) {
          // Anchor solidly into pink papilla right at the wax seam (eliminates palatal eyelet/pinhole
          // gaps on #13-#14 after Taubin smoothing without ever blooming onto visible pink gum!)
          const wGumSeam = 1 - smoothstep(step * 0.90, step * 1.85, dWax);
          phi = Math.min(embedDepthMm - dWax, Math.max(phiClose, 0.22 * wGumSeam));
        } else {
          // Open air above papilla: exact continuous self-healed rolling-ball surface
          phi = Math.min(phiClose, step * 1.4 - dWax);
        }

        // Smooth per-height anti-plastering contour cap (zero L-flags, zero W-bibs, zero H-bars!)
        phi = smin(phi, bBuccCap - bv, 0.22);
        phi = smin(phi, bv - bLingCap, 0.22);

        // Smooth rounded teardrop occlusal roof strictly below gingival base of contact
        phi = smin(phi, hRoof - hv, smoothK);
        // Smooth clean floor seated just inside the pink papilla (zero bunny ears, zero air icicles!)
        phi = smin(phi, hv - floorH, 0.22);

        // Attachment clearance carve
        if (dToAttSqVox) {
          const dAtt = Math.sqrt(dToAttSqVox[idx]!) * step;
          phi = Math.min(phi, dAtt - 0.16);
        }

        phiWax[idx] = phi;
        if (phi > -step * 1.5) {
          if (is < actIs0) actIs0 = is;
          if (is > actIs1) actIs1 = is;
          if (ib < actIb0) actIb0 = ib;
          if (ib > actIb1) actIb1 = ib;
          if (ih < actIh0) actIh0 = ih;
          if (ih > actIh1) actIh1 = ih;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 7b. Thin 3D "Silicone Glaze" Wrap on `phiWax` (Tight-BBox Accelerated!):
  //     1) 1-voxel separable 3D cone-closing along (s, b, h): fills micro-dips, dimples, and
  //        bottom notches cleanly without shrinking thin wedges or expanding outward.
  //     2) 2-pass volume-preserving 3D Taubin SDF glaze (+0.38 / -0.39): melts away grazing-angle
  //        voxel stair-steps so tooth-to-wax seams become liquid-glass curves.
  //     3) Re-apply hard clinical occlusal/labial/attachment safety caps so zero wax ever puffs
  //        onto chewing tops, front enamel faces, or attachments!
  // -------------------------------------------------------------------------
  if (actIs0 <= actIs1 && actIb0 <= actIb1 && actIh0 <= actIh1) {
    const gIs0 = Math.max(1, actIs0 - 3), gIs1 = Math.min(ns - 2, actIs1 + 3);
    const gIb0 = Math.max(1, actIb0 - 3), gIb1 = Math.min(nb - 2, actIb1 + 3);
    const gIh0 = Math.max(1, actIh0 - 3), gIh1 = Math.min(nh - 2, actIh1 + 3);
    const coneGlaze = step * 0.55;
    const tmpA = new Float32Array(totalVox);
    const tmpB = new Float32Array(totalVox);
    const close1dAxis = (stride: number) => {
      for (let is = gIs0 - 1; is <= gIs1 + 1; is++) {
        const offS = is * strideS;
        for (let ib = gIb0 - 1; ib <= gIb1 + 1; ib++) {
          const offSB = offS + ib * strideB;
          for (let ih = gIh0 - 1; ih <= gIh1 + 1; ih++) {
            const idx = offSB + ih;
            tmpA[idx] = phiWax[idx]!;
          }
        }
      }
      for (let is = gIs0; is <= gIs1; is++) {
        const offS = is * strideS;
        for (let ib = gIb0; ib <= gIb1; ib++) {
          const offSB = offS + ib * strideB;
          for (let ih = gIh0; ih <= gIh1; ih++) {
            const idx = offSB + ih;
            const c = phiWax[idx]!;
            const p = phiWax[idx - stride]! - coneGlaze;
            const n = phiWax[idx + stride]! - coneGlaze;
            tmpA[idx] = c >= p ? (c >= n ? c : n) : (p >= n ? p : n);
          }
        }
      }
      for (let is = gIs0; is <= gIs1; is++) {
        const offS = is * strideS;
        for (let ib = gIb0; ib <= gIb1; ib++) {
          const offSB = offS + ib * strideB;
          for (let ih = gIh0; ih <= gIh1; ih++) {
            const idx = offSB + ih;
            const c = tmpA[idx]!;
            const p = tmpA[idx - stride]! + coneGlaze;
            const n = tmpA[idx + stride]! + coneGlaze;
            const er = c <= p ? (c <= n ? c : n) : (p <= n ? p : n);
            if (er > phiWax[idx]!) phiWax[idx] = er;
          }
        }
      }
    };
    close1dAxis(strideS);
    close1dAxis(strideB);
    close1dAxis(1);

    // 2-pass 1D vertical [0.25, 0.50, 0.25] ramp smoothing strictly along `h`:
    // Linear diagonal ramps are exact fixed points (zero shrinkage!), while discrete per-slice
    // 0.16 mm 2D-EDT "wedding-cake" tiers along tapered molar slopes melt into continuous glass!
    for (let vPass = 0; vPass < 2; vPass++) {
      for (let is = gIs0; is <= gIs1; is++) {
        const offS = is * strideS;
        for (let ib = gIb0; ib <= gIb1; ib++) {
          const offSB = offS + ib * strideB;
          for (let ih = gIh0 - 1; ih <= gIh1 + 1; ih++) {
            const idx = offSB + ih;
            tmpB[idx] = phiWax[idx]!;
          }
          for (let ih = gIh0; ih <= gIh1; ih++) {
            const idx = offSB + ih;
            phiWax[idx] = tmpB[idx - 1]! * 0.25 + tmpB[idx]! * 0.50 + tmpB[idx + 1]! * 0.25;
          }
        }
      }
    }

    // 3-pass volume-preserving 3D Taubin SDF glaze (+lambda, -mu)
    const taubinSdfPass = (factor: number) => {
      for (let is = gIs0 - 1; is <= gIs1 + 1; is++) {
        const offS = is * strideS;
        for (let ib = gIb0 - 1; ib <= gIb1 + 1; ib++) {
          const offSB = offS + ib * strideB;
          for (let ih = gIh0 - 1; ih <= gIh1 + 1; ih++) {
            const idx = offSB + ih;
            tmpB[idx] = phiWax[idx]!;
          }
        }
      }
      for (let is = gIs0; is <= gIs1; is++) {
        const offS = is * strideS;
        for (let ib = gIb0; ib <= gIb1; ib++) {
          const offSB = offS + ib * strideB;
          for (let ih = gIh0; ih <= gIh1; ih++) {
            const idx = offSB + ih;
            const avg =
              (tmpB[idx - strideS]! +
                tmpB[idx + strideS]! +
                tmpB[idx - strideB]! +
                tmpB[idx + strideB]! +
                tmpB[idx - 1]! +
                tmpB[idx + 1]!) /
              6;
            phiWax[idx] = tmpB[idx]! + factor * (avg - tmpB[idx]!);
          }
        }
      }
    };
    for (let pass = 0; pass < 4; pass++) {
      taubinSdfPass(0.36);
      taubinSdfPass(-0.37);
    }

    // Soft-blend clinical contour & draft-taper caps using C1 `smin` (never hard knife-chops
    // that carve lumpy vertical ridges across smoothed wax!), followed by a 2-pass final
    // liquid-glass Taubin SDF polish so every surface renders like smooth melted CAD wax!
    for (let is = gIs0; is <= gIs1; is++) {
      const sv = sMinBox + is * step;
      const offS = is * strideS;
      for (let ib = gIb0; ib <= gIb1; ib++) {
        const bv = bMinBox + ib * step;
        const c2d = is * nb + ib;
        const eTop = enamelTop2D[c2d]!;
        const hRoof = roofProf[ib]!;
        const gFloor = gumWallFloor[c2d]!;
        const gEffFloor =
          isLowerAnt && bv > bContactCenter
            ? Math.max(gFloor, gumCollarRef - 0.36)
            : gFloor;
        const taperBaseH = isAnt ? Math.max(gEffFloor, gumCollarRef - 0.25) : gEffFloor;
        const taperSpanLocal = Math.max(1.2, hRoof - taperBaseH);
        const offSB = offS + ib * strideB;
        for (let ih = gIh0; ih <= gIh1; ih++) {
          const idx = offSB + ih;
          if (phiWax[idx]! <= -step) continue;
          const hv = hMinBox + ih * step;
          let p = phiWax[idx]!;
          if (solidTooth[idx] !== 0 && Number.isFinite(eTop)) {
            p = smin(p, eTop - 0.34 - hv, 0.16);
          }
          const mBA = maxBA_cap[ih]!;
          const mBB = maxBB_cap[ih]!;
          const nBA = isAnt ? Math.min(minBA_h[ih]!, minB_A + 1.4) : minB_A;
          const nBB = isAnt ? Math.min(minBB_h[ih]!, minB_B + 1.4) : minB_B;
          const tBucc = isLowerAnt
            ? mBB < mBA - 0.20
              ? smoothstep(-0.36, 0.26, sv)
              : mBA < mBB - 0.20
                ? smoothstep(-0.26, 0.36, sv)
                : smoothstep(-0.30, 0.30, sv)
            : mBB < mBA - 0.20
              ? smoothstep(-0.22, 0.48, sv)
              : mBA < mBB - 0.20
                ? smoothstep(-0.48, 0.22, sv)
                : smoothstep(-0.30, 0.30, sv);
          const tLing =
            nBB > nBA + 0.20
              ? smoothstep(-0.22, 0.48, sv)
              : nBA > nBB + 0.20
                ? smoothstep(-0.48, 0.22, sv)
                : smoothstep(-0.30, 0.30, sv);
          const bCapBuccPost = isLowerAnt ? -shellPad - 0.09 : isAnt ? -shellPad - 0.08 : 0.02;
          const bCapLingPost = isAnt && isUpper ? 0.00 : 0.02;
          const rawBuccCap = mBA * (1 - tBucc) + mBB * tBucc + bCapBuccPost;
          const isOverhangShadowPost =
            overhangShadowMask[idx] === 1 ||
            (isSteppedAntCap &&
              (overhangShadowMask[idx - strideS] === 1 ||
                overhangShadowMask[idx + strideS] === 1 ||
                overhangShadowMask[idx - strideB] === 1 ||
                overhangShadowMask[idx + strideB] === 1));
          const baseBuccCap = isOverhangShadowPost
            ? Math.max(rawBuccCap, Math.max(mBA, mBB) + bCapBuccPost)
            : rawBuccCap;
          const heightTaperScale = isAnt ? 0.58 + 0.42 * smoothstep(1.8, 4.0, crownSpanRef) : 1.0;
          const uHTaper = clamp((hv - taperBaseH) / taperSpanLocal, 0, 1);
          const gumFilletPost = isOverhangShadowPost
            ? 0
            : (isAnt ? 0.22 : 0.16) * (1 - smoothstep(0.0, 0.24, uHTaper));
          const effBuccCap = Math.max(
            bContactCenter + 0.18,
            baseBuccCap -
              (isOverhangShadowPost ? 0 : maxBuccRecess * heightTaperScale * Math.pow(uHTaper, 1.38) + gumFilletPost),
          );
          p = smin(p, effBuccCap - bv, 0.18);
          const bLingCapPost = nBA * (1 - tLing) + nBB * tLing - bCapLingPost;
          p = smin(p, bv - bLingCapPost, 0.18);
          if (dToAttSqVox) {
            const attCap = Math.sqrt(dToAttSqVox[idx]!) * step - 0.16;
            if (attCap < p) p = attCap;
          }
          phiWax[idx] = p;
        }
      }
    }

    // Final 2-pass liquid-glass Taubin SDF polish AFTER contour caps so zero vertical bevel
    // creases survive into Surface Nets, then re-enforce ONLY attachment/occlusal/poke-through guards.
    for (let pass = 0; pass < 2; pass++) {
      taubinSdfPass(0.30);
      taubinSdfPass(-0.31);
    }
    for (let is = gIs0; is <= gIs1; is++) {
      const offS = is * strideS;
      for (let ib = gIb0; ib <= gIb1; ib++) {
        const c2d = is * nb + ib;
        const eTop = enamelTop2D[c2d]!;
        const offSB = offS + ib * strideB;
        for (let ih = gIh0; ih <= gIh1; ih++) {
          const idx = offSB + ih;
          if (phiWax[idx]! <= -step) continue;
          const hv = hMinBox + ih * step;
          let p = phiWax[idx]!;
          if (solidTooth[idx] !== 0) {
            if (Number.isFinite(eTop)) {
              const topCap = eTop - 0.34 - hv;
              if (topCap < p) p = topCap;
            }
            if (isAnt) {
              const touchesAirInS =
                (is > 0 && airWaxSeed[idx - strideS] === 1) ||
                (is + 1 < ns && airWaxSeed[idx + strideS] === 1);
              if (!touchesAirInS) {
                const bareLabAnt =
                  (ib + 1 < nb && solidTooth[idx + strideB] === 0 && airWaxSeed[idx + strideB] === 0) ||
                  (ib + 2 < nb && solidTooth[idx + strideB * 2] === 0 && airWaxSeed[idx + strideB * 2] === 0);
                const bareLingAnt =
                  (ib - 1 >= 0 && solidTooth[idx - strideB] === 0 && airWaxSeed[idx - strideB] === 0) ||
                  (ib - 2 >= 0 && solidTooth[idx - strideB * 2] === 0 && airWaxSeed[idx - strideB * 2] === 0);
                if ((bareLabAnt || bareLingAnt) && p > -0.14) p = -0.14;
              }
            }
          }
          if (dToAttSqVox) {
            const attCap = Math.sqrt(dToAttSqVox[idx]!) * step - 0.16;
            if (attCap < p) p = attCap;
          }
          phiWax[idx] = p;
        }
      }
    }
  }

  // Final strict post-SDF component filter: prune ALL detached single-tooth droplets/slivers
  // (e.g., pinched fragments on severely tilted/stepped incisors #11-#12 or #22-#23!) and keep
  // genuine two-tooth interproximal bridging wedges on BOTH buccal and palatal/lingual sides
  // (so tight central contacts like #11-#21 that pinch labial & palatal halves apart NEVER delete
  // the smaller palatal embrasure wedge!).
  {
    const vis = new Uint8Array(totalVox);
    const comps: {
      nodes: number[];
      bridges: boolean;
      hasAir: boolean;
      bMin: number;
      bMax: number;
      bMean: number;
    }[] = [];
    let maxBridgeBucc = 0;
    let maxBridgeLing = 0;
    let maxBridgeAny = 0;
    let maxAnySize = 0;
    for (let is = 1; is < ns - 1; is++) {
      for (let ib = 1; ib < nb - 1; ib++) {
        const base = is * strideS + ib * strideB;
        for (let ih = 1; ih < nh - 1; ih++) {
          const start = base + ih;
          if (vis[start] !== 0 || phiWax[start]! <= 0) continue;
          vis[start] = 1;
          let h = 0, t = 0;
          bfsQueue[t++] = start;
          const nodes: number[] = [];
          let touchesA = false, touchesB = false, hasAir = false;
          let bMin = Infinity, bMax = -Infinity, bSum = 0;
          while (h < t) {
            const cur = bfsQueue[h++]!;
            nodes.push(cur);
            const curIb = Math.floor((cur % strideS) / strideB);
            const curB = bMinBox + curIb * step;
            if (curB < bMin) bMin = curB;
            if (curB > bMax) bMax = curB;
            bSum += curB;
            if (solidTooth[cur] === 0 && (solidGum === null || solidGum[cur] === 0)) hasAir = true;
            const own = toothOwnerShell[cur]!;
            if (own & 1) touchesA = true;
            if (own & 2) touchesB = true;
            const pushNb = (nbIdx: number) => {
              if (nbIdx >= 0 && nbIdx < totalVox) {
                const nbOwn = toothOwnerShell[nbIdx]!;
                if (nbOwn & 1) touchesA = true;
                if (nbOwn & 2) touchesB = true;
                if (vis[nbIdx] === 0 && phiWax[nbIdx]! > 0) {
                  vis[nbIdx] = 1;
                  bfsQueue[t++] = nbIdx;
                }
              }
            };
            pushNb(cur - strideS);
            pushNb(cur + strideS);
            pushNb(cur - strideB);
            pushNb(cur + strideB);
            pushNb(cur - 1);
            pushNb(cur + 1);
          }
          const bMean = bSum / Math.max(1, nodes.length);
          const bridges = touchesA && touchesB;
          if (bridges && hasAir) {
            if (nodes.length > maxBridgeAny) maxBridgeAny = nodes.length;
            if (bMax >= bContactCenter + 0.90 && nodes.length > maxBridgeBucc) maxBridgeBucc = nodes.length;
            if (bMin <= bContactCenter - 0.90 && nodes.length > maxBridgeLing) maxBridgeLing = nodes.length;
            if (bMean >= bContactCenter && nodes.length > maxBridgeBucc) maxBridgeBucc = nodes.length;
            if (bMean < bContactCenter && nodes.length > maxBridgeLing) maxBridgeLing = nodes.length;
          }
          if (nodes.length > maxAnySize) maxAnySize = nodes.length;
          comps.push({ nodes, bridges, hasAir, bMin, bMax, bMean });
        }
      }
    }
    // Strictly monotonic fixed component voxel floors (never scale by growing `sideMax` —
    // a growing relative % threshold can prune a secondary fragment at 0.60mm that survived at
    // 0.40mm, creating artificial slider dips on tight contacts like Krishnendu U 11-21!).
    const minFragVox = thicknessMm < 0.25 ? 4 : isAnt ? 14 : 36;
    for (const c of comps) {
      let keep: boolean;
      if (maxBridgeAny > 0) {
        const isPalAntComp = isAnt && isUpper && c.bMean < bContactCenter;
        const sideThresh = isPalAntComp ? (thicknessMm < 0.25 ? 4 : 10) : minFragVox;
        keep = c.bridges && c.hasAir && c.nodes.length >= sideThresh;
      } else {
        keep = c.nodes.length >= minFragVox && c.nodes.length >= maxAnySize * 0.5;
      }
      if (!keep) {
        for (let k = 0; k < c.nodes.length; k++) {
          phiWax[c.nodes[k]!] = -step;
        }
      }
    }
  }

  // Guarantee a strictly negative 2-voxel outer boundary shell (`<=1` and `>=n-2`) after glazing
  // because Surface-Nets starts edge emission at index 1 — mathematically guarantees 0 open boundary edges!
  for (let is = 0; is < ns; is++) {
    const offS = is * strideS;
    const edgeS = is <= 1 || is >= ns - 2;
    for (let ib = 0; ib < nb; ib++) {
      const offSB = offS + ib * strideB;
      if (edgeS || ib <= 1 || ib >= nb - 2) {
        for (let ih = 0; ih < nh; ih++) phiWax[offSB + ih] = -step * 2;
      } else {
        phiWax[offSB] = -step * 2;
        phiWax[offSB + 1] = -step * 2;
        phiWax[offSB + nh - 2] = -step * 2;
        phiWax[offSB + nh - 1] = -step * 2;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 8. Extract Watertight Glossy Mesh (Surface-Nets + 8-Pass Taubin Fairing)
  // -------------------------------------------------------------------------
  const originShift = new Vector3(px, py, pz);
  const sOriginWorld = sMinBox + originShift.dot(eS);
  const bOriginWorld = bMinBox + originShift.dot(eB);
  const hOriginWorld = hMinBox; // h coordinates were already absolute along eH!

  const geom = extractWatertightSurfaceNets(
    phiWax,
    ns,
    nb,
    nh,
    sOriginWorld,
    bOriginWorld,
    hOriginWorld,
    step,
    step,
    eS,
    eB,
    eH,
  );
  if (!geom) {
    return { result: null, failReason: "empty-surface" };
  }

  const posAttr = geom.getAttribute("position") as BufferAttribute | undefined;
  const normAttr = geom.getAttribute("normal") as BufferAttribute | undefined;
  if (!posAttr || !normAttr || posAttr.count < 12) {
    geom.dispose();
    return { result: null, failReason: "few-tris" };
  }

  const outPositions = new Float32Array(posAttr.array as Float32Array);
  const outNormals = new Float32Array(normAttr.array as Float32Array);
  geom.dispose();

  const volume = computeSignedVolumeMm3(outPositions);
  if (volume < 0.05) {
    return { result: null, failReason: "tiny-vol" };
  }

  return {
    result: {
      positions: outPositions,
      normals: outNormals,
      volume,
      validation: null,
    },
    failReason: "",
  };
}
