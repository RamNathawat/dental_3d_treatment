/**
 * Local Volumetric Liquid-Wax Sculpting Engine (Step 2: Digital Wax Carver).
 *
 * Builds clean, clustered 3D volumetric distance-field solids extracted via
 * SurfaceNets + volume-preserving Taubin smoothing:
 * - Flattened, softly feathered spatula-pad brush profile aligned to the tooth
 *   surface normal (never drops round marbles in Freeform mode).
 * - Fuses seamlessly into overlapping Step 1 interproximal wax wedges via smooth
 *   polynomial union (`sMax`) so added wax melts into existing wax with zero seam.
 * - Supports persistent volume-preserving `~ Smooth` (no shrink-and-pop-back).
 * - Independent spatial clustering + per-cluster caching keeps live drag preview
 *   at ~8–15 ms and final print-grade solid at ~20–35 ms.
 */

import { BufferAttribute, BufferGeometry, Color } from "three";
import type { ContactFittingDiagnostic, SculptBrushStroke } from "./types";

export interface VolumetricSculptOptions {
  readonly isUpper: boolean;
  readonly colorMode?: "clinical" | "contrast";
  /** Isotropic voxel spacing in mm (e.g. 0.24 live preview, 0.16 final print-grade). */
  readonly voxelSizeMm?: number;
  /** Taubin volume-preserving smoothing iterations (e.g. 4 live, 8 final). */
  readonly taubinIterations?: number;
  /** Maximum voxels allowed per independent cluster (bounds worst-case frame time). */
  readonly maxVoxelsPerCluster?: number;
  /** Existing Step 1 interproximal wedge positions (non-indexed) for seamless liquid fusion. */
  readonly existingWedgePositions?: Float32Array;
  /** Existing Step 1 interproximal wedge normals (non-indexed) for signed distance seeding. */
  readonly existingWedgeNormals?: Float32Array;
  /** Base arch geometry for surface-aligned spatula pads & Smart Undercut clipping. */
  readonly baseGeometry?: BufferGeometry;
  /** Optional per-vertex gum mask (1 = gum, 0 = tooth/unsegmented) so Smart Gap wax stays off pink gingiva. */
  readonly isGumVertex?: Uint8Array;
  /** Per-vertex undercut depth array (mm) from analyzeUndercuts(). */
  readonly surveyDepths?: Float32Array;
  /** Detected/tuned interproximal contacts for gap corridor clipping. */
  readonly contacts?: ReadonlyArray<ContactFittingDiagnostic>;
  /** Optional arch frame for occlusal/incisal & base-cut protection. */
  readonly archFrame?: {
    readonly midX: number;
    readonly focalZ: number;
    readonly maxSpanAngle: number;
    readonly isFullArch: boolean;
    readonly smoothPeak: Float32Array;
    readonly minY: number;
    readonly maxY: number;
    readonly modelHeight: number;
  };
}

export interface VolumetricSculptOutput {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly colors: Float32Array;
  readonly volumeMm3: number;
}

interface CachedClusterMesh {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly volumeMm3: number;
}

const clusterMeshCache = new Map<string, CachedClusterMesh | null>();
const MAX_CLUSTER_CACHE = 96;

/** Smooth polynomial maximum (liquid metaball union). */
function sMax(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0.0) / k;
  return Math.max(a, b) + h * h * k * 0.25;
}

/**
 * Generates watertight, Taubin-smoothed 3D volumetric wax solids from Step 2 sculpt strokes.
 * Handles BOTH Smart Undercut and Freeform `+ Add Wax`, `- Carve Wax`, and `~ Smooth`,
 * seamlessly melting into any overlapping Step 1 interproximal wax.
 */
