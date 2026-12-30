/**
 * 3D Print Preparation and Watertight STL Exporter.
 *
 * Implements:
 * 1. Drain & Vacuum Suction Hole carving on model base.
 * 2. Photopolymer resin post-curing shrinkage scaling (e.g. 100.5%).
 * 3. Individual Binary STL export (.zip archive using fflate).
 * 4. Single Nested Build-Plate STL export for direct 3D printer slicing.
 */

import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  Mesh,
  MeshBasicMaterial,
  Vector3,
} from "three";
import { STLExporter } from "three/examples/jsm/exporters/STLExporter.js";
import { mergeGeometries, mergeVertices } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import * as fflate from "fflate";
import type { DrainHole, PrintPrepConfig, StageBlockoutResult } from "./types";
import { verifyWatertightBlockoutMesh, type BlockoutValidationReport } from "./odc-raycast-blockout";

export interface PrintableMeshVerification {
  readonly passed: boolean;
  readonly report: BlockoutValidationReport;
  readonly summary: string;
}

export interface BlockoutAndScanHealth {
  readonly waxWatertight: boolean;
  readonly waxSummary: string;
  readonly scanNotice: string | null;
  readonly baseReport: BlockoutValidationReport;
}

/**
 * Separates our watertight blockout wax verification from any minor open/non-manifold edges
 * already present inside the original uploaded intraoral scan.
 */
export function verifyBlockoutAndScanHealth(
  baseGeom: BufferGeometry | null,
  waxGeoms: ReadonlyArray<BufferGeometry | null | undefined>,
  pullDir?: Vector3,
): BlockoutAndScanHealth {
  const baseReport = verifyWatertightBlockoutMesh(baseGeom, pullDir);
  let waxOpen = 0;
  let waxNonManifold = 0;
  let waxInverted = 0;
  let waxVol = 0;
  let checkedAnyWax = false;

  for (let i = 0; i < waxGeoms.length; i++) {
    const wg = waxGeoms[i];
    if (!wg) continue;
    const wp = wg.getAttribute("position");
    if (!wp || wp.count < 9) continue;
    checkedAnyWax = true;
    const r = verifyWatertightBlockoutMesh(wg, pullDir);
    waxOpen += r.boundaryEdgeCount;
    waxNonManifold += r.nonManifoldEdgeCount;
    waxInverted += r.invertedFaceCount;
    waxVol += r.signedVolumeMm3;
  }

  const waxWatertight = !checkedAnyWax || (waxOpen === 0 && waxInverted === 0);
  const waxSummary = checkedAnyWax
    ? waxWatertight
      ? `Blockout Wax Watertight (${waxVol.toFixed(0)} mm³, 0 holes, 0 inverted)`
      : `Blockout Wax check: ${waxOpen} open edges, ${waxInverted} inverted faces`
    : baseReport.passed
      ? `Verified Watertight (${baseReport.signedVolumeMm3.toFixed(0)} mm³, 0 holes)`
      : "No active blockout wax layer";

  const scanIssues: string[] = [];
  if (baseReport.boundaryEdgeCount > 0) {
    scanIssues.push(`${baseReport.boundaryEdgeCount} open boundary edges`);
  }
  if (baseReport.nonManifoldEdgeCount > 0) {
    scanIssues.push(`${baseReport.nonManifoldEdgeCount} non-manifold edges`);
  }
  const scanNotice =
    scanIssues.length > 0
      ? `Input scan note: ${scanIssues.join(", ")} inherited from uploaded scan (auto-repaired by slicers)`
      : null;

  return {
    waxWatertight,
    waxSummary,
    scanNotice,
    baseReport,
  };
}

/**
 * Verify-Before-Export gate: validates watertightness, face orientation, and residual undercuts
 * on the printable geometry before binary STL serialization.
 */
export function verifyPrintableStlMesh(
  geometry: BufferGeometry | null,
  pullDir?: Vector3,
): PrintableMeshVerification {
  const report = verifyWatertightBlockoutMesh(geometry, pullDir);
  const issues: string[] = [];
  if (report.boundaryEdgeCount > 0) issues.push(`${report.boundaryEdgeCount} open boundary edges`);
  if (report.nonManifoldEdgeCount > 0) issues.push(`${report.nonManifoldEdgeCount} non-manifold edges`);
  if (report.invertedFaceCount > 0) issues.push(`${report.invertedFaceCount} inverted faces`);
  const summary =
    issues.length === 0
      ? `Verified Watertight (${report.signedVolumeMm3.toFixed(0)} mm³, 0 holes, ${report.residualUndercutPct.toFixed(1)}% residual undercut)`
      : `Mesh check warning: ${issues.join(", ")}`;
  return {
    passed: report.passed,
    report,
    summary,
  };
}

/**
 * Applies shrinkage scaling and punches drain/suction holes into the model geometry.
 */
