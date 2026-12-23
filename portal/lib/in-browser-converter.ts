import * as THREE from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { mergeGeometries, mergeVertices } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import * as fflate from "fflate";
import { createClient } from "@/lib/supabase/client";

export interface ProgressCallback {
  (step: string, percent: number): void;
}

export interface DentalUploadFiles {
  upperZip?: File | null;
  lowerZip?: File | null;
  singleZip?: File | null;
}

export interface IngestResult {
  ok: boolean;
  caseId?: string;
  shareToken?: string;
  totalStages?: number;
  upperStages?: number;
  lowerStages?: number;
  totalAligners?: number;
  templateCount?: number;
  upperTemplates?: number;
  lowerTemplates?: number;
  isUnequal?: boolean;
  archType?: "both" | "upper" | "lower";
  hasUpper?: boolean;
  hasLower?: boolean;
  patientId?: string;
  patientAge?: number;
  patientSex?: string;
  clinicName?: string;
  clinicEmail?: string;
  error?: string;
}

/**
 * Plans and seals the open planar boundary of the dental model using
 * exact polygon triangulation (Earcut). Properly handles horseshoe/concave arches.
 */
interface Point3D {
  x: number;
  y: number;
  z: number;
}

interface EdgeEntry {
  count: number;
  v1: Point3D;
  v2: Point3D;
  k1: string;
  k2: string;
}

/**
 * Fast direct indexed OBJ parser.
 * Extracts unique vertices and face indices directly without expanding into triangle soup.
 * Cuts vertex count by ~80% compared to standard unindexed OBJ loaders, reducing GLB export size dramatically.
 */
export function parseIndexedObj(text: string): THREE.BufferGeometry {
  const lines = text.split("\n");
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  let hasVertexColor = false;
  let maxColorVal = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line.startsWith("v ")) {
      const parts = line.split(/\s+/);
      positions.push(parseFloat(parts[1]!), parseFloat(parts[2]!), parseFloat(parts[3]!));
      if (parts.length >= 7) {
        const r = parseFloat(parts[4]!);
        const g = parseFloat(parts[5]!);
        const b = parseFloat(parts[6]!);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          hasVertexColor = true;
          if (r > maxColorVal) maxColorVal = r;
          if (g > maxColorVal) maxColorVal = g;
          if (b > maxColorVal) maxColorVal = b;
          colors.push(r, g, b);
          continue;
        }
      }
      colors.push(0.82, 0.76, 0.68);
    } else if (line.startsWith("f ")) {
      const parts = line.split(/\s+/);
      if (parts.length < 4) continue;
      const i0 = parseInt(parts[1]!.split("/")[0]!, 10) - 1;
      const i1 = parseInt(parts[2]!.split("/")[0]!, 10) - 1;
      const i2 = parseInt(parts[3]!.split("/")[0]!, 10) - 1;
      indices.push(i0, i1, i2);
      for (let p = 4; p < parts.length; p++) {
        const ip = parseInt(parts[p]!.split("/")[0]!, 10) - 1;
        const prev = parseInt(parts[p - 1]!.split("/")[0]!, 10) - 1;
        indices.push(i0, prev, ip);
      }
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(new Float32Array(positions), 3));
  if (hasVertexColor && colors.length === positions.length) {
    if (maxColorVal > 1.05) {
      for (let i = 0; i < colors.length; i++) colors[i] = colors[i]! / 255;
    }
    geom.setAttribute("color", new THREE.BufferAttribute(new Float32Array(colors), 3));
  }
  geom.setIndex(
    new THREE.BufferAttribute(
      positions.length / 3 < 65535 ? new Uint16Array(indices) : new Uint32Array(indices),
      1,
    ),
  );
  geom.computeVertexNormals();
  return geom;
}

const stlLoaderInstance = new STLLoader();

export function isStlBuffer(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 84) return false;
  // Binary STL has 80-byte header, 4-byte uint32 triangle count, then triangles of 50 bytes each
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTriangles = view.getUint32(80, true);
  if (bytes.byteLength === 84 + numTriangles * 50) {
    return true;
  }
  // ASCII STL check
  if (
    bytes[0] === 0x73 && // s
    bytes[1] === 0x6f && // o
    bytes[2] === 0x6c && // l
    bytes[3] === 0x69 && // i
    bytes[4] === 0x64    // d
  ) {
    return true;
  }
  return false;
}

/**
 * Robust polymorphic mesh parser supporting both binary/ASCII STL and indexed OBJ.
 * Prevents 0-vertex silent mesh drops when CAD exports use STL format.
 */
export function parseMeshBuffer(
  bytes: Uint8Array,
  filenameOrHint?: string,
): THREE.BufferGeometry {
  const isStl =
    (filenameOrHint && filenameOrHint.toLowerCase().endsWith(".stl")) ||
    (!filenameOrHint?.toLowerCase().endsWith(".obj") && isStlBuffer(bytes));

  if (isStl) {
    try {
      const sliceBuf = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
      return stlLoaderInstance.parse(sliceBuf);
    } catch (e) {
      console.warn("STLLoader failed to parse mesh, attempting OBJ fallback:", e);
    }
  }

  const text = new TextDecoder().decode(bytes);
  return parseIndexedObj(text);
}

/**
 * Quantizes a 32-bit Float32 color attribute into standard normalized 8-bit Uint8 (RGBA).
 * Using itemSize 4 aligns with WebGL / GLTF 4-byte boundaries, eliminating interleaved stride padding.
 * Reduces color buffer weight by ~66% in exported GLB models without color fidelity loss.
 */
export function quantizeColorAttribute(geom: THREE.BufferGeometry): void {
  const colorAttr = geom.getAttribute("color");
  if (!colorAttr) return;
  const count = colorAttr.count;
  if (colorAttr.array instanceof Uint8Array && colorAttr.itemSize === 4) return;
  const u8 = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const idx = i * 4;
    u8[idx] = Math.round(Math.max(0, Math.min(1, colorAttr.getX(i))) * 255);
    u8[idx + 1] = Math.round(Math.max(0, Math.min(1, colorAttr.getY(i))) * 255);
    u8[idx + 2] = Math.round(Math.max(0, Math.min(1, colorAttr.getZ(i))) * 255);
    u8[idx + 3] = colorAttr.itemSize >= 4 ? Math.round(Math.max(0, Math.min(1, colorAttr.getW(i))) * 255) : 255;
  }
  geom.setAttribute("color", new THREE.BufferAttribute(u8, 4, true));
}