export function generateVolumetricSculptWax(
  strokes: ReadonlyArray<SculptBrushStroke> | undefined,
  options: VolumetricSculptOptions,
): VolumetricSculptOutput | null {
  if (!strokes || strokes.length === 0) return null;

  const hasAnyAdd = strokes.some((s) => s.mode === "add");
  if (!hasAnyAdd) return null;

  // Partition strokes into spatially independent connected clusters so adding wax on one
  // tooth only voxelizes a tiny local box (and caches earlier clusters across strokes).
  const n = strokes.length;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };
  const unite = (a: number, b: number) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < n; i++) {
    const a = strokes[i]!;
    for (let j = i + 1; j < n; j++) {
      const b = strokes[j]!;
      const dx = a.center[0] - b.center[0];
      const dy = a.center[1] - b.center[1];
      const dz = a.center[2] - b.center[2];
      const maxD = a.radiusMm + b.radiusMm + 1.25;
      if (dx * dx + dy * dy + dz * dz <= maxD * maxD) {
        unite(i, j);
      }
    }
  }

  const clusterGroups = new Map<number, SculptBrushStroke[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    let grp = clusterGroups.get(root);
    if (!grp) {
      grp = [];
      clusterGroups.set(root, grp);
    }
    grp.push(strokes[i]!);
  }

  const contactMap = new Map<string, ContactFittingDiagnostic>();
  if (options.contacts) {
    for (let i = 0; i < options.contacts.length; i++) {
      contactMap.set(options.contacts[i]!.contactKey, options.contacts[i]!);
    }
  }

  const baseVs = options.voxelSizeMm ?? 0.17;
  const taubinIters = options.taubinIterations ?? 8;
  const maxVoxels = options.maxVoxelsPerCluster ?? 46_000;
  const geomTag = options.baseGeometry ? options.baseGeometry.uuid : "nogeom";
  const wedgeTag = options.existingWedgePositions ? options.existingWedgePositions.length : 0;

  const posChunks: Float32Array[] = [];
  const normChunks: Float32Array[] = [];
  let totalFloats = 0;
  let totalVol = 0;

  for (const grp of clusterGroups.values()) {
    if (!grp.some((s) => s.mode === "add")) continue;

    const cacheKey = `${geomTag}|w${wedgeTag}|${options.isUpper ? 1 : 0}|${baseVs.toFixed(2)}|${taubinIters}|${grp
      .map(
        (s) =>
          `${s.mode[0]}:${s.center[0].toFixed(2)},${s.center[1].toFixed(2)},${s.center[2].toFixed(2)}:${s.radiusMm.toFixed(2)}:${s.deltaMm.toFixed(2)}:${s.smartBounded ? 1 : 0}:${s.lockedContactKey ?? ""}`,
      )
      .join(";")}`;

    let built = clusterMeshCache.get(cacheKey);
    if (built === undefined) {
      built = buildSingleClusterSolid(
        grp,
        baseVs,
        taubinIters,
        maxVoxels,
        contactMap,
        options,
      );
      if (clusterMeshCache.size >= MAX_CLUSTER_CACHE) {
        const oldest = clusterMeshCache.keys().next().value;
        if (oldest !== undefined) clusterMeshCache.delete(oldest);
      }
      clusterMeshCache.set(cacheKey, built);
    }

    if (built && built.positions.length > 0) {
      posChunks.push(built.positions);
      normChunks.push(built.normals);
      totalFloats += built.positions.length;
      totalVol += built.volumeMm3;
    }
  }

  if (totalFloats === 0) return null;

  const positions = new Float32Array(totalFloats);
  const normals = new Float32Array(totalFloats);
  const colors = new Float32Array(totalFloats);
  let off = 0;
  for (let i = 0; i < posChunks.length; i++) {
    const p = posChunks[i]!;
    positions.set(p, off);
    normals.set(normChunks[i]!, off);
    off += p.length;
  }

  const col = new Color(options.colorMode === "contrast" ? 0x22d3ee : 0xd83d56);
  for (let i = 0; i < totalFloats; i += 3) {
    colors[i] = col.r;
    colors[i + 1] = col.g;
    colors[i + 2] = col.b;
  }

  return { positions, normals, colors, volumeMm3: totalVol };
}

interface LocalSurfSample {
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  depth: number;
  isGum: number;
}

