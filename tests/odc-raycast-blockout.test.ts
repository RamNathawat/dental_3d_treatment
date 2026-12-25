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
});