export function capPlanarOpenings(
  geometry: THREE.BufferGeometry,
  isUpper: boolean,
): THREE.BufferGeometry {
  const posAttr = geometry.getAttribute("position");
  if (!posAttr) return geometry;

  const index = geometry.getIndex();
  const numTriangles = index ? index.count / 3 : posAttr.count / 3;
  const edgeMap = new Map<string, EdgeEntry>();

  function getPtKey(x: number, y: number, z: number): string {
    return `${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`;
  }
  function getEdgeKey(k1: string, k2: string): string {
    return k1 < k2 ? `${k1}_${k2}` : `${k2}_${k1}`;
  }

  // Find extreme Y bounds to isolate the base planar cut plane
  let minY = Infinity,
    maxY = -Infinity;
  for (let i = 0; i < posAttr.count; i++) {
    const y = posAttr.getY(i);
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  const modelHeight = maxY - minY;
  const cutY = isUpper ? maxY : minY;
  const cutThreshold = Math.min(4.0, Math.max(2.2, modelHeight * 0.35));

  const pts = new Map<string, Point3D>();
  for (let i = 0; i < numTriangles; i++) {
    const i0 = index ? index.getX(i * 3) : i * 3;
    const i1 = index ? index.getX(i * 3 + 1) : i * 3 + 1;
    const i2 = index ? index.getX(i * 3 + 2) : i * 3 + 2;

    const y0 = posAttr.getY(i0);
    const y1 = posAttr.getY(i1);
    const y2 = posAttr.getY(i2);

    if (
      Math.abs(y0 - cutY) > cutThreshold &&
      Math.abs(y1 - cutY) > cutThreshold &&
      Math.abs(y2 - cutY) > cutThreshold
    ) {
      continue;
    }

    const v: Point3D[] = [
      { x: posAttr.getX(i0), y: y0, z: posAttr.getZ(i0) },
      { x: posAttr.getX(i1), y: y1, z: posAttr.getZ(i1) },
      { x: posAttr.getX(i2), y: y2, z: posAttr.getZ(i2) },
    ];

    for (let j = 0; j < 3; j++) {
      const v1 = v[j]!;
      const v2 = v[(j + 1) % 3]!;
      const k1 = getPtKey(v1.x, v1.y, v1.z);
      const k2 = getPtKey(v2.x, v2.y, v2.z);
      pts.set(k1, v1);
      pts.set(k2, v2);
      const ek = getEdgeKey(k1, k2);
      let entry = edgeMap.get(ek);
      if (!entry) {
        entry = { count: 0, v1, v2, k1, k2 };
        edgeMap.set(ek, entry);
      }
      entry.count++;
    }
  }

  // Find single-use boundary edges
  const adj = new Map<string, string[]>();
  for (const entry of edgeMap.values()) {
    if (entry.count === 1) {
      if (!adj.has(entry.k1)) adj.set(entry.k1, []);
      if (!adj.has(entry.k2)) adj.set(entry.k2, []);
      adj.get(entry.k1)!.push(entry.k2);
      adj.get(entry.k2)!.push(entry.k1);
    }
  }

  if (adj.size === 0) return geometry;

  // Extract closed boundary loops
  const visited = new Set<string>();
  const loops: string[][] = [];
  for (const start of adj.keys()) {
    if (visited.has(start)) continue;
    const loop = [start];
    visited.add(start);
    let curr = start;
    let prev: string | null = null;
    while (true) {
      const neighbors = adj.get(curr);
      if (!neighbors) break;
      const next = neighbors.find((n) => n !== prev && !visited.has(n));
      if (!next) break;
      visited.add(next);
      loop.push(next);
      prev = curr;
      curr = next;
    }
    if (loop.length >= 3) loops.push(loop);
  }

  const capTriangles: Point3D[] = [];
  for (const loop of loops) {
    const yVals = loop.map((k) => pts.get(k)!.y);
    const minLoopY = Math.min(...yVals);
    const maxLoopY = Math.max(...yVals);
    const yDiff = maxLoopY - minLoopY;

    const xVals = loop.map((k) => pts.get(k)!.x);
    const zVals = loop.map((k) => pts.get(k)!.z);
    const spanX = Math.max(...xVals) - Math.min(...xVals);
    const spanZ = Math.max(...zVals) - Math.min(...zVals);

    // Dental horseshoe arch protection: distinguish true flat base cut from anatomical loops
    const isBaseCut = Math.abs(minLoopY - cutY) < 0.8 && yDiff < 0.8;
    if (!isBaseCut && spanX > 15.0 && spanZ > 15.0) continue;
    // Capping tolerance: allow flat base cuts with height variation up to 2.8mm
    if (!isBaseCut && yDiff > 2.8) continue;
    // Skip tiny micro-loops under 2mm
    if (spanX < 2.0 && spanZ < 2.0) continue;

    const points2D = loop.map((k) => {
      const p = pts.get(k)!;
      return new THREE.Vector2(p.x, p.z);
    });

    const triIndices = THREE.ShapeUtils.triangulateShape(points2D, []);
    let totalAreaY = 0;
    for (const tri of triIndices) {
      const i0 = tri[0],
        i1 = tri[1],
        i2 = tri[2];
      if (i0 === undefined || i1 === undefined || i2 === undefined) continue;
      const p0 = points2D[i0],
        p1 = points2D[i1],
        p2 = points2D[i2];
      if (!p0 || !p1 || !p2) continue;
      totalAreaY += (p1.y - p0.y) * (p2.x - p0.x) - (p1.x - p0.x) * (p2.y - p0.y);
    }
    const targetPositiveY = isUpper;
    const shouldFlip = targetPositiveY ? totalAreaY < 0 : totalAreaY > 0;

    for (const tri of triIndices) {
      let i0 = tri[0],
        i1 = tri[1],
        i2 = tri[2];
      if (i0 === undefined || i1 === undefined || i2 === undefined) continue;

      if (shouldFlip) {
        const tmp = i1;
        i1 = i2;
        i2 = tmp;
      }
      const k0 = loop[i0],
        k1 = loop[i1],
        k2 = loop[i2];
      if (!k0 || !k1 || !k2) continue;
      const p0 = pts.get(k0),
        p1 = pts.get(k1),
        p2 = pts.get(k2);
      if (p0 && p1 && p2) {
        // Exclude cross-palate / cross-tongue bridging chords across the hollow dental horseshoe arch
        const cx = (p0.x + p1.x + p2.x) / 3;
        const cz = (p0.z + p1.z + p2.z) / 3;
        if (!isUpper && Math.abs(cx) < 9.0 && cz > -6.0 && cz < 16.0) {
          continue;
        }
        const d01 = Math.hypot(p0.x - p1.x, p0.z - p1.z);
        const d12 = Math.hypot(p1.x - p2.x, p1.z - p2.z);
        const d20 = Math.hypot(p2.x - p0.x, p2.z - p0.z);
        if (d01 > 35.0 || d12 > 35.0 || d20 > 35.0) {
          continue;
        }

        capTriangles.push(p0, p1, p2);
      }
    }
  }

  if (capTriangles.length === 0) return geometry;

  const oldPositions = posAttr.array;
  const newPositions = new Float32Array(oldPositions.length + capTriangles.length * 3);
  newPositions.set(oldPositions, 0);

  let offset = oldPositions.length;
  for (const pt of capTriangles) {
    newPositions[offset++] = pt.x;
    newPositions[offset++] = pt.y;
    newPositions[offset++] = pt.z;
  }

  geometry.setAttribute("position", new THREE.Float32BufferAttribute(newPositions, 3));

  // Expand vertex colors if geometry has a color attribute so buffer sizes match
  const colorAttr = geometry.getAttribute("color");
  if (colorAttr) {
    const itemSize = colorAttr.itemSize;
    const isUint8 = colorAttr.array instanceof Uint8Array;
    const oldColors = colorAttr.array;
    const newColors = isUint8
      ? new Uint8Array(oldColors.length + capTriangles.length * itemSize)
      : new Float32Array(oldColors.length + capTriangles.length * itemSize);
    newColors.set(oldColors, 0);

    // Gingival coral-rose pink for base cap triangles
    let cOffset = oldColors.length;
    for (let i = 0; i < capTriangles.length; i++) {
      if (isUint8) {
        newColors[cOffset++] = 117;
        newColors[cOffset++] = 22;
        newColors[cOffset++] = 27;
        if (itemSize === 4) newColors[cOffset++] = 255;
      } else {
        newColors[cOffset++] = 0.46;
        newColors[cOffset++] = 0.085;
        newColors[cOffset++] = 0.105;
        if (itemSize === 4) newColors[cOffset++] = 1.0;
      }
    }
    geometry.setAttribute(
      "color",
      new THREE.BufferAttribute(newColors as any, itemSize, isUint8),
    );
    if (geometry.userData) {
      geometry.userData.baseColors = geometry.getAttribute("color")!.clone();
    }
  }

  if (geometry.userData && geometry.userData.pristinePositions) {
    geometry.userData.pristinePositions = new Float32Array(newPositions);
  }

  if (index) {
    const oldIndices = index.array;
    const newIndices = new Uint32Array(oldIndices.length + capTriangles.length);
    newIndices.set(oldIndices, 0);
    const baseIdx = oldPositions.length / 3;
    for (let i = 0; i < capTriangles.length; i++) {
      newIndices[oldIndices.length + i] = baseIdx + i;
    }
    geometry.setIndex(new THREE.BufferAttribute(newIndices, 1));
  }

  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * Computes realistic ClinCheck / 3Shape anatomical coloring for solid (unsegmented) dental meshes.
 * Accurately traces the cervical margin separating pearlescent tooth enamel from healthy gingiva.
 */
export function computeAnatomicalColors(
  geometry: THREE.BufferGeometry,
  options: { isUpper: boolean },
): void {
  const pos = geometry.getAttribute("position");
  if (!pos || pos.count === 0) return;

  const count = pos.count;
  const isUpper = options.isUpper;

  if (!geometry.getAttribute("normal")) {
    geometry.computeVertexNormals();
  }
  const norm = geometry.getAttribute("normal");

  // Natural Ivory / Off-White Enamel Palette (matches Veer / 3Shape clinical reference)
  // Soft, warm ceramic off-white with distinct fissure and interproximal shadow depth
  const tipR = 0.82, tipG = 0.79, tipB = 0.72; // Incisal edge & cusp tips (warm ivory highlight)
  const midR = 0.76, midG = 0.71, midB = 0.63; // Mid-crown body (natural warm ivory enamel)
  const nckR = 0.68, nckG = 0.61, nckB = 0.50; // Cervical neck warmth (natural dentin depth)
  const shdR = 0.46, shdG = 0.40, shdB = 0.32; // Interproximal shadow & occlusal fissure depth

  const gumMarginR = 0.52, gumMarginG = 0.095, gumMarginB = 0.13;
  const gumAttachR = 0.50, gumAttachG = 0.085, gumAttachB = 0.11;
  const gumDeepR   = 0.485, gumDeepG  = 0.075, gumDeepB  = 0.095;

  let minX = Infinity, maxX = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  let minY = Infinity, maxY = -Infinity;

  for (let i = 0; i < count; i += 4) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }

  const midX = (minX + maxX) / 2;
  const focalZ = minZ - 12.0;
  const maxSpanAngle = 0.95;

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
    if (isUpper) {
      if (y < peakY[s]!) peakY[s] = y;
    } else {
      if (y > peakY[s]!) peakY[s] = y;
    }
  }

  const smoothPeak = new Float32Array(numSectors);
  for (let s = 0; s < numSectors; s++) {
    let sum = 0, w = 0;
    for (let d = -3; d <= 3; d++) {
      const idx = s + d;
      if (idx >= 0 && idx < numSectors) {
        const v = peakY[idx]!;
        if (isUpper ? v < Infinity : v > -Infinity) {
          sum += v;
          w++;
        }
      }
    }
    smoothPeak[s] = w > 0 ? sum / w : isUpper ? minY : maxY;
  }

  const colors = new Float32Array(count * 3);

  for (let i = 0; i < count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const nx = norm ? norm.getX(i) : 0;
    const ny = norm ? norm.getY(i) : 0;
    const nz = norm ? norm.getZ(i) : 0;

    const dx = x - midX;
    const dz = z - focalZ;
    const dist2D = Math.sqrt(dx * dx + dz * dz);
    const ux = dist2D > 0 ? dx / dist2D : 0;
    const uz = dist2D > 0 ? dz / dist2D : 1;
    const vx = -uz;
    const vz = ux;

    const nRadial = nx * ux + nz * uz;
    const nTangent = nx * vx + nz * vz;
    const absTangent = Math.abs(nTangent);

    const angle = Math.atan2(dx, dz);
    const s = Math.max(
      0,
      Math.min(
        numSectors - 1,
        Math.floor(((angle + maxSpanAngle) / (2 * maxSpanAngle)) * numSectors),
      ),
    );
    const tip = smoothPeak[s]!;
    const distFromTip = isUpper ? y - tip : tip - y;

    const absAngle = Math.abs(angle);
    let baseCrownHeight = isUpper ? 5.4 : 4.8;
    if (absAngle > 0.22 && absAngle < 0.46) {
      baseCrownHeight += 0.55;
    } else if (absAngle >= 0.46) {
      baseCrownHeight -= 0.55;
    }

    const scallop = Math.max(
      -0.9,
      Math.min(0.5, 0.4 * Math.max(0, nRadial) - 0.85 * Math.pow(absTangent, 1.6)),
    );
    const effectiveCrownHeight = baseCrownHeight + scallop;
    const gingivalSlope = isUpper ? ny : -ny;
    const marginScore = distFromTip - effectiveCrownHeight + gingivalSlope * 0.45;

    const marginHalfWidth = 0.35;

    if (marginScore < -marginHalfWidth) {
      const crownT = Math.max(0, Math.min(1, distFromTip / effectiveCrownHeight));
      let r: number, g: number, b: number;
      if (crownT < 0.45) {
        const t = crownT / 0.45;
        r = tipR + (midR - tipR) * t;
        g = tipG + (midG - tipG) * t;
        b = tipB + (midB - tipB) * t;
      } else {
        const t = (crownT - 0.45) / 0.55;
        r = midR + (nckR - midR) * t;
        g = midG + (nckG - midG) * t;
        b = midB + (nckB - midB) * t;
      }
      if (absTangent > 0.40) {
        const shadowT = Math.min(0.60, (absTangent - 0.40) * 1.5);
        r = r + (shdR - r) * shadowT;
        g = g + (shdG - g) * shadowT;
        b = b + (shdB - b) * shadowT;
      }
      // Occlusal fissures & fossae on molars and premolars
      if (absAngle > 0.28 && crownT < 0.40) {
        const occlusalTilt = 1.0 - Math.abs(ny);
        if (occlusalTilt > 0.20) {
          const fissureT = Math.min(0.55, (occlusalTilt - 0.20) * 1.6);
          r = r + (shdR - r) * fissureT;
          g = g + (shdG - g) * fissureT;
          b = b + (shdB - b) * fissureT;
        }
      }
      colors[i * 3] = r;
      colors[i * 3 + 1] = g;
      colors[i * 3 + 2] = b;
    } else if (marginScore > marginHalfWidth) {
      const gumDepth = marginScore - marginHalfWidth;
      let r: number, g: number, b: number;
      if (gumDepth < 2.5) {
        const t = gumDepth / 2.5;
        r = gumMarginR + (gumAttachR - gumMarginR) * t;
        g = gumMarginG + (gumAttachG - gumMarginG) * t;
        b = gumMarginB + (gumAttachB - gumMarginB) * t;
      } else {
        const t = Math.min(1, (gumDepth - 2.5) / 5.0);
        r = gumAttachR + (gumDeepR - gumAttachR) * t;
        g = gumAttachG + (gumDeepG - gumAttachG) * t;
        b = gumAttachB + (gumDeepB - gumAttachB) * t;
      }
      colors[i * 3] = r;
      colors[i * 3 + 1] = g;
      colors[i * 3 + 2] = b;
    } else {
      const t = (marginScore + marginHalfWidth) / (2 * marginHalfWidth);
      const toothR = nckR, toothG = nckG, toothB = nckB;
      colors[i * 3] = toothR * (1 - t) + gumMarginR * t;
      colors[i * 3 + 1] = toothG * (1 - t) + gumMarginG * t;
      colors[i * 3 + 2] = toothB * (1 - t) + gumMarginB * t;
    }
  }

  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
}