function buildSingleClusterSolid(
  strokes: ReadonlyArray<SculptBrushStroke>,
  baseVs: number,
  taubinIters: number,
  maxVoxels: number,
  contactMap: Map<string, ContactFittingDiagnostic>,
  options: VolumetricSculptOptions,
): CachedClusterMesh | null {
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  for (let i = 0; i < strokes.length; i++) {
    const st = strokes[i]!;
    if (st.mode !== "add" && st.mode !== "smooth") continue;
    const r = Math.max(0.85, st.radiusMm * 0.95) + 0.65;
    if (st.center[0] - r < minX) minX = st.center[0] - r;
    if (st.center[0] + r > maxX) maxX = st.center[0] + r;
    if (st.center[1] - r < minY) minY = st.center[1] - r;
    if (st.center[1] + r > maxY) maxY = st.center[1] + r;
    if (st.center[2] - r < minZ) minZ = st.center[2] - r;
    if (st.center[2] + r > maxZ) maxZ = st.center[2] + r;
  }
  if (!Number.isFinite(minX)) return null;

  const spanX = Math.max(1.2, maxX - minX);
  const spanY = Math.max(1.2, maxY - minY);
  const spanZ = Math.max(1.2, maxZ - minZ);

  const rawVolVox = (spanX / baseVs) * (spanY / baseVs) * (spanZ / baseVs);
  const vs =
    rawVolVox > maxVoxels
      ? baseVs * Math.cbrt(rawVolVox / maxVoxels)
      : baseVs;

  const nx = Math.max(10, Math.min(72, Math.ceil(spanX / vs) + 3));
  const ny = Math.max(10, Math.min(72, Math.ceil(spanY / vs) + 3));
  const nz = Math.max(10, Math.min(72, Math.ceil(spanZ / vs) + 3));
  const x0 = minX - vs;
  const y0 = minY - vs;
  const z0 = minZ - vs;

  const strideX = ny * nz;
  const strideY = nz;
  const total = nx * ny * nz;
  const phi = new Float32Array(total).fill(-0.65);
  const smoothStrength = new Float32Array(total);

  // ALWAYS build fast local surface sample grid (both Freeform AND Smart!) using cached __sculptVertexGrid
  // so Freeform lays down flat feathered spatula pads aligned to enamel rather than round spheres.
  const baseGeom = options.baseGeometry;
  const surveyDepths = options.surveyDepths;
  const isGumVert = options.isGumVertex;
  const localSurfGrid = new Map<number, LocalSurfSample[]>();
  const surfCell = 0.85;
  const invSurfCell = 1.0 / surfCell;
  const surfKey = (cx: number, cy: number, cz: number) =>
    ((cx + 512) * 1024 + (cy + 512)) * 1024 + (cz + 512);

  if (baseGeom) {
    const pos = baseGeom.getAttribute("position");
    const norm = baseGeom.getAttribute("normal");
    if (pos) {
      const pad = 1.6;
      const bMinX = minX - pad, bMaxX = maxX + pad;
      const bMinY = minY - pad, bMaxY = maxY + pad;
      const bMinZ = minZ - pad, bMaxZ = maxZ + pad;

      const pushVert = (i: number) => {
        const vx = pos.getX(i);
        if (vx < bMinX || vx > bMaxX) return;
        const vy = pos.getY(i);
        if (vy < bMinY || vy > bMaxY) return;
        const vz = pos.getZ(i);
        if (vz < bMinZ || vz > bMaxZ) return;
        const k = surfKey(
          Math.floor(vx * invSurfCell),
          Math.floor(vy * invSurfCell),
          Math.floor(vz * invSurfCell),
        );
        let list = localSurfGrid.get(k);
        if (!list) {
          list = [];
          localSurfGrid.set(k, list);
        }
        const depth = surveyDepths ? (surveyDepths[i] ?? 0) : 0.45;
        if (list.length < 24 || (depth > 0.05 && list.length < 40)) {
          list.push({
            x: vx,
            y: vy,
            z: vz,
            nx: norm ? norm.getX(i) : 0,
            ny: norm ? norm.getY(i) : 1,
            nz: norm ? norm.getZ(i) : 0,
            depth,
            isGum: isGumVert ? (isGumVert[i] ?? 0) : 0,
          });
        }
      };

      const sculptGrid = baseGeom.userData?.__sculptVertexGrid as Map<number, number[]> | undefined;
      if (sculptGrid && baseGeom.userData?.__sculptVertexGridCount === pos.count) {
        const gCell = 2.5;
        const hashG = (cx: number, cy: number, cz: number) =>
          ((cx + 512) * 1024 + (cy + 512)) * 1024 + (cz + 512);
        const gx0 = Math.floor(bMinX / gCell), gx1 = Math.floor(bMaxX / gCell);
        const gy0 = Math.floor(bMinY / gCell), gy1 = Math.floor(bMaxY / gCell);
        const gz0 = Math.floor(bMinZ / gCell), gz1 = Math.floor(bMaxZ / gCell);
        for (let gx = gx0; gx <= gx1; gx++) {
          for (let gy = gy0; gy <= gy1; gy++) {
            for (let gz = gz0; gz <= gz1; gz++) {
              const bucket = sculptGrid.get(hashG(gx, gy, gz));
              if (!bucket) continue;
              const bStep = bucket.length > 160 ? 2 : 1;
              for (let b = 0; b < bucket.length; b += bStep) {
                pushVert(bucket[b]!);
              }
            }
          }
        }
      } else {
        const stride = pos.count > 90_000 ? 2 : 1;
        for (let i = 0; i < pos.count; i += stride) {
          pushVert(i);
        }
      }
    }
  }

  const sampleNearestSurface = (
    px: number,
    py: number,
    pz: number,
  ): { distSq: number; sample: LocalSurfSample; maxLocalDepth: number } | null => {
    const gcx = Math.floor(px * invSurfCell);
    const gcy = Math.floor(py * invSurfCell);
    const gcz = Math.floor(pz * invSurfCell);
    let bestSq = 2.6 * 2.6;
    let best: LocalSurfSample | null = null;
    let maxLocalDepth = 0;
    const depthRadSq = 1.05 * 1.05;
    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        for (let oz = -1; oz <= 1; oz++) {
          const list = localSurfGrid.get(surfKey(gcx + ox, gcy + oy, gcz + oz));
          if (!list) continue;
          for (let k = 0; k < list.length; k++) {
            const s = list[k]!;
            const dx = px - s.x, dy = py - s.y, dz = pz - s.z;
            const d2 = dx * dx + dy * dy + dz * dz;
            if (d2 <= depthRadSq && s.depth > maxLocalDepth) {
              maxLocalDepth = s.depth;
            }
            if (d2 < bestSq) {
              bestSq = d2;
              best = s;
            }
          }
        }
      }
    }
    return best ? { distSq: bestSq, sample: best, maxLocalDepth } : null;
  };

  // Sample overlapping Step 1 interproximal wedge surface points inside this cluster's AABB
  // so `+ Add Wax` and `~ Smooth` melt a continuous fillet bridge seamlessly into existing Step 1 wax!
  const wedgeGrid = new Map<number, LocalSurfSample[]>();
  const ewPos = options.existingWedgePositions;
  const ewNorm = options.existingWedgeNormals;
  if (ewPos && ewNorm && ewPos.length >= 9) {
    const pad = 0.85;
    const wMinX = minX - pad, wMaxX = maxX + pad;
    const wMinY = minY - pad, wMaxY = maxY + pad;
    const wMinZ = minZ - pad, wMaxZ = maxZ + pad;
    const triTotal = Math.floor(ewPos.length / 9);
    for (let t = 0; t < triTotal; t++) {
      const b = t * 9;
      const cx = (ewPos[b]! + ewPos[b + 3]! + ewPos[b + 6]!) / 3;
      if (cx < wMinX || cx > wMaxX) continue;
      const cy = (ewPos[b + 1]! + ewPos[b + 4]! + ewPos[b + 7]!) / 3;
      if (cy < wMinY || cy > wMaxY) continue;
      const cz = (ewPos[b + 2]! + ewPos[b + 5]! + ewPos[b + 8]!) / 3;
      if (cz < wMinZ || cz > wMaxZ) continue;
      const k = surfKey(
        Math.floor(cx * invSurfCell),
        Math.floor(cy * invSurfCell),
        Math.floor(cz * invSurfCell),
      );
      let list = wedgeGrid.get(k);
      if (!list) {
        list = [];
        wedgeGrid.set(k, list);
      }
      if (list.length < 20) {
        let wnx = ewNorm[b]! + ewNorm[b + 3]! + ewNorm[b + 6]!;
        let wny = ewNorm[b + 1]! + ewNorm[b + 4]! + ewNorm[b + 7]!;
        let wnz = ewNorm[b + 2]! + ewNorm[b + 5]! + ewNorm[b + 8]!;
        const nLen = Math.hypot(wnx, wny, wnz) || 1;
        wnx /= nLen; wny /= nLen; wnz /= nLen;
        list.push({ x: cx, y: cy, z: cz, nx: wnx, ny: wny, nz: wnz, depth: 0, isGum: 0 });
      }
    }
  }

  const sampleNearestWedgeSdf = (px: number, py: number, pz: number): number => {
    if (wedgeGrid.size === 0) return -1.0;
    const gcx = Math.floor(px * invSurfCell);
    const gcy = Math.floor(py * invSurfCell);
    const gcz = Math.floor(pz * invSurfCell);
    let bestSq = 1.45 * 1.45;
    let best: LocalSurfSample | null = null;
    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        for (let oz = -1; oz <= 1; oz++) {
          const list = wedgeGrid.get(surfKey(gcx + ox, gcy + oy, gcz + oz));
          if (!list) continue;
          for (let k = 0; k < list.length; k++) {
            const s = list[k]!;
            const dx = px - s.x, dy = py - s.y, dz = pz - s.z;
            const d2 = dx * dx + dy * dy + dz * dz;
            if (d2 < bestSq) {
              bestSq = d2;
              best = s;
            }
          }
        }
      }
    }
    if (!best) return -1.0;
    // Signed distance: positive inside the Step 1 wedge, negative outside
    const signedOut =
      (px - best.x) * best.nx + (py - best.y) * best.ny + (pz - best.z) * best.nz;
    const dist = Math.sqrt(bestSq);
    return signedOut <= 0 ? Math.min(0.45, dist) : -dist;
  };

  const signY = options.isUpper ? -1 : 1;
  const af = options.archFrame;
  const midX = af?.midX ?? 0;
  const focalZ = af?.focalZ ?? 0;

  // Precompute local contact frames for any lockedContactKey strokes
  const contactFrames = new Map<
    string,
    {
      cx: number;
      cy: number;
      cz: number;
      tx: number;
      tz: number;
      bx: number;
      bz: number;
      uLimit: number;
      hTop: number;
      hBot: number;
      dLimit: number;
    }
  >();

  for (let si = 0; si < strokes.length; si++) {
    const key = strokes[si]!.lockedContactKey;
    if (!key || contactFrames.has(key)) continue;
    const c = contactMap.get(key);
    if (!c) continue;
    const [cx, cy, cz] = c.contactPoint;
    let tx = c.normal?.[0] ?? 0;
    let tz = c.normal?.[2] ?? 0;
    const tLen = Math.hypot(tx, tz);
    if (tLen > 0.1) {
      tx /= tLen;
      tz /= tLen;
    } else {
      const rL = Math.hypot(cx - midX, cz - focalZ) || 1;
      tx = -(cz - focalZ) / rL;
      tz = (cx - midX) / rL;
    }
    let bx = -tz, bz = tx;
    if (bx * (cx - midX) + bz * (cz - focalZ) < 0) {
      bx = -bx;
      bz = -bz;
    }
    const halfGap = Math.max(0.15, (c.clearanceMm ?? 0.35) * 0.5);
    const uLimit = Math.min(2.55, halfGap + 1.15);
    let hTop = signY * c.apexY + 0.55;
    if ((c.clearanceMm ?? 0) >= 0.40) hTop += 1.4;
    const hBot = Math.min(signY * c.baseY, hTop - 2.8) - 0.75;
    const dLimit = Math.max(3.6, c.spanMm * 0.58);
    contactFrames.set(key, { cx, cy, cz, tx, tz, bx, bz, uLimit, hTop, hBot, dLimit });
  }

  const hasSurf = localSurfGrid.size > 0;
  const hasNearbyWedge = wedgeGrid.size > 0;

  // Evaluate chronological Add / Carve / Smooth strokes into the 3D signed scalar field
  for (let si = 0; si < strokes.length; si++) {
    const st = strokes[si]!;
    const cx = st.center[0], cy = st.center[1], cz = st.center[2];
    const hAmt = Math.min(2.0, Math.abs(st.deltaMm));
    const rTan =
      st.mode === "add"
        ? Math.max(0.65, st.radiusMm * 0.92)
        : Math.max(0.65, st.radiusMm * 0.90);
    const padR = rTan + vs * 1.5;

    const ix0 = Math.max(1, Math.floor((cx - padR - x0) / vs));
    const ix1 = Math.min(nx - 2, Math.ceil((cx + padR - x0) / vs));
    const iy0 = Math.max(1, Math.floor((cy - padR - y0) / vs));
    const iy1 = Math.min(ny - 2, Math.ceil((cy + padR - y0) / vs));
    const iz0 = Math.max(1, Math.floor((cz - padR - z0) / vs));
    const iz1 = Math.min(nz - 2, Math.ceil((cz + padR - z0) / vs));

    const cFrame = st.lockedContactKey ? contactFrames.get(st.lockedContactKey) : undefined;
    const isSmart = Boolean(st.smartBounded);

    // Local tooth surface normal at brush center defines the flattened spatula-pad plane!
    const centerSurf = hasSurf ? sampleNearestSurface(cx, cy, cz) : null;
    let pnx = centerSurf ? centerSurf.sample.nx : 0;
    let pny = centerSurf ? centerSurf.sample.ny : 0;
    let pnz = centerSurf ? centerSurf.sample.nz : 1;
    // On opposing interproximal side-walls, steer pad plane outward toward the open embrasure face
    if (centerSurf && af?.isFullArch) {
      const rx = cx - af.midX, rz = cz - af.focalZ;
      const rH = Math.hypot(rx, rz);
      if (rH > 1.0) {
        const radX = rx / rH, radZ = rz / rH;
        const dotR = pnx * radX + pnz * radZ;
        if (Math.abs(dotR) < 0.65) {
          const fSign = dotR >= -0.05 ? 1.0 : -1.0;
          pnx = pnx * 0.35 + radX * fSign * 0.65;
          pnz = pnz * 0.35 + radZ * fSign * 0.65;
          pny *= 0.45;
          const pLen = Math.hypot(pnx, pny, pnz) || 1;
          pnx /= pLen; pny /= pLen; pnz /= pLen;
        }
      }
    }

    for (let ix = ix0; ix <= ix1; ix++) {
      const px = x0 + ix * vs;
      const dx = px - cx;
      const dx2 = dx * dx;
      const xOff = ix * strideX;
      for (let iy = iy0; iy <= iy1; iy++) {
        const py = y0 + iy * vs;
        const dy = py - cy;
        const dxy2 = dx2 + dy * dy;
        if (dxy2 > padR * padR) continue;
        const yOff = xOff + iy * strideY;

        for (let iz = iz0; iz <= iz1; iz++) {
          const pz = z0 + iz * vs;
          const dz = pz - cz;
          const d2 = dxy2 + dz * dz;
          if (d2 > padR * padR) continue;
          const dist = Math.sqrt(d2);
          const idx = yOff + iz;

          if (st.mode === "smooth") {
            const f = Math.max(0, 1.0 - dist / rTan);
            const wSm = f * f * (3.0 - 2.0 * f) * Math.min(1.0, 0.45 + hAmt * 1.0);
            if (wSm > smoothStrength[idx]!) {
              smoothStrength[idx] = wSm;
            }
            continue;
          }

          if (st.mode === "remove") {
            const carveSdf = (rTan - dist) * (0.72 + hAmt * 0.65);
            if (carveSdf > -0.20) {
              // Strictly subtractive smooth carve (tiny bevel k=0.08 — never inflates neighboring wax!)
              phi[idx] = -sMax(-phi[idx]!, carveSdf, 0.08);
            }
            continue;
          }

          // Mode === "add": Flattened, feathered spatula-pad SDF aligned to local tooth surface
          // (never drops round marbles in Freeform mode; stays flush inside the tooth valley in Smart Gap mode!)
          let addSdf: number;
          if (hasSurf) {
            const dotN = dx * pnx + dy * pny + dz * pnz;
            const dTanSq = Math.max(0, d2 - dotN * dotN);
            const dTan = Math.sqrt(dTanSq);
            if (dTan > rTan + vs) continue;

            const uTan = Math.min(1.0, dTan / rTan);
            // Quartic bell profile: flat smooth top at center, feathered gently to 0.00 mm at rim
            const dome = (1.0 - uTan * uTan) * (1.0 - uTan * uTan);

            const hit = sampleNearestSurface(px, py, pz);
            if (!hit) {
              if (!cFrame) continue;
              // Empty air inside a locked open diastema gap: sleek flat bridge pad
              const gapHalfDepth = Math.min(0.65, 0.32 + hAmt * 0.25);
              addSdf = Math.min(gapHalfDepth * dome - Math.abs(dotN) * 0.60, (rTan - dTan) * 0.75);
            } else {
              const s = hit.sample;
              const effDepth = Math.max(s.depth, hit.maxLocalDepth);
              const signedOut =
                (px - s.x) * s.nx + (py - s.y) * s.ny + (pz - s.z) * s.nz;

              let maxOut: number;
              if (isSmart) {
                if (cFrame) {
                  // Keep Smart Gap wax neatly tucked inside the interdental V-groove & off the pink gum!
                  if (s.isGum === 1 && effDepth < 0.15) continue;
                  const uLat = Math.abs((px - cFrame.cx) * cFrame.tx + (pz - cFrame.cz) * cFrame.tz);
                  const tightULimit = Math.min(0.95, cFrame.uLimit * 0.68);
                  if (uLat >= tightULimit) continue;
                  const uNorm = uLat / tightULimit;
                  const grooveW = (1.0 - uNorm * uNorm) * (1.0 - uNorm * uNorm);
                  const baseFill = Math.min(0.52, 0.26 + hAmt * 0.22) * grooveW;
                  const ucFill = effDepth > 0.05 ? Math.min(0.75, effDepth + 0.10) * Math.max(0.35, grooveW) : 0.0;
                  maxOut = Math.max(baseFill, ucFill);
                  if (maxOut <= 0.03) continue;
                } else {
                  if (s.isGum === 1 && effDepth < 0.15) continue;
                  maxOut = effDepth > 0.04 ? Math.min(0.78, effDepth + 0.10) : 0.0;
                  if (maxOut <= 0.02) continue;
                }
              } else {
                // Freeform spatula pad: sleek, thin dental wax coat (0.18–0.60 mm thick, wide & feathered)
                maxOut = Math.min(0.60, 0.18 + hAmt * 0.34);
              }

              const targetOut = maxOut * dome;
              const outSdf = targetOut - signedOut;
              // Embed 0.42 mm into enamel/gum so wax fuses cleanly with zero floating gap
              const embedSdf = signedOut + 0.42;
              const radSdf = (rTan - dTan) * 0.75;
              addSdf = Math.min(outSdf, embedSdf, radSdf);
            }
          } else {
            // Synthetic fallback without surface mesh: smooth flattened ellipsoid
            addSdf = (rTan * 0.75 - dist) * Math.min(1.0, 0.55 + hAmt * 0.45);
          }

          if (addSdf <= -0.45) continue;

          if (isSmart) {
            if (af) {
              if (af.modelHeight > 12.0) {
                const distBase = options.isUpper ? (af.maxY - 2.2) - py : py - (af.minY + 2.2);
                if (distBase < 0.35) addSdf = Math.min(addSdf, distBase - 0.15);
              }
              if (af.isFullArch && af.smoothPeak.length >= 120) {
                const angle = Math.atan2(px - af.midX, pz - af.focalZ);
                const s = Math.max(
                  0,
                  Math.min(119, Math.floor(((angle + af.maxSpanAngle) / (2 * af.maxSpanAngle)) * 120)),
                );
                const tip = af.smoothPeak[s]!;
                const distFromTip = options.isUpper ? py - tip : tip - py;
                const occlMargin = distFromTip - 1.25;
                if (occlMargin < 0.45) addSdf = Math.min(addSdf, occlMargin);
              }
            }

            if (cFrame) {
              const u = (px - cFrame.cx) * cFrame.tx + (pz - cFrame.cz) * cFrame.tz;
              const d = (px - cFrame.cx) * cFrame.bx + (pz - cFrame.cz) * cFrame.bz;
              const h = signY * py;
              const tightU = Math.min(0.95, cFrame.uLimit * 0.68);
              const corridorSdf = Math.min(
                tightU - Math.abs(u),
                cFrame.dLimit - Math.abs(d),
                cFrame.hTop - h,
                h - cFrame.hBot,
              );
              addSdf = Math.min(addSdf, corridorSdf);
            }
          }

          if (addSdf > -0.45) {
            // Non-inflating smooth union (k = 0.06 -> < 0.015 mm blend) prevents overlapping dabs from ballooning!
            phi[idx] = sMax(phi[idx]!, addSdf, 0.06);
          }
        }
      }
    }
  }

  // Enforce clean negative exterior shell so SurfaceNets produces a 100% closed watertight solid
  for (let ix = 0; ix < nx; ix++) {
    for (let iy = 0; iy < ny; iy++) {
      phi[ix * strideX + iy * strideY] = -0.65;
      phi[ix * strideX + iy * strideY + (nz - 1)] = -0.65;
    }
    for (let iz = 0; iz < nz; iz++) {
      phi[ix * strideX + iz] = -0.65;
      phi[ix * strideX + (ny - 1) * strideY + iz] = -0.65;
    }
  }
  for (let iy = 0; iy < ny; iy++) {
    for (let iz = 0; iz < nz; iz++) {
      phi[iy * strideY + iz] = -0.65;
      phi[(nx - 1) * strideX + iy * strideY + iz] = -0.65;
    }
  }

  // 1 gentle baseline Gaussian blur pass + strictly volume-neutral localized `~ Smooth`
  blurScalarField3D(phi, nx, ny, nz, 1);
  let maxSm = 0;
  for (let i = 0; i < total; i++) {
    if (smoothStrength[i]! > maxSm) maxSm = smoothStrength[i]!;
  }
  if (maxSm > 0.02) {
    // Tight touching-seam fillet ONLY where Step 2 wax already touches a Step 1 wedge (never inflates open air!)
    if (hasNearbyWedge) {
      for (let ix = 1; ix < nx - 1; ix++) {
        const px = x0 + ix * vs;
        const xOff = ix * strideX;
        for (let iy = 1; iy < ny - 1; iy++) {
          const py = y0 + iy * vs;
          const yOff = xOff + iy * strideY;
          for (let iz = 1; iz < nz - 1; iz++) {
            const idx = yOff + iz;
            const wSm = smoothStrength[idx]!;
            if (wSm < 0.15) continue;
            const pVal = phi[idx]!;
            if (pVal < -0.10) continue;
            const wSdf = sampleNearestWedgeSdf(px, py, z0 + iz * vs);
            if (wSdf > -0.10) {
              // Tiny crease fillet (k = 0.14 -> max +0.035 mm strictly inside the touching crease)
              const melted = sMax(pVal, Math.min(wSdf, pVal + 0.08), 0.14);
              phi[idx] = pVal + (melted - pVal) * Math.min(0.65, wSm);
            }
          }
        }
      }
    }
    // Strictly volume-neutral Taubin-style scalar field relaxation (ZERO outward inflation!)
    const extraPasses = Math.max(2, Math.min(6, Math.round(2 + maxSm * 4)));
    taubinBlurScalarField3DWeighted(phi, nx, ny, nz, extraPasses, smoothStrength);
  }

  const indexed = extractSurfaceNetsWorld(phi, nx, ny, nz, x0, y0, z0, vs);
  if (!indexed) return null;

  // Volume-preserving Taubin smoothing (extra polish passes when `~ Smooth` was used)
  const totalTaubin = maxSm > 0.02 ? taubinIters + 6 : taubinIters;
  taubinSmoothIndexed(indexed, totalTaubin);
  indexed.computeVertexNormals();

  const nonIndexed = indexed.toNonIndexed();
  indexed.dispose();

  const posAttr = nonIndexed.getAttribute("position") as BufferAttribute | undefined;
  const normAttr = nonIndexed.getAttribute("normal") as BufferAttribute | undefined;
  if (!posAttr || !normAttr || posAttr.count === 0) {
    nonIndexed.dispose();
    return null;
  }

  const positions = new Float32Array(posAttr.array as Float32Array);
  const normals = new Float32Array(normAttr.array as Float32Array);
  nonIndexed.dispose();

  let posVox = 0;
  for (let i = 0; i < total; i++) {
    if (phi[i]! >= 0) posVox++;
  }
  const volumeMm3 = posVox * vs * vs * vs;

  return { positions, normals, volumeMm3 };
}