export function prepareGeometryForPrint(
  geometry: BufferGeometry,
  config: PrintPrepConfig,
): BufferGeometry {
  const prepared = geometry.clone();

  // 1. Photopolymer resin shrinkage compensation
  if (config.shrinkageScalePercent && config.shrinkageScalePercent !== 100.0) {
    const scaleFactor = config.shrinkageScalePercent / 100.0;
    prepared.center(); // Center to scale uniformly
    prepared.scale(scaleFactor, scaleFactor, scaleFactor);
  }

  // 2. Punch base drain / vacuum holes if defined
  if (config.drainHoles && config.drainHoles.length > 0) {
    punchDrainHoles(prepared, config.drainHoles);
  }

  prepared.computeVertexNormals();
  return prepared;
}

/**
 * Indents cylindrical suction/drain wells anchored onto the arch base cut plane.
 */
function punchDrainHoles(geometry: BufferGeometry, holes: DrainHole[]): void {
  const pos = geometry.getAttribute("position");
  if (!pos) return;

  geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  const count = pos.count;
  const vP = new Vector3();

  for (const hole of holes) {
    const center = new Vector3(...hole.position);
    const radius = Math.max(0.5, hole.diameterMm / 2);
    const normal = new Vector3(...hole.normal);
    if (normal.lengthSq() < 1e-6) normal.set(0, 1, 0);
    normal.normalize();

    // Align hole Y reference onto actual arch base plane when default Y=0 was outside bounds
    let baseY = center.y;
    if (box) {
      if (normal.y < 0 && box.max.y - center.y > 4.0) baseY = box.max.y;
      else if (normal.y > 0 && center.y - box.min.y > 4.0) baseY = box.min.y;
    }

    const slabTol = 5.5;
    for (let i = 0; i < count; i++) {
      vP.set(pos.getX(i), pos.getY(i), pos.getZ(i));
      const dyBase = Math.abs(vP.y - baseY);
      if (dyBase > slabTol) continue;

      const radDist = Math.hypot(vP.x - center.x, vP.z - center.z);
      if (radDist <= radius * 1.18) {
        const taper = Math.max(0, 1.0 - radDist / (radius * 1.18));
        const slabFade = 1.0 - dyBase / slabTol;
        const depth = Math.min(3.5, taper * 2.8 * slabFade + (radDist <= radius ? 0.6 : 0));
        pos.setXYZ(
          i,
          vP.x - normal.x * depth,
          vP.y - normal.y * depth,
          vP.z - normal.z * depth,
        );
      }
    }
  }

  pos.needsUpdate = true;
}

/**
 * Exports a single geometry as binary STL bytes.
 */
export function exportBinaryStl(
  geometry: BufferGeometry,
  meshName = "dental_model",
): Uint8Array {
  const exporter = new STLExporter();
  const mesh = new Mesh(geometry, new MeshBasicMaterial());
  mesh.name = meshName;

  const result = exporter.parse(mesh, { binary: true });
  if (result instanceof DataView) {
    return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
  }
  return new Uint8Array(result as ArrayBuffer);
}

/**
 * Combines base+relief mergedGeometry with ALL active blockout wax shells
 * (interproximal wedges, dentition undercuts, gingival relief, and Wax Carver sculpts)
 * and welds microscopic < 0.02 mm seam splits cleanly for STL slicing.
 */
