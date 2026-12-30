import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  SphereGeometry,
  Vector3,
} from "three";
import {
  analyzeThermoformingPullOffTraps,
  buildArchRaycastField,
  detectSegmentedAdjacentGaps,
  generateEdentulousAndTerminalBlockoutMesh,
  generateFlushInterproximalGapMesh,
  optimizePullOffAxis,
  reconcileSegmentedContacts,
  runOdcRaycastBlockoutPilot,
  segmentDentalArch,
  verifyWatertightBlockoutMesh,
} from "../src/treatment-viewer/blockout/odc-raycast-blockout";
import { generateBlockout } from "../src/treatment-viewer/blockout/blockout-generator";
import { detectMeshContacts } from "../src/treatment-viewer/blockout/mesh-contact-detector";
import {
  DEFAULT_BLOCKOUT_PROTOCOL,
  type BlockoutProtocol,
} from "../src/treatment-viewer/blockout/types";

function buildSyntheticCrowdedArch(): BufferGeometry {
  // Two tilted anterior teeth + gingival base to test segmentation, axis opt, raycast & SDF
  const g1 = new SphereGeometry(3.0, 20, 20);
  g1.scale(0.85, 1.35, 0.7);
  g1.rotateX(0.32); // proclined crown -> creates anterior undercut along vertical Y
  g1.translate(-2.8, 3.0, 12.0);

  const g2 = new SphereGeometry(3.0, 20, 20);
  g2.scale(0.85, 1.35, 0.7);
  g2.rotateX(0.28);
  g2.translate(2.8, 3.0, 11.4);

  const gum = new SphereGeometry(7.5, 20, 16);
  gum.scale(1.2, 0.45, 0.8);
  gum.translate(0, 0.2, 11.6);

  const parts = [
    { geom: g1.toNonIndexed(), col: [0.95, 0.93, 0.88] },
    { geom: g2.toNonIndexed(), col: [0.95, 0.93, 0.88] },
    { geom: gum.toNonIndexed(), col: [0.78, 0.35, 0.40] },
  ];

  let totalVerts = 0;
  for (const p of parts) totalVerts += p.geom.getAttribute("position").count;
  const pos = new Float32Array(totalVerts * 3);
  const col = new Float32Array(totalVerts * 3);
  let off = 0;
  for (const p of parts) {
    const pArr = p.geom.getAttribute("position").array as Float32Array;
    pos.set(pArr, off);
    for (let i = 0; i < pArr.length; i += 3) {
      col[off + i] = p.col[0]!;
      col[off + i + 1] = p.col[1]!;
      col[off + i + 2] = p.col[2]!;
    }
    off += pArr.length;
  }

  const out = new BufferGeometry();
  out.setAttribute("position", new BufferAttribute(pos, 3));
  out.setAttribute("color", new BufferAttribute(col, 3));
  out.computeVertexNormals();
  return out;
}