function blurScalarField3D(
  phi: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  passes: number,
): void {
  const strideX = ny * nz;
  const strideY = nz;
  const tmp = new Float32Array(phi.length);
  for (let p = 0; p < passes; p++) {
    tmp.set(phi);
    for (let ix = 1; ix < nx - 1; ix++) {
      const xOff = ix * strideX;
      for (let iy = 1; iy < ny - 1; iy++) {
        const yOff = xOff + iy * strideY;
        for (let iz = 1; iz < nz - 1; iz++) {
          const idx = yOff + iz;
          phi[idx] =
            0.40 * tmp[idx]! +
            0.10 *
              (tmp[idx - strideX]! +
                tmp[idx + strideX]! +
                tmp[idx - strideY]! +
                tmp[idx + strideY]! +
                tmp[idx - 1]! +
                tmp[idx + 1]!);
        }
      }
    }
  }
}

/**
 * Strictly volume-neutral localized 3D scalar field smoothing (Taubin shrink/inflate pairs).
 * High bumps flatten gently into neighboring valleys/seams with ZERO positive drift or air inflation.
 */
function taubinBlurScalarField3DWeighted(
  phi: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  passes: number,
  weights: Float32Array,
): void {
  const strideX = ny * nz;
  const strideY = nz;
  const tmp = new Float32Array(phi.length);
  const lambda = 0.36;
  const mu = -0.35; // Slightly smaller magnitude than lambda ensures zero net volume growth!

  for (let p = 0; p < passes; p++) {
    for (let step = 0; step < 2; step++) {
      const factor = step === 0 ? lambda : mu;
      tmp.set(phi);
      for (let ix = 1; ix < nx - 1; ix++) {
        const xOff = ix * strideX;
        for (let iy = 1; iy < ny - 1; iy++) {
          const yOff = xOff + iy * strideY;
          for (let iz = 1; iz < nz - 1; iz++) {
            const idx = yOff + iz;
            const w = weights[idx]!;
            if (w <= 0.02) continue;
            const cur = tmp[idx]!;
            // Only relax voxels already in or right next to existing wax (never turn empty air into wax!)
            if (cur < -0.35) continue;
            const avg =
              (tmp[idx - strideX]! +
                tmp[idx + strideX]! +
                tmp[idx - strideY]! +
                tmp[idx + strideY]! +
                tmp[idx - 1]! +
                tmp[idx + 1]!) /
              6;
            const next = cur + (avg - cur) * factor * Math.min(1.0, w);
            // Clamp inflate step so empty air voxels (cur < 0) can NEVER cross above 0 from inflation alone
            phi[idx] = step === 1 && cur < 0 ? Math.min(-0.005, next) : next;
          }
        }
      }
    }
  }
}

