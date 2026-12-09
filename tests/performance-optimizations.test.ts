// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import {
  BufferAttribute,
  BufferGeometry,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  Scene,
  SphereGeometry,
  Vector2,
} from "three";
import { enableAcceleratedRaycast, getGeometryBvh } from "../src/viewer/mesh-bvh";
import { pickedPoint } from "../src/viewer/picking";
import { applyBiteContacts, clearBiteContacts } from "../src/treatment-viewer/bite-contacts";
import { generateBlockout } from "../src/treatment-viewer/blockout/blockout-generator";
import { BlockoutStudio } from "../src/treatment-viewer/blockout/blockout-studio";
import { WaxSculptor } from "../src/treatment-viewer/blockout/wax-sculptor";
import type { BlockoutProtocol } from "../src/treatment-viewer/blockout/types";
import type { Viewport } from "../src/viewer/viewport";
import type { CaseManifest } from "../src/treatment-viewer/stage-manifest";

describe("Performance & Responsiveness Optimizations", () => {
  it("builds a flat BVH for dense meshes (>=512 tris) and matches native Mesh.raycast hits", () => {
    const geom = new SphereGeometry(12, 32, 32); // 1984 triangles
    const mat = new MeshStandardMaterial();
    const nativeMesh = new Mesh(geom.clone(), mat);
    const bvhMesh = new Mesh(geom, mat);
    nativeMesh.updateMatrixWorld(true);
    bvhMesh.updateMatrixWorld(true);
    enableAcceleratedRaycast(bvhMesh);

    const bvh = getGeometryBvh(geom);
    expect(bvh).not.toBeNull();
    expect(bvh!.triCount).toBeGreaterThanOrEqual(512);

    const camera = new PerspectiveCamera(45, 1, 0.1, 1000);
    camera.position.set(0, 0, 50);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);

    const raycaster = new Raycaster();
    raycaster.setFromCamera(new Vector2(0.1, -0.15), camera);

    const nativeHits = raycaster.intersectObject(nativeMesh, false);
    const bvhHits = raycaster.intersectObject(bvhMesh, false);

    expect(bvhHits.length).toBe(nativeHits.length);
    expect(bvhHits.length).toBeGreaterThan(0);
    expect(bvhHits[0]!.distance).toBeCloseTo(nativeHits[0]!.distance, 4);
    expect(bvhHits[0]!.point.x).toBeCloseTo(nativeHits[0]!.point.x, 4);
    expect(bvhHits[0]!.point.y).toBeCloseTo(nativeHits[0]!.point.y, 4);
    expect(bvhHits[0]!.point.z).toBeCloseTo(nativeHits[0]!.point.z, 4);

    // Works seamlessly through picking.ts as well
    const picked = pickedPoint({
      camera,
      surfaces: [bvhMesh],
      point: { x: 100, y: 100 },
      size: { width: 200, height: 200 },
    });
    expect(picked).not.toBeNull();
    expect(picked!.z).toBeCloseTo(12, 1);

    // BVH rebuilds automatically if vertex positions version changes
    const pos = geom.getAttribute("position") as BufferAttribute;
    pos.needsUpdate = true;
    const rebuilt = getGeometryBvh(geom);
    expect(rebuilt).not.toBeNull();
    expect(rebuilt!.posVersion).toBe(pos.version);
  });

  it("skips redundant color cloning in clearBiteContacts unless bite contacts were applied", () => {
    const upperGeom = new BufferGeometry();
    upperGeom.setAttribute("position", new BufferAttribute(new Float32Array([0, 10, 0, 5, 10, 0]), 3));
    const upperColors = new BufferAttribute(new Float32Array([0.8, 0.75, 0.65, 0.8, 0.75, 0.65]), 3);
    upperGeom.setAttribute("color", upperColors);
    upperGeom.userData.baseColors = upperColors.clone();

    const lowerGeom = new BufferGeometry();
    lowerGeom.setAttribute("position", new BufferAttribute(new Float32Array([0, 9.8, 0, 5, 5, 0]), 3));
    const lowerColors = new BufferAttribute(new Float32Array([0.8, 0.75, 0.65, 0.8, 0.75, 0.65]), 3);
    lowerGeom.setAttribute("color", lowerColors);
    lowerGeom.userData.baseColors = lowerColors.clone();

    // Before applyBiteContacts: clearBiteContacts must be a complete no-op
    clearBiteContacts(upperGeom, lowerGeom);
    expect(upperGeom.getAttribute("color")).toBe(upperColors);
    expect(lowerGeom.getAttribute("color")).toBe(lowerColors);

    // After applyBiteContacts: clearBiteContacts restores baseColors
    applyBiteContacts(upperGeom, lowerGeom);
    expect(upperGeom.getAttribute("color")).not.toBe(upperColors);
    clearBiteContacts(upperGeom, lowerGeom);
    expect((lowerGeom.getAttribute("color") as BufferAttribute).getX(0)).toBeCloseTo(0.8, 2);
  });

  it("avoids re-uploading base position/color attributes on BlockoutStudio undercut/gingival toggles and requests render", () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(45, 1, 0.1, 1000);
    const geom = new SphereGeometry(8, 16, 16);
    const baseColors = new Float32Array(geom.getAttribute("position")!.count * 3).fill(0.8);
    geom.setAttribute("color", new BufferAttribute(baseColors, 3));
    const mesh = new Mesh(geom, new MeshStandardMaterial({ vertexColors: true }));
    scene.add(mesh);

    const requestRender = vi.fn();
    const mockViewport: Viewport = {
      addLayer: () => ({ ok: true }),
      clearLayers: () => {},
      removeLayer: () => {},
      getLayerGeometry: () => geom,
      setLayerGeometry: () => {},
      getLayerMesh: () => mesh,
      getThreeScene: () => scene,
      getThreeCamera: () => camera,
      getThreeRenderer: () => ({} as any),
      setLayerVisible: () => {},
      setLayerOpacity: () => {},
      setLayerColour: () => {},
      setLayerTransform: () => {},
      setLayerSurface: () => {},
      setLayerSmoothing: () => {},
      isolate: () => {},
      setSeparation: () => {},
      fitAll: () => {},
      fitLayer: () => {},
      setOrbitCentreAt: () => false,
      setView: () => {},
      setGridVisible: () => {},
      getCamera: () => ({ position: [0, 0, 50], target: [0, 0, 0], orbitCentre: [0, 0, 0] }),
      setCamera: () => {},
      requestRender,
      dispose: () => {},
    };

    const manifest: CaseManifest = {
      caseId: "perf-test-case",
      patientName: "Perf Test",
      archType: "upper",
      templateStages: [],
      ambiguities: [],
      treatmentStages: [
        { id: "stage-01", stageNumber: 1, label: "Stage 1", doctorOnly: false, upper: { url: "u1.glb", filename: "u1.glb" } },
      ],
    };

    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: mockViewport,
      manifest,
      initialArch: "upper",
      initialStageIndex: 0,
    });
    studio.mount(container);

    const posAttr = geom.getAttribute("position") as BufferAttribute;
    const colorAttr = geom.getAttribute("color") as BufferAttribute;
    const initialPosVersion = posAttr.version;
    const initialColorVersion = colorAttr.version;

    const chkUc = container.querySelector<HTMLInputElement>(".bo-chk-uc")!;
    const chkGing = container.querySelector<HTMLInputElement>(".bo-chk-ging")!;

    // Toggle Undercuts ON -> OFF -> ON and Gingival ON -> OFF
    chkUc.checked = true;
    chkUc.dispatchEvent(new Event("change"));
    chkGing.checked = true;
    chkGing.dispatchEvent(new Event("change"));
    chkUc.checked = false;
    chkUc.dispatchEvent(new Event("change"));
    chkGing.checked = false;
    chkGing.dispatchEvent(new Event("change"));
    chkUc.checked = true;
    chkUc.dispatchEvent(new Event("change"));

    // Base mesh positions & colors must NOT have been unnecessarily re-uploaded (heatmap is off)
    expect(posAttr.version).toBe(initialPosVersion);
    expect(geom.getAttribute("color")).toBe(colorAttr);
    expect(colorAttr.version).toBe(initialColorVersion);
    expect(requestRender).toHaveBeenCalled();

    studio.unmount();
  }, 15000);

  it("clears volumetric wax cleanly when carved away or when sculptStrokes is empty", () => {
    const geom = new SphereGeometry(8, 12, 12);
    const pos = geom.getAttribute("position")!;
    const protocol: BlockoutProtocol = {
      insertionAxis: { x: 0, y: -1, z: 0, tiltX: 0, tiltY: 0 },
      interproximal: { enabled: false, thicknessMm: 0.6, bridgeSpaces: false },
      gingival: { enabled: false, reliefMm: 0.3, excludeEdentulous: true },
      undercut: { enabled: false, maxDepthMm: 0.25, draftAngleDeg: 2.0, perTooth: {} },
      printPrep: { shrinkageScalePercent: 100.5, drainHoles: [] },
    };

    const center: [number, number, number] = [pos.getX(0), pos.getY(0), pos.getZ(0)];
    // 1. Cleared stroke list produces zero sculpt wax
    const cleared = generateBlockout(geom, true, protocol, 1, "stage-01", new Map(), {
      skipMergedGeometry: true,
      sculptStrokes: [],
    });
    expect(cleared.waxGeometry).toBeNull();

    // 2. Removing over an added stroke removes the volumetric wax completely
    const carvedAway = generateBlockout(geom, true, protocol, 1, "stage-01", undefined, {
      skipMergedGeometry: true,
      sculptStrokes: [
        { center, radiusMm: 1.8, mode: "add", deltaMm: 0.6 },
        { center, radiusMm: 3.0, mode: "remove", deltaMm: 1.5 },
      ],
    });
    expect(carvedAway.sculptOverlayGeometry).toBeNull();
  });

  it("applies Smooth strokes on interproximal wedges via Laplacian relaxation without dropping triangles", () => {
    const g1 = new SphereGeometry(3.2, 24, 24);
    g1.translate(-3.4, 2, 16);
    const g2 = new SphereGeometry(3.2, 24, 24);
    g2.translate(3.4, 2, 16);
    const pos1 = g1.toNonIndexed();
    const pos2 = g2.toNonIndexed();
    const p1 = pos1.getAttribute("position")!;
    const p2 = pos2.getAttribute("position")!;
    const mergedPos = new Float32Array((p1.count + p2.count) * 3);
    mergedPos.set(p1.array as Float32Array, 0);
    mergedPos.set(p2.array as Float32Array, p1.count * 3);
    const twoTeeth = new BufferGeometry();
    twoTeeth.setAttribute("position", new BufferAttribute(mergedPos, 3));
    twoTeeth.computeVertexNormals();

    const protocol: BlockoutProtocol = {
      insertionAxis: { x: 0, y: -1, z: 0, tiltX: 0, tiltY: 0 },
      interproximal: { enabled: true, thicknessMm: 0.6, bridgeSpaces: false },
      gingival: { enabled: false, reliefMm: 0.3, excludeEdentulous: true },
      undercut: { enabled: false, maxDepthMm: 0.25, draftAngleDeg: 2.0, perTooth: {} },
      printPrep: { shrinkageScalePercent: 100.5, drainHoles: [] },
      customContacts: [{ key: "c-mid", position: [0, 2, 16] }],
    };

    const base = generateBlockout(twoTeeth, false, protocol, 1, "stage-01");
    expect(base.interproximalGeometry).not.toBeNull();
    const baseCount = base.interproximalGeometry!.getAttribute("position").count;

    const pAttr = base.interproximalGeometry!.getAttribute("position")!;
    const midIdx = Math.floor(pAttr.count / 2);
    const smoothCenter: [number, number, number] = [pAttr.getX(midIdx), pAttr.getY(midIdx), pAttr.getZ(midIdx)];
    const smoothed = generateBlockout(twoTeeth, false, protocol, 1, "stage-01", undefined, {
      sculptStrokes: [{ center: smoothCenter, radiusMm: 2.0, mode: "smooth", deltaMm: 0.5 }],
    });
    expect(smoothed.interproximalGeometry).not.toBeNull();
    expect(smoothed.interproximalGeometry!.getAttribute("position").count).toBe(baseCount);
  });

  it("unlocks orbit and cancels accidental touch sculpt dab when a 2nd finger lands for 2-finger pan/zoom", () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(45, 1, 0.1, 1000);
    camera.position.set(0, 0, 50);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();

    const canvas = document.createElement("canvas");
    Object.defineProperty(canvas, "getBoundingClientRect", {
      value: () => ({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400 }),
    });

    const geom = new SphereGeometry(10, 16, 16);
    const mesh = new Mesh(geom, new MeshStandardMaterial());
    mesh.updateMatrixWorld(true);
    scene.add(mesh);

    const onOrbitLockChange = vi.fn();
    const sculptor = new WaxSculptor(scene, camera, canvas, { onOrbitLockChange });
    sculptor.setTargetMesh(mesh, "stage-01");
    sculptor.setConfig({ mode: "add", radiusMm: 2.0, strength: 0.6 });

    const touch1 = new Event("pointerdown");
    Object.defineProperties(touch1, {
      pointerType: { value: "touch" },
      pointerId: { value: 20 },
      isPrimary: { value: true },
      button: { value: 0 },
      clientX: { value: 200 },
      clientY: { value: 200 },
    });
    canvas.dispatchEvent(touch1);
    expect(onOrbitLockChange).toHaveBeenLastCalledWith(true);

    const touch2 = new Event("pointerdown");
    Object.defineProperties(touch2, {
      pointerType: { value: "touch" },
      pointerId: { value: 21 },
      isPrimary: { value: false },
      button: { value: 0 },
      clientX: { value: 260 },
      clientY: { value: 200 },
    });
    canvas.dispatchEvent(touch2);

    // 2nd finger must unlock camera so 2-finger pan & pinch zoom work without smearing wax
    expect(onOrbitLockChange).toHaveBeenLastCalledWith(false);
    expect(sculptor.getStageDeltas().size).toBe(0);

    sculptor.dispose();
  });
});