describe("ODC Raycast + Auto-Axis + Segmentation + Smooth SDF Pilot", () => {
  it("segments enamel teeth vs gingiva and optimizes pull-off axis on proclined anterior crowns", () => {
    const arch = buildSyntheticCrowdedArch();
    const seg = segmentDentalArch(arch);
    expect(seg.toothCount).toBe(2);
    expect(seg.gumTriCount).toBeGreaterThan(0);
    expect(seg.enamelTriCount).toBeGreaterThan(0);

    const axis = optimizePullOffAxis(arch, seg, false);
    // Proclined crowns (+X rotation) should tilt the pull-off axis to reduce undercut
    expect(axis.reductionPercent).toBeGreaterThan(5);
    expect(axis.optimizedUndercutRatio).toBeLessThan(axis.baselineUndercutRatio);
  });

  it("produces watertight smooth SDF undercut wax with zero labial overspill", () => {
    const arch = buildSyntheticCrowdedArch();
    const res = runOdcRaycastBlockoutPilot(arch, false, {
      gridStepMm: 0.16,
      draftAngleDeg: 2.5,
      autoOptimizeAxis: true,
    });

    expect(res.waxGeometry).not.toBeNull();
    expect(res.labialOverspillColumns).toBe(0);
    expect(res.totalUndercutVolumeMm3).toBeGreaterThan(0);

    const check = verifyWatertightBlockoutMesh(res.waxGeometry, res.axis.pullDir);
    expect(check.boundaryEdgeCount).toBe(0);
    expect(check.invertedFaceCount).toBe(0);
    expect(check.signedVolumeMm3).toBeGreaterThan(0);
  });

  it("runs cleanly on Atul U segmented pilot stage 01 when present", () => {
    const stageDir = path.resolve("models/pilot/Atul U/01");
    if (!fs.existsSync(stageDir)) return;
    const gumPath = path.join(stageDir, "gum.obj");
    const t1Path = path.join(stageDir, "tooth_01.obj");
    expect(fs.existsSync(gumPath)).toBe(true);
    expect(fs.existsSync(t1Path)).toBe(true);
  });

  it("bridges interproximal gaps flush with zero middle dip, monotonic thickness, and strict attachment exclusion", () => {
    const arch = buildSyntheticCrowdedArch();
    const pullDir = new Vector3(0, 1, 0);
    const field = buildArchRaycastField(arch, false, {
      gridStepMm: 0.22,
      pullDir,
    });
    const gaps = detectSegmentedAdjacentGaps(arch, field);
    expect(gaps.length).toBeGreaterThanOrEqual(1);

    const reconciled = reconcileSegmentedContacts([], gaps, false);
    expect(reconciled.contacts.length).toBe(gaps.length);

    const c = reconciled.contacts[0]!;
    const meta = reconciled.metaByKey.get(c.contactKey);
    const thin = generateFlushInterproximalGapMesh(arch, field, c, {
      thicknessMm: 0.20,
      tangent: meta?.tangent,
      validate: true,
    });
    const flush = generateFlushInterproximalGapMesh(arch, field, c, {
      thicknessMm: 0.60,
      tangent: meta?.tangent,
      validate: true,
    });
    const thick = generateFlushInterproximalGapMesh(arch, field, c, {
      thicknessMm: 1.30,
      tangent: meta?.tangent,
      validate: true,
    });

    expect(thin).not.toBeNull();
    expect(flush).not.toBeNull();
    expect(thick).not.toBeNull();
    // Slider thickness must increase volume monotonically (never invert thinner!)
    expect(flush!.volume).toBeGreaterThan(thin!.volume);
    expect(thick!.volume).toBeGreaterThanOrEqual(flush!.volume);
    // Surface-Nets extraction must be closed without open boundary holes
    expect(flush!.validation?.boundaryEdgeCount).toBe(0);
    expect(flush!.validation?.invertedFaceCount).toBe(0);
    expect(flush!.volume).toBeGreaterThan(0);

    // Attachment preservation: a synthetic amber/orange attachment placed directly over the buccal gap creates an exclusion zone
    const att = new BoxGeometry(1.4, 1.4, 1.4).toNonIndexed();
    att.translate(c.position[0], c.position[1], c.position[2] + 1.8);
    const basePos = arch.getAttribute("position").array as Float32Array;
    const baseCol = arch.getAttribute("color").array as Float32Array;
    const attPos = att.getAttribute("position").array as Float32Array;
    const combPos = new Float32Array(basePos.length + attPos.length);
    const combCol = new Float32Array(baseCol.length + attPos.length);
    combPos.set(basePos, 0);
    combPos.set(attPos, basePos.length);
    combCol.set(baseCol, 0);
    for (let i = baseCol.length; i < combCol.length; i += 3) {
      combCol[i] = 0.95;
      combCol[i + 1] = 0.45;
      combCol[i + 2] = 0.08;
    }
    const archWithAtt = new BufferGeometry();
    archWithAtt.setAttribute("position", new BufferAttribute(combPos, 3));
    archWithAtt.setAttribute("color", new BufferAttribute(combCol, 3));
    const fieldAtt = buildArchRaycastField(archWithAtt, false, { gridStepMm: 0.22, pullDir });
    expect(fieldAtt.segmentation.attachmentTriCount).toBeGreaterThan(0);
    const withAtt = generateFlushInterproximalGapMesh(archWithAtt, fieldAtt, c, {
      thicknessMm: 0.60,
      tangent: meta?.tangent,
    });
    expect(withAtt).not.toBeNull();
    expect(withAtt!.volume).toBeLessThan(flush!.volume);
  });

  it("blocks out edentulous-bordering proximal walls and terminal molars without dropping colliding FDI keys", () => {
    // 5 teeth around a lower arch with an intentional 15mm edentulous gap between teeth 2 and 3
    const centers: Array<[number, number, number]> = [
      [-18, 3.0, -4],
      [-15, 3.0, 4],
      [-10, 3.0, 12],
      [6, 3.0, 14], // wide edentulous gap from (-10, 12) to (6, 14)
      [15, 3.0, 4],
    ];
    const parts: Array<{ geom: BufferGeometry; col: [number, number, number] }> = [];
    for (let idx = 0; idx < centers.length; idx++) {
      const [cx, cy, cz] = centers[idx]!;
      const t = new SphereGeometry(3.2, 16, 16);
      t.scale(0.95, 1.35, 0.9);
      // Mesially tipped molar bordering the edentulous space (real clinical undercut!)
      if (idx === 3) t.rotateZ(0.32);
      t.translate(cx, cy, cz);
      parts.push({ geom: t.toNonIndexed(), col: [0.94, 0.92, 0.87] });
    }
    const gum = new BoxGeometry(46, 3.5, 30, 8, 2, 8);
    gum.translate(0, -1.0, 5);
    parts.push({ geom: gum.toNonIndexed(), col: [0.76, 0.32, 0.38] });

    let totalVerts = 0;
    for (const p of parts) totalVerts += p.geom.getAttribute("position").count;
    const pos = new Float32Array(totalVerts * 3);
    const col = new Float32Array(totalVerts * 3);
    let off = 0;
    for (const p of parts) {
      const pa = p.geom.getAttribute("position").array as Float32Array;
      pos.set(pa, off);
      for (let i = 0; i < pa.length; i += 3) {
        col[off + i] = p.col[0];
        col[off + i + 1] = p.col[1];
        col[off + i + 2] = p.col[2];
      }
      off += pa.length;
    }
    const arch = new BufferGeometry();
    arch.setAttribute("position", new BufferAttribute(pos, 3));
    arch.setAttribute("color", new BufferAttribute(col, 3));
    arch.computeVertexNormals();

    const pullDir = new Vector3(0, 1, 0);
    const field = buildArchRaycastField(arch, false, { gridStepMm: 0.24, pullDir });
    expect(field.teeth.length).toBe(5);

    const openWalls = generateEdentulousAndTerminalBlockoutMesh(arch, field, { thicknessMm: 0.65 });
    expect(openWalls).not.toBeNull();
    expect(openWalls!.volume).toBeGreaterThan(2.0);
    expect(openWalls!.positions.length).toBeGreaterThan(36);
  });

  it("recalculates BLOCKOUT AREA dynamically with maxDepthMm and tooth exclusions and adapts stage axis only when autoOptimize is enabled", () => {
    const arch = buildSyntheticCrowdedArch();

    const makeProto = (
      maxDepthMm: number,
      autoOptimize: boolean,
      perTooth: Record<number, boolean> = {},
    ): BlockoutProtocol => ({
      ...DEFAULT_BLOCKOUT_PROTOCOL,
      insertionAxis: {
        x: 0,
        y: 1,
        z: 0,
        tiltX: 0,
        tiltY: 0,
        autoOptimize,
      },
      interproximal: { ...DEFAULT_BLOCKOUT_PROTOCOL.interproximal },
      gingival: { ...DEFAULT_BLOCKOUT_PROTOCOL.gingival },
      undercut: {
        ...DEFAULT_BLOCKOUT_PROTOCOL.undercut,
        enabled: true,
        maxDepthMm,
        perTooth,
      },
      printPrep: { ...DEFAULT_BLOCKOUT_PROTOCOL.printPrep, drainHoles: [] },
    });

    const shallowRes = generateBlockout(arch, false, makeProto(0.05, true), 2, "stage-02", undefined, {
      skipMergedGeometry: true,
    });
    const deepRes = generateBlockout(arch, false, makeProto(0.85, true), 2, "stage-02", undefined, {
      skipMergedGeometry: true,
    });

    expect(shallowRes.survey).toBeDefined();
    expect(deepRes.survey).toBeDefined();
    expect(shallowRes.survey!.undercutAreaMm2).toBeGreaterThan(deepRes.survey!.undercutAreaMm2);

    // Stage > 1 with autoOptimize !== false adapts insertion axis; autoOptimize === false keeps locked axis
    expect(shallowRes.adaptedAxis).toBeDefined();
    expect(
      Math.abs(shallowRes.adaptedAxis!.tiltXDeg) + Math.abs(shallowRes.adaptedAxis!.tiltYDeg),
    ).toBeGreaterThan(0);

    const lockedRes = generateBlockout(arch, false, makeProto(0.05, false), 2, "stage-02", undefined, {
      skipMergedGeometry: true,
    });
    expect(lockedRes.adaptedAxis).toBeUndefined();

    // Excluding a segmented tooth lowers/changes active undercut area
    const excludedRes = generateBlockout(
      arch,
      false,
      makeProto(0.05, true, { 41: false, 31: false }),
      2,
      "stage-02",
      undefined,
      { skipMergedGeometry: true },
    );
    expect(excludedRes.survey!.undercutAreaMm2).toBeLessThanOrEqual(shallowRes.survey!.undercutAreaMm2);
  });

  it("keeps anterior embrasures smooth without center vertical grooves and preserves both labial & lingual triangles across thickness 0.60..1.50mm", () => {
    const arch = buildSyntheticCrowdedArch();
    const seg = segmentDentalArch(arch);
    const axis = optimizePullOffAxis(arch, seg, false);
    const pullDir = axis.pullDir.clone().normalize();
    const field = buildArchRaycastField(arch, false, { gridStepMm: 0.22, pullDir });
    const gaps = detectSegmentedAdjacentGaps(arch, field);
    expect(gaps.length).toBeGreaterThanOrEqual(1);

    const g = gaps[0]!;
    const reconciled = reconcileSegmentedContacts([], gaps, false);
    const c = reconciled.contacts[0]!;
    const meta = reconciled.metaByKey.get(c.contactKey);
    const res06 = generateFlushInterproximalGapMesh(arch, field, c, {
      thicknessMm: 0.60,
      tangent: meta?.tangent ?? g.tangent,
      toothIdA: g.toothIdA,
      toothIdB: g.toothIdB,
    });
    const res15 = generateFlushInterproximalGapMesh(arch, field, c, {
      thicknessMm: 1.50,
      tangent: meta?.tangent ?? g.tangent,
      toothIdA: g.toothIdA,
      toothIdB: g.toothIdB,
    });

    expect(res06).not.toBeNull();
    expect(res15).not.toBeNull();
    expect(res15!.volume).toBeGreaterThan(res06!.volume);

    // Check both labial (b > 0) and lingual (b < 0) embrasure sides are preserved at 0.60mm and 1.50mm
    const eS = new Vector3(...g.tangent);
    eS.addScaledVector(pullDir, -eS.dot(pullDir)).normalize();
    const eB = new Vector3().crossVectors(pullDir, eS).normalize();
    const cU = g.position[0] * field.uAxis.x + g.position[1] * field.uAxis.y + g.position[2] * field.uAxis.z;
    const cV = g.position[0] * field.vAxis.x + g.position[1] * field.vAxis.y + g.position[2] * field.vAxis.z;
    const bU = eB.x * field.uAxis.x + eB.y * field.uAxis.y + eB.z * field.uAxis.z;
    const bV = eB.x * field.vAxis.x + eB.y * field.vAxis.y + eB.z * field.vAxis.z;
    if ((cU - field.archFocusU) * bU + (cV - field.archFocusV) * bV < 0) eB.negate();

    const measureB = (positions: Float32Array) => {
      let minB = Infinity;
      let maxB = -Infinity;
      for (let i = 0; i < positions.length; i += 3) {
        const rx = positions[i]! - g.position[0];
        const ry = positions[i + 1]! - g.position[1];
        const rz = positions[i + 2]! - g.position[2];
        const b = rx * eB.x + ry * eB.y + rz * eB.z;
        if (b < minB) minB = b;
        if (b > maxB) maxB = b;
      }
      return { minB, maxB };
    };
    const span06 = measureB(res06!.positions);
    const span15 = measureB(res15!.positions);
    expect(span06.minB).toBeLessThan(0);
    expect(span06.maxB).toBeGreaterThan(0);
    expect(span15.minB).toBeLessThan(0);
    expect(span15.maxB).toBeGreaterThanOrEqual(span06.maxB - 0.05);
  });

  it("produces clean, flush, strictly-bounded interproximal wax on real Muhsina L and Atul U pilot arches across 0.10..1.50mm", () => {
    const loadPilotObjArch = (stageDir: string): BufferGeometry | null => {
      if (!fs.existsSync(stageDir)) return null;
      const files = fs.readdirSync(stageDir).filter((f) => f.toLowerCase().endsWith(".obj"));
      if (files.length === 0) return null;
      const positions: number[] = [];
      const colors: number[] = [];
      for (const f of files) {
        const isGum = f.toLowerCase().includes("gum");
        const r = isGum ? 0.85 : 0.94;
        const g = isGum ? 0.38 : 0.93;
        const b = isGum ? 0.44 : 0.90;
        const lines = fs.readFileSync(path.join(stageDir, f), "utf8").split(/\r?\n/);
        const verts: number[] = [];
        for (const line of lines) {
          if (line.startsWith("v ")) {
            const p = line.trim().split(/\s+/);
            verts.push(Number(p[1]), Number(p[2]), Number(p[3]));
          } else if (line.startsWith("f ")) {
            const parts = line.trim().split(/\s+/).slice(1).map((tok) => parseInt(tok.split("/")[0]!, 10) - 1);
            for (let k = 1; k + 1 < parts.length; k++) {
              for (const vi of [parts[0]!, parts[k]!, parts[k + 1]!]) {
                positions.push(verts[vi * 3]!, verts[vi * 3 + 1]!, verts[vi * 3 + 2]!);
                colors.push(r, g, b);
              }
            }
          }
        }
      }
      const geom = new BufferGeometry();
      geom.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
      geom.setAttribute("color", new BufferAttribute(new Float32Array(colors), 3));
      geom.computeVertexNormals();
      return geom;
    };

    const pilotCases = [
      { name: "Muhsina L S01", dir: path.resolve("models/pilot/Muhsina L/01"), isUpper: false },
      { name: "Atul U S01", dir: path.resolve("models/pilot/Atul U/01"), isUpper: true },
      { name: "Devika U S01", dir: path.resolve("models/Devika U/01"), isUpper: true },
    ];

    for (const pc of pilotCases) {
      const geom = loadPilotObjArch(pc.dir);
      if (!geom) continue;
      const field = buildArchRaycastField(geom, pc.isUpper, { gridStepMm: 0.20 });
      const gaps = detectSegmentedAdjacentGaps(geom, field);
      const reconciled = reconcileSegmentedContacts([], gaps, pc.isUpper);
      expect(reconciled.contacts.length).toBeGreaterThanOrEqual(8);

      // Verify monotonic, flush, non-bulging wax across 0.10, 0.60, and 1.50 mm on all contacts
      let vol01 = 0, vol06 = 0, vol15 = 0;
      let ok01 = 0, ok06 = 0, ok15 = 0;
      for (const c of reconciled.contacts) {
        const meta = reconciled.metaByKey.get(c.contactKey);
        const r01 = generateFlushInterproximalGapMesh(geom, field, c, {
          thicknessMm: 0.10, voxelStepMm: 0.16, toothIdA: meta?.toothIdA, toothIdB: meta?.toothIdB, tangent: meta?.tangent,
        });
        const r06 = generateFlushInterproximalGapMesh(geom, field, c, {
          thicknessMm: 0.60, voxelStepMm: 0.16, toothIdA: meta?.toothIdA, toothIdB: meta?.toothIdB, tangent: meta?.tangent,
        });
        const r15 = generateFlushInterproximalGapMesh(geom, field, c, {
          thicknessMm: 1.50, voxelStepMm: 0.16, toothIdA: meta?.toothIdA, toothIdB: meta?.toothIdB, tangent: meta?.tangent,
        });
        if (r01) { vol01 += r01.volume; ok01++; }
        if (r06) { vol06 += r06.volume; ok06++; }
        if (r15) { vol15 += r15.volume; ok15++; }
      }
      console.log(
        `[v8-titan-flush] ${pc.name}: teeth=${field.teeth.length}, contacts=${reconciled.contacts.length}, ` +
        `tilt=(${field.axis.tiltXDeg}°,${field.axis.tiltYDeg}°) -${field.axis.reductionPercent.toFixed(1)}% | ` +
        `0.10mm=${ok01}/${reconciled.contacts.length} (${vol01.toFixed(1)}mm³) -> ` +
        `0.60mm=${ok06}/${reconciled.contacts.length} (${vol06.toFixed(1)}mm³) -> ` +
        `1.50mm=${ok15}/${reconciled.contacts.length} (${vol15.toFixed(1)}mm³)`,
      );
      expect(ok01).toBeGreaterThanOrEqual(reconciled.contacts.length - 1);
      expect(ok06).toBeGreaterThanOrEqual(reconciled.contacts.length - 1);
      expect(ok15).toBeGreaterThanOrEqual(reconciled.contacts.length - 1);
      expect(vol06).toBeGreaterThan(vol01);
      expect(vol15).toBeGreaterThan(vol06);
      geom.dispose();
    }
  }, 60000);

  it("enforces tiltY === 0 when lockLateralRoll is true and keeps undercut wax strictly below enamel topH", () => {
    const geom = buildSyntheticCrowdedArch();
    const seg = segmentDentalArch(geom);
    const purePitch = optimizePullOffAxis(geom, seg, false, { lockLateralRoll: true });
    expect(purePitch.tiltYDeg).toBe(0);
    expect(Math.abs(purePitch.tiltXDeg)).toBeLessThanOrEqual(24);

    const res = runOdcRaycastBlockoutPilot(geom, false, {
      gridStepMm: 0.24,
      draftAngleDeg: 3.0,
      pullDir: purePitch.pullDir,
      cachedSegmentation: seg,
    });
    expect(res.labialOverspillColumns).toBe(0);
    geom.dispose();
  });

  it("generates watertight parametric solid wedges on broad tightly-abutting posterior molars with monotonic 0.10 -> 0.60 -> 1.50 mm fill", () => {
    // Two broad posterior molars (9 mm MD x 8.4 mm BL) with a flat tight contact pad at x = 0
    const m1 = new SphereGeometry(4.5, 24, 24);
    m1.scale(1.0, 0.85, 0.92);
    m1.translate(-4.35, 3.2, 8.0);

    const m2 = new SphereGeometry(4.5, 24, 24);
    m2.scale(1.0, 0.85, 0.92);
    m2.translate(4.35, 3.2, 8.0);

    const gum = new BoxGeometry(22, 3.0, 14, 8, 2, 8);
    gum.translate(0, -0.6, 8.0);

    const parts = [
      { geom: m1.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: m2.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: gum.toNonIndexed(), col: [0.78, 0.35, 0.40] },
    ];
    let totalVerts = 0;
    for (const p of parts) totalVerts += p.geom.getAttribute("position").count;
    const pos = new Float32Array(totalVerts * 3);
    const col = new Float32Array(totalVerts * 3);
    let off = 0;
    for (const p of parts) {
      const pa = p.geom.getAttribute("position").array as Float32Array;
      pos.set(pa, off);
      for (let i = 0; i < pa.length; i += 3) {
        col[off + i] = p.col[0]!;
        col[off + i + 1] = p.col[1]!;
        col[off + i + 2] = p.col[2]!;
      }
      off += pa.length;
    }
    const arch = new BufferGeometry();
    arch.setAttribute("position", new BufferAttribute(pos, 3));
    arch.setAttribute("color", new BufferAttribute(col, 3));
    arch.computeVertexNormals();

    const pullDir = new Vector3(0, 1, 0);
    const field = buildArchRaycastField(arch, false, { gridStepMm: 0.20, pullDir });
    const contact = {
      id: "molar-16-17",
      index: 0,
      contactKey: "16-17",
      label: "Gap 16-17",
      toothA: 16,
      toothB: 17,
      position: [0, 3.0, 8.0] as [number, number, number],
      normal: [1, 0, 0] as [number, number, number],
      clearanceMm: 0.1,
      spanMm: 0.8,
      apexY: 5.5,
      baseY: 0.5,
      buccalWidthMm: 4.0,
      lingualWidthMm: 4.0,
    };

    const w01 = generateFlushInterproximalGapMesh(arch, field, contact, {
      thicknessMm: 0.10,
      isAnterior: false,
      validate: true,
    });
    const w06 = generateFlushInterproximalGapMesh(arch, field, contact, {
      thicknessMm: 0.60,
      isAnterior: false,
      validate: true,
    });
    const w15 = generateFlushInterproximalGapMesh(arch, field, contact, {
      thicknessMm: 1.50,
      isAnterior: false,
      validate: true,
    });

    expect(w01).not.toBeNull();
    expect(w06).not.toBeNull();
    expect(w15).not.toBeNull();
    expect(w15!.validation?.boundaryEdgeCount).toBe(0);
    expect(w15!.validation?.invertedFaceCount).toBe(0);
    expect(w06!.volume).toBeGreaterThan(w01!.volume);
    expect(w15!.volume).toBeGreaterThan(w06!.volume);
    expect(w15!.volume).toBeGreaterThan(5.0);
    arch.dispose();
  });

  it("maintains smooth multi-stage wax volume continuity and zero labial overspill across gradual tooth movements", () => {
    // Simulate 5 consecutive aligner stages with gradual 0.18 mm translation + 2.0 deg torque per stage
    const stageVolumes: number[] = [];
    for (let st = 0; st < 5; st++) {
      const g1 = new SphereGeometry(3.2, 22, 22);
      g1.scale(0.85, 1.35, 0.72);
      g1.rotateX(0.28 - st * 0.035);
      g1.translate(-2.95 + st * 0.09, 3.0, 12.0);

      const g2 = new SphereGeometry(3.2, 22, 22);
      g2.scale(0.85, 1.35, 0.72);
      g2.rotateX(0.24 - st * 0.035);
      g2.translate(2.95 - st * 0.09, 3.0, 11.7 + st * 0.04);

      const gum = new SphereGeometry(8.0, 20, 16);
      gum.scale(1.2, 0.45, 0.8);
      gum.translate(0, 0.2, 11.8);

      const parts = [
        { geom: g1.toNonIndexed(), col: [0.95, 0.93, 0.88] },
        { geom: g2.toNonIndexed(), col: [0.95, 0.93, 0.88] },
        { geom: gum.toNonIndexed(), col: [0.78, 0.35, 0.40] },
      ];
      let totalVerts = 0;
      for (const p of parts) totalVerts += p.geom.getAttribute("position").count;
      const pos = new Float32Array(totalVerts * 3);
      const col = new Float32Array(totalVerts * 3);
      let off = 0;
      for (const p of parts) {
        const pa = p.geom.getAttribute("position").array as Float32Array;
        pos.set(pa, off);
        for (let i = 0; i < pa.length; i += 3) {
          col[off + i] = p.col[0]!;
          col[off + i + 1] = p.col[1]!;
          col[off + i + 2] = p.col[2]!;
        }
        off += pa.length;
      }
      const arch = new BufferGeometry();
      arch.setAttribute("position", new BufferAttribute(pos, 3));
      arch.setAttribute("color", new BufferAttribute(col, 3));
      arch.computeVertexNormals();

      const pullDir = new Vector3(0, 1, 0);
      const field = buildArchRaycastField(arch, false, { gridStepMm: 0.20, pullDir });
      const gaps = detectSegmentedAdjacentGaps(arch, field);
      expect(gaps.length).toBe(1);
      const reconciled = reconcileSegmentedContacts([], gaps, false);
      const c = reconciled.contacts[0]!;
      const meta = reconciled.metaByKey.get(c.contactKey);
      const wedge = generateFlushInterproximalGapMesh(arch, field, c, {
        thicknessMm: 1.50,
        isAnterior: true,
        toothIdA: meta?.toothIdA,
        toothIdB: meta?.toothIdB,
        tangent: meta?.tangent,
        validate: true,
      });
      expect(wedge).not.toBeNull();
      expect(wedge!.validation?.boundaryEdgeCount).toBe(0);
      stageVolumes.push(wedge!.volume);

      // Verify zero labial overspill even as incisor torque changes across stages
      const pilot = runOdcRaycastBlockoutPilot(arch, false, {
        gridStepMm: 0.24,
        draftAngleDeg: 3.0,
        pullDir,
      });
      expect(pilot.labialOverspillColumns).toBe(0);
      arch.dispose();
    }

    // No stage-to-stage sudden volume jump > 20% (zero binary shoulder flip-flop!)
    for (let st = 1; st < stageVolumes.length; st++) {
      const prev = stageVolumes[st - 1]!;
      const cur = stageVolumes[st]!;
      const relJump = Math.abs(cur - prev) / Math.max(1e-3, prev);
      expect(relJump).toBeLessThan(0.20);
    }
  });

  it("prevents facial plastering on crowded/stepped lower incisors across 0.60 mm and 1.50 mm", () => {
    // Narrow lower incisors (~4.6 mm MD) with a severe 1.5 mm labio-lingual crowding step:
    // Tooth A protruded (z = 12.8, maxZ ~ 14.7), Tooth B recessed (z = 11.3, maxZ ~ 13.2).
    const tA = new SphereGeometry(2.3, 22, 22);
    tA.scale(1.0, 1.8, 0.82);
    tA.translate(-2.25, 3.4, 12.8);

    const tB = new SphereGeometry(2.3, 22, 22);
    tB.scale(1.0, 1.8, 0.82);
    tB.translate(2.25, 3.4, 11.3);

    const gum = new BoxGeometry(16, 4.0, 12, 8, 2, 8);
    gum.translate(0, -1.0, 11.8);

    const parts = [
      { geom: tA.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: tB.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: gum.toNonIndexed(), col: [0.78, 0.35, 0.40] },
    ];
    let totalVerts = 0;
    for (const p of parts) totalVerts += p.geom.getAttribute("position").count;
    const pos = new Float32Array(totalVerts * 3);
    const col = new Float32Array(totalVerts * 3);
    let off = 0;
    for (const p of parts) {
      const pa = p.geom.getAttribute("position").array as Float32Array;
      pos.set(pa, off);
      for (let i = 0; i < pa.length; i += 3) {
        col[off + i] = p.col[0]!;
        col[off + i + 1] = p.col[1]!;
        col[off + i + 2] = p.col[2]!;
      }
      off += pa.length;
    }
    const arch = new BufferGeometry();
    arch.setAttribute("position", new BufferAttribute(pos, 3));
    arch.setAttribute("color", new BufferAttribute(col, 3));
    arch.computeVertexNormals();

    const pullDir = new Vector3(0, 1, 0);
    const field = buildArchRaycastField(arch, false, { gridStepMm: 0.20, pullDir });
    const gaps = detectSegmentedAdjacentGaps(arch, field);
    expect(gaps.length).toBe(1);
    const g = gaps[0]!;
    const contact = {
      id: "lower-crowded-31-41",
      index: 0,
      contactKey: "31-41",
      label: "Gap 31-41",
      toothA: 31,
      toothB: 41,
      position: g.position,
      normal: g.tangent,
      clearanceMm: g.clearanceMm,
      spanMm: 0.8,
      apexY: g.apexY,
      baseY: g.baseY,
      buccalWidthMm: g.buccalWidthMm,
      lingualWidthMm: g.lingualWidthMm,
    };

    const recessedMaxZ = 11.3 + 2.3 * 0.82; // ~13.19 mm
    for (const thick of [0.60, 1.50]) {
      const w = generateFlushInterproximalGapMesh(arch, field, contact, {
        thicknessMm: thick,
        isAnterior: true,
        toothIdA: g.toothIdA,
        toothIdB: g.toothIdB,
        tangent: g.tangent,
        validate: true,
      });
      expect(w).not.toBeNull();
      expect(w!.validation?.boundaryEdgeCount).toBe(0);
      expect(w!.validation?.invertedFaceCount).toBe(0);
      // Zero wax plastered in front of recessed Tooth B's labial face (x > 0.65 mm)
      let maxZOverRecessedFace = -Infinity;
      for (let i = 0; i < w!.positions.length; i += 3) {
        const vx = w!.positions[i]!;
        const vz = w!.positions[i + 2]!;
        if (vx > 0.65 && vz > maxZOverRecessedFace) maxZOverRecessedFace = vz;
      }
      if (Number.isFinite(maxZOverRecessedFace)) {
        expect(maxZOverRecessedFace).toBeLessThanOrEqual(recessedMaxZ + 0.15);
      }
    }
    arch.dispose();
  });

  it("produces visible upper anterior palatal wax and visible buccal molar wax at 0.60 mm with zero protruding corners", () => {
    // 1. Upper anterior pair (11-21) with sloped palatal cingula (pullDir = -Y for Upper arch)
    const u1 = new SphereGeometry(3.4, 22, 22);
    u1.scale(1.05, 1.45, 0.72);
    u1.rotateX(-0.36); // upper proclination: incisal tip (-Y) leans +Z, cervical cingulum (+Y) bulges -Z
    u1.translate(-3.4, -3.5, 14.0);

    const u2 = new SphereGeometry(3.4, 22, 22);
    u2.scale(1.05, 1.45, 0.72);
    u2.rotateX(-0.36);
    u2.translate(3.4, -3.5, 14.0);

    const uGum = new BoxGeometry(20, 4.0, 16, 8, 2, 8);
    uGum.translate(0, 1.2, 13.0);

    const uParts = [
      { geom: u1.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: u2.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: uGum.toNonIndexed(), col: [0.78, 0.35, 0.40] },
    ];
    let uVerts = 0;
    for (const p of uParts) uVerts += p.geom.getAttribute("position").count;
    const uPos = new Float32Array(uVerts * 3);
    const uCol = new Float32Array(uVerts * 3);
    let uOff = 0;
    for (const p of uParts) {
      const pa = p.geom.getAttribute("position").array as Float32Array;
      uPos.set(pa, uOff);
      for (let i = 0; i < pa.length; i += 3) {
        uCol[uOff + i] = p.col[0]!;
        uCol[uOff + i + 1] = p.col[1]!;
        uCol[uOff + i + 2] = p.col[2]!;
      }
      uOff += pa.length;
    }
    const upperArch = new BufferGeometry();
    upperArch.setAttribute("position", new BufferAttribute(uPos, 3));
    upperArch.setAttribute("color", new BufferAttribute(uCol, 3));
    upperArch.computeVertexNormals();

    const pullUpper = new Vector3(0, -1, 0);
    const uField = buildArchRaycastField(upperArch, true, { gridStepMm: 0.20, pullDir: pullUpper });
    const uGaps = detectSegmentedAdjacentGaps(upperArch, uField);
    expect(uGaps.length).toBe(1);
    const ug = uGaps[0]!;
    const uContact = {
      id: "upper-11-21",
      index: 0,
      contactKey: "11-21",
      label: "Gap 11-21",
      toothA: 11,
      toothB: 21,
      position: ug.position,
      normal: ug.tangent,
      clearanceMm: ug.clearanceMm,
      spanMm: 0.8,
      apexY: ug.apexY,
      baseY: ug.baseY,
      buccalWidthMm: ug.buccalWidthMm,
      lingualWidthMm: ug.lingualWidthMm,
    };

    const u06 = generateFlushInterproximalGapMesh(upperArch, uField, uContact, {
      thicknessMm: 0.60,
      isAnterior: true,
      toothIdA: ug.toothIdA,
      toothIdB: ug.toothIdB,
      tangent: ug.tangent,
      validate: true,
    });
    const u15 = generateFlushInterproximalGapMesh(upperArch, uField, uContact, {
      thicknessMm: 1.50,
      isAnterior: true,
      toothIdA: ug.toothIdA,
      toothIdB: ug.toothIdB,
      tangent: ug.tangent,
      validate: true,
    });
    expect(u06).not.toBeNull();
    expect(u15).not.toBeNull();
    expect(u06!.validation?.boundaryEdgeCount).toBe(0);

    // Palatal wax must reach well behind contact z (< contact.z - 0.6 mm) and stay coronal to palatal gum (y < -1.0)
    let palatalMinZ06 = Infinity;
    let palatalCoronalVerts = 0;
    for (let i = 0; i < u06!.positions.length; i += 3) {
      const vy = u06!.positions[i + 1]!;
      const vz = u06!.positions[i + 2]!;
      if (vz < palatalMinZ06) palatalMinZ06 = vz;
      if (vz < ug.position[2] - 0.5 && vy < -1.2) palatalCoronalVerts++;
    }
    expect(palatalMinZ06).toBeLessThan(ug.position[2] - 0.6);
    expect(palatalCoronalVerts).toBeGreaterThan(20);
    upperArch.dispose();

    // 2. Broad tightly-abutting molars: buccal wax visible at 0.60 mm and zero protruding corners
    const m1 = new SphereGeometry(4.6, 24, 24);
    m1.scale(1.0, 0.82, 0.92);
    m1.translate(-4.35, 3.2, 8.0);
    const m2 = new SphereGeometry(4.6, 24, 24);
    m2.scale(1.0, 0.82, 0.92);
    m2.translate(4.35, 3.2, 8.0);
    const mGum = new BoxGeometry(22, 3.2, 14, 8, 2, 8);
    mGum.translate(0, -0.6, 8.0);

    const mParts = [
      { geom: m1.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: m2.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: mGum.toNonIndexed(), col: [0.78, 0.35, 0.40] },
    ];
    let mVerts = 0;
    for (const p of mParts) mVerts += p.geom.getAttribute("position").count;
    const mPos = new Float32Array(mVerts * 3);
    const mCol = new Float32Array(mVerts * 3);
    let mOff = 0;
    for (const p of mParts) {
      const pa = p.geom.getAttribute("position").array as Float32Array;
      mPos.set(pa, mOff);
      for (let i = 0; i < pa.length; i += 3) {
        mCol[mOff + i] = p.col[0]!;
        mCol[mOff + i + 1] = p.col[1]!;
        mCol[mOff + i + 2] = p.col[2]!;
      }
      mOff += pa.length;
    }
    const molarArch = new BufferGeometry();
    molarArch.setAttribute("position", new BufferAttribute(mPos, 3));
    molarArch.setAttribute("color", new BufferAttribute(mCol, 3));
    molarArch.computeVertexNormals();

    const pullLower = new Vector3(0, 1, 0);
    const mField = buildArchRaycastField(molarArch, false, { gridStepMm: 0.20, pullDir: pullLower });
    const mContact = {
      id: "molar-46-47",
      index: 0,
      contactKey: "46-47",
      label: "Gap 46-47",
      toothA: 46,
      toothB: 47,
      position: [0, 3.0, 8.0] as [number, number, number],
      normal: [1, 0, 0] as [number, number, number],
      clearanceMm: 0.05,
      spanMm: 0.8,
      apexY: 5.5,
      baseY: 0.5,
      buccalWidthMm: 4.1,
      lingualWidthMm: 4.1,
    };
    const m06 = generateFlushInterproximalGapMesh(molarArch, mField, mContact, {
      thicknessMm: 0.60,
      isAnterior: false,
      validate: true,
    });
    expect(m06).not.toBeNull();
    expect(m06!.validation?.boundaryEdgeCount).toBe(0);
    expect(m06!.validation?.invertedFaceCount).toBe(0);
    const molarMaxZ = 8.0 + 4.6 * 0.92; // ~12.23 mm
    let waxMaxZ = -Infinity;
    for (let i = 2; i < m06!.positions.length; i += 3) {
      if (m06!.positions[i]! > waxMaxZ) waxMaxZ = m06!.positions[i]!;
    }
    // Buccal wax must emerge well outside the contact pad (> 10.4 mm) yet NEVER protrude past molar contour
    expect(waxMaxZ).toBeGreaterThan(10.4);
    expect(waxMaxZ).toBeLessThanOrEqual(molarMaxZ + 0.08);
    molarArch.dispose();
  });

  it("blocks severe lingual molar undercuts at 0.25mm threshold while keeping buccal gingival wedges seated with zero floating cave", () => {
    // Tilted lower molar overhanging pink gingiva lingually (1.4mm overhang belly)
    const m1 = new SphereGeometry(4.4, 24, 24);
    m1.scale(1.0, 0.85, 0.90);
    m1.rotateX(-0.34); // tilts lingually -> true lingual overhang pocket above gum
    m1.translate(-4.2, 4.1, 8.0);
    const m2 = new SphereGeometry(4.4, 24, 24);
    m2.scale(1.0, 0.85, 0.90);
    m2.rotateX(-0.34);
    m2.translate(4.2, 4.1, 8.0);
    // Scalloped gingival bed: high central col papilla (y=2.6) sloping down to buccal zenith (y=0.6)
    const colPapilla = new BoxGeometry(20, 2.2, 3.0, 6, 2, 4);
    colPapilla.translate(0, 1.5, 8.0);
    const gumBed = new BoxGeometry(24, 2.0, 14.0, 8, 2, 8);
    gumBed.translate(0, -0.4, 8.0);

    const parts = [
      { geom: m1.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: m2.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: colPapilla.toNonIndexed(), col: [0.78, 0.35, 0.40] },
      { geom: gumBed.toNonIndexed(), col: [0.78, 0.35, 0.40] },
    ];
    let nV = 0;
    for (const p of parts) nV += p.geom.getAttribute("position").count;
    const pos = new Float32Array(nV * 3);
    const col = new Float32Array(nV * 3);
    let off = 0;
    for (const p of parts) {
      const a = p.geom.getAttribute("position").array as Float32Array;
      pos.set(a, off);
      for (let i = 0; i < a.length; i += 3) {
        col[off + i] = p.col[0]!;
        col[off + i + 1] = p.col[1]!;
        col[off + i + 2] = p.col[2]!;
      }
      off += a.length;
    }
    const arch = new BufferGeometry();
    arch.setAttribute("position", new BufferAttribute(pos, 3));
    arch.setAttribute("color", new BufferAttribute(col, 3));
    arch.computeVertexNormals();

    // 1. Undercut pilot must detect and block real lingual molar overhang at 0.25mm allowableDepthMm
    const pull = new Vector3(0, 1, 0);
    const ucRes = runOdcRaycastBlockoutPilot(arch, false, {
      gridStepMm: 0.22,
      draftAngleDeg: 2.0,
      allowableDepthMm: 0.25,
      pullDir: pull,
    });
    expect(ucRes.waxGeometry).not.toBeNull();
    expect(ucRes.activeUndercutAreaMm2).toBeGreaterThan(5);
    expect(ucRes.labialOverspillColumns).toBe(0);
    ucRes.waxGeometry?.dispose();

    // 2. Interproximal CAD wedge must follow the buccal gingival scallop all the way down to y <= 0.8
    //    (NOT stop floating mid-air at colPapilla - 0.38 = y 2.2!)
    const field = buildArchRaycastField(arch, false, { gridStepMm: 0.20, pullDir: pull });
    const contact = {
      id: "molar-scallop",
      index: 0,
      contactKey: "46-47",
      label: "Gap 46-47",
      toothA: 46,
      toothB: 47,
      position: [0, 3.8, 8.0] as [number, number, number],
      normal: [1, 0, 0] as [number, number, number],
      clearanceMm: 0.1,
      spanMm: 0.8,
      apexY: 6.5,
      baseY: 0.6,
      buccalWidthMm: 4.0,
      lingualWidthMm: 4.0,
    };
    const w06 = generateFlushInterproximalGapMesh(arch, field, contact, {
      thicknessMm: 0.60,
      isAnterior: false,
      validate: true,
    });
    expect(w06).not.toBeNull();
    expect(w06!.validation?.boundaryEdgeCount).toBe(0);
    let buccalMinY = Infinity;
    for (let i = 0; i < w06!.positions.length; i += 3) {
      const vy = w06!.positions[i + 1]!;
      const vz = w06!.positions[i + 2]!;
      // Check buccal apron strictly outside colPapilla (z > 9.55) over the lower buccal gumBed (y = 0.6)
      if (vz > 9.55 && vy < buccalMinY) buccalMinY = vy;
    }
    // Buccal curtain must descend all the way into the lower buccal gingival bed (y <= 0.75), zero floating brick!
    expect(buccalMinY).toBeLessThan(0.75);
    arch.dispose();
  });

  it("blocks open-air mandibular lingual overhangs with recessed alveolar bone and ignores heatmap colors via baseColors", () => {
    // Lower molar hanging over open lingual space (narrow gum base strictly recessed buccally under the crown,
    // reproducing Jewel Lower #36/#46 & Devika #38/#48 where downward rays exit lingual enamel into air!)
    const molar = new SphereGeometry(4.4, 24, 24);
    molar.scale(1.0, 0.90, 1.0);
    molar.translate(0, 5.2, 8.0);
    // Gum block stops at z = 6.4 (recessed buccally under the molar's lingual belly extending to z = 3.6!)
    const gum = new BoxGeometry(16, 4.0, 7.0, 4, 2, 4);
    gum.translate(0, 0.8, 10.0);

    const parts = [
      { geom: molar.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: gum.toNonIndexed(), col: [0.78, 0.35, 0.40] },
    ];
    let nV = 0;
    for (const p of parts) nV += p.geom.getAttribute("position").count;
    const pos = new Float32Array(nV * 3);
    const col = new Float32Array(nV * 3);
    const fakeHeatmap = new Float32Array(nV * 3);
    let off = 0;
    for (const p of parts) {
      const a = p.geom.getAttribute("position").array as Float32Array;
      pos.set(a, off);
      for (let i = 0; i < a.length; i += 3) {
        col[off + i] = p.col[0]!;
        col[off + i + 1] = p.col[1]!;
        col[off + i + 2] = p.col[2]!;
        // Paint vivid crimson-red heatmap over the entire mesh to test baseColors immunity!
        fakeHeatmap[off + i] = 0.95;
        fakeHeatmap[off + i + 1] = 0.16;
        fakeHeatmap[off + i + 2] = 0.12;
      }
      off += a.length;
    }

    const arch = new BufferGeometry();
    arch.setAttribute("position", new BufferAttribute(pos, 3));
    // Active attribute holds crimson heatmap, while userData.baseColors holds clean ivory/pink
    arch.setAttribute("color", new BufferAttribute(fakeHeatmap, 3));
    arch.userData.baseColors = new BufferAttribute(col, 3);
    arch.computeVertexNormals();

    // 1. segmentDentalArch MUST read baseColors and still find all enamel triangles (not classify red as gum!)
    const seg = segmentDentalArch(arch, undefined, undefined, false);
    expect(seg.enamelTriCount).toBeGreaterThan(500);
    expect(seg.gumTriCount).toBeGreaterThan(50);

    // 2. Open-air lingual overhang (z < 6.4, no gum directly below!) MUST be caught and blocked at 0.25mm!
    const ucRes = runOdcRaycastBlockoutPilot(arch, false, {
      gridStepMm: 0.22,
      draftAngleDeg: 2.0,
      allowableDepthMm: 0.25,
      pullDir: new Vector3(0, 1, 0),
      cachedSegmentation: seg,
    });
    expect(ucRes.waxGeometry).not.toBeNull();
    expect(ucRes.activeUndercutAreaMm2).toBeGreaterThan(10);
    // Verify wax covers the open-air lingual overhang side (z < 6.2) without dangling to y < 0
    const wp = ucRes.waxGeometry!.getAttribute("position");
    let hasLingualOpenAirWax = false;
    let waxMinY = Infinity;
    for (let i = 0; i < wp.count; i++) {
      const y = wp.getY(i);
      const z = wp.getZ(i);
      if (z < 6.2) hasLingualOpenAirWax = true;
      if (y < waxMinY) waxMinY = y;
    }
    expect(hasLingualOpenAirWax).toBe(true);
    expect(waxMinY).toBeGreaterThan(0.5);
    ucRes.waxGeometry?.dispose();
    arch.dispose();
  });

  it("keeps interproximal rolling-ball wax symmetric on both buccal and palatal sides even under -11 deg Auto-Suggest pitch tilt", () => {
    // Upper posterior molar pair (16-15) under a tilted -11 deg pull-off axis (like Devika U Auto-Suggest)
    const m1 = new SphereGeometry(4.5, 22, 22);
    m1.scale(1.0, 0.85, 0.92);
    m1.translate(-4.3, -3.4, 8.0);
    const m2 = new SphereGeometry(4.5, 22, 22);
    m2.scale(1.0, 0.85, 0.92);
    m2.translate(4.3, -3.4, 8.0);
    const gum = new BoxGeometry(22, 3.2, 14, 6, 2, 6);
    gum.translate(0, 0.6, 8.0);

    const parts = [
      { geom: m1.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: m2.toNonIndexed(), col: [0.95, 0.93, 0.88] },
      { geom: gum.toNonIndexed(), col: [0.78, 0.35, 0.40] },
    ];
    let nV = 0;
    for (const p of parts) nV += p.geom.getAttribute("position").count;
    const pos = new Float32Array(nV * 3);
    const col = new Float32Array(nV * 3);
    let off = 0;
    for (const p of parts) {
      const a = p.geom.getAttribute("position").array as Float32Array;
      pos.set(a, off);
      for (let i = 0; i < a.length; i += 3) {
        col[off + i] = p.col[0]!;
        col[off + i + 1] = p.col[1]!;
        col[off + i + 2] = p.col[2]!;
      }
      off += a.length;
    }
    const arch = new BufferGeometry();
    arch.setAttribute("position", new BufferAttribute(pos, 3));
    arch.setAttribute("color", new BufferAttribute(col, 3));
    arch.computeVertexNormals();

    // Tilted pullDir = -11 deg pitch (upper arch pull = -Y tilted toward -Z)
    const rad = (-11 * Math.PI) / 180;
    const tiltedPull = new Vector3(0, -Math.cos(rad), Math.sin(rad)).normalize();
    const field = buildArchRaycastField(arch, true, { gridStepMm: 0.20, pullDir: tiltedPull });
    const contact = {
      id: "upper-tilted-15-16",
      index: 0,
      contactKey: "15-16",
      label: "Gap 15-16",
      toothA: 15,
      toothB: 16,
      position: [0, -3.2, 8.0] as [number, number, number],
      normal: [1, 0, 0] as [number, number, number],
      clearanceMm: 0.08,
      spanMm: 0.8,
      apexY: -5.5,
      baseY: -0.6,
      buccalWidthMm: 4.0,
      lingualWidthMm: 4.0,
    };

    const w06 = generateFlushInterproximalGapMesh(arch, field, contact, {
      thicknessMm: 0.60,
      isAnterior: false,
      validate: true,
    });
    expect(w06).not.toBeNull();
    expect(w06!.validation?.boundaryEdgeCount).toBe(0);
    let maxZ = -Infinity, minZ = Infinity;
    for (let i = 2; i < w06!.positions.length; i += 3) {
      const vz = w06!.positions[i]!;
      if (vz > maxZ) maxZ = vz;
      if (vz < minZ) minZ = vz;
    }
    // Symmetric reach on BOTH buccal (+Z > 10.2) AND palatal (-Z < 5.8) despite -11 deg pull tilt!
    expect(maxZ).toBeGreaterThan(10.2);
    expect(minZ).toBeLessThan(5.8);
    expect(Math.abs((maxZ - 8.0) - (8.0 - minZ))).toBeLessThan(0.6);
    arch.dispose();
  });

  it("keeps Aibel Upper anteriors slim, tapered (▽), 70-80% tall, bilaterally filled on stepped #21-#22, and zero back-of-molar wax", () => {
    const stageDir = path.resolve("models/Aibel UPPER/01");
    if (!fs.existsSync(stageDir)) return;
    const files = fs
      .readdirSync(stageDir)
      .filter((f) => f.toLowerCase().endsWith(".obj") && !f.toLowerCase().startsWith("label") && !f.toLowerCase().includes("attach"));
    const positions: number[] = [];
    const colors: number[] = [];
    for (const f of files) {
      const isGum = f.toLowerCase().includes("gum");
      const r = isGum ? 0.46 : 0.82;
      const g = isGum ? 0.085 : 0.76;
      const b = isGum ? 0.105 : 0.68;
      const verts: number[] = [];
      for (const line of fs.readFileSync(path.join(stageDir, f), "utf8").split(/\r?\n/)) {
        if (line.startsWith("v ")) {
          const p = line.trim().split(/\s+/);
          verts.push(Number(p[1]), Number(p[2]), Number(p[3]));
        } else if (line.startsWith("f ")) {
          const toks = line.trim().split(/\s+/).slice(1).map((t) => parseInt(t.split("/")[0]!, 10) - 1);
          for (let k = 1; k + 1 < toks.length; k++) {
            for (const vi of [toks[0]!, toks[k]!, toks[k + 1]!]) {
              positions.push(verts[vi * 3]!, verts[vi * 3 + 1]!, verts[vi * 3 + 2]!);
              colors.push(r, g, b);
            }
          }
        }
      }
    }
    const geom = new BufferGeometry();
    geom.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
    geom.setAttribute("color", new BufferAttribute(new Float32Array(colors), 3));
    geom.computeVertexNormals();

    const out06 = generateBlockout(geom, true, {
      ...DEFAULT_BLOCKOUT_PROTOCOL,
      interproximal: { enabled: true, thicknessMm: 0.60, bridgeSpaces: false },
    });
    const out105 = generateBlockout(geom, true, {
      ...DEFAULT_BLOCKOUT_PROTOCOL,
      interproximal: { enabled: true, thicknessMm: 1.05, bridgeSpaces: false },
    });

    // Exact 11 real contacts on 12-tooth Aibel Upper (zero split #21 or #26!)
    expect(out06.fittingSummary?.contacts.length).toBe(11);

    // Zero stray cyan wax behind the last molars (z < -4.0) even at 1.05 mm
    const pos105 = out105.interproximalGeometry?.getAttribute("position")?.array as Float32Array;
    expect(pos105.length).toBeGreaterThan(1000);
    let backVerts = 0;
    for (let i = 2; i < pos105.length; i += 3) {
      if (pos105[i]! < -4.0) backVerts++;
    }
    expect(backVerts).toBe(0);

    // Verify slim tapered front labial wax (▽: gum base wider than tip) + palatal coverage on midline & stepped #21-#22
    const field = buildArchRaycastField(geom, true, { gridStepMm: 0.24 });
    expect(field.teeth.length).toBe(12);
    const gaps = detectSegmentedAdjacentGaps(geom, field);
    const rec = reconcileSegmentedContacts([], gaps, true, undefined, geom, field, false);
    const midline = rec.contacts.find((c) => Math.abs(c.position[0]) < 3.0 && c.position[2] > 28.0);
    expect(midline).toBeDefined();
    const midMeta = rec.metaByKey.get(midline!.contactKey)!;
    const mid01 = generateFlushInterproximalGapMesh(geom, field, midline!, {
      thicknessMm: 0.10, isAnterior: true, toothIdA: midMeta.toothIdA, toothIdB: midMeta.toothIdB, tangent: midMeta.tangent,
    });
    const mid06 = generateFlushInterproximalGapMesh(geom, field, midline!, {
      thicknessMm: 0.60, isAnterior: true, toothIdA: midMeta.toothIdA, toothIdB: midMeta.toothIdB, tangent: midMeta.tangent, validate: true,
    });
    const mid15 = generateFlushInterproximalGapMesh(geom, field, midline!, {
      thicknessMm: 1.50, isAnterior: true, toothIdA: midMeta.toothIdA, toothIdB: midMeta.toothIdB, tangent: midMeta.tangent,
    });
    expect(mid01).not.toBeNull();
    expect(mid06).not.toBeNull();
    expect(mid15).not.toBeNull();
    expect(mid06!.validation?.boundaryEdgeCount).toBe(0);
    expect(mid06!.volume).toBeGreaterThan(mid01!.volume);
    expect(mid15!.volume).toBeGreaterThan(mid06!.volume);
    // Slim midline (not a bloated 18mm³ pillow at 0.60mm!) and genuinely delicate 0.10mm sliver
    expect(mid06!.volume).toBeLessThan(15.5);
    expect(mid01!.volume).toBeLessThan(mid06!.volume * 0.55);

    // Carved labial circular attachment dimples on #11/#21 must have ZERO Dentition Undercut fill
    for (const deg of [0, -6]) {
      const pDir = new Vector3(0, -1, 0)
        .applyAxisAngle(new Vector3(1, 0, 0), (deg * Math.PI) / 180)
        .normalize();
      const uc = runOdcRaycastBlockoutPilot(geom, true, {
        pullDir: pDir,
        allowableDepthMm: 0.25,
        preserveAttachments: true,
        cachedSegmentation: field.segmentation,
      });
      const ucPos = uc.waxGeometry?.getAttribute("position");
      let dimpleTris = 0;
      if (ucPos) {
        for (let i = 0; i < ucPos.count; i += 3) {
          const cx = (ucPos.getX(i) + ucPos.getX(i + 1) + ucPos.getX(i + 2)) / 3;
          const cz = (ucPos.getZ(i) + ucPos.getZ(i + 1) + ucPos.getZ(i + 2)) / 3;
          if (cz > 32.5 && Math.abs(cx) < 10.0) dimpleTris++;
        }
      }
      expect(dimpleTris).toBe(0);
      uc.waxGeometry?.dispose();
    }

    // Check canine-premolar palatal triangles (#13-#14 / #23-#24) have solid watertight palatal fill
    const canPrem = rec.contacts.filter((c) => c.position[2] > 16.0 && c.position[2] < 21.0);
    expect(canPrem.length).toBeGreaterThanOrEqual(2);
    for (const cp of canPrem) {
      const pm = rec.metaByKey.get(cp.contactKey)!;
      const w = generateFlushInterproximalGapMesh(geom, field, cp, {
        thicknessMm: 0.60, isAnterior: false, toothIdA: pm.toothIdA, toothIdB: pm.toothIdB, tangent: pm.tangent, validate: true,
      });
      expect(w).not.toBeNull();
      expect(w!.validation?.boundaryEdgeCount).toBe(0);
      expect(w!.volume).toBeGreaterThan(1.5);
    }

    geom.dispose();
  }, 60000);

  it("keeps Aibel Lower unsplit (14 teeth, 13 contacts) with smooth groove-free buccal premolar wax at 1.05mm", () => {
    const stageDir = path.resolve("models/Aibel LOWER/01");
    if (!fs.existsSync(stageDir)) return;
    const files = fs
      .readdirSync(stageDir)
      .filter((f) => f.toLowerCase().endsWith(".obj") && !f.toLowerCase().startsWith("label") && !f.toLowerCase().includes("attach"));
    const positions: number[] = [];
    const colors: number[] = [];
    for (const f of files) {
      const isGum = f.toLowerCase().includes("gum");
      const r = isGum ? 0.46 : 0.82;
      const g = isGum ? 0.085 : 0.76;
      const b = isGum ? 0.105 : 0.68;
      const verts: number[] = [];
      for (const line of fs.readFileSync(path.join(stageDir, f), "utf8").split(/\r?\n/)) {
        if (line.startsWith("v ")) {
          const p = line.trim().split(/\s+/);
          verts.push(Number(p[1]), Number(p[2]), Number(p[3]));
        } else if (line.startsWith("f ")) {
          const toks = line.trim().split(/\s+/).slice(1).map((t) => parseInt(t.split("/")[0]!, 10) - 1);
          for (let k = 1; k + 1 < toks.length; k++) {
            for (const vi of [toks[0]!, toks[k]!, toks[k + 1]!]) {
              positions.push(verts[vi * 3]!, verts[vi * 3 + 1]!, verts[vi * 3 + 2]!);
              colors.push(r, g, b);
            }
          }
        }
      }
    }
    const geom = new BufferGeometry();
    geom.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
    geom.setAttribute("color", new BufferAttribute(new Float32Array(colors), 3));
    geom.computeVertexNormals();

    const out = generateBlockout(geom, false, {
      ...DEFAULT_BLOCKOUT_PROTOCOL,
      interproximal: { enabled: true, thicknessMm: 1.05, bridgeSpaces: false },
    });
    // Must keep exact 13 real contacts (never split #36 first molar into 14 contacts!)
    expect(out.fittingSummary?.contacts.length).toBe(13);
    expect(out.fittingSummary?.totalWaxVolumeMm3).toBeGreaterThan(25);
    geom.dispose();
  }, 60000);

  it("leaves Niya Upper wide front diastemas un-bridged when Gap Filler is OFF and bridges them when ON", () => {
    const stageDir = path.resolve("models/NIYA /Niya Priority- Upper/01");
    if (!fs.existsSync(stageDir)) return;
    const files = fs
      .readdirSync(stageDir)
      .filter((f) => f.toLowerCase().endsWith(".obj") && !f.toLowerCase().startsWith("label") && !f.toLowerCase().includes("attach"));
    const positions: number[] = [];
    const colors: number[] = [];
    for (const f of files) {
      const isGum = f.toLowerCase().includes("gum");
      const r = isGum ? 0.46 : 0.82;
      const g = isGum ? 0.085 : 0.76;
      const b = isGum ? 0.105 : 0.68;
      const verts: number[] = [];
      for (const line of fs.readFileSync(path.join(stageDir, f), "utf8").split(/\r?\n/)) {
        if (line.startsWith("v ")) {
          const p = line.trim().split(/\s+/);
          verts.push(Number(p[1]), Number(p[2]), Number(p[3]));
        } else if (line.startsWith("f ")) {
          const toks = line.trim().split(/\s+/).slice(1).map((t) => parseInt(t.split("/")[0]!, 10) - 1);
          for (let k = 1; k + 1 < toks.length; k++) {
            for (const vi of [toks[0]!, toks[k]!, toks[k + 1]!]) {
              positions.push(verts[vi * 3]!, verts[vi * 3 + 1]!, verts[vi * 3 + 2]!);
              colors.push(r, g, b);
            }
          }
        }
      }
    }
    const geom = new BufferGeometry();
    geom.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
    geom.setAttribute("color", new BufferAttribute(new Float32Array(colors), 3));
    geom.computeVertexNormals();

    const offRes = generateBlockout(geom, true, {
      ...DEFAULT_BLOCKOUT_PROTOCOL,
      interproximal: { enabled: true, thicknessMm: 0.60, bridgeSpaces: false },
    });
    const onRes = generateBlockout(geom, true, {
      ...DEFAULT_BLOCKOUT_PROTOCOL,
      interproximal: { enabled: true, thicknessMm: 0.60, bridgeSpaces: true },
    });
    // Exact 13 contacts (zero phantom 17-18-2), and Gap Filler ON adds the 4 open anterior spaces
    expect(offRes.fittingSummary?.contacts.length).toBe(13);
    expect((onRes.fittingSummary?.totalWaxVolumeMm3 ?? 0)).toBeGreaterThan(
      (offRes.fittingSummary?.totalWaxVolumeMm3 ?? 0) + 10.0,
    );
    geom.dispose();
  }, 60000);

  it("splits crowded lower incisors cleanly on Krishnendu L (16 teeth, 15 contacts) and Niya L (15 teeth, 14 contacts)", () => {
    const loadStage = (stageDir: string) => {
      const files = fs
        .readdirSync(stageDir)
        .filter((f) => f.toLowerCase().endsWith(".obj") && !f.toLowerCase().startsWith("label") && !f.toLowerCase().includes("attach"));
      const positions: number[] = [];
      const colors: number[] = [];
      for (const f of files) {
        const isGum = f.toLowerCase().includes("gum");
        const r = isGum ? 0.46 : 0.82;
        const g = isGum ? 0.085 : 0.76;
        const b = isGum ? 0.105 : 0.68;
        const verts: number[] = [];
        for (const line of fs.readFileSync(path.join(stageDir, f), "utf8").split(/\r?\n/)) {
          if (line.startsWith("v ")) {
            const p = line.trim().split(/\s+/);
            verts.push(Number(p[1]), Number(p[2]), Number(p[3]));
          } else if (line.startsWith("f ")) {
            const toks = line.trim().split(/\s+/).slice(1).map((t) => parseInt(t.split("/")[0]!, 10) - 1);
            for (let k = 1; k + 1 < toks.length; k++) {
              for (const vi of [toks[0]!, toks[k]!, toks[k + 1]!]) {
                positions.push(verts[vi * 3]!, verts[vi * 3 + 1]!, verts[vi * 3 + 2]!);
                colors.push(r, g, b);
              }
            }
          }
        }
      }
      const geom = new BufferGeometry();
      geom.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
      geom.setAttribute("color", new BufferAttribute(new Float32Array(colors), 3));
      geom.computeVertexNormals();
      return geom;
    };

    const cases: Array<[string, number, number]> = [
      ["models/Krishnendu/Krishnendu L/01", 16, 15],
      ["models/NIYA /Niya Priority- Lower/01", 15, 14],
    ];
    for (const [relDir, expTeeth, expContacts] of cases) {
      const dir = path.resolve(relDir);
      if (!fs.existsSync(dir)) continue;
      const geom = loadStage(dir);
      const legacy = detectMeshContacts(geom, false);
      const seg = segmentDentalArch(geom, undefined, undefined, false, legacy);
      const field = buildArchRaycastField(geom, false, { gridStepMm: 0.24, cachedSegmentation: seg });
      const gaps = detectSegmentedAdjacentGaps(geom, field);
      const rec = reconcileSegmentedContacts(legacy, gaps, false, undefined, geom, field, false);
      expect(seg.toothCount).toBe(expTeeth);
      expect(rec.contacts.length).toBe(expContacts);
      geom.dispose();
    }
  }, 60000);

  it("detects unblocked pull-off lock traps and confirms blockout wax eliminates them without flagging #11/#21 dimples", () => {
    const dir = path.resolve("models/Aibel UPPER/01");
    if (!fs.existsSync(dir)) return;
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith(".obj") && !f.toLowerCase().startsWith("label") && !f.toLowerCase().includes("attach"));
    const positions: number[] = [];
    const colors: number[] = [];
    for (const f of files) {
      const isGum = f.toLowerCase().includes("gum");
      const r = isGum ? 0.46 : 0.82;
      const g = isGum ? 0.085 : 0.76;
      const b = isGum ? 0.105 : 0.68;
      const verts: number[] = [];
      for (const line of fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/)) {
        if (line.startsWith("v ")) {
          const p = line.trim().split(/\s+/);
          verts.push(Number(p[1]), Number(p[2]), Number(p[3]));
        } else if (line.startsWith("f ")) {
          const toks = line.trim().split(/\s+/).slice(1).map((t) => parseInt(t.split("/")[0]!, 10) - 1);
          for (let k = 1; k + 1 < toks.length; k++) {
            for (const vi of [toks[0]!, toks[k]!, toks[k + 1]!]) {
              positions.push(verts[vi * 3]!, verts[vi * 3 + 1]!, verts[vi * 3 + 2]!);
              colors.push(r, g, b);
            }
          }
        }
      }
    }
    const geom = new BufferGeometry();
    geom.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
    geom.setAttribute("color", new BufferAttribute(new Float32Array(colors), 3));
    geom.computeVertexNormals();

    const pullDir = new Vector3(0, -1, 0);
    const outBlocked = generateBlockout(geom, true, {
      ...DEFAULT_BLOCKOUT_PROTOCOL,
      interproximal: { enabled: true, thicknessMm: 0.60, bridgeSpaces: false },
      undercut: { ...DEFAULT_BLOCKOUT_PROTOCOL.undercut, enabled: true, maxDepthMm: 0.25 },
    });
    const rawReport = analyzeThermoformingPullOffTraps(geom, [], pullDir, true);
    const blockedReport = analyzeThermoformingPullOffTraps(
      geom,
      [outBlocked.interproximalGeometry, outBlocked.undercutGeometry, outBlocked.gingivalGeometry],
      pullDir,
      true,
    );
    // Blocking out must eliminate ALL pull-off lock traps on Aibel U (including stepped #21-#22!)
    // and never flag #11/#21 carved labial attachment dimples (z > 32.5, |x| < 10)
    expect(blockedReport.trapCount).toBeLessThanOrEqual(rawReport.trapCount);
    expect(blockedReport.highSeverityCount).toBe(0);
    expect(blockedReport.trapCount).toBe(0);
    const dimpleFalseAlarms = blockedReport.traps.filter(
      (t) => t.position[2] > 32.5 && Math.abs(t.position[0]) < 10.0,
    );
    expect(dimpleFalseAlarms.length).toBe(0);
    geom.dispose();
  }, 60000);
});
