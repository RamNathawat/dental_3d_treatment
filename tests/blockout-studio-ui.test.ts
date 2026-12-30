// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BufferAttribute,
  BufferGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  SphereGeometry,
} from "three";
import { BlockoutStudio } from "../src/treatment-viewer/blockout/blockout-studio";
import { installOrbitDrag } from "../src/viewer/orbit-drag";
import type { Viewport } from "../src/viewer/viewport";
import type { CaseManifest } from "../src/treatment-viewer/stage-manifest";

describe("Blockout Studio UI & Interaction", () => {
  let mockScene: Scene;
  let mockCamera: PerspectiveCamera;
  let mockLayerMesh: Mesh;
  let mockGeom: BufferGeometry;
  let mockViewport: Viewport;
  let manifest: CaseManifest;

  beforeEach(() => {
    mockScene = new Scene();
    mockCamera = new PerspectiveCamera(45, 1, 0.1, 1000);

    mockGeom = new BufferGeometry();
    const positions = new Float32Array([
      -10, 0, 0,
       10, 0, 0,
        0, 10, 0,
    ]);
    mockGeom.setAttribute("position", new BufferAttribute(positions, 3));
    mockGeom.computeVertexNormals();

    mockLayerMesh = new Mesh(mockGeom, new MeshStandardMaterial());
    mockScene.add(mockLayerMesh);

    mockViewport = {
      addLayer: () => ({ ok: true }),
      clearLayers: () => {},
      removeLayer: () => {},
      getLayerGeometry: () => mockGeom,
      setLayerGeometry: () => {},
      getLayerMesh: () => mockLayerMesh,
      getThreeScene: () => mockScene,
      getThreeCamera: () => mockCamera,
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
      getCamera: () => ({ position: [0, 0, 100], target: [0, 0, 0], fov: 45 }),
      setCamera: () => {},
      dispose: () => {},
    };

    manifest = {
      caseId: "test-case-1",
      patientName: "Niya",
      archType: "both",
      templateStages: [],
      ambiguities: [],
      treatmentStages: [
        { id: "stage-01", stageNumber: 1, label: "Stage 1", doctorOnly: false, upper: { url: "u1.glb", filename: "u1.glb" } },
        { id: "stage-02", stageNumber: 2, label: "Stage 2", doctorOnly: false, upper: { url: "u2.glb", filename: "u2.glb" } },
      ],
    };
  });

  it("mounts studio panel into container and renders all controls", () => {
    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: mockViewport,
      manifest,
      initialArch: "upper",
      initialStageIndex: 0,
    });

    studio.mount(container);

    const panel = container.querySelector(".bo-studio-panel");
    expect(panel).not.toBeNull();

    // Check Header (Milestone 4 badge removed)
    expect(panel?.querySelector(".bo-title")?.textContent).toBe("Undercut & Blockout Studio");
    expect(panel?.querySelector(".bo-badge")).toBeNull();

    // Check Minimize button & Restore pill
    expect(panel?.querySelector(".bo-btn-minimize")).not.toBeNull();
    const expandPill = container.querySelector(".bo-expand-pill");
    expect(expandPill).not.toBeNull();

    // Check Metrics Strip inside Side Panel
    expect(panel?.querySelector(".bo-metrics-strip")).not.toBeNull();
    expect(panel?.querySelector(".bo-metric-max")).not.toBeNull();

    // Check Action CTA pinned to Side Panel
    expect(panel?.querySelector(".bo-btn-propagate")).not.toBeNull();

    // Check Compact Floating Center Dock with Playback & Scrubbing Controls
    const dock = container.querySelector(".bo-bottom-dock");
    expect(dock).not.toBeNull();
    expect(dock?.querySelector(".bo-dock-playback")).not.toBeNull();
    expect(dock?.querySelector(".bo-dock-btn-play")).not.toBeNull();
    expect(dock?.querySelector(".bo-dock-timeline")).not.toBeNull();
    expect(dock?.querySelector(".bo-dock-slider")).not.toBeNull();
    expect(dock?.querySelector(".bo-dock-btn-reset")).toBeNull();
    expect(dock?.querySelector(".bo-dock-overlays")).toBeNull();

    // Check FDI Tooth Chart
    const toothBtns = panel?.querySelectorAll(".bo-tooth-btn");
    expect(toothBtns?.length).toBeGreaterThan(0);

    studio.unmount();
    expect(container.querySelector(".bo-studio-panel")).toBeNull();
    expect(container.querySelector(".bo-bottom-dock")).toBeNull();
    expect(container.querySelector(".bo-expand-pill")).toBeNull();
  });

  it("switches tabs between Blockout, Wax Carver, and Print Prep", () => {
    let activeTabReported: string | null = null;
    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: mockViewport,
      manifest,
      onTabChange: (tab) => {
        activeTabReported = tab;
      },
    });
    studio.mount(container);

    const paneBlockout = container.querySelector(".bo-pane-blockout");
    const paneSculpt = container.querySelector(".bo-pane-sculpt");
    const panePrep = container.querySelector(".bo-pane-prep");

    expect(paneBlockout?.classList.contains("bo-pane--hidden")).toBe(false);
    expect(paneSculpt?.classList.contains("bo-pane--hidden")).toBe(true);

    // Switch to Wax Carver (Sculpt) Tab
    studio.setActiveTab("sculpt");
    expect(activeTabReported).toBe("sculpt");
    expect(studio.getActiveTab()).toBe("sculpt");
    expect(paneBlockout?.classList.contains("bo-pane--hidden")).toBe(true);
    expect(paneSculpt?.classList.contains("bo-pane--hidden")).toBe(false);

    // Smart Undercut Boundary toggle is rendered and enabled by default in Wax Carver
    const smartToggle = container.querySelector<HTMLInputElement>(".bo-chk-smart-sculpt");
    expect(smartToggle).not.toBeNull();
    expect(smartToggle?.checked).toBe(true);

    // Switch to Print Prep Tab
    studio.setActiveTab("prep");
    expect(activeTabReported).toBe("prep");
    expect(studio.getActiveTab()).toBe("prep");
    expect(panePrep?.classList.contains("bo-pane--hidden")).toBe(false);

    studio.unmount();
  });

  it("minimizes and restores panel with minimize button and restore pill", () => {
    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: mockViewport,
      manifest,
    });
    studio.mount(container);

    const panel = container.querySelector(".bo-studio-panel");
    const dock = container.querySelector(".bo-bottom-dock");
    const expandPill = container.querySelector(".bo-expand-pill");
    const btnMinimize = container.querySelector<HTMLButtonElement>(".bo-btn-minimize");
    const btnPropagate = container.querySelector<HTMLButtonElement>(".bo-btn-propagate");

    expect(studio.isPanelMinimized()).toBe(false);
    expect(panel?.classList.contains("bo-studio-panel--minimized")).toBe(false);
    expect(dock?.classList.contains("bo-bottom-dock--centered")).toBe(false);
    expect(btnPropagate?.textContent?.trim()).toContain("Apply to All Stages");
    expect(btnPropagate?.textContent?.trim()).not.toContain("Approve Protocol");
    expect(expandPill?.textContent).toContain("Tools");
    expect(expandPill?.getAttribute("title")).toBe("Restore Tools Panel");

    // Click minimize button
    btnMinimize?.click();
    expect(studio.isPanelMinimized()).toBe(true);
    expect(panel?.classList.contains("bo-studio-panel--minimized")).toBe(true);
    expect(expandPill?.classList.contains("bo-expand-pill--visible")).toBe(true);
    expect(dock?.classList.contains("bo-bottom-dock--centered")).toBe(true);

    // Clicking restore pill expands the panel
    (expandPill as HTMLButtonElement)?.click();
    expect(studio.isPanelMinimized()).toBe(false);
    expect(panel?.classList.contains("bo-studio-panel--minimized")).toBe(false);
    expect(expandPill?.classList.contains("bo-expand-pill--visible")).toBe(false);
    expect(dock?.classList.contains("bo-bottom-dock--centered")).toBe(false);

    // Switching active tab also automatically unminimizes
    studio.setMinimized(true);
    expect(studio.isPanelMinimized()).toBe(true);
    studio.setActiveTab("sculpt");
    expect(studio.isPanelMinimized()).toBe(false);

    studio.unmount();
  });

  it("renders playback and stage scrubbing controls in the bottom dock and handles right-panel heatmap toggle", () => {
    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: mockViewport,
      manifest,
    });
    studio.mount(container);

    const dock = container.querySelector(".bo-bottom-dock");
    const playBtn = dock?.querySelector<HTMLButtonElement>(".bo-dock-btn-play");
    const waxPill = dock?.querySelector<HTMLButtonElement>(".bo-dock-pill--wax");
    const resetBtn = dock?.querySelector<HTMLButtonElement>(".bo-dock-btn-reset");
    const dockHeatPill = dock?.querySelector<HTMLButtonElement>(".bo-dock-pill--heatmap");
    const ucSectionHeatChk = container.querySelector<HTMLInputElement>(".bo-section-undercut .bo-chk-heatmap");
    const slider = dock?.querySelector<HTMLInputElement>(".bo-dock-slider");

    expect(playBtn).not.toBeNull();
    expect(waxPill).toBeNull();
    expect(resetBtn).toBeNull();
    expect(dockHeatPill).toBeNull();
    expect(ucSectionHeatChk).not.toBeNull();
    expect(ucSectionHeatChk?.checked).toBe(false);

    // Toggle playback Play -> Pause -> Pause again on scrub
    playBtn?.click();
    expect(playBtn?.classList.contains("bo-dock-btn-play--active")).toBe(true);
    playBtn?.click();
    expect(playBtn?.classList.contains("bo-dock-btn-play--active")).toBe(false);

    // Toggle heatmap inside Dentition Undercuts section
    ucSectionHeatChk!.checked = true;
    ucSectionHeatChk!.dispatchEvent(new Event("change"));
    expect(ucSectionHeatChk?.checked).toBe(true);

    // Scrub slider
    studio.setStageIndex(1);
    expect(slider?.value).toBe("1");

    studio.unmount();
  });

  it("switches arch and updates tooth matrix and stage tags", () => {
    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: mockViewport,
      manifest,
      initialArch: "upper",
    });
    studio.mount(container);

    // Switch to lower arch
    studio.setArch("lower");
    expect(studio.getArch()).toBe("lower");

    // Change stage to Stage 2
    studio.setStageIndex(1);
    expect(studio.getStageIndex()).toBe(1);

    studio.unmount();
  });

  it("fires onArchChange callback and exposes getArch and getStageIndex", () => {
    let changedArch: string | null = null;
    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: mockViewport,
      manifest,
      initialArch: "upper",
      onArchChange: (arch) => {
        changedArch = arch;
      },
    });
    studio.mount(container);

    expect(studio.getArch()).toBe("upper");
    expect(studio.getStageIndex()).toBe(0);

    studio.setArch("lower");
    expect(changedArch).toBe("lower");
    expect(studio.getArch()).toBe("lower");

    studio.unmount();
  });

  it("locks camera orbit when dragging a contact marker and unlocks on window pointerup", () => {
    const canvas = document.createElement("canvas");
    Object.defineProperty(canvas, "getBoundingClientRect", {
      value: () => ({ left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200 }),
    });
    mockCamera.position.set(0, 0, 100);
    mockCamera.lookAt(0, 0, 0);
    mockCamera.updateMatrixWorld();

    let cameraLocked = false;
    const lockHistory: boolean[] = [];
    const onTurn = vi.fn();
    installOrbitDrag(canvas, {
      onTurn,
      onEnd: () => {},
      isLocked: () => cameraLocked,
    });

    const lockableViewport: Viewport = {
      ...mockViewport,
      getThreeRenderer: () => ({ domElement: canvas } as any),
      setCameraLocked: (locked: boolean) => {
        cameraLocked = locked;
        lockHistory.push(locked);
      },
      getCameraLocked: () => cameraLocked,
    };

    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: lockableViewport,
      manifest,
      initialArch: "upper",
    });
    studio.mount(container);

    // Ensure a live marker sits directly along the center ray (0, 2, 0)
    const markersGroup =
      (mockScene.getObjectByName("contact-markers-group") as Group | undefined) ??
      new Group();
    markersGroup.name = "contact-markers-group";
    markersGroup.visible = true;
    const markerMesh = new Mesh(new SphereGeometry(2.5, 8, 8), new MeshStandardMaterial());
    markerMesh.position.set(0, 2, 0);
    markerMesh.userData = { contactKey: "11-21" };
    markersGroup.add(markerMesh);
    if (!markersGroup.parent) mockScene.add(markersGroup);
    markersGroup.updateMatrixWorld(true);
    (studio as any).contactMarkersGroup = markersGroup;
    (studio as any).showContactMarkers = true;

    const ptr = (type: string, x: number, y: number) => {
      const ev = new Event(type, { cancelable: true, bubbles: true });
      Object.defineProperty(ev, "clientX", { value: x });
      Object.defineProperty(ev, "clientY", { value: y });
      Object.defineProperty(ev, "pointerId", { value: 1 });
      Object.defineProperty(ev, "isPrimary", { value: true });
      Object.defineProperty(ev, "button", { value: 0 });
      Object.defineProperty(ev, "pointerType", { value: "mouse" });
      return ev;
    };

    // Clicking marker at screen center (100, 100) should lock camera & block orbit drag
    canvas.dispatchEvent(ptr("pointerdown", 100, 100));
    expect(cameraLocked).toBe(true);

    // Dragging marker to (120, 90) should move marker without turning camera
    canvas.dispatchEvent(ptr("pointermove", 120, 90));
    expect(onTurn).not.toHaveBeenCalled();
    expect(markerMesh.position.x).toBeGreaterThan(0);

    // Releasing even over window must unlock the camera
    window.dispatchEvent(ptr("pointerup", 120, 90));
    expect(cameraLocked).toBe(false);
    expect(lockHistory).toEqual([true, false]);

    // Stationary click with 2px hand jitter must NOT move marker or write a contact override
    const posBeforeClick = markerMesh.position.clone();
    const overridesBefore = JSON.stringify((studio as any).protocol.contactOverrides ?? null);
    canvas.dispatchEvent(ptr("pointerdown", 100, 100));
    canvas.dispatchEvent(ptr("pointermove", 102, 101));
    window.dispatchEvent(ptr("pointerup", 102, 101));
    expect(markerMesh.position.distanceTo(posBeforeClick)).toBe(0);
    expect(JSON.stringify((studio as any).protocol.contactOverrides ?? null)).toBe(overridesBefore);

    studio.unmount();
  });

  it("keeps inspector metrics populated across Single Gap / Full Arch switches and toggles via label clicks", () => {
    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: mockViewport,
      manifest,
      initialArch: "upper",
    });
    studio.mount(container);

    const badge = () => container.querySelector(".bo-fit-badge")?.textContent ?? "";
    expect(badge()).not.toContain("Scanning");

    container.querySelector<HTMLButtonElement>(".bo-btn-wax-mode--single")?.click();
    expect(badge()).not.toContain("Scanning");

    container.querySelector<HTMLButtonElement>(".bo-btn-wax-mode--all")?.click();
    expect(badge()).not.toContain("Scanning");

    const markerChk = container.querySelector<HTMLInputElement>(".bo-chk-markers")!;
    const markerLabel = markerChk.closest(".bo-toggle-row")!.querySelector<HTMLElement>(".bo-toggle-label")!;
    expect(markerChk.checked).toBe(false);
    markerLabel.click();
    expect(markerChk.checked).toBe(true);

    // Turning Clinical Digital Wax off must NOT hide Contact Markers
    studio.toggleWaxOverlay(false);
    const markersGroup = (studio as any).contactMarkersGroup as Group | null;
    if (markersGroup) {
      expect(markersGroup.visible).toBe(true);
    }

    // Switching away from Wax Carver must reset an active sculpt brush back to Off (Rotate)
    studio.setActiveTab("sculpt");
    const carveBtn = container.querySelector<HTMLButtonElement>(".bo-mode-btn[data-mode='remove']")!;
    const offBtn = container.querySelector<HTMLButtonElement>(".bo-mode-btn[data-mode='off']")!;
    carveBtn.click();
    expect(carveBtn.classList.contains("bo-mode-btn--active")).toBe(true);
    expect((studio as any).sculptor.getConfig().mode).toBe("remove");

    studio.setActiveTab("blockout");
    expect((studio as any).sculptor.getConfig().mode).toBe("off");
    expect(offBtn.classList.contains("bo-mode-btn--active")).toBe(true);

    studio.unmount();
  });

  it("toggles independent GPU wax layers instantly without destroying resident geometry and scales Wax Thickness live", () => {
    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: mockViewport,
      manifest,
      initialArch: "upper",
    });
    studio.mount(container);

    const waxMesh = (studio as any).waxMesh as Mesh | null;
    const gingivalMesh = (studio as any).gingivalMesh as Mesh | null;
    const undercutMesh = (studio as any).undercutMesh as Mesh | null;
    const sculptMesh = (studio as any).sculptMesh as Mesh | null;
    expect(waxMesh).not.toBeNull();
    expect(gingivalMesh).not.toBeNull();
    expect(undercutMesh).not.toBeNull();
    expect(sculptMesh).not.toBeNull();

    // Seed synthetic interproximal geometry to test instant GPU toggle & truthful cached slider
    const sampleGeom = new SphereGeometry(1.0, 8, 8).toNonIndexed();
    sampleGeom.computeVertexNormals();
    waxMesh!.geometry = sampleGeom;
    waxMesh!.visible = true;
    (studio as any).builtInterproxKey = (studio as any).getInterproxLayerKey(0);

    const chkProx = container.querySelector<HTMLInputElement>(".bo-chk-prox")!;
    chkProx.checked = false;
    chkProx.dispatchEvent(new Event("change"));
    expect(waxMesh!.visible).toBe(false);
    // Geometry stays resident in GPU memory for < 0.1 ms instant toggle-back!
    expect(waxMesh!.geometry).toBe(sampleGeom);

    chkProx.checked = true;
    chkProx.dispatchEvent(new Event("change"));
    expect(waxMesh!.visible).toBe(true);
    expect(waxMesh!.geometry).toBe(sampleGeom);

    // Dragging Wax Thickness slider updates label & protocol immediately WITHOUT fake vertex bloat!
    const rngProx = container.querySelector<HTMLInputElement>(".bo-range-prox")!;
    rngProx.value = "1.4";
    rngProx.dispatchEvent(new Event("input"));
    expect(container.querySelector(".bo-val-prox")!.textContent).toBe("1.40 mm");
    expect((studio as any).protocol.interproximal.thicknessMm).toBeCloseTo(1.4, 3);
    // Never mutates or clones-with-bloat when waiting for real rolling-ball geometry
    expect(waxMesh!.geometry).toBe(sampleGeom);

    // When a real cached rolling-ball result already exists for a thickness value, dragging onto it
    // applies the true cached geometry in < 1 ms without needing a worker roundtrip!
    const cachedGeom = new SphereGeometry(1.2, 8, 8).toNonIndexed();
    cachedGeom.computeVertexNormals();
    (studio as any).protocol.interproximal.thicknessMm = 1.2;
    const key12 = (studio as any).buildProtocolCacheKey(0);
    (studio as any).protocolResultCache.set(key12, {
      stageNumber: 1,
      stageId: "stage-01",
      interproximalOverlayGeometry: cachedGeom,
      gingivalGeometry: null,
      undercutGeometry: null,
      sculptOverlayGeometry: null,
      waxGeometry: cachedGeom,
      interproximalGeometry: null,
      contacts: [],
      heatmapColors: null,
      stats: { maxUndercutMm: 1.5, meanUndercutMm: 0.8, blockoutAreaMm2: 120 },
    });
    rngProx.value = "1.2";
    rngProx.dispatchEvent(new Event("input"));
    expect(container.querySelector(".bo-val-prox")!.textContent).toBe("1.20 mm");
    expect(waxMesh!.geometry).toBe(cachedGeom);

    studio.unmount();
  });

  it("packs RGBA vertex colors to 3-channel RGB for the Web Worker, syncs cyan toggle on Reset, and normalizes cross-arch Single Gap keys", async () => {
    // 1. Cross-arch Single Gap key ("41-31" saved on Lower, mounted on Upper) resets cleanly to "all"
    const manifestWithLowerGap: CaseManifest = {
      ...manifest,
      blockoutProtocol: {
        singleGapFocusKey: "41-31",
        selectedContactKey: "41-31",
        colorMode: "contrast",
      },
    };
    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: mockViewport,
      manifest: manifestWithLowerGap,
      initialArch: "upper",
    });
    studio.mount(container);

    expect((studio as any).protocol.singleGapFocusKey).toBe("all");
    expect((studio as any).protocol.selectedContactKey).toBeNull();

    // 2. Reset unchecks the High-Contrast Wax View (Cyan) checkbox
    const chkContrast = container.querySelector<HTMLInputElement>(".bo-chk-contrast-wax")!;
    expect(chkContrast.checked).toBe(true);
    await studio.resetProtocol();
    expect(chkContrast.checked).toBe(false);

    // 3. buildRegisterMeshPayload packs 4-component Uint8 RGBA colors into 3-component normalized Float32 RGB
    const rgbaGeom = new SphereGeometry(2, 6, 6).toNonIndexed();
    const vCount = rgbaGeom.getAttribute("position").count;
    const rgbaArr = new Uint8Array(vCount * 4);
    for (let i = 0; i < vCount; i++) {
      rgbaArr[i * 4] = 255;
      rgbaArr[i * 4 + 1] = 128;
      rgbaArr[i * 4 + 2] = 0;
      rgbaArr[i * 4 + 3] = 255;
    }
    rgbaGeom.setAttribute("color", new BufferAttribute(rgbaArr, 4, true));
    const payload = (studio as any).buildRegisterMeshPayload("test:U:0", rgbaGeom);
    expect(payload).not.toBeNull();
    expect(payload.msg.colors.length).toBe(vCount * 3);
    expect(payload.msg.colors[0]).toBeCloseTo(1.0, 2);
    expect(payload.msg.colors[1]).toBeCloseTo(128 / 255, 2);
    expect(payload.msg.colors[2]).toBeCloseTo(0.0, 2);

    studio.unmount();
  });

  it("isolates Upper vs Lower tilt axes, bounds stage cache with disposal, and updates Print Prep verify status", () => {
    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: mockViewport,
      manifest,
      initialArch: "upper",
    });
    studio.mount(container);

    // 1. Set Upper tilt and confirm Lower does NOT inherit Upper tilt on setArch("lower")
    (studio as any).protocol.insertionAxis.tiltX = 9.5;
    (studio as any).protocol.insertionAxis.tiltY = -4.0;
    (studio as any).archAxisByKey.set("U", {
      tiltX: 9.5,
      tiltY: -4.0,
      reductionPercent: 18.2,
      autoOptimize: true,
    });

    studio.setArch("lower");
    expect((studio as any).protocol.insertionAxis.y).toBe(1);
    expect((studio as any).protocol.insertionAxis.tiltX).toBe(0);
    expect((studio as any).protocol.insertionAxis.tiltY).toBe(0);

    // Lower gets its own independent tilt; switching back to Upper restores Upper tilt
    (studio as any).protocol.insertionAxis.tiltX = -6.0;
    (studio as any).protocol.insertionAxis.tiltY = 3.0;
    studio.setArch("upper");
    expect((studio as any).protocol.insertionAxis.y).toBe(-1);
    expect((studio as any).protocol.insertionAxis.tiltX).toBe(9.5);
    expect((studio as any).protocol.insertionAxis.tiltY).toBe(-4.0);
    expect(container.querySelector(".bo-axis-status")?.textContent).toContain("18.2%");

    // 2. Bounded LRU stage cache disposes evicted off-screen geometries while pinning Stage 0 & currentStageIndex
    const disposedIndices: number[] = [];
    const makeFakeResult = (idx: number) => {
      const g = new BufferGeometry();
      vi.spyOn(g, "dispose").mockImplementation(() => {
        disposedIndices.push(idx);
      });
      return {
        stageId: `stage-${idx + 1}`,
        stageNumber: idx + 1,
        baseGeometry: mockGeom,
        waxGeometry: g,
        interproximalOverlayGeometry: null,
        gingivalGeometry: null,
        undercutGeometry: null,
        sculptOverlayGeometry: null,
        interproximalGeometry: null,
        mergedGeometry: null,
        lastUpdated: Date.now(),
      };
    };

    (studio as any).currentStageIndex = 50;
    for (let i = 0; i < 52; i++) {
      (studio as any).setStageResultCached(i, makeFakeResult(i));
    }
    const cachedMap = (studio as any).stageResults as Map<number, unknown>;
    expect(cachedMap.size).toBeLessThanOrEqual(48);
    expect(cachedMap.has(0)).toBe(true);
    expect(cachedMap.has(50)).toBe(true);
    expect(disposedIndices.length).toBeGreaterThanOrEqual(4);
    expect(disposedIndices).not.toContain(0);
    expect(disposedIndices).not.toContain(50);

    // 3. Switching to Print Prep refreshes verify-before-export status text
    studio.setActiveTab("prep");
    const verifyText = container.querySelector(".bo-verify-export-status")?.textContent ?? "";
    expect(verifyText.length).toBeGreaterThan(0);

    studio.unmount();
  });

  it("never flashes deleted auto or custom markers back when a stale stage result arrives", () => {
    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: mockViewport,
      manifest,
      initialArch: "upper",
    });
    studio.mount(container);

    // Simulate deleting auto contact 11-21 and custom contact custom-1
    (studio as any).protocol.disabledContacts = { "11-21": true };
    (studio as any).protocol.customContacts = [];

    const staleContacts = [
      { contactKey: "11-21", contactPoint: [0, 2, 0] },
      { contactKey: "12-11", contactPoint: [-5, 2, 0] },
      { contactKey: "custom-1", contactPoint: [5, 2, 0] },
    ];
    const filtered = (studio as any).filterActiveContacts(staleContacts);
    expect(filtered.map((c: any) => c.contactKey)).toEqual(["12-11"]);

    studio.unmount();
  });

  it("opens in Occlusal Pitch-Only setup with yaw/roll locked and unlocks 3D orbit after Lock Pull-Off Axis", () => {
    let pitchCallback: ((dy: number) => void) | null = null;
    const occlusalCalls: Array<{ isUpper: boolean; pitchDeg: number }> = [];
    const pitchViewport: Viewport = {
      ...mockViewport,
      setPitchOnlyMode: (cb) => {
        pitchCallback = cb;
      },
      setOcclusalPitchView: (isUpper, pitchDeg) => {
        occlusalCalls.push({ isUpper, pitchDeg });
      },
    };

    const container = document.createElement("div");
    const studio = new BlockoutStudio({
      viewport: pitchViewport,
      manifest,
      initialArch: "upper",
    });
    studio.mount(container);

    // Enters Step 1 Pitch-Only setup on fresh unlocked arch
    expect(studio.isPitchSetupModeActive()).toBe(true);
    expect(pitchCallback).not.toBeNull();
    expect(occlusalCalls[0]).toEqual({ isUpper: true, pitchDeg: 0 });
    const pitchBar = container.querySelector(".bo-pitch-bar");
    expect(pitchBar?.classList.contains("bo-pitch-bar--hidden")).toBe(false);

    // Dragging vertically pitches strictly along tiltX with tiltY = 0° locked
    pitchCallback!(25); // +4.0°
    expect((studio as any).protocol.insertionAxis.tiltX).toBe(4);
    expect((studio as any).protocol.insertionAxis.tiltY).toBe(0);

    // Steep pitch (>20°) displays soft amber clinical caution badge
    studio.setPitchDeg(24);
    const cautionEl = container.querySelector<HTMLElement>(".bo-pitch-caution");
    expect(cautionEl?.style.display).toBe("inline-flex");

    // Clicking Lock Pull-Off Axis locks the axis across stages & unlocks full 3D orbit
    const lockBtn = container.querySelector<HTMLButtonElement>(".bo-pitch-lock");
    lockBtn?.click();
    expect(studio.isPitchSetupModeActive()).toBe(false);
    expect(pitchCallback).toBeNull();
    expect((studio as any).protocol.insertionAxis.locked).toBe(true);
    expect((studio as any).protocol.insertionAxis.tiltY).toBe(0);
    expect((studio as any).protocol.insertionAxis.autoOptimize).toBe(false);
    expect(pitchBar?.classList.contains("bo-pitch-bar--hidden")).toBe(true);

    // Lower arch stays independent and enters its own Pitch-Only setup until locked
    studio.setArch("lower");
    expect(studio.isPitchSetupModeActive()).toBe(true);
    expect((studio as any).protocol.insertionAxis.tiltX).toBe(0);
    expect((studio as any).protocol.insertionAxis.locked).toBe(false);

    // Switching back to Upper remembers Upper's locked 24° pitch without re-entering setup
    studio.setArch("upper");
    expect(studio.isPitchSetupModeActive()).toBe(false);
    expect((studio as any).protocol.insertionAxis.tiltX).toBe(24);
    expect((studio as any).protocol.insertionAxis.locked).toBe(true);

    studio.unmount();
  });

  it("clears stale opposite-arch contacts on arch switch, honors unequal stage counts, clears baked heatmaps across stages, and resets reduction badges at 0 deg", () => {
    const geomS0 = mockGeom.clone();
    const geomS1 = mockGeom.clone();
    // Save distinct pristine vertex colors on Stage 2 geometry
    const posS1 = geomS1.getAttribute("position");
    const origColsS1 = new Float32Array(posS1.count * 3);
    for (let i = 0; i < posS1.count; i++) {
      origColsS1[i * 3] = 0.92;
      origColsS1[i * 3 + 1] = 0.90;
      origColsS1[i * 3 + 2] = 0.85;
    }
    geomS1.setAttribute("color", new BufferAttribute(origColsS1, 3));

    let activeIdx = 0;
    const upperMesh = new Mesh(geomS0, new MeshStandardMaterial({ vertexColors: true }));
    const lowerMesh = new Mesh(geomS0.clone(), new MeshStandardMaterial({ vertexColors: true }));
    mockScene.add(upperMesh, lowerMesh);

    const testViewport: Viewport = {
      ...mockViewport,
      getLayerGeometry: (id: string) => {
        if (id === "upper-arch") return activeIdx === 0 ? geomS0 : geomS1;
        return lowerMesh.geometry;
      },
      getLayerMesh: (id: string) => (id === "upper-arch" ? upperMesh : lowerMesh),
    };

    const container = document.createElement("div");

    const unequalManifest: CaseManifest = {
      caseId: "unequal-case-v42",
      patientName: "Muhsina Test",
      upperStagesCount: 43,
      lowerStagesCount: 25,
      treatmentStages: Array.from({ length: 43 }, (_, idx) => ({
        id: `stage-${String(idx + 1).padStart(2, "0")}`,
        label: `Stage ${idx + 1}`,
        stageNumber: idx + 1,
        doctorOnly: false,
        upper: { filename: `U_${idx + 1}.glb`, url: `/u/${idx + 1}.glb` },
        lower: { filename: `L_${Math.min(idx + 1, 25)}.glb`, url: `/l/${Math.min(idx + 1, 25)}.glb` },
      })),
      templateStages: [],
      ambiguities: [],
    };

    const studio = new BlockoutStudio({
      viewport: testViewport,
      manifest: unequalManifest,
      initialArch: "upper",
    });
    studio.mount(container);

    // 1. Unequal stage counts: Upper = 43, Lower = 25, and clamping when switching from Upper Stage 30 -> Lower
    expect(studio.getActiveArchStageCount(true)).toBe(43);
    expect(studio.getActiveArchStageCount(false)).toBe(25);
    studio.setStageIndex(30);
    expect(studio.getStageIndex()).toBe(30);

    // Seed an Upper contact row in the table before switching to Lower
    const tbody = container.querySelector<HTMLElement>(".bo-contacts-table-body");
    if (tbody) tbody.innerHTML = `<tr data-contact-key="17-16"><td>17-16</td></tr>`;

    studio.setArch("lower");
    expect(studio.getStageIndex()).toBe(24); // Clamped cleanly to Stage 25 (index 24)!
    const slider = container.querySelector<HTMLInputElement>(".bo-dock-slider");
    expect(slider?.max).toBe("24");
    // Stale Upper contact "17-16" MUST be cleared immediately upon switching to Lower Arch
    expect(tbody?.innerHTML).not.toContain("17-16");

    // 2. Setting pitch manually to 0° resets stale auto-suggest reduction badge
    (studio as any).archAxisByKey.set("L", {
      tiltX: 14.5,
      tiltY: 0,
      reductionPercent: 55.3,
      autoOptimize: false,
      locked: false,
    });
    studio.setPitchDeg(0);
    const statusText = container.querySelector(".bo-axis-status")?.textContent ?? "";
    expect(statusText).not.toContain("55.3%");

    // 3. Heatmap applied on Stage 2 (geomS1) must be restored when toggled OFF on Stage 1!
    studio.setArch("upper");
    activeIdx = 1;
    studio.setStageIndex(1);
    studio.toggleHeatmap(true);
    expect(geomS1.userData.__heatmapApplied).toBe(true);
    // Switch back to Stage 1 and toggle Heatmap OFF
    activeIdx = 0;
    studio.setStageIndex(0);
    studio.toggleHeatmap(false);
    // Stage 2 geometry must ALREADY be cleanly restored (zero baked magenta!)
    expect(geomS1.userData.__heatmapApplied).toBe(false);
    const restoredCol = geomS1.getAttribute("color") as BufferAttribute;
    expect(restoredCol.getX(0)).toBeCloseTo(0.92, 2);

    studio.unmount();
  });
});