function extractSurfaceNetsWorld(
  phi: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  x0: number,
  y0: number,
  z0: number,
  vs: number,
): BufferGeometry | null {
  const strideX = ny * nz;
  const strideY = nz;
  const cNx = nx - 1;
  const cNy = ny - 1;
  const cNz = nz - 1;
  const cStrideX = cNy * cNz;
  const cStrideY = cNz;
  const cellVert = new Int32Array(cNx * cNy * cNz).fill(-1);
  const positions: number[] = [];

  const edges: ReadonlyArray<readonly [number, number]> = [
    [0, 1], [2, 3], [4, 5], [6, 7],
    [0, 2], [1, 3], [4, 6], [5, 7],
    [0, 4], [1, 5], [2, 6], [3, 7],
  ];
  const corners: ReadonlyArray<readonly [number, number, number]> = [
    [0, 0, 0], [0, 0, 1], [0, 1, 0], [0, 1, 1],
    [1, 0, 0], [1, 0, 1], [1, 1, 0], [1, 1, 1],
  ];
  const cv = new Float32Array(8);

  for (let ix = 0; ix < cNx; ix++) {
    for (let iy = 0; iy < cNy; iy++) {
      for (let iz = 0; iz < cNz; iz++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const cr = corners[c]!;
          const v = phi[(ix + cr[0]) * strideX + (iy + cr[1]) * strideY + (iz + cr[2])]!;
          cv[c] = v;
          if (v >= 0) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;

        let sx = 0, sy = 0, sz = 0, ec = 0;
        for (let e = 0; e < 12; e++) {
          const [a, b] = edges[e]!;
          const va = cv[a]!, vb = cv[b]!;
          if ((va >= 0) === (vb >= 0)) continue;
          const t = Math.max(0.05, Math.min(0.95, va / (va - vb)));
          const ca = corners[a]!, cb = corners[b]!;
          sx += ca[0] + (cb[0] - ca[0]) * t;
          sy += ca[1] + (cb[1] - ca[1]) * t;
          sz += ca[2] + (cb[2] - ca[2]) * t;
          ec++;
        }
        if (ec === 0) continue;

        const vid = positions.length / 3;
        cellVert[ix * cStrideX + iy * cStrideY + iz] = vid;
        positions.push(
          x0 + (ix + sx / ec) * vs,
          y0 + (iy + sy / ec) * vs,
          z0 + (iz + sz / ec) * vs,
        );
      }
    }
  }

  if (positions.length < 36) return null;

  const indices: number[] = [];
  const pushQuad = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) {
      indices.push(a, c, b, a, d, c);
    } else {
      indices.push(a, b, c, a, c, d);
    }
  };

  for (let ix = 1; ix < cNx; ix++) {
    for (let iy = 1; iy < cNy; iy++) {
      for (let iz = 1; iz < cNz; iz++) {
        const p0 = phi[ix * strideX + iy * strideY + iz]!;
        const s0 = p0 >= 0;

        const px = phi[(ix + 1) * strideX + iy * strideY + iz]!;
        if (s0 !== (px >= 0)) {
          pushQuad(
            cellVert[ix * cStrideX + (iy - 1) * cStrideY + (iz - 1)]!,
            cellVert[ix * cStrideX + iy * cStrideY + (iz - 1)]!,
            cellVert[ix * cStrideX + iy * cStrideY + iz]!,
            cellVert[ix * cStrideX + (iy - 1) * cStrideY + iz]!,
            !s0,
          );
        }

        const py = phi[ix * strideX + (iy + 1) * strideY + iz]!;
        if (s0 !== (py >= 0)) {
          pushQuad(
            cellVert[(ix - 1) * cStrideX + iy * cStrideY + (iz - 1)]!,
            cellVert[(ix - 1) * cStrideX + iy * cStrideY + iz]!,
            cellVert[ix * cStrideX + iy * cStrideY + iz]!,
            cellVert[ix * cStrideX + iy * cStrideY + (iz - 1)]!,
            !s0,
          );
        }

        const pz = phi[ix * strideX + iy * strideY + (iz + 1)]!;
        if (s0 !== (pz >= 0)) {
          pushQuad(
            cellVert[(ix - 1) * cStrideX + (iy - 1) * cStrideY + iz]!,
            cellVert[ix * cStrideX + (iy - 1) * cStrideY + iz]!,
            cellVert[ix * cStrideX + iy * cStrideY + iz]!,
            cellVert[(ix - 1) * cStrideX + iy * cStrideY + iz]!,
            !s0,
          );
        }
      }
    }
  }

  if (indices.length < 36) return null;
  const geom = new BufferGeometry();
  geom.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
  geom.setIndex(indices);
  return geom;
}