interface ArchStageFiles {
  gum?: Uint8Array;
  teeth: Uint8Array[];
  attachments?: Uint8Array[];
  labels?: Uint8Array[];
  combined?: Uint8Array;
}

/**
 * Extracts and maps all files in a zip or nested zips.
 * Normalizes all path separators to forward slashes.
 */
function unpackZipRecursive(zipBytes: Uint8Array): Record<string, Uint8Array> {
  const allFilesMap: Record<string, Uint8Array> = {};
  const unzipped = fflate.unzipSync(zipBytes);

  for (const [name, content] of Object.entries(unzipped)) {
    const cleanName = name.replace(/\\/g, "/");
    if (cleanName.toLowerCase().endsWith(".zip")) {
      try {
        const nested = fflate.unzipSync(content);
        for (const [nestedName, nestedContent] of Object.entries(nested)) {
          allFilesMap[`${cleanName}/${nestedName.replace(/\\/g, "/")}`] = nestedContent;
        }
      } catch (e) {
        console.warn("Could not unpack nested ZIP:", name, e);
      }
    } else {
      allFilesMap[cleanName] = content;
    }
  }
  return allFilesMap;
}

export function parseStageFromPath(rawPath: string): number | null {
  const normalized = rawPath.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return null;

  const baseName = parts[parts.length - 1] || "";
  const baseLower = baseName.toLowerCase();

  // Tooth files (tooth_01.obj) and attachment files (attachment_00.obj) carry component/FDI indices,
  // NOT stage numbers. We must strictly examine the directory hierarchy for the stage number.
  const isComponent =
    baseLower.startsWith("tooth") ||
    baseLower.includes("teeth") ||
    baseLower.startsWith("attachment") ||
    baseLower.startsWith("label") ||
    baseLower === "gum.obj" ||
    baseLower.includes("gingiva");

  // Check directory levels from innermost parent outwards
  for (let i = parts.length - 2; i >= 0; i--) {
    const dir = parts[i]!;
    const dl = dir.toLowerCase().trim();

    // If innermost directory indicates template or unaligned raw segmented setup, skip
    if (dl.includes("template") || dl === "00 segmented" || dl === "raw_segmented") {
      return null;
    }

    // 1. Direct exact numeric folder: "01", "02", "10", "100", "00", "0"
    const exactNum = dir.match(/^0*(\d+)$/);
    if (exactNum && exactNum[1] !== undefined) return parseInt(exactNum[1], 10);

    // 2. Folder with stage/step: "Stage 01", "Stage_01", "Step-02", "Stage 10", "Stage 00"
    const stageDir = dir.match(/(?:stage|step|phase|aligner|stg)[\s_.-]*0*(\d+)(?:[^\d]|$)/i);
    if (stageDir && stageDir[1] !== undefined) return parseInt(stageDir[1], 10);

    // 3. Folder with arch and number: "Upper_01", "01-Upper", "Maxilla_02", "Lower_00"
    const archDir =
      dir.match(/(?:upper|lower|maxill|mandib)[\s_.-]*0*(\d+)(?:[^\d]|$)/i) ||
      dir.match(/^0*(\d+)[\s_.-]*(?:upper|lower|maxill|mandib)/i);
    if (archDir && archDir[1] !== undefined) return parseInt(archDir[1], 10);
  }

  // If NOT a component (i.e. it is a solid stage file like "Stage 01.stl", "01.obj", "Upper_02.obj"):
  if (!isComponent) {
    // 1. "Stage 01.obj", "Step 02.stl", "Stage 00.stl"
    const stageFile = baseName.match(/(?:stage|step|phase|aligner|stg)[\s_.-]*0*(\d+)(?:[^\d]|$)/i);
    if (stageFile && stageFile[1] !== undefined) return parseInt(stageFile[1], 10);

    // 2. "Upper_01.obj", "01_Upper.stl", "Lower_00.stl"
    const archFile =
      baseName.match(/(?:upper|lower|maxill|mandib)[\s_.-]*0*(\d+)(?:[^\d]|$)/i) ||
      baseName.match(/^0*(\d+)[\s_.-]*(?:upper|lower|maxill|mandib)/i);
    if (archFile && archFile[1] !== undefined) return parseInt(archFile[1], 10);

    // 3. Simple "01.obj", "02.stl", "00.stl", "0.stl"
    const fileNumMatch = baseName.match(/^0*(\d+)\.(?:obj|stl|glb)$/i);
    if (fileNumMatch && fileNumMatch[1] !== undefined) return parseInt(fileNumMatch[1], 10);

    // 4. Any file ending with a number before extension: e.g. "Shyama_1.stl", "Shyama-01.stl", "Shyama 14.stl"
    const trailingNum = baseName.match(/[\s_.-]0*(\d+)\.(?:obj|stl|glb)$/i);
    if (trailingNum && trailingNum[1] !== undefined) return parseInt(trailingNum[1], 10);
  }

  return null;
}

/**
 * Detects whether a file path inside an archive represents a passive attachment
 * template stage (e.g. `01 Template/...`, `templates/...`, `Template.stl`)
 * rather than a sequential movement aligner stage.
 * Note: `"00 segmented"` / `"raw_segmented"` are initial segmented scans, not templates.
 */
export function isTemplateArchivePath(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return false;

  const baseName = parts[parts.length - 1] || "";
  const baseLower = baseName.toLowerCase();
  if (!baseLower.endsWith(".obj") && !baseLower.endsWith(".stl") && !baseLower.endsWith(".glb")) {
    return false;
  }

  for (let i = parts.length - 2; i >= 0; i--) {
    const dl = parts[i]!.toLowerCase().trim();
    if (dl === "00 segmented" || dl === "raw_segmented") return false;
    if (dl.includes("template")) return true;
  }

  if (baseLower.includes("template")) return true;
  return false;
}

/**
 * Normalizes 0-based stage indices when stage 00 is encountered:
 * - If stage 0 AND stage >= 1 both exist (e.g. `obj/00` template alongside `01..N` aligners),
 *   extracts stage 0 as the template entry and preserves `1..N` as the aligner stages.
 * - Otherwise, if only standalone stage 0 exists, remaps it to stage 1.
 */
export function normalizeZeroBasedStages(stagesMap: Map<number, ArchStageFiles>): ArchStageFiles | null {
  if (!stagesMap.has(0)) return null;

  const keys = Array.from(stagesMap.keys()).sort((a, b) => a - b);
  if (keys.length === 1 && keys[0] === 0) {
    const entry = stagesMap.get(0)!;
    stagesMap.delete(0);
    stagesMap.set(1, entry);
    return null;
  }

  const hasPositiveStage = keys.some((k) => k >= 1);
  if (hasPositiveStage) {
    const templateEntry = stagesMap.get(0) || null;
    stagesMap.delete(0);
    return templateEntry;
  }

  const entries = Array.from(stagesMap.entries()).sort((a, b) => b[0] - a[0]);
  stagesMap.clear();
  for (const [k, v] of entries) {
    stagesMap.set(k + 1, v);
  }
  return null;
}

function appendArchComponent(entry: ArchStageFiles, rawName: string, content: Uint8Array): void {
  const baseName = rawName.split("/").pop()!.toLowerCase();
  if (baseName === "gum.obj" || baseName.includes("gingiva")) {
    entry.gum = content;
  } else if (baseName.startsWith("tooth") || baseName.includes("teeth")) {
    entry.teeth.push(content);
  } else if (baseName.startsWith("attachment")) {
    entry.attachments = entry.attachments || [];
    entry.attachments.push(content);
  } else if (baseName.startsWith("label")) {
    entry.labels = entry.labels || [];
    entry.labels.push(content);
  } else {
    entry.combined = content;
  }
}

async function withRequestTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timeout after ${Math.round(timeoutMs / 1000)}s while ${label}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Ingests Upper and/or Lower Maestro 3D export archives directly in the browser:
 * 1. Supports separate Upper ZIP and Lower ZIP, single-arch cases (Upper only OR Lower only), or combined ZIP.
 * 2. Uncompresses CAD models entirely in-memory.
 * 3. Applies planar capping (Maxilla top cut / Mandible base cut) and anatomical coloring.
 * 4. Compresses to optimized 60 FPS GLB models.
 * 5. Uploads models and manifest.json to Supabase Cloud Storage.
 * 6. Creates case database row with proper arch labeling.
 */
export interface EditModelOptions {
  removeExistingUpper?: boolean;
  removeExistingLower?: boolean;
}

async function compressGlbBuffer(buffer: ArrayBuffer): Promise<Uint8Array> {
  if (typeof CompressionStream !== "undefined") {
    try {
      const stream = new Response(buffer).body!.pipeThrough(new CompressionStream("gzip"));
      const compressedRes = await new Response(stream).arrayBuffer();
      return new Uint8Array(compressedRes);
    } catch {
      // Fallback to fflate if browser stream fails
    }
  }
  return fflate.gzipSync(new Uint8Array(buffer), { level: 1 });
}