export function buildCombinedPrintableGeometry(st: StageBlockoutResult): BufferGeometry {
  const baseRaw = st.mergedGeometry || st.baseGeometry;
  // Weld microscopic < 0.02 mm unwelded duplicate seam vertices on the base scan cleanly
  let basePrepared: BufferGeometry = baseRaw;
  try {
    const posOnly = new BufferGeometry();
    const bPosAttr = baseRaw.getAttribute("position");
    if (bPosAttr && bPosAttr.count >= 9) {
      posOnly.setAttribute("position", bPosAttr.clone());
      if (baseRaw.getIndex()) posOnly.setIndex(baseRaw.getIndex()!.clone());
      const welded = mergeVertices(posOnly, 0.02);
      posOnly.dispose();
      basePrepared = welded.getIndex() ? welded.toNonIndexed() : welded;
      if (basePrepared !== welded) welded.dispose();
      basePrepared.computeVertexNormals();
    }
  } catch {
    basePrepared = baseRaw.getIndex() ? baseRaw.toNonIndexed() : baseRaw;
  }

  const waxLayers: BufferGeometry[] = [];
  const ip = st.interproximalGeometry ?? st.interproximalOverlayGeometry;
  if (ip) waxLayers.push(ip);
  if (st.undercutGeometry) waxLayers.push(st.undercutGeometry);
  if (!st.mergedGeometry && st.gingivalGeometry) waxLayers.push(st.gingivalGeometry);
  if (st.sculptOverlayGeometry) waxLayers.push(st.sculptOverlayGeometry);

  const chunksPos: Float32Array[] = [];
  const chunksNorm: Array<Float32Array | null> = [];
  let totalFloats = 0;

  const pushGeom = (g: BufferGeometry) => {
    const nonIdx = g.getIndex() ? g.toNonIndexed() : g;
    const p = nonIdx.getAttribute("position");
    if (!p || p.count < 3) {
      if (nonIdx !== g) nonIdx.dispose();
      return;
    }
    const n = nonIdx.getAttribute("normal");
    const pCopy = new Float32Array(p.array as Float32Array);
    const nCopy = n && n.count === p.count ? new Float32Array(n.array as Float32Array) : null;
    chunksPos.push(pCopy);
    chunksNorm.push(nCopy);
    totalFloats += pCopy.length;
    if (nonIdx !== g) nonIdx.dispose();
  };

  pushGeom(basePrepared);
  if (basePrepared !== baseRaw) basePrepared.dispose();
  for (let i = 0; i < waxLayers.length; i++) {
    pushGeom(waxLayers[i]!);
  }

  if (totalFloats === 0) return baseRaw;
  const outPos = new Float32Array(totalFloats);
  const outNorm = new Float32Array(totalFloats);
  let off = 0;
  let allHaveNormals = true;
  for (let i = 0; i < chunksPos.length; i++) {
    const p = chunksPos[i]!;
    outPos.set(p, off);
    const n = chunksNorm[i];
    if (n) outNorm.set(n, off);
    else allHaveNormals = false;
    off += p.length;
  }

  const combined = new BufferGeometry();
  combined.setAttribute("position", new BufferAttribute(outPos, 3));
  combined.setAttribute("normal", new BufferAttribute(outNorm, 3));
  if (!allHaveNormals) {
    combined.computeVertexNormals();
  }
  return combined;
}

/**
 * Creates a single nested build-plate geometry containing multiple stage models
 * neatly arranged in a grid with 5mm spacing.
 */
export function createNestedBuildPlateGeometry(
  stageResults: StageBlockoutResult[],
  printPrep: PrintPrepConfig,
): BufferGeometry | null {
  const preparedGeoms: BufferGeometry[] = [];
  const spacingMm = 6.0;

  // Lay models out in a 2-column or 3-column build plate grid
  const cols = Math.min(3, Math.ceil(Math.sqrt(stageResults.length)));

  let rowMaxDepth = 0;
  let currentX = 0;
  let currentZ = 0;
  let colIndex = 0;

  for (const st of stageResults) {
    const raw = buildCombinedPrintableGeometry(st);
    const geom = prepareGeometryForPrint(raw, printPrep);

    geom.computeBoundingBox();
    const box = geom.boundingBox || new Box3();
    const sizeX = box.max.x - box.min.x;
    const sizeZ = box.max.z - box.min.z;

    // Shift geometry to origin first
    const center = new Vector3();
    box.getCenter(center);
    geom.translate(-center.x, -box.min.y, -center.z);

    // Position in build plate grid
    geom.translate(currentX + sizeX / 2, 0, currentZ + sizeZ / 2);
    preparedGeoms.push(geom);

    colIndex++;
    currentX += sizeX + spacingMm;
    if (sizeZ > rowMaxDepth) rowMaxDepth = sizeZ;

    if (colIndex >= cols) {
      colIndex = 0;
      currentX = 0;
      currentZ += rowMaxDepth + spacingMm;
      rowMaxDepth = 0;
    }
  }

  if (preparedGeoms.length === 0) return null;
  return mergeGeometries(preparedGeoms, false);
}

/**
 * Packages all stage models into a single ZIP file containing binary STLs.
 */
export async function createBatchStlZip(
  patientName: string,
  archName: "Upper" | "Lower" | "Dual",
  stageResults: StageBlockoutResult[],
  printPrep: PrintPrepConfig,
  onProgress?: (current: number, total: number) => void,
): Promise<Blob> {
  const cleanName = patientName.replace(/[^a-zA-Z0-9_-]/g, "_");
  const files: Record<string, Uint8Array> = {};

  const total = stageResults.length;
  for (let i = 0; i < total; i++) {
    const st = stageResults[i]!;
    const pad = String(st.stageNumber).padStart(2, "0");
    const filename = `${cleanName}_${archName}_Stage_${pad}_Blocked.stl`;

    const raw = buildCombinedPrintableGeometry(st);
    const printGeom = prepareGeometryForPrint(raw, printPrep);
    const stlBytes = exportBinaryStl(printGeom, filename);

    files[filename] = stlBytes;
    if (onProgress) onProgress(i + 1, total);
  }

  // Compress into ZIP archive
  const zipped = fflate.zipSync(files, { level: 6 });
  return new Blob([zipped as any], { type: "application/zip" });
}

/**
 * Helper to trigger a browser file download from Blob or bytes.
 */
export function downloadFile(content: Blob | Uint8Array, filename: string): void {
  const blob = content instanceof Blob ? content : new Blob([content as any]);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