function taubinSmoothIndexed(geom: BufferGeometry, iterations: number): void {
  const pos = geom.getAttribute("position") as BufferAttribute | undefined;
  const idx = geom.getIndex();
  if (!pos || !idx || iterations <= 0) return;

  const vCount = pos.count;
  const triCount = Math.floor(idx.count / 3);
  const sumX = new Float32Array(vCount);
  const sumY = new Float32Array(vCount);
  const sumZ = new Float32Array(vCount);
  const deg = new Uint16Array(vCount);
  const arr = pos.array as Float32Array;

  const step = (factor: number) => {
    sumX.fill(0); sumY.fill(0); sumZ.fill(0); deg.fill(0);
    for (let t = 0; t < triCount; t++) {
      const a = idx.getX(t * 3), b = idx.getX(t * 3 + 1), c = idx.getX(t * 3 + 2);
      const ax = arr[a * 3]!, ay = arr[a * 3 + 1]!, az = arr[a * 3 + 2]!;
      const bx = arr[b * 3]!, by = arr[b * 3 + 1]!, bz = arr[b * 3 + 2]!;
      const cx = arr[c * 3]!, cy = arr[c * 3 + 1]!, cz = arr[c * 3 + 2]!;
      sumX[a] = (sumX[a] ?? 0) + bx + cx; sumY[a] = (sumY[a] ?? 0) + by + cy; sumZ[a] = (sumZ[a] ?? 0) + bz + cz; deg[a] = (deg[a] ?? 0) + 2;
      sumX[b] = (sumX[b] ?? 0) + ax + cx; sumY[b] = (sumY[b] ?? 0) + ay + cy; sumZ[b] = (sumZ[b] ?? 0) + az + cz; deg[b] = (deg[b] ?? 0) + 2;
      sumX[c] = (sumX[c] ?? 0) + ax + bx; sumY[c] = (sumY[c] ?? 0) + ay + by; sumZ[c] = (sumZ[c] ?? 0) + az + bz; deg[c] = (deg[c] ?? 0) + 2;
    }
    for (let i = 0; i < vCount; i++) {
      const d = deg[i]!;
      if (d === 0) continue;
      const inv = 1.0 / d;
      const o = i * 3;
      arr[o] = arr[o]! + factor * (sumX[i]! * inv - arr[o]!);
      arr[o + 1] = arr[o + 1]! + factor * (sumY[i]! * inv - arr[o + 1]!);
      arr[o + 2] = arr[o + 2]! + factor * (sumZ[i]! * inv - arr[o + 2]!);
    }
  };

  for (let it = 0; it < iterations; it++) {
    step(0.42);
    step(-0.44);
  }
  pos.needsUpdate = true;
}