export async function processDentalZipInBrowser(
  input: DentalUploadFiles | File,
  patientName: string,
  userId: string,
  onProgress: ProgressCallback,
  ipr?: any[],
  doctorNotes?: any,
  patientId?: string,
  clinicName?: string,
  patientAge?: number,
  patientSex?: string,
  clinicEmail?: string,
  existingCaseId?: string,
  editOptions?: EditModelOptions,
  signal?: AbortSignal,
): Promise<IngestResult> {
  const supabase = createClient();
  const gltfExporter = new GLTFExporter();
  const isEdit = Boolean(existingCaseId);
  let createdNewCaseId = "";
  const uploadedStoragePaths: string[] = [];

  try {
    if (signal?.aborted) {
      return { ok: false, error: "Upload cancelled by user." };
    }
    let upperFile: File | null = null;
    let lowerFile: File | null = null;
    let singleFile: File | null = null;

    if (input instanceof File) {
      singleFile = input;
    } else {
      upperFile = input.upperZip ?? null;
      lowerFile = input.lowerZip ?? null;
      singleFile = input.singleZip ?? null;
    }

    if (
      !upperFile &&
      !lowerFile &&
      !singleFile &&
      (!isEdit || (!editOptions?.removeExistingUpper && !editOptions?.removeExistingLower))
    ) {
      return { ok: false, error: "Please provide at least one dental archive (Upper or Lower)." };
    }

    const upperStages = new Map<number, ArchStageFiles>();
    const lowerStages = new Map<number, ArchStageFiles>();
    let upperTemplateEntry: ArchStageFiles | null = null;
    let lowerTemplateEntry: ArchStageFiles | null = null;

    // ── 1. Process Upper Arch ZIP if provided ─────────────────────────────────
    if (upperFile) {
      onProgress(`Uncompressing Upper jaw archive (${upperFile.name})...`, 8);
      const buf = await upperFile.arrayBuffer();
      const filesMap = unpackZipRecursive(new Uint8Array(buf));

      for (const [rawName, content] of Object.entries(filesMap)) {
        if (rawName.endsWith("/") || rawName.includes("__MACOSX")) continue;
        const lowerName = rawName.toLowerCase();
        if (!lowerName.endsWith(".obj") && !lowerName.endsWith(".stl")) continue;

        if (isTemplateArchivePath(rawName)) {
          if (!upperTemplateEntry) {
            upperTemplateEntry = { teeth: [], attachments: [], labels: [] };
          }
          appendArchComponent(upperTemplateEntry, rawName, content);
          continue;
        }

        const stageNum = parseStageFromPath(rawName);
        if (stageNum === null) continue;

        if (!upperStages.has(stageNum)) {
          upperStages.set(stageNum, { teeth: [], attachments: [], labels: [] });
        }
        appendArchComponent(upperStages.get(stageNum)!, rawName, content);
      }

      // Fallback for unnumbered solid models or single-mesh upper archives (e.g. "Upper.stl")
      if (upperStages.size === 0) {
        const meshEntries = Object.entries(filesMap).filter(([k]) => {
          const lk = k.toLowerCase();
          return !k.endsWith("/") && !k.includes("__MACOSX") && (lk.endsWith(".obj") || lk.endsWith(".stl"));
        });
        meshEntries.sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));

        const hasComponents = meshEntries.some(([k]) => {
          const b = k.split("/").pop()!.toLowerCase();
          return b.startsWith("tooth") || b === "gum.obj" || b.includes("gingiva");
        });

        if (hasComponents) {
          const entry: ArchStageFiles = { teeth: [], attachments: [], labels: [] };
          for (const [rawName, content] of meshEntries) {
            appendArchComponent(entry, rawName, content);
          }
          upperStages.set(1, entry);
        } else if (meshEntries.length > 0) {
          for (let i = 0; i < meshEntries.length; i++) {
            upperStages.set(i + 1, { teeth: [], attachments: [], labels: [], combined: meshEntries[i]![1] });
          }
        }
      }

      const zeroUpperTemplate = normalizeZeroBasedStages(upperStages);
      if (zeroUpperTemplate && !upperTemplateEntry) {
        upperTemplateEntry = zeroUpperTemplate;
      }
    }

    // ── 2. Process Lower Arch ZIP if provided ─────────────────────────────────
    if (lowerFile) {
      onProgress(`Uncompressing Lower jaw archive (${lowerFile.name})...`, 16);
      const buf = await lowerFile.arrayBuffer();
      const filesMap = unpackZipRecursive(new Uint8Array(buf));

      for (const [rawName, content] of Object.entries(filesMap)) {
        if (rawName.endsWith("/") || rawName.includes("__MACOSX")) continue;
        const lowerName = rawName.toLowerCase();
        if (!lowerName.endsWith(".obj") && !lowerName.endsWith(".stl")) continue;

        if (isTemplateArchivePath(rawName)) {
          if (!lowerTemplateEntry) {
            lowerTemplateEntry = { teeth: [], attachments: [], labels: [] };
          }
          appendArchComponent(lowerTemplateEntry, rawName, content);
          continue;
        }

        const stageNum = parseStageFromPath(rawName);
        if (stageNum === null) continue;

        if (!lowerStages.has(stageNum)) {
          lowerStages.set(stageNum, { teeth: [], attachments: [], labels: [] });
        }
        appendArchComponent(lowerStages.get(stageNum)!, rawName, content);
      }

      // Fallback for unnumbered solid models or single-mesh lower archives (e.g. "Shyama LOWER.stl")
      if (lowerStages.size === 0) {
        const meshEntries = Object.entries(filesMap).filter(([k]) => {
          const lk = k.toLowerCase();
          return !k.endsWith("/") && !k.includes("__MACOSX") && (lk.endsWith(".obj") || lk.endsWith(".stl"));
        });
        meshEntries.sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));

        const hasComponents = meshEntries.some(([k]) => {
          const b = k.split("/").pop()!.toLowerCase();
          return b.startsWith("tooth") || b === "gum.obj" || b.includes("gingiva");
        });

        if (hasComponents) {
          const entry: ArchStageFiles = { teeth: [], attachments: [], labels: [] };
          for (const [rawName, content] of meshEntries) {
            appendArchComponent(entry, rawName, content);
          }
          lowerStages.set(1, entry);
        } else if (meshEntries.length > 0) {
          for (let i = 0; i < meshEntries.length; i++) {
            lowerStages.set(i + 1, { teeth: [], attachments: [], labels: [], combined: meshEntries[i]![1] });
          }
        }
      }

      const zeroLowerTemplate = normalizeZeroBasedStages(lowerStages);
      if (zeroLowerTemplate && !lowerTemplateEntry) {
        lowerTemplateEntry = zeroLowerTemplate;
      }
    }

    // ── 3. Fallback: Process single combined ZIP if provided ──────────────────
    if (singleFile) {
      onProgress(`Uncompressing CAD archive (${singleFile.name})...`, 12);
      const buf = await singleFile.arrayBuffer();
      const filesMap = unpackZipRecursive(new Uint8Array(buf));

      const hasAnyUpperPath = Object.keys(filesMap).some((k) => /upper|maxill/i.test(k));
      const hasAnyLowerPath = Object.keys(filesMap).some((k) => /lower|mandib/i.test(k));

      // If paths don't explicitly distinguish arches, check outer archive name or geometry
      let fallbackSingleArch: "Upper" | "Lower" | null = null;
      if (!hasAnyUpperPath && !hasAnyLowerPath) {
        if (/upper|maxill/i.test(singleFile.name)) {
          fallbackSingleArch = "Upper";
        } else if (/lower|mandib/i.test(singleFile.name)) {
          fallbackSingleArch = "Lower";
        } else {
          // Anatomical coordinate inspection on the first mesh
          for (const [k, c] of Object.entries(filesMap)) {
            if (k.toLowerCase().endsWith(".obj")) {
              const text = new TextDecoder().decode(c.slice(0, 100000));
              let minY = Infinity;
              const lines = text.split("\n");
              for (let li = 0; li < Math.min(lines.length, 2000); li++) {
                const l = lines[li]!;
                if (l.startsWith("v ")) {
                  const pts = l.trim().split(/\s+/);
                  const y = parseFloat(pts[2] || "0");
                  if (!isNaN(y) && y < minY) minY = y;
                }
              }
              if (minY !== Infinity) {
                fallbackSingleArch = minY < -4.0 ? "Lower" : "Upper";
                break;
              }
            }
          }
        }
      }

      for (const [rawName, content] of Object.entries(filesMap)) {
        if (rawName.endsWith("/") || rawName.includes("__MACOSX")) continue;
        const lowerName = rawName.toLowerCase();
        if (!lowerName.endsWith(".obj") && !lowerName.endsWith(".stl")) continue;

        let isUpper = lowerName.includes("upper") || lowerName.includes("maxill");
        let isLower = lowerName.includes("lower") || lowerName.includes("mandib");
        if (!isUpper && !isLower) {
          if (fallbackSingleArch === "Upper") isUpper = true;
          else if (fallbackSingleArch === "Lower") isLower = true;
          else continue;
        }

        if (isTemplateArchivePath(rawName)) {
          if (isUpper) {
            if (!upperTemplateEntry) upperTemplateEntry = { teeth: [], attachments: [], labels: [] };
            appendArchComponent(upperTemplateEntry, rawName, content);
          } else {
            if (!lowerTemplateEntry) lowerTemplateEntry = { teeth: [], attachments: [], labels: [] };
            appendArchComponent(lowerTemplateEntry, rawName, content);
          }
          continue;
        }

        const stageNum = parseStageFromPath(rawName);
        if (stageNum === null) continue;

        const targetMap = isUpper ? upperStages : lowerStages;
        if (!targetMap.has(stageNum)) {
          targetMap.set(stageNum, { teeth: [], attachments: [], labels: [] });
        }
        appendArchComponent(targetMap.get(stageNum)!, rawName, content);
      }

      if (upperStages.size === 0 && lowerStages.size === 0) {
        const meshEntries = Object.entries(filesMap).filter(([k]) => {
          const lk = k.toLowerCase();
          return !k.endsWith("/") && !k.includes("__MACOSX") && (lk.endsWith(".obj") || lk.endsWith(".stl"));
        });
        meshEntries.sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));

        const targetMap = fallbackSingleArch === "Lower" ? lowerStages : upperStages;
        for (let i = 0; i < meshEntries.length; i++) {
          targetMap.set(i + 1, { teeth: [], attachments: [], labels: [], combined: meshEntries[i]![1] });
        }
      }

      const zeroUpperT = normalizeZeroBasedStages(upperStages);
      if (zeroUpperT && !upperTemplateEntry) upperTemplateEntry = zeroUpperT;
      const zeroLowerT = normalizeZeroBasedStages(lowerStages);
      if (zeroLowerT && !lowerTemplateEntry) lowerTemplateEntry = zeroLowerT;
    }

    // In edit mode: preserve models from the arch that was NOT re-uploaded,
    // unless the user explicitly chose to remove that arch in the edit menu
    const existingUpperAssets = new Map<number, { filename: string; url: string }>();
    const existingLowerAssets = new Map<number, { filename: string; url: string }>();

    if (isEdit && existingCaseId) {
      // 1. Fetch previous manifest (skipping any arch marked for removal)
      try {
        const manifestRes = await fetch(
          `https://sclvmvpjklxdzvfgxbca.supabase.co/storage/v1/object/public/treatment-models/${existingCaseId}/manifest.json?t=${Date.now()}`,
          { cache: "no-store" }
        );
        if (manifestRes.ok) {
          const prev = await manifestRes.json();
          if (Array.isArray(prev?.treatmentStages)) {
            for (const st of prev.treatmentStages) {
              const num = st.stageNumber || parseInt(st.id?.replace(/\D/g, "") || "0", 10);
              if (num > 0) {
                if (!upperFile && !editOptions?.removeExistingUpper && st.upper && !existingUpperAssets.has(num)) {
                  existingUpperAssets.set(num, st.upper);
                }
                if (!lowerFile && !editOptions?.removeExistingLower && st.lower && !existingLowerAssets.has(num)) {
                  existingLowerAssets.set(num, st.lower);
                }
              }
            }
          }
        }
      } catch (e) {
        console.warn("Could not fetch existing manifest for arch preservation:", e);
      }

      // 2. Fallback: inspect storage files ONLY if that arch is not explicitly re-uploaded or removed
      const needUpper = !upperFile && upperStages.size === 0 && existingUpperAssets.size === 0 && !editOptions?.removeExistingUpper;
      const needLower = !lowerFile && lowerStages.size === 0 && existingLowerAssets.size === 0 && !editOptions?.removeExistingLower;

      if (needUpper || needLower) {
        try {
          const { data: storageList } = await supabase.storage
            .from("treatment-models")
            .list(existingCaseId, { limit: 200 });

          if (Array.isArray(storageList)) {
            for (const item of storageList) {
              const name = item.name;
              const isUpper = /upper|maxill/i.test(name);
              const isLower = /lower|mandib/i.test(name);
              const numMatch =
                name.match(/(?:upper|maxill|lower|mandib)[\s_.-]*(?:jaw[\s_.-]*)?0*([1-9]\d*)/i) ||
                name.match(/(?:jaw|model|upper|lower)[\s_.-]*0*([1-9]\d*)/i) ||
                name.match(/0*([1-9]\d*)[\s_.-]*(?:model|glb|stl)/i);
              if (numMatch && numMatch[1]) {
                const n = parseInt(numMatch[1], 10);
                const fileUrl = `https://sclvmvpjklxdzvfgxbca.supabase.co/storage/v1/object/public/treatment-models/${existingCaseId}/${encodeURIComponent(name)}`;
                if (needUpper && isUpper && !existingUpperAssets.has(n)) {
                  existingUpperAssets.set(n, { filename: name, url: fileUrl });
                }
                if (needLower && isLower && !existingLowerAssets.has(n)) {
                  existingLowerAssets.set(n, { filename: name, url: fileUrl });
                }
              }
            }
          }
        } catch (e) {
          console.warn("Could not inspect storage files for arch preservation:", e);
        }
      }

      // 3. Clean up storage files for replaced or explicitly removed arches so stale stages don't linger
      if (upperFile || editOptions?.removeExistingUpper) {
        try {
          const { data: storageList } = await supabase.storage
            .from("treatment-models")
            .list(existingCaseId, { limit: 300 });
          if (Array.isArray(storageList)) {
            const filesToRemove = storageList
              .filter((f) => /upper|maxill/i.test(f.name))
              .map((f) => `${existingCaseId}/${f.name}`);
            if (filesToRemove.length > 0) {
              await supabase.storage.from("treatment-models").remove(filesToRemove);
            }
          }
        } catch (e) {
          console.warn("Could not remove old upper models from storage:", e);
        }
      }

      if (lowerFile || editOptions?.removeExistingLower) {
        try {
          const { data: storageList } = await supabase.storage
            .from("treatment-models")
            .list(existingCaseId, { limit: 300 });
          if (Array.isArray(storageList)) {
            const filesToRemove = storageList
              .filter((f) => /lower|mandib/i.test(f.name))
              .map((f) => `${existingCaseId}/${f.name}`);
            if (filesToRemove.length > 0) {
              await supabase.storage.from("treatment-models").remove(filesToRemove);
            }
          }
        } catch (e) {
          console.warn("Could not remove old lower models from storage:", e);
        }
      }
    }

    const hasUpper = upperStages.size > 0 || existingUpperAssets.size > 0;
    const hasLower = lowerStages.size > 0 || existingLowerAssets.size > 0;

    if (!hasUpper && !hasLower) {
      return {
        ok: false,
        error: "A treatment case must contain at least one arch (Upper or Lower). To delete the entire case, use the delete button on the dashboard.",
      };
    }

    const archType: "both" | "upper" | "lower" =
      hasUpper && hasLower ? "both" : hasUpper ? "upper" : "lower";

    const allStageSet = new Set<number>([
      ...upperStages.keys(),
      ...lowerStages.keys(),
      ...(upperStages.size === 0 ? existingUpperAssets.keys() : []),
      ...(lowerStages.size === 0 ? existingLowerAssets.keys() : []),
    ]);
    const availableStages = Array.from(allStageSet).sort((a, b) => a - b);

    const totalStages = availableStages.length;
    const upperCount = hasUpper ? (upperStages.size || existingUpperAssets.size) : 0;
    const lowerCount = hasLower ? (lowerStages.size || existingLowerAssets.size) : 0;
    const isUnequal = hasUpper && hasLower && upperCount > 0 && lowerCount > 0 && upperCount !== lowerCount;
    const totalAligners = upperCount + lowerCount;

    const noteCounts = doctorNotes?.aligner_counts;
    const detectedUpperTemplates = upperTemplateEntry ? 1 : 0;
    const detectedLowerTemplates = lowerTemplateEntry ? 1 : 0;
    const isRefinementFlag = Boolean(doctorNotes?.is_refinement);

    let upperTemplates = noteCounts?.upper_templates as number | undefined;
    let lowerTemplates = noteCounts?.lower_templates as number | undefined;
    let templateCount = noteCounts?.templates as number | undefined;

    if (templateCount == null) {
      if (detectedUpperTemplates > 0 || detectedLowerTemplates > 0) {
        upperTemplates = detectedUpperTemplates;
        lowerTemplates = detectedLowerTemplates;
        templateCount = detectedUpperTemplates + detectedLowerTemplates;
      } else if (isRefinementFlag) {
        upperTemplates = 0;
        lowerTemplates = 0;
        templateCount = 0;
      } else {
        upperTemplates = hasUpper ? 1 : 0;
        lowerTemplates = hasLower ? 1 : 0;
        templateCount = upperTemplates + lowerTemplates;
      }
    } else {
      upperTemplates = upperTemplates ?? (hasUpper ? Math.min(1, templateCount) : 0);
      lowerTemplates = lowerTemplates ?? (hasLower ? Math.max(0, templateCount - upperTemplates) : 0);
    }

    const alignerCountsObj = {
      upper: upperCount,
      lower: lowerCount,
      total: totalAligners,
      is_unequal: isUnequal,
      templates: templateCount,
      upper_templates: upperTemplates,
      lower_templates: lowerTemplates,
    };

    const archDescription =
      archType === "both"
        ? isUnequal
          ? `Dual-Arch (Upper: ${upperCount} stages, Lower: ${lowerCount} stages)`
          : `Dual-Arch (${upperCount} stages each)`
        : archType === "upper"
        ? `Single-Arch (Upper only · ${upperCount} stages)`
        : `Single-Arch (Lower only · ${lowerCount} stages)`;

    onProgress(
      `Detected ${totalStages} clinical treatment stages · ${archDescription}. Generating 3D meshes...`,
      25,
    );

    const cleanPatientName = patientName
      .replace(/\s*\[(Upper|Lower|Dual)\]/i, "")
      .trim() || "Patient Treatment";

    const dbPatientName =
      archType === "upper"
        ? `${cleanPatientName} [Upper]`
        : archType === "lower"
        ? `${cleanPatientName} [Lower]`
        : cleanPatientName;

    // Create or update case row in database with optional clinic_name, clinic_email & patient_id
    let shareToken: string;
    let existingCaseRow: any = null;

    if (isEdit) {
      const { data: foundCase } = await supabase
        .from("cases")
        .select("*")
        .eq("id", existingCaseId!)
        .single();
      existingCaseRow = foundCase;
      shareToken =
        foundCase?.share_token ||
        Array.from(crypto.getRandomValues(new Uint8Array(16)))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
      if (!doctorNotes && foundCase?.doctor_notes) doctorNotes = foundCase.doctor_notes;
      if (!ipr && foundCase?.ipr) ipr = foundCase.ipr;
      if (clinicEmail === undefined && foundCase?.clinic_email) clinicEmail = foundCase.clinic_email;
    } else {
      shareToken = Array.from(crypto.getRandomValues(new Uint8Array(16)))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }

    // Patient ID resolution: use provided ID or auto-generate unique PT-XXXX ID
    const effectivePatientId =
      patientId?.trim() ||
      existingCaseRow?.patient_id ||
      `PT-${Math.floor(1000 + Math.random() * 9000)}`;

    const effectiveClinicEmail = clinicEmail?.trim() || undefined;

    let caseId = existingCaseId || "";

    if (isEdit) {
      const updatePayload: Record<string, unknown> = {
        patient_name: dbPatientName,
        total_stages: totalStages,
        upper_stages: upperCount,
        lower_stages: lowerCount,
        updated_at: new Date().toISOString(),
        patient_id: effectivePatientId,
      };
      if (clinicName !== undefined) updatePayload.clinic_name = clinicName?.trim() || null;
      if (effectiveClinicEmail !== undefined) updatePayload.clinic_email = effectiveClinicEmail || null;
      if (patientAge != null && !isNaN(patientAge) && patientAge > 0) {
        updatePayload.patient_age = Math.round(patientAge);
      } else if (patientAge === null) {
        updatePayload.patient_age = null;
      }
      if (patientSex !== undefined) updatePayload.patient_sex = patientSex?.trim() || null;
      if (Array.isArray(ipr)) updatePayload.ipr = ipr;
      updatePayload.doctor_notes = {
        ...(doctorNotes || {}),
        aligner_counts: alignerCountsObj,
        ...(effectiveClinicEmail ? { clinic_email: effectiveClinicEmail } : {}),
      };

      const { error: updateErr } = await supabase
        .from("cases")
        .update(updatePayload)
        .eq("id", existingCaseId!)
        .select()
        .single();

      if (
        updateErr &&
        (updateErr.message?.includes("column") ||
          updateErr.code === "PGRST204" ||
          updateErr.code === "42703")
      ) {
        delete updatePayload.clinic_email;
        delete updatePayload.upper_stages;
        delete updatePayload.lower_stages;
        const retry = await supabase
          .from("cases")
          .update(updatePayload)
          .eq("id", existingCaseId!)
          .select()
          .single();
        if (retry.error) {
          const fallbackUpdate = {
            patient_name: dbPatientName,
            total_stages: totalStages,
            updated_at: new Date().toISOString(),
          };
          const fallbackRetry = await supabase
            .from("cases")
            .update(fallbackUpdate)
            .eq("id", existingCaseId!)
            .select()
            .single();
          if (fallbackRetry.error) {
            console.warn("Could not update case row in DB with fallback:", fallbackRetry.error);
          }
        }
      }
      caseId = existingCaseId!;
    } else {
      const insertPayload: Record<string, unknown> = {
        dentist_id: userId,
        patient_name: dbPatientName,
        total_stages: totalStages,
        upper_stages: upperCount,
        lower_stages: lowerCount,
        share_token: shareToken,
        status: "ready",
        patient_id: effectivePatientId,
        doctor_notes: {
          ...(doctorNotes || {}),
          aligner_counts: alignerCountsObj,
          ...(effectiveClinicEmail ? { clinic_email: effectiveClinicEmail } : {}),
        },
      };
      if (clinicName?.trim()) insertPayload.clinic_name = clinicName.trim();
      if (effectiveClinicEmail) insertPayload.clinic_email = effectiveClinicEmail;
      if (patientAge != null && !isNaN(patientAge) && patientAge > 0) {
        insertPayload.patient_age = Math.round(patientAge);
      }
      if (patientSex?.trim()) insertPayload.patient_sex = patientSex.trim();
      if (Array.isArray(ipr) && ipr.length > 0) insertPayload.ipr = ipr;

      let caseRow: any = null;
      let { data: insertedData, error: caseErr } = await supabase
        .from("cases")
        .insert(insertPayload)
        .select()
        .single();

      if (
        caseErr &&
        (caseErr.message?.includes("column") ||
          caseErr.code === "PGRST204" ||
          caseErr.code === "42703")
      ) {
        delete insertPayload.clinic_email;
        delete insertPayload.upper_stages;
        delete insertPayload.lower_stages;
        const retry = await supabase.from("cases").insert(insertPayload).select().single();
        if (retry.error || !retry.data) {
          const fallbackPayload = {
            dentist_id: userId,
            patient_name: dbPatientName,
            total_stages: totalStages,
            share_token: shareToken,
            status: "ready",
          };
          const fallbackRetry = await supabase.from("cases").insert(fallbackPayload).select().single();
          if (fallbackRetry.error || !fallbackRetry.data) {
            throw new Error(`Failed to create case in database: ${fallbackRetry.error?.message || "Unknown error"}`);
          }
          caseRow = fallbackRetry.data;
        } else {
          caseRow = retry.data;
        }
      } else if (caseErr || !insertedData) {
        throw new Error(`Failed to create case in database: ${caseErr?.message || "Unknown error"}`);
      } else {
        caseRow = insertedData;
      }

      caseId = caseRow.id;
      createdNewCaseId = caseRow.id;
    }
    let completedSteps = 0;
    const archesToProcess: ("Upper" | "Lower")[] = [];
    if (upperStages.size > 0) archesToProcess.push("Upper");
    if (lowerStages.size > 0) archesToProcess.push("Lower");
    const totalSteps = Math.max(1, (upperStages.size + lowerStages.size));

    // ── 3. High-Speed Pipelined Conversion & Streaming Cloud Upload Pool ─────
    // Uses 3 concurrent uploads with per-attempt timeouts & backoff retries so slow
    // or congested laptop Wi-Fi / hotspot connections never hang indefinitely at ~61%.
    interface StageUploadTask {
      stageNum: number;
      arch: "Upper" | "Lower";
      filename: string;
      storagePath: string;
      blob: Blob;
    }

    const MAX_CONCURRENT_UPLOADS = 3;
    const MAX_QUEUED_BLOBS = 6;
    const UPLOAD_ATTEMPT_TIMEOUT_MS = 45000;
    const MAX_UPLOAD_ATTEMPTS = 6;
    const uploadQueue: StageUploadTask[] = [];
    let conversionDone = false;
    let completedUploads = 0;
    let uploadError: Error | null = null;
    let waitingResolvers: (() => void)[] = [];
    let maxReportedPct = 25;
    let maxActiveUploads = MAX_CONCURRENT_UPLOADS;
    let activeUploads = 0;
    let inSerialFallback = false;

    const isTransientNetworkError = (msg?: string): boolean => {
      if (!msg) return true;
      const lower = msg.toLowerCase();
      return (
        lower.includes("failed to fetch") ||
        lower.includes("load failed") ||
        lower.includes("network") ||
        lower.includes("timed out") ||
        lower.includes("timeout") ||
        lower.includes("aborted") ||
        lower.includes("econnreset") ||
        lower.includes("err_connection") ||
        lower.includes("502") ||
        lower.includes("503") ||
        lower.includes("504") ||
        lower.includes("429")
      );
    };

    const waitForOnlineIfOffline = async (): Promise<void> => {
      if (typeof navigator === "undefined" || navigator.onLine !== false) return;
      if (typeof window === "undefined") return;
      await new Promise<void>((resolve) => {
        const done = () => {
          window.removeEventListener("online", done);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, 20000);
        window.addEventListener("online", done, { once: true });
      });
    };

    const reportMonotonicProgress = (msg: string, pct: number): void => {
      const clamped = Math.max(maxReportedPct, Math.min(99, pct));
      maxReportedPct = clamped;
      onProgress(msg, clamped);
    };

    function notifyUploadWorkers(): void {
      const resolvers = waitingResolvers;
      waitingResolvers = [];
      for (const r of resolvers) r();
    }

    let actualTasksEnqueued = 0;

    const uploadWorker = async () => {
      while (true) {
        if (signal?.aborted || uploadError) break;

        if (activeUploads >= maxActiveUploads) {
          await new Promise<void>((resolve) => {
            waitingResolvers.push(resolve);
          });
          if (signal?.aborted) break;
          continue;
        }

        let task: StageUploadTask | undefined;
        if (uploadQueue.length > 0) {
          task = uploadQueue.shift();
        } else if (conversionDone) {
          break; // Conversion finished and queue drained
        } else {
          await new Promise<void>((resolve) => {
            waitingResolvers.push(resolve);
          });
          if (signal?.aborted) break;
          continue;
        }

        if (!task || signal?.aborted) continue;

        activeUploads++;
        let uploadSucceeded = false;
        let lastUploadError: { message?: string } | null = null;
        try {
          for (let attempt = 0; attempt < MAX_UPLOAD_ATTEMPTS; attempt++) {
            if (signal?.aborted) break;
            if (attempt > 0) {
              await waitForOnlineIfOffline();
              if (signal?.aborted) break;
            }
            try {
              const { error: uploadErr } = await withRequestTimeout(
                supabase.storage
                  .from("treatment-models")
                  .upload(task.storagePath, task.blob, {
                    contentType: "model/gltf-binary",
                    cacheControl: "3600, must-revalidate",
                    upsert: true,
                  }),
                UPLOAD_ATTEMPT_TIMEOUT_MS,
                `uploading ${task.filename}`,
              );
              if (!uploadErr) {
                uploadSucceeded = true;
                uploadedStoragePaths.push(task.storagePath);
                break;
              }
              lastUploadError = uploadErr;
            } catch (attemptErr: any) {
              lastUploadError = {
                message: attemptErr instanceof Error ? attemptErr.message : String(attemptErr),
              };
            }

            if (isTransientNetworkError(lastUploadError?.message)) {
              if (maxActiveUploads > 1) {
                maxActiveUploads = 1;
                inSerialFallback = true;
              }
              reportMonotonicProgress(
                `Network hiccup on ${task.arch} stage ${task.stageNum} — retrying 1-by-1 (${attempt + 1}/${MAX_UPLOAD_ATTEMPTS})...`,
                maxReportedPct,
              );
            }

            const backoffMs =
              Math.min(10000, 750 * Math.pow(2, attempt)) + Math.floor(Math.random() * 350);
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
          }
        } finally {
          activeUploads = Math.max(0, activeUploads - 1);
          notifyUploadWorkers();
        }

        if (signal?.aborted) break;

        if (!uploadSucceeded) {
          uploadError = new Error(
            `Failed uploading ${task.arch} stage ${task.stageNum} (${task.filename}): ${lastUploadError?.message || "Storage error"}`,
          );
          notifyUploadWorkers();
          break;
        }

        completedUploads++;
        const targetTotal = Math.max(1, actualTasksEnqueued || totalSteps);
        const progressPct = 25 + Math.round((completedUploads / targetTotal) * 69);
        reportMonotonicProgress(
          inSerialFallback
            ? `Uploading 3D models safely 1-by-1 (${completedUploads}/${targetTotal} complete)...`
            : `Uploading 3D models (${completedUploads}/${targetTotal} complete)...`,
          Math.min(94, progressPct),
        );
      }
    };

    if (signal) {
      signal.addEventListener("abort", () => {
        conversionDone = true;
        notifyUploadWorkers();
      });
    }

    const uploadWorkersPromise = Promise.all(
      Array.from({ length: MAX_CONCURRENT_UPLOADS }, () => uploadWorker()),
    );

    for (const stageNum of availableStages) {
      if (signal?.aborted) throw new DOMException("Upload cancelled by user", "AbortError");
      if (uploadError) throw uploadError;
      const pad = String(stageNum).padStart(2, "0");

      for (const arch of archesToProcess) {
        if (signal?.aborted) throw new DOMException("Upload cancelled by user", "AbortError");
        if (uploadError) throw uploadError;
        const stageData = arch === "Upper" ? upperStages.get(stageNum) : lowerStages.get(stageNum);

        if (!stageData || (!stageData.gum && stageData.teeth.length === 0 && !stageData.combined)) {
          completedSteps++;
          continue;
        }

        const convPercent = 25 + Math.round((completedSteps / totalSteps) * 35);
        reportMonotonicProgress(`Processing Stage ${stageNum} ${arch} arch...`, Math.min(85, convPercent));

        const jawGeoms: THREE.BufferGeometry[] = [];
        const toothGeoms: THREE.BufferGeometry[] = [];
        let gumGeom: THREE.BufferGeometry | null = null;
        let solidGeom: THREE.BufferGeometry | null = null;
        const attGeoms: THREE.BufferGeometry[] = [];

        // 1. Process Gum (Do NOT run capPlanarOpenings on gum.obj — gum scan is an open horseshoe surface; capping with 2D Earcut creates flat plates across the hollow palate)
        if (stageData.gum) {
          let geom = parseMeshBuffer(stageData.gum, "gum.obj");
          // ClinCheck / 3Shape vascular coral-rose gingiva (#CC5C6A in linear: 0.46, 0.085, 0.105)
          const count = geom.attributes.position ? geom.attributes.position.count : 0;
          if (count > 0) {
            const colors = new Uint8Array(count * 4);
            for (let i = 0; i < count; i++) {
              colors[i * 4] = Math.round(0.46 * 255);
              colors[i * 4 + 1] = Math.round(0.085 * 255);
              colors[i * 4 + 2] = Math.round(0.105 * 255);
              colors[i * 4 + 3] = 255;
            }
            geom.setAttribute("color", new THREE.BufferAttribute(colors, 4, true));
            gumGeom = geom;
            jawGeoms.push(geom);
          }
        }

        // 2. Process Teeth
        for (const toothBytes of stageData.teeth) {
          const geom = parseMeshBuffer(toothBytes, "tooth.obj");
          // Warm natural ivory / beige enamel (#E8DEC8 in linear: 0.82, 0.76, 0.68)
          const count = geom.attributes.position ? geom.attributes.position.count : 0;
          if (count > 0) {
            const colors = new Uint8Array(count * 4);
            for (let i = 0; i < count; i++) {
              colors[i * 4] = Math.round(0.82 * 255);
              colors[i * 4 + 1] = Math.round(0.76 * 255);
              colors[i * 4 + 2] = Math.round(0.68 * 255);
              colors[i * 4 + 3] = 255;
            }
            geom.setAttribute("color", new THREE.BufferAttribute(colors, 4, true));
            toothGeoms.push(geom);
            jawGeoms.push(geom);
          }
        }

        // 3. Skip CAD Labels to keep models clean and aesthetic

        // 4. Process Solid / Combined Model if unsegmented
        if (stageData.combined && !stageData.gum && stageData.teeth.length === 0) {
          const isStl = isStlBuffer(stageData.combined);
          let geom = parseMeshBuffer(stageData.combined, isStl ? "model.stl" : "model.obj");

          // Convert Z-up CAD exports (y span >> z height) to Three.js Y-up before capping & coloring
          geom.computeBoundingBox();
          const bb = geom.boundingBox;
          if (bb && (bb.max.y - bb.min.y) > (bb.max.z - bb.min.z) * 1.5 && (bb.max.z - bb.min.z) < 28) {
            geom.rotateX(-Math.PI / 2);
            geom.computeVertexNormals();
          }

          // Check whether native OBJ vertex colors already cleanly separate gingiva & enamel
          let hasNativeAnatomicalColors = false;
          const colorAttr = geom.getAttribute("color");
          const posAttr = geom.getAttribute("position");
          if (colorAttr && posAttr && colorAttr.count > 0) {
            let gumCount = 0;
            let toothCount = 0;
            let gumY = 0;
            let toothY = 0;
            const stride = Math.max(1, Math.floor(colorAttr.count / 5000));
            for (let ci = 0; ci < colorAttr.count; ci += stride) {
              const r = colorAttr.getX(ci);
              const g = colorAttr.getY(ci);
              const b = colorAttr.getZ(ci);
              const isGum = (r > 0.35 && r - g > 0.08) || (r > 0.40 && g < 0.35 && b < 0.35);
              if (isGum) {
                gumCount++;
                gumY += posAttr.getY(ci);
              } else {
                toothCount++;
                toothY += posAttr.getY(ci);
              }
            }
            const totalSampled = gumCount + toothCount;
            if (totalSampled > 0 && gumCount > totalSampled * 0.03 && toothCount > totalSampled * 0.03) {
              hasNativeAnatomicalColors = true;
              const isUpperArch = arch === "Upper";
              const teethAboveGum = toothY / toothCount > gumY / gumCount;
              // If Z-up rotation put teeth upside-down vs arch polarity, rotate 180 deg around X
              if ((isUpperArch && teethAboveGum) || (!isUpperArch && !teethAboveGum)) {
                geom.rotateX(Math.PI);
                geom.computeVertexNormals();
              }
            }
          }

          geom = capPlanarOpenings(geom, arch === "Upper");
          if (!hasNativeAnatomicalColors) {
            computeAnatomicalColors(geom, { isUpper: arch === "Upper" });
          }
          quantizeColorAttribute(geom);
          solidGeom = geom;
          jawGeoms.push(geom);
        }

        // 5. Process Attachments into a distinct submesh for instant toggle in 3D viewer
        if (stageData.attachments && stageData.attachments.length > 0) {
          for (const attBytes of stageData.attachments) {
            const geom = parseMeshBuffer(attBytes, "attachment.obj");
            // Orthodontic composite resin: vibrant clinical contrast burnt orange
            const count = geom.attributes.position ? geom.attributes.position.count : 0;
            if (count > 0) {
              const colors = new Uint8Array(count * 4);
              for (let i = 0; i < count; i++) {
                colors[i * 4] = Math.round(0.88 * 255);
                colors[i * 4 + 1] = Math.round(0.30 * 255);
                colors[i * 4 + 2] = Math.round(0.04 * 255);
                colors[i * 4 + 3] = 255;
              }
              geom.setAttribute("color", new THREE.BufferAttribute(colors, 4, true));
              attGeoms.push(geom);
            }
          }
        }

        if (jawGeoms.length === 0) {
          completedSteps++;
          continue;
        }

        const mat = new THREE.MeshStandardMaterial({
          vertexColors: true,
          roughness: 0.26,
          metalness: 0.02,
        });

        const group = new THREE.Group();
        group.name = `${cleanPatientName} ${arch} jaw - ${pad}`;

        const toDispose: THREE.BufferGeometry[] = [];

        if (gumGeom || toothGeoms.length > 0) {
          // Segmented Gum & Teeth: keep as separate child meshes so vertex counts stay < 65535,
          // allowing GLTF to emit compact 16-bit Uint16 indices instead of 32-bit Uint32.
          if (gumGeom) {
            gumGeom.deleteAttribute("normal");
            let mGum: THREE.BufferGeometry;
            try {
              mGum = mergeVertices(gumGeom, 1e-4);
            } catch {
              mGum = gumGeom;
            }
            mGum.deleteAttribute("normal");
            quantizeColorAttribute(mGum);
            const gumMesh = new THREE.Mesh(mGum, mat);
            gumMesh.name = `${cleanPatientName} ${arch} gum - ${pad}`;
            group.add(gumMesh);
            toDispose.push(mGum);
          }

          if (toothGeoms.length > 0) {
            const cTeeth = toothGeoms.length > 1 ? mergeGeometries(toothGeoms, false) : toothGeoms[0]!;
            cTeeth.deleteAttribute("normal");
            let mTeeth: THREE.BufferGeometry;
            try {
              mTeeth = mergeVertices(cTeeth, 1e-4);
            } catch {
              mTeeth = cTeeth;
            }
            mTeeth.deleteAttribute("normal");
            quantizeColorAttribute(mTeeth);
            const teethMesh = new THREE.Mesh(mTeeth, mat);
            teethMesh.name = `${cleanPatientName} ${arch} teeth - ${pad}`;
            group.add(teethMesh);
            toDispose.push(mTeeth);
          }
        } else if (solidGeom) {
          solidGeom.deleteAttribute("normal");
          let mSolid: THREE.BufferGeometry;
          try {
            mSolid = mergeVertices(solidGeom, 1e-4);
          } catch {
            mSolid = solidGeom;
          }
          mSolid.deleteAttribute("normal");
          quantizeColorAttribute(mSolid);
          const mesh = new THREE.Mesh(mSolid, mat);
          mesh.name = `${cleanPatientName} ${arch} jaw - ${pad} - Model`;
          group.add(mesh);
          toDispose.push(mSolid);
        }

        if (attGeoms.length > 0) {
          const combinedAtt = attGeoms.length > 1 ? mergeGeometries(attGeoms, false) : attGeoms[0]!;
          combinedAtt.deleteAttribute("normal");
          let mAtt: THREE.BufferGeometry;
          try {
            mAtt = mergeVertices(combinedAtt, 1e-4);
          } catch {
            mAtt = combinedAtt;
          }
          mAtt.deleteAttribute("normal");
          quantizeColorAttribute(mAtt);
          const attMesh = new THREE.Mesh(mAtt, mat);
          attMesh.name = "Attachments";
          group.add(attMesh);
          toDispose.push(mAtt);
        }

        const glbBuffer = (await gltfExporter.parseAsync(group, { binary: true })) as ArrayBuffer;
        if (signal?.aborted) {
          throw new DOMException("Upload cancelled by user", "AbortError");
        }

        // Fast native stream compression or optimized gzip: reduces raw download weight by 60%+ with 0% data/quality loss
        const compressedGlb = await compressGlbBuffer(glbBuffer);
        const glbBlob = new Blob([compressedGlb as unknown as BlobPart], { type: "application/gzip" });

        // Clean up individual buffers from heap
        for (const g of toDispose) g.dispose();
        for (const g of jawGeoms) g.dispose();
        for (const g of attGeoms) g.dispose();

        const filename = `${cleanPatientName} ${arch} jaw - ${pad} - Model.glb`;
        const storagePath = `${caseId}/${filename}`;

        // Backpressure guard: prevent laptop browsers from queuing too many large blobs concurrently
        while (uploadQueue.length >= MAX_QUEUED_BLOBS && !signal?.aborted && !uploadError) {
          await new Promise((r) => setTimeout(r, 80));
        }

        // Stream immediately into the background upload queue
        actualTasksEnqueued++;
        uploadQueue.push({
          stageNum,
          arch,
          filename,
          storagePath,
          blob: glbBlob,
        });
        notifyUploadWorkers();

        completedSteps++;
        // Cooperative yield to keep browser UI at 60 FPS, allow DOM repaints and cancel clicks
        await new Promise((r) => setTimeout(r, 16));
      }
    }

    conversionDone = true;
    notifyUploadWorkers();

    // Await all parallel streaming uploads to finish
    await uploadWorkersPromise;
    if (uploadError) throw uploadError;

    // ── 4. Generate & Upload case manifest.json ────────────────────────────────
    onProgress("Writing case configuration and cloud manifest...", 95);

    const baseStorage = `https://sclvmvpjklxdzvfgxbca.supabase.co/storage/v1/object/public/treatment-models/${caseId}`;
    const modelVersion = Date.now();

    const manifestData = {
      caseId,
      patientName: dbPatientName,
      patientId: effectivePatientId,
      patientAge: patientAge != null && !isNaN(patientAge) && patientAge > 0 ? Math.round(patientAge) : undefined,
      patientSex: patientSex?.trim() || undefined,
      clinicName: clinicName?.trim() || undefined,
      clinicEmail: effectiveClinicEmail,
      archType,
      hasUpper,
      hasLower,
      totalStages,
      upperStagesCount: upperCount,
      lowerStagesCount: lowerCount,
      totalAligners,
      isUnequalArchStages: isUnequal,
      ipr: Array.isArray(ipr) ? ipr : [],
      doctorNotes: {
        ...(doctorNotes || {}),
        aligner_counts: alignerCountsObj,
        ...(effectiveClinicEmail ? { clinic_email: effectiveClinicEmail } : {}),
      },
      treatmentStages: availableStages.map((stageNum) => {
        const pad = String(stageNum).padStart(2, "0");

        let upperAsset: { filename: string; url: string } | undefined = undefined;
        let lowerAsset: { filename: string; url: string } | undefined = undefined;
        let effUpperNum: number | undefined = undefined;
        let effLowerNum: number | undefined = undefined;

        if (hasUpper) {
          if (upperStages.size > 0) {
            const maxUpperStage = Math.max(...upperStages.keys());
            const minUpperStage = Math.min(...upperStages.keys());
            effUpperNum = upperStages.has(stageNum)
              ? stageNum
              : Math.max(minUpperStage, Math.min(maxUpperStage, stageNum));
            const padUpper = String(effUpperNum).padStart(2, "0");
            const upperFilename = `${cleanPatientName} Upper jaw - ${padUpper} - Model.glb`;
            upperAsset = {
              filename: upperFilename,
              url: `${baseStorage}/${encodeURIComponent(upperFilename)}?v=${modelVersion}`,
            };
          } else if (existingUpperAssets.size > 0) {
            const maxUpperStage = Math.max(...existingUpperAssets.keys());
            const minUpperStage = Math.min(...existingUpperAssets.keys());
            effUpperNum = existingUpperAssets.has(stageNum)
              ? stageNum
              : Math.max(minUpperStage, Math.min(maxUpperStage, stageNum));
            upperAsset = existingUpperAssets.get(effUpperNum) || existingUpperAssets.get(maxUpperStage);
          }
        }

        if (hasLower) {
          if (lowerStages.size > 0) {
            const maxLowerStage = Math.max(...lowerStages.keys());
            const minLowerStage = Math.min(...lowerStages.keys());
            effLowerNum = lowerStages.has(stageNum)
              ? stageNum
              : Math.max(minLowerStage, Math.min(maxLowerStage, stageNum));
            const padLower = String(effLowerNum).padStart(2, "0");
            const lowerFilename = `${cleanPatientName} Lower jaw - ${padLower} - Model.glb`;
            lowerAsset = {
              filename: lowerFilename,
              url: `${baseStorage}/${encodeURIComponent(lowerFilename)}?v=${modelVersion}`,
            };
          } else if (existingLowerAssets.size > 0) {
            const maxLowerStage = Math.max(...existingLowerAssets.keys());
            const minLowerStage = Math.min(...existingLowerAssets.keys());
            effLowerNum = existingLowerAssets.has(stageNum)
              ? stageNum
              : Math.max(minLowerStage, Math.min(maxLowerStage, stageNum));
            lowerAsset = existingLowerAssets.get(effLowerNum) || existingLowerAssets.get(maxLowerStage);
          }
        }

        return {
          id: `stage-${pad}`,
          stageNumber: stageNum,
          upperStageNumber: effUpperNum,
          lowerStageNumber: effLowerNum,
          label: `Stage ${stageNum}`,
          doctorOnly: false,
          upper: upperAsset,
          lower: lowerAsset,
        };
      }),
      templateStages: [],
      ambiguities: [],
    };

    const manifestBlob = new Blob([JSON.stringify(manifestData, null, 2)], {
      type: "application/json",
    });

    let manifestUploaded = false;
    let lastManifestError: string | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (signal?.aborted) throw new DOMException("Upload cancelled by user", "AbortError");
      if (attempt > 0) await waitForOnlineIfOffline();
      try {
        const { error: manifestErr } = await withRequestTimeout(
          supabase.storage
            .from("treatment-models")
            .upload(`${caseId}/manifest.json`, manifestBlob, {
              contentType: "application/json",
              cacheControl: "0",
              upsert: true,
            }),
          25000,
          "uploading case manifest.json",
        );
        if (!manifestErr) {
          manifestUploaded = true;
          break;
        }
        lastManifestError = manifestErr.message;
      } catch (err: any) {
        lastManifestError = err instanceof Error ? err.message : String(err);
      }
      await new Promise((resolve) => setTimeout(resolve, 750 * Math.pow(2, attempt)));
    }
    if (!manifestUploaded) {
      throw new Error(`Failed uploading case manifest.json: ${lastManifestError || "Storage error"}`);
    }

    onProgress("Treatment case uploaded and ready!", 100);
    return {
      ok: true,
      caseId,
      shareToken,
      totalStages,
      upperStages: upperCount,
      lowerStages: lowerCount,
      totalAligners,
      templateCount,
      upperTemplates,
      lowerTemplates,
      isUnequal,
      archType,
      hasUpper,
      hasLower,
      patientId: effectivePatientId,
      patientAge: patientAge != null && !isNaN(patientAge) && patientAge > 0 ? Math.round(patientAge) : undefined,
      patientSex: patientSex?.trim() || undefined,
      clinicName: clinicName?.trim() || undefined,
      clinicEmail: effectiveClinicEmail,
    };
  } catch (err: any) {
    // Roll back partially uploaded GLBs and unfinished DB row on failed/cancelled new uploads
    if (!isEdit && createdNewCaseId) {
      try {
        if (uploadedStoragePaths.length > 0) {
          for (let i = 0; i < uploadedStoragePaths.length; i += 50) {
            await supabase.storage
              .from("treatment-models")
              .remove(uploadedStoragePaths.slice(i, i + 50));
          }
        }
        await fetch(`/api/cases/${encodeURIComponent(createdNewCaseId)}`, {
          method: "DELETE",
        }).catch(() => {});
      } catch (cleanupErr) {
        console.warn("Failed to clean up aborted upload artifacts:", cleanupErr);
      }
    }
    if (signal?.aborted || err?.name === "AbortError" || String(err?.message || "").includes("cancelled")) {
      return { ok: false, error: "Upload cancelled by user." };
    }
    console.error("In-browser ingestion error:", err);
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface DentalZipMetadata {
  patientName: string;
  totalStages: number;
  hasUpper: boolean;
  hasLower: boolean;
  templateCount: number;
  hasDetectedTemplates: boolean;
  summary: string;
}

export function isGenericOrTechnicalName(name: string): boolean {
  if (!name || typeof name !== "string") return true;
  const s = name.toLowerCase().replace(/[\s_\-.]+/g, " ").trim();
  if (s.length <= 1) return true;
  // If purely digits (e.g. "00", "01", "10")
  if (/^\d+$/.test(s)) return true;

  // Technical CAD, arch, stage, and export tokens
  const technicalTokens = [
    "segmented",
    "unsegmented",
    "segment",
    "stage",
    "stages",
    "step",
    "steps",
    "stg",
    "upper",
    "lower",
    "maxilla",
    "maxillary",
    "mandible",
    "mandibular",
    "jaw",
    "jaws",
    "model",
    "models",
    "cad",
    "export",
    "exports",
    "archive",
    "zip",
    "stl",
    "ply",
    "obj",
    "ortho",
    "orthodontic",
    "maestro",
    "3shape",
    "setup",
    "aligner",
    "aligners",
    "template",
    "patient",
    "treatment",
    "case",
    "new case",
    "dental",
  ];

  let stripped = s;
  for (const token of technicalTokens) {
    stripped = stripped.replace(new RegExp(`\\b${token}\\b`, "gi"), " ");
  }
  stripped = stripped.replace(/\d+/g, " ").replace(/[\s_\-.]+/g, " ").trim();
  return stripped.length <= 1;
}

export function cleanPatientNameFromFilename(filename: string): string {
  if (!filename) return "";
  let clean = filename
    .replace(/\.zip$/i, "")
    .replace(/-\d{8}T\d{6}Z.*$/i, "")
    .replace(/\s*\(\d+\)$/, "")
    .replace(/[\s_-]*(?:upper|lower|maxilla|mandible|jaw|jaws|export|cad|model|models|treatment|segmented|unsegmented|archive)[\s_-]*/gi, " ")
    .replace(/[\s_-]+\d+$/, "")
    .replace(/[_-]+/g, " ")
    .trim();

  if (isGenericOrTechnicalName(clean)) {
    return "";
  }

  // Capitalize nicely
  clean = clean
    .replace(/\b([a-z])/g, (_, c) => c.toUpperCase())
    .replace(/\s+/g, " ")
    .trim();

  return clean;
}

export async function extractDentalZipMetadata(
  file: File,
  explicitArch?: "upper" | "lower",
): Promise<DentalZipMetadata> {
  try {
    const arrayBuffer = await file.arrayBuffer();
    const uint8 = new Uint8Array(arrayBuffer);
    const topEntries = fflate.unzipSync(uint8);
    const entryKeys = Object.keys(topEntries);

    let detectedName = "";
    let hasUpper = explicitArch === "upper";
    let hasLower = explicitArch === "lower";
    const stages = new Set<number>();
    let hasUpperTemplate = false;
    let hasLowerTemplate = false;
    let hasGenericTemplate = false;

    const recordArchivePath = (pathKey: string) => {
      const pk = pathKey.toLowerCase();
      if (isTemplateArchivePath(pathKey)) {
        if (pk.includes("upper") || pk.includes("maxill") || explicitArch === "upper") {
          hasUpperTemplate = true;
        } else if (pk.includes("lower") || pk.includes("mandib") || explicitArch === "lower") {
          hasLowerTemplate = true;
        } else {
          hasGenericTemplate = true;
        }
        return;
      }
      const stageNum = parseStageFromPath(pathKey);
      if (stageNum !== null) {
        stages.add(stageNum);
        if (stageNum === 0) {
          if (pk.includes("upper") || pk.includes("maxill") || explicitArch === "upper") {
            hasUpperTemplate = true;
          } else if (pk.includes("lower") || pk.includes("mandib") || explicitArch === "lower") {
            hasLowerTemplate = true;
          } else {
            hasGenericTemplate = true;
          }
        }
      }
    };

    // 1. Primary Priority: Check the actual file name dropped by the user (e.g. "Niya_Upper.zip" -> "Niya")
    const outerClean = cleanPatientNameFromFilename(file.name);
    if (outerClean && !isGenericOrTechnicalName(outerClean)) {
      detectedName = outerClean;
    }

    // 2. Scan entry keys to detect stages, arch types, templates, and inner archives
    for (const rawKey of entryKeys) {
      const k = rawKey.replace(/\\/g, "/");
      const lk = k.toLowerCase();
      if (lk.includes("upper") || lk.includes("maxill")) hasUpper = true;
      if (lk.includes("lower") || lk.includes("mandib")) hasLower = true;

      const parts = k.split("/").filter(Boolean);
      const base = parts[parts.length - 1] || "";
      const rawEntry = topEntries[rawKey];

      if (base.toLowerCase().endsWith(".zip") && rawEntry) {
        if (!detectedName) {
          const innerClean = cleanPatientNameFromFilename(base);
          if (innerClean && !isGenericOrTechnicalName(innerClean)) {
            detectedName = innerClean;
          }
        }
        try {
          const innerEntries = fflate.unzipSync(rawEntry);
          for (const rawIk of Object.keys(innerEntries)) {
            const ik = rawIk.replace(/\\/g, "/");
            recordArchivePath(ik);
          }
        } catch {
          // ignore inner zip parse errors
        }
      } else {
        recordArchivePath(k);
      }
    }

    // Normalize 00 template out of treatment stages when >= 1 stages exist
    const hasPositiveStage = Array.from(stages).some((n) => n >= 1);
    if (stages.has(0)) {
      if (hasPositiveStage) {
        stages.delete(0);
      } else {
        stages.delete(0);
        stages.add(1);
        hasUpperTemplate = false;
        hasLowerTemplate = false;
        hasGenericTemplate = false;
      }
    }

    const templateCount =
      (hasUpperTemplate ? 1 : 0) +
      (hasLowerTemplate ? 1 : 0) +
      (!hasUpperTemplate && !hasLowerTemplate && hasGenericTemplate ? 1 : 0);
    const hasDetectedTemplates = templateCount > 0;

    // 3. Secondary Fallback: Only check top-level folder names if outer file name was generic (e.g. "upper.zip")
    // Filters out CAD folders like "00 Segmented", "01 Segmented", "Stage 00", "Models", etc.
    if (!detectedName) {
      for (const rawKey of entryKeys) {
        const k = rawKey.replace(/\\/g, "/");
        const parts = k.split("/").filter(Boolean);
        const firstPart = parts[0];
        if (firstPart && !firstPart.startsWith("__")) {
          const folderClean = cleanPatientNameFromFilename(firstPart);
          if (folderClean && !isGenericOrTechnicalName(folderClean)) {
            detectedName = folderClean;
            break;
          }
        }
      }
    }

    // 4. Arch Fallback: If no arch keywords matched, check outer filename or inspect first mesh geometry
    if (!hasUpper && !hasLower) {
      if (/upper|maxill/i.test(file.name)) {
        hasUpper = true;
      } else if (/lower|mandib/i.test(file.name)) {
        hasLower = true;
      } else {
        for (const [rawKey, rawEntry] of Object.entries(topEntries)) {
          if (rawKey.toLowerCase().endsWith(".obj") && rawEntry) {
            const text = new TextDecoder().decode(rawEntry.slice(0, 100000));
            let minY = Infinity;
            const lines = text.split("\n");
            for (let li = 0; li < Math.min(lines.length, 2000); li++) {
              const l = lines[li]!;
              if (l.startsWith("v ")) {
                const pts = l.trim().split(/\s+/);
                const y = parseFloat(pts[2] || "0");
                if (!isNaN(y) && y < minY) minY = y;
              }
            }
            if (minY !== Infinity) {
              if (minY < -4.0) hasLower = true;
              else hasUpper = true;
              break;
            }
          }
        }
      }
    }

    // If no numbered stages were found, check if there are any valid meshes in the archive
    if (stages.size === 0) {
      const hasMeshes = entryKeys.some((k) => {
        const lk = k.toLowerCase();
        return !k.endsWith("/") && !k.includes("__MACOSX") && (lk.endsWith(".obj") || lk.endsWith(".stl"));
      });
      if (hasMeshes) {
        stages.add(1);
      }
    }

    const totalStages = stages.size || 1;
    const archLabel =
      explicitArch === "upper"
        ? "Upper Arch"
        : explicitArch === "lower"
        ? "Lower Arch"
        : hasUpper && hasLower
        ? "Upper & Lower Arches"
        : hasUpper
        ? "Upper Arch"
        : hasLower
        ? "Lower Arch"
        : "Dental Arch";

    return {
      patientName: detectedName || "",
      totalStages,
      hasUpper,
      hasLower,
      templateCount,
      hasDetectedTemplates,
      summary: `${totalStages} Stages${templateCount > 0 ? ` + ${templateCount} Template${templateCount > 1 ? "s" : ""}` : ""} · ${archLabel}`,
    };
  } catch (err) {
    console.warn("Could not extract zip metadata:", err);
    const outerClean = cleanPatientNameFromFilename(file.name);
    return {
      patientName: outerClean || "",
      totalStages: 1,
      hasUpper: explicitArch === "upper",
      hasLower: explicitArch === "lower",
      templateCount: 0,
      hasDetectedTemplates: false,
      summary: "1 Stage",
    };
  }
}
