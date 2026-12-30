/**
 * Automated Undercut & Blockout Studio — Milestone 4 Master Orchestrator.
 *
 * Implements:
 * - Real-time Surveying & Clinical Undercut Heatmap.
 * - Digital Wax generation for Interproximal, Gingival line, and Dentition undercuts.
 * - Realistic red dental wax 3D layer visualization.
 * - Interactive 3D Digital Wax Carver with desktop & touch support.
 * - FDI Interactive Dental Chart (tooth-by-tooth retention overrides).
 * - Multi-Model Batch Propagation (Approve Stage 1 -> apply across all stages).
 * - Print Prep: Base drain holes, shrinkage scaling, and binary STL export.
 */

import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  Group,
  LineBasicMaterial,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Plane,
  Raycaster,
  Scene,
  SphereGeometry,
  Vector2,
  Vector3,
} from "three";
import type { Viewport } from "../../viewer/viewport";
import { enableAcceleratedRaycast } from "../../viewer/mesh-bvh";
import { computeAnatomicalColors } from "../../viewer/three-viewport";
import { analyzeUndercuts } from "./undercut-analyzer";
import type { CaseManifest } from "../stage-manifest";
import { loadStageGeometries } from "../model-loader";
import {
  buildIdbStageKey,
  getIdbCachedStage,
  putIdbCachedStage,
  type CachedStagePayload,
  type SerializedLayerBuffer,
} from "./blockout-idb-cache";
import {
  DEFAULT_BLOCKOUT_PROTOCOL,
  type BlockoutProtocol,
  type SculptBoundaryContext,
  type SculptBrushStroke,
  type SculptMode,
  type StageBlockoutResult,
} from "./types";
import { generateBlockout } from "./blockout-generator";
import { buildConformalMeshContext, snapContactToLocalGap } from "./wax-wedge-generator";
import {
  WaxSculptor,
  type SculptStrokeEvent,
  type SmartPocketPreview,
} from "./wax-sculptor";
import { generateVolumetricSculptWax } from "./volumetric-wax-brush";
import type {
  BlockoutWorkerRequest,
  BlockoutWorkerResponse,
  SerializedLayerBuffers,
} from "./blockout-worker";
import {
  buildCombinedPrintableGeometry,
  createBatchStlZip,
  createNestedBuildPlateGeometry,
  downloadFile,
  exportBinaryStl,
  prepareGeometryForPrint,
  verifyBlockoutAndScanHealth,
} from "./print-prep";
import {
  analyzeThermoformingPullOffTraps,
  optimizePullOffAxis,
  segmentDentalArch,
  type ThermoformingPullOffReport,
} from "./odc-raycast-blockout";
import { getInsertionVector } from "./undercut-analyzer";
import {
  extractEmbrasureSilhouettes,
  createSilhouette3DObject,
  type EmbrasureSilhouette,
} from "./embrasure-silhouette";
import type { DetectedContact } from "./mesh-contact-detector";

export interface BlockoutStudioOptions {
  viewport: Viewport;
  manifest: CaseManifest;
  initialArch?: "upper" | "lower";
  initialStageIndex?: number;
  onExit?: () => void;
  onStageChange?: (stageIndex: number) => void;
  onArchChange?: (arch: "upper" | "lower") => void;
  onTabChange?: (tab: "blockout" | "sculpt" | "prep") => void;
  onViewChange?: (preset: "front" | "bottom") => void;
  isAttachmentsVisible?: () => boolean;
}

export class BlockoutStudio {
  private viewport: Viewport;
  private manifest: CaseManifest;
  private container: HTMLElement | null = null;
  private panelEl: HTMLElement | null = null;
  private dockEl: HTMLElement | null = null;
  private expandPillEl: HTMLElement | null = null;
  private isMinimized = false;

  private isUpper = true;
  private currentStageIndex = 0;
  private isBatchProcessing = false;
  private autoOptimizedArchKeys = new Set<string>();
  private archAxisByKey = new Map<
    "U" | "L",
    {
      tiltX: number;
      tiltY: number;
      reductionPercent: number;
      autoOptimize: boolean;
      locked?: boolean;
    }
  >();
  private readonly maxStageResultsCache = 48;

  // Active protocol (starts on Stage 1 as the reference; operator locks single pull-off pitch per arch)
  private protocol: BlockoutProtocol = {
    insertionAxis: { x: 0, y: -1, z: 0, tiltX: 0, tiltY: 0, autoOptimize: false, locked: false },
    interproximal: { enabled: true, thicknessMm: 0.6, bridgeSpaces: false },
    singleGapFocusKey: "all",
    selectedContactKey: null,
    gingival: { enabled: false, reliefMm: 0.3, excludeEdentulous: true },
    undercut: {
      enabled: true,
      maxDepthMm: 0.25,
      draftAngleDeg: 2.0,
      perTooth: {},
    },
    printPrep: {
      shrinkageScalePercent: 100.5,
      drainHoles: [],
    },
  };

  // Cache of processed stages for the current arch (+ preserved per-arch cache for instant arch switching!)
  private stageResults = new Map<number, StageBlockoutResult>();
  private archStageCache = new Map<
    "upper" | "lower",
    { protocolKey: string; results: Map<number, StageBlockoutResult> }
  >();
  private protocolResultCache = new Map<string, StageBlockoutResult>();
  // Distinct sculpt deltas & spatial strokes per stage
  private stageSculptDeltas = new Map<
    number,
    Map<number, [number, number, number]>
  >();
  private stageSculptStrokes = new Map<number, SculptBrushStroke[]>();

  // 3D Objects in Viewport Scene (4 independent GPU wax layers for 0.05 ms instant toggling & 60fps sliders)
  private threeScene: Scene | null = null;
  private threeCamera: PerspectiveCamera | null = null;
  private waxMesh: Mesh | null = null; // Layer 1: Step 1 Interproximal Wedges
  private gingivalMesh: Mesh | null = null; // Layer 2: Step 1 Gingival Margin Relief
  private undercutMesh: Mesh | null = null; // Layer 3: Step 1 Dentition Undercuts
  private sculptMesh: Mesh | null = null; // Layer 4: Step 2 Volumetric Wax Carver Solids
  private liveSculptMesh: Mesh | null = null;
  private smartPocketHighlightMesh: Mesh | null = null;
  private smartPocketHighlightMat: MeshBasicMaterial | null = null;
  private waxMaterial: MeshPhysicalMaterial;
  private builtInterproxKey = "";
  private builtGingivalKey = "";
  private builtUndercutKey = "";
  private builtGingReliefMm = 0.3;

  // Dedicated Off-Main-Thread Web Worker (single-slot latest-wins queue) + Parallel Background Pre-warmer
  private blockoutWorker: Worker | null = null;
  private workerRegisteredMeshes = new Set<string>();
  private workerJobSeq = 0;
  private latestInteractiveJobId = 0;
  private workerBusy = false;
  private pendingInteractiveCompute: (() => void) | null = null;
  private workerPendingJobs = new Map<
    number,
    {
      resolve: (resp: BlockoutWorkerResponse) => void;
      reject: (err: Error) => void;
    }
  >();
  private prewarmToken = 0;
  private prewarmTimerId: ReturnType<typeof setTimeout> | null = null;
  private prewarmWorkers: Worker[] = [];
  private prewarmPhase: "idle" | "current-arch" | "other-arch" = "idle";
  private prewarmQueuedStages = new Set<number>();
  private archRefContacts = new Map<"upper" | "lower", DetectedContact[]>();
  private isMounted = false;
  private lastAppliedResultRef: StageBlockoutResult | null = null;
  private playTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private playWaitFallbackTimerId: ReturnType<typeof setTimeout> | null = null;
  private playWaitingForStageIdx: number | null = null;
  private isHeatmapApplied = false;
  private heatmapMutatedGeoms = new Set<BufferGeometry>();
  private cloudPersistUnauthorized = false;
  private isStageComputing = false;
  private lastMarkersKey = "";
  private lastToothChartKey = "";
  private sculptor: WaxSculptor | null = null;
  private contactMarkersGroup: Group | null = null;
  private embrasureSilhouettesGroup: Group | null = null;
  private lockTrapPinsGroup: Group | null = null;
  private showLockTrapPins = true;
  private lastPullOffReport: ThermoformingPullOffReport | null = null;
  private showEmbrasureSilhouettes = false;
  private showContactMarkers = false;
  private selectedContactKey: string | null = null;
  private silhouettes: EmbrasureSilhouette[] = [];

  // Draggable Contact Markers Interaction
  private isAddingContactMode = false;
  private isRemovingContactMode = false;
  private activeDraggedMarker: Mesh | null = null;
  private dragStartPos = new Vector3();
  private markerDownClientX = 0;
  private markerDownClientY = 0;
  private markerHasDragged = false;
  private hoveredMarker: Mesh | null = null;
  private markerRaycaster = new Raycaster();
  private markerPointerPos = new Vector2();
  private dragFallbackPlane = new Plane();
  private dragPlaneNormal = new Vector3();
  private dragPlaneHit = new Vector3();
  private markerActiveTouchPointers = new Set<number>();
  private markerSuppressTouchUntilAllUp = false;
  private markerBoundTarget: HTMLElement | null = null;
  private onPointerMoveBound: ((e: PointerEvent) => void) | null = null;
  private onPointerDownBound: ((e: PointerEvent) => void) | null = null;
  private onPointerUpBound: ((e: PointerEvent) => void) | null = null;
  private onDblClickBound: ((e: MouseEvent) => void) | null = null;
  private onBlockoutKeyDownBound: ((e: KeyboardEvent) => void) | null = null;

  // Step 1 Blockout Protocol Undo / Redo History
  private protocolUndoStack: BlockoutProtocol[] = [];
  private protocolRedoStack: BlockoutProtocol[] = [];
  private readonly maxProtocolHistory = 40;

  // Step 1 Occlusal Pitch-Only Setup State (Yaw & Roll locked until operator clicks Lock)
  private pitchBarEl: HTMLElement | null = null;
  private isPitchSetupActive = false;
  private prePitchHeatmapState: boolean | null = null;
  private pitchPreviewRafId: number | null = null;

  // UI State
  private activeTab: "blockout" | "sculpt" | "prep" = "blockout";
  private showHeatmap = false;
  private showWaxOverlay = true;
  private isPlaying = false;
  private playIntervalId: ReturnType<typeof setInterval> | null = null;
  private sliderDebounceId: ReturnType<typeof setTimeout> | null = null;
  private markerRecomputeRafId: number | null = null;
  private sculptRecomputeRafId: number | null = null;
  private persistDebounceId: ReturnType<typeof setTimeout> | null = null;
  private hasMountedHydration = false;

  private onExitCallback?: () => void;
  private onStageChangeCallback?: (stageIndex: number) => void;
  private onArchChangeCallback?: (arch: "upper" | "lower") => void;
  private onTabChangeCallback?: (tab: "blockout" | "sculpt" | "prep") => void;
  private onViewChangeCallback?: (preset: "front" | "bottom") => void;
  private isAttachmentsVisibleCallback?: () => boolean;

  constructor(options: BlockoutStudioOptions) {
    this.viewport = options.viewport;
    this.manifest = options.manifest;
    this.isUpper = options.initialArch ? options.initialArch === "upper" : true;
    this.currentStageIndex = options.initialStageIndex ?? 0;
    this.hydrateSavedProtocol();
    this.hasMountedHydration = true;
    this.onExitCallback = options.onExit;
    this.onStageChangeCallback = options.onStageChange;
    this.onArchChangeCallback = options.onArchChange;
    this.onTabChangeCallback = options.onTabChange;
    this.onViewChangeCallback = options.onViewChange;
    this.isAttachmentsVisibleCallback = options.isAttachmentsVisible;

    this.threeScene = this.viewport.getThreeScene
      ? this.viewport.getThreeScene()
      : null;
    this.threeCamera = this.viewport.getThreeCamera
      ? this.viewport.getThreeCamera()
      : null;

    // Smooth CAD satin lab-wax material (Titan-grade soft matte-satin finish, zero wet specular glare)
    this.waxMaterial = new MeshPhysicalMaterial({
      color: new Color(0xffffff),
      vertexColors: true,
      roughness: 0.42,
      metalness: 0.01,
      clearcoat: 0.08,
      clearcoatRoughness: 0.40,
      sheen: 0.0,
      transparent: false,
      opacity: 1.0,
      side: DoubleSide,
      depthTest: true,
      depthWrite: true,
      polygonOffset: true,
      polygonOffsetFactor: -0.25,
      polygonOffsetUnits: -0.5,
    });
  }

  public mount(container: HTMLElement): void {
    this.container = container;
    this.isMounted = true;
    this.initBlockoutWorker();
    try {
      this.initWaxMesh();
    } catch (e) {
      console.warn("initWaxMesh warning:", e);
    }
    try {
      this.initSculptor();
    } catch (e) {
      console.warn("initSculptor warning:", e);
    }
    try {
      this.initMarkerInteraction();
    } catch (e) {
      console.warn("initMarkerInteraction warning:", e);
    }
    this.renderUI();
    try {
      if (this.shouldEnterPitchSetupOnCurrentArch()) {
        this.enterPitchSetupMode();
      } else {
        this.loadCurrentStageBlockout();
        this.scheduleBackgroundPrewarm();
      }
    } catch (e) {
      console.warn("loadCurrentStageBlockout warning:", e);
    }
  }

  public unmount(): void {
    this.isMounted = false;
    this.isPitchSetupActive = false;
    this.prePitchHeatmapState = null;
    if (this.pitchPreviewRafId !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.pitchPreviewRafId);
      } else {
        clearTimeout(this.pitchPreviewRafId);
      }
      this.pitchPreviewRafId = null;
    }
    this.viewport.setPitchOnlyMode?.(null);
    this.pitchBarEl?.remove();
    this.pitchBarEl = null;
    this.stopPlayback();
    this.disposeBlockoutWorker();
    if (this.sliderDebounceId !== null) {
      clearTimeout(this.sliderDebounceId);
      this.sliderDebounceId = null;
    }
    if (this.markerRecomputeRafId !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.markerRecomputeRafId);
      } else {
        clearTimeout(this.markerRecomputeRafId);
      }
      this.markerRecomputeRafId = null;
    }
    if (this.sculptRecomputeRafId !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.sculptRecomputeRafId);
      } else {
        clearTimeout(this.sculptRecomputeRafId);
      }
      this.sculptRecomputeRafId = null;
    }
    const domEl = this.markerBoundTarget ?? this.getCanvasDomElement();
    if (domEl) {
      if (this.onPointerMoveBound)
        domEl.removeEventListener("pointermove", this.onPointerMoveBound, { capture: true });
      if (this.onPointerDownBound)
        domEl.removeEventListener("pointerdown", this.onPointerDownBound, { capture: true });
      if (this.onDblClickBound)
        domEl.removeEventListener("dblclick", this.onDblClickBound);
      domEl.style.cursor = "default";
    }
    if (this.onPointerUpBound && typeof window !== "undefined") {
      window.removeEventListener("pointerup", this.onPointerUpBound, { capture: true });
      window.removeEventListener("pointercancel", this.onPointerUpBound, { capture: true });
    }
    if (this.onBlockoutKeyDownBound && typeof window !== "undefined") {
      window.removeEventListener("keydown", this.onBlockoutKeyDownBound);
      this.onBlockoutKeyDownBound = null;
    }
    this.markerBoundTarget = null;
    this.activeDraggedMarker = null;
    this.hoveredMarker = null;
    this.viewport.setCameraLocked?.(false);
    const controls = this.viewport.getControls
      ? this.viewport.getControls()
      : null;
    if (controls) controls.enabled = true;

    if (this.sculptor) {
      this.sculptor.dispose();
      this.sculptor = null;
    }
    for (const meshRef of [
      this.waxMesh,
      this.gingivalMesh,
      this.undercutMesh,
      this.sculptMesh,
    ]) {
      if (meshRef) {
        if (meshRef.parent) {
          meshRef.parent.remove(meshRef);
        } else if (this.threeScene) {
          this.threeScene.remove(meshRef);
        }
        meshRef.geometry.dispose();
      }
    }
    this.waxMesh = null;
    this.gingivalMesh = null;
    this.undercutMesh = null;
    this.sculptMesh = null;
    this.lastAppliedResultRef = null;
    this.clearBuiltLayerKeys();
    if (this.liveSculptMesh) {
      if (this.liveSculptMesh.parent) {
        this.liveSculptMesh.parent.remove(this.liveSculptMesh);
      } else if (this.threeScene) {
        this.threeScene.remove(this.liveSculptMesh);
      }
      this.liveSculptMesh.geometry.dispose();
      this.liveSculptMesh = null;
    }
    if (this.smartPocketHighlightMesh) {
      if (this.smartPocketHighlightMesh.parent) {
        this.smartPocketHighlightMesh.parent.remove(this.smartPocketHighlightMesh);
      } else if (this.threeScene) {
        this.threeScene.remove(this.smartPocketHighlightMesh);
      }
      this.smartPocketHighlightMesh.geometry.dispose();
      this.smartPocketHighlightMesh = null;
    }
    if (this.smartPocketHighlightMat) {
      this.smartPocketHighlightMat.dispose();
      this.smartPocketHighlightMat = null;
    }
    this.protocolResultCache.clear();
    this.archStageCache.clear();
    if (this.contactMarkersGroup) {
      if (this.contactMarkersGroup.parent) {
        this.contactMarkersGroup.parent.remove(this.contactMarkersGroup);
      } else if (this.threeScene) {
        this.threeScene.remove(this.contactMarkersGroup);
      }
      while (this.contactMarkersGroup.children.length > 0) {
        const child = this.contactMarkersGroup.children[0] as Mesh;
        this.contactMarkersGroup.remove(child);
        if (child.geometry) child.geometry.dispose();
        if (child.material) {
          if (Array.isArray(child.material))
            child.material.forEach((m) => m.dispose());
          else child.material.dispose();
        }
      }
      this.contactMarkersGroup = null;
    }
    this.clearLockTrapPins3D();
    if (this.embrasureSilhouettesGroup) {
      if (this.embrasureSilhouettesGroup.parent) {
        this.embrasureSilhouettesGroup.parent.remove(
          this.embrasureSilhouettesGroup,
        );
      } else if (this.threeScene) {
        this.threeScene.remove(this.embrasureSilhouettesGroup);
      }
      while (this.embrasureSilhouettesGroup.children.length > 0) {
        const child = this.embrasureSilhouettesGroup.children[0] as Group;
        this.embrasureSilhouettesGroup.remove(child);
        child.traverse((c) => {
          if ((c as Mesh).geometry) (c as Mesh).geometry.dispose();
          if ((c as Mesh).material) {
            const mat = (c as Mesh).material;
            if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
            else mat.dispose();
          }
        });
      }
      this.embrasureSilhouettesGroup = null;
    }
    if (this.panelEl && this.panelEl.parentNode) {
      this.panelEl.parentNode.removeChild(this.panelEl);
      this.panelEl = null;
    }
    if (this.dockEl && this.dockEl.parentNode) {
      this.dockEl.parentNode.removeChild(this.dockEl);
      this.dockEl = null;
    }
    if (this.expandPillEl && this.expandPillEl.parentNode) {
      this.expandPillEl.parentNode.removeChild(this.expandPillEl);
      this.expandPillEl = null;
    }
    // Restore base tooth vertex colors
    this.restoreBaseColors();
  }

  public exit(): void {
    this.unmount();
    if (this.onExitCallback) {
      this.onExitCallback();
    }
  }

  public setMinimized(minimized: boolean): void {
    this.isMinimized = minimized;
    this.panelEl?.classList.toggle("bo-studio-panel--minimized", minimized);
    if (this.expandPillEl) {
      this.expandPillEl.classList.toggle("bo-expand-pill--visible", minimized);
    }
    this.dockEl?.classList.toggle("bo-bottom-dock--centered", minimized);
    this.pitchBarEl?.classList.toggle("bo-pitch-bar--centered", minimized);
  }

  public toggleMinimized(): boolean {
    this.setMinimized(!this.isMinimized);
    return this.isMinimized;
  }

  public isPanelMinimized(): boolean {
    return this.isMinimized;
  }

  public setActiveTab(tab: "blockout" | "sculpt" | "prep"): void {
    this.activeTab = tab;
    if (this.isMinimized) {
      this.setMinimized(false);
    }
    this.sculptor?.setSculptTabActive(tab === "sculpt");
    if (tab !== "sculpt" && this.sculptor) {
      this.sculptor.setConfig({ mode: "off" });
      this.panelEl
        ?.querySelectorAll<HTMLButtonElement>(".bo-mode-btn")
        .forEach((b) => {
          b.classList.toggle("bo-mode-btn--active", b.dataset["mode"] === "off");
        });
    }
    this.updateActiveTabPanes();
    if (tab === "prep") {
      this.refreshPreExportStatus();
    } else if (this.lockTrapPinsGroup) {
      this.lockTrapPinsGroup.visible = false;
      this.viewport.requestRender?.();
    }
    if (this.onTabChangeCallback) {
      this.onTabChangeCallback(tab);
    }
  }

  public getActiveTab(): "blockout" | "sculpt" | "prep" {
    return this.activeTab;
  }

  public toggleWaxOverlay(show?: boolean): boolean {
    this.showWaxOverlay =
      typeof show === "boolean" ? show : !this.showWaxOverlay;
    this.syncWaxLayerVisibility();
    if (this.liveSculptMesh && !this.showWaxOverlay) {
      this.liveSculptMesh.visible = false;
    }
    if (this.contactMarkersGroup) {
      this.contactMarkersGroup.visible = this.showContactMarkers;
    }
    if (this.embrasureSilhouettesGroup) {
      this.embrasureSilhouettesGroup.visible =
        this.showWaxOverlay && this.showEmbrasureSilhouettes;
    }
    this.syncOverlayCheckboxes();
    this.viewport.requestRender?.();
    return this.showWaxOverlay;
  }

  public toggleEmbrasureSilhouettes(show?: boolean): boolean {
    this.showEmbrasureSilhouettes =
      typeof show === "boolean" ? show : !this.showEmbrasureSilhouettes;
    if (
      this.showEmbrasureSilhouettes &&
      (!this.embrasureSilhouettesGroup ||
        this.embrasureSilhouettesGroup.children.length === 0)
    ) {
      const currentResult = this.stageResults.get(this.currentStageIndex);
      if (currentResult) {
        this.applyResultTo3D(currentResult);
      }
    }
    if (this.embrasureSilhouettesGroup) {
      this.embrasureSilhouettesGroup.visible =
        this.showEmbrasureSilhouettes && this.showWaxOverlay;
    }
    this.syncOverlayCheckboxes();
    this.viewport.requestRender?.();
    return this.showEmbrasureSilhouettes;
  }

  public toggleContactMarkers(show?: boolean): boolean {
    this.showContactMarkers =
      typeof show === "boolean" ? show : !this.showContactMarkers;
    if (
      this.showContactMarkers &&
      (!this.contactMarkersGroup ||
        this.contactMarkersGroup.children.length === 0 ||
        this.lastMarkersKey === "hidden")
    ) {
      const currentResult = this.stageResults.get(this.currentStageIndex);
      if (currentResult) {
        this.applyResultTo3D(currentResult);
      }
    }
    if (this.contactMarkersGroup) {
      this.contactMarkersGroup.visible = this.showContactMarkers;
    }
    this.syncOverlayCheckboxes();
    this.viewport.requestRender?.();
    return this.showContactMarkers;
  }

  public selectContact(key: string | null): void {
    this.selectedContactKey = key;
    this.highlightActiveSilhouette(key);

    if (this.contactMarkersGroup) {
      this.contactMarkersGroup.children.forEach((obj) => {
        const marker = obj as Mesh;
        if (marker.userData?.contactKey === key) {
          (marker.material as MeshStandardMaterial).color.set(0x38bdf8);
          (marker.material as MeshStandardMaterial).emissive.set(0x0284c7);
        } else {
          (marker.material as MeshStandardMaterial).color.set(0xfacc15);
          (marker.material as MeshStandardMaterial).emissive.set(0xca8a04);
        }
      });
    }

    this.container
      ?.querySelectorAll<HTMLTableRowElement>(".bo-contact-row")
      .forEach((tr) => {
        const rowKey = tr.getAttribute("data-contact-key");
        const isSel = rowKey === key;
        tr.style.background = isSel ? "rgba(245, 158, 11, 0.18)" : "";
        tr.style.borderLeft = isSel ? "3px solid #facc15" : "";
      });

    const activeFocusKey =
      (this.protocol.singleGapFocusKey && this.protocol.singleGapFocusKey !== "all"
        ? this.protocol.singleGapFocusKey
        : key) || (this.isUpper ? "11-21" : "41-31");
    const focusPill = this.container?.querySelector(".bo-wax-focus-pill");
    if (focusPill && this.protocol.singleGapFocusKey !== "all" && (key || activeFocusKey)) {
      focusPill.innerHTML = `Active Focus: <strong style="color:#facc15;">${key || activeFocusKey}</strong> <span style="color:#64748b;">(Click any row or 3D sphere to inspect another gap)</span>`;
    }

    this.protocol.selectedContactKey = key;
    this.syncContactRotateUI();
    if (this.protocol.singleGapFocusKey !== "all" && key) {
      if (this.protocol.singleGapFocusKey !== key) {
        this.protocol.singleGapFocusKey = key;
        this.recomputeCurrentBlockout();
      }
    }
    this.viewport.requestRender?.();
  }

  private highlightActiveSilhouette(activeKey: string | null): void {
    if (!this.embrasureSilhouettesGroup) return;
    this.embrasureSilhouettesGroup.children.forEach((child) => {
      const isSel = child.name === `embrasure-${activeKey}`;
      const primaryColor = isSel ? new Color(0xfbbf24) : new Color(0x06b6d4);
      const opacity = isSel ? 0.38 : 0.16;

      child.traverse((c) => {
        if ((c as any).isLine || (c as any).isLineSegments) {
          const mat = (c as any).material as LineBasicMaterial;
          mat.color.copy(primaryColor);
          mat.opacity = isSel ? 0.95 : 0.75;
        } else if ((c as any).isMesh) {
          const mat = (c as any).material as MeshBasicMaterial;
          mat.color.copy(primaryColor);
          mat.opacity = opacity;
        }
      });
    });
  }

  public toggleHeatmap(show?: boolean): boolean {
    this.showHeatmap = typeof show === "boolean" ? show : !this.showHeatmap;
    this.loadCurrentStageBlockout();
    this.syncOverlayCheckboxes();
    return this.showHeatmap;
  }

  public getArch(): "upper" | "lower" {
    return this.isUpper ? "upper" : "lower";
  }

  public getStageIndex(): number {
    return this.currentStageIndex;
  }

  private isContactKeyForArch(key: string, isUpper: boolean): boolean {
    if (!key || key === "all") return true;
    if (key.startsWith("UC")) return isUpper;
    if (key.startsWith("LC")) return !isUpper;
    const m = /^(\d+)-(\d+)$/.exec(key);
    if (!m) return true;
    const tA = Number(m[1]);
    const tB = Number(m[2]);
    const aUpper = tA >= 11 && tA <= 28;
    const bUpper = tB >= 11 && tB <= 28;
    const aLower = tA >= 31 && tA <= 48;
    const bLower = tB >= 31 && tB <= 48;
    if (isUpper) return aUpper && bUpper;
    return aLower && bLower;
  }

  /**
   * Returns the true number of active treatment stages for the given arch (handles unequal
   * Upper/Lower stage counts such as Muhsina U = 43 Upper / 25 Lower).
   */
  public getActiveArchStageCount(isUpper = this.isUpper): number {
    const stages = this.manifest.treatmentStages;
    const total = stages.length;
    if (total <= 1) return Math.max(1, total);

    const explicit = isUpper
      ? (this.manifest.upperStagesCount ?? this.manifest.doctorNotes?.aligner_counts?.upper)
      : (this.manifest.lowerStagesCount ?? this.manifest.doctorNotes?.aligner_counts?.lower);
    if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 1 && explicit < total) {
      return Math.floor(explicit);
    }

    // Detect trailing repeated/held arch assets when manifest omits explicit per-arch count
    let lastDistinctIdx = 0;
    let prevKey = "";
    for (let i = 0; i < total; i++) {
      const s = stages[i]!;
      const asset = isUpper ? s.upper : s.lower;
      const archNum = isUpper ? s.upperStageNumber : s.lowerStageNumber;
      const key =
        archNum !== undefined
          ? `n:${archNum}`
          : asset
            ? `a:${asset.url ?? asset.filename ?? i}`
            : `i:${i}`;
      if (i === 0 || key !== prevKey) {
        lastDistinctIdx = i;
        prevKey = key;
      }
    }
    return Math.max(1, Math.min(total, lastDistinctIdx + 1));
  }

  private buildProtocolSignatureFor(proto: BlockoutProtocol): string {
    return JSON.stringify({
      ip: proto.interproximal,
      sg: proto.singleGapFocusKey ?? "all",
      g: proto.gingival,
      uc: {
        enabled: proto.undercut.enabled,
        maxDepthMm: proto.undercut.maxDepthMm,
        draftAngleDeg: proto.undercut.draftAngleDeg,
        perTooth: proto.undercut.perTooth,
      },
      tx: proto.insertionAxis.tiltX,
      ty: proto.insertionAxis.tiltY,
      ao: proto.insertionAxis.autoOptimize ?? false,
      co: proto.contactOverrides ?? null,
      cr: proto.contactRotations ?? null,
      cc: proto.customContacts ?? null,
      dc: proto.disabledContacts ?? null,
    });
  }

  private buildArchProtocolSignature(): string {
    return this.buildProtocolSignatureFor(this.protocol);
  }

  private clearContactTableDisplay(badgeText = "Surveying arch..."): void {
    this.container?.querySelectorAll<HTMLElement>(".bo-fit-badge").forEach((el) => {
      el.style.background = "#334155";
      el.textContent = badgeText;
    });
    this.container?.querySelectorAll<HTMLElement>(".bo-wax-volume").forEach((el) => {
      el.textContent = "—";
    });
    this.container?.querySelectorAll<HTMLElement>(".bo-contacts-sealed").forEach((el) => {
      el.textContent = "—";
    });
    this.container?.querySelectorAll<HTMLElement>(".bo-contacts-table-body").forEach((el) => {
      el.innerHTML = `<tr><td colspan="3" style="padding: 6px 4px; color: #94a3b8; text-align: center;">${badgeText}</td></tr>`;
    });
  }

  private setStageComputingIndicator(computing: boolean): void {
    this.isStageComputing = computing;
    if (!this.dockEl) return;
    const stageBadgeEl = this.dockEl.querySelector<HTMLElement>(".bo-dock-stage-badge");
    if (!stageBadgeEl) return;
    if (computing) {
      stageBadgeEl.className = "bo-dock-stage-badge";
      stageBadgeEl.textContent = "Updating wax…";
    } else {
      const totalStages = this.getActiveArchStageCount();
      if (this.currentStageIndex === 0) {
        stageBadgeEl.className = "bo-dock-stage-badge bo-dock-stage-badge--ref";
        stageBadgeEl.textContent = "★ Ref";
      } else {
        stageBadgeEl.className = "bo-dock-stage-badge";
        stageBadgeEl.textContent = `Stage ${this.currentStageIndex + 1}/${totalStages}`;
      }
    }
  }

  private hideAllWaxOverlaysTemporarily(): void {
    for (const meshRef of [
      this.waxMesh,
      this.gingivalMesh,
      this.undercutMesh,
      this.sculptMesh,
      this.liveSculptMesh,
    ]) {
      if (meshRef) meshRef.visible = false;
    }
    if (this.contactMarkersGroup) this.contactMarkersGroup.visible = false;
    if (this.embrasureSilhouettesGroup) this.embrasureSilhouettesGroup.visible = false;
    this.viewport.requestRender?.();
  }

  /** Fast deterministic geometry fingerprint to detect identical passive-arch stages. */
  private computeArchGeomFingerprint(geom: BufferGeometry): string {
    const pos = geom.getAttribute("position");
    if (!pos || pos.count === 0) return "empty";
    const n = pos.count;
    const step = Math.max(1, Math.floor(n / 7));
    const parts: number[] = [n];
    for (let i = 0; i < n && parts.length < 22; i += step) {
      parts.push(
        Math.round(pos.getX(i) * 100),
        Math.round(pos.getY(i) * 100),
        Math.round(pos.getZ(i) * 100),
      );
    }
    return parts.join(",");
  }

  /** Clones a cached StageBlockoutResult for an identical passive-arch stage (< 1 ms). */
  private cloneCachedStageResult(
    src: StageBlockoutResult,
    stageIdx: number,
    baseGeom: BufferGeometry,
  ): StageBlockoutResult {
    const stageNum = stageIdx + 1;
    const stageId = `stage-${String(stageNum).padStart(2, "0")}`;
    return {
      stageId,
      stageNumber: stageNum,
      baseGeometry: baseGeom,
      waxGeometry: src.waxGeometry ? src.waxGeometry.clone() : null,
      interproximalOverlayGeometry: src.interproximalOverlayGeometry
        ? src.interproximalOverlayGeometry.clone()
        : null,
      gingivalGeometry: src.gingivalGeometry ? src.gingivalGeometry.clone() : null,
      undercutGeometry: src.undercutGeometry ? src.undercutGeometry.clone() : null,
      sculptOverlayGeometry: src.sculptOverlayGeometry
        ? src.sculptOverlayGeometry.clone()
        : null,
      interproximalGeometry: null,
      mergedGeometry: null,
      survey: src.survey,
      lastUpdated: Date.now(),
      fittingSummary: src.fittingSummary,
      adaptedAxis: src.adaptedAxis,
    };
  }

  public setArch(arch: "upper" | "lower"): void {
    if ((arch === "upper") === this.isUpper) return;
    this.clearLockTrapPins3D();
    this.lastPullOffReport = null;
    const outgoingArch: "upper" | "lower" = this.isUpper ? "upper" : "lower";
    const outgoingKey: "U" | "L" = this.isUpper ? "U" : "L";
    const prevAxis = this.archAxisByKey.get(outgoingKey);
    this.archAxisByKey.set(outgoingKey, {
      tiltX: this.protocol.insertionAxis.tiltX,
      tiltY: this.protocol.insertionAxis.tiltY,
      reductionPercent: prevAxis?.reductionPercent ?? 0,
      autoOptimize: this.protocol.insertionAxis.autoOptimize ?? false,
      locked: this.protocol.insertionAxis.locked ?? prevAxis?.locked ?? false,
    });
    const outgoingSig = this.buildArchProtocolSignature();
    if (
      this.stageResults.size > 0 &&
      this.stageSculptDeltas.size === 0 &&
      this.stageSculptStrokes.size === 0
    ) {
      this.archStageCache.set(outgoingArch, {
        protocolKey: outgoingSig,
        results: new Map(this.stageResults),
      });
    }

    this.isUpper = arch === "upper";
    if (
      this.protocol.singleGapFocusKey &&
      this.protocol.singleGapFocusKey !== "all"
    ) {
      const defaultFocus = this.isUpper ? "11-21" : "41-31";
      this.selectedContactKey = defaultFocus;
      this.protocol.selectedContactKey = defaultFocus;
      this.protocol.singleGapFocusKey = defaultFocus;
    } else {
      this.selectedContactKey = null;
      this.protocol.selectedContactKey = null;
    }
    this.stopPlayback();
    this.cancelBackgroundPrewarm();
    // Invalidate any in-flight interactive worker request from the outgoing arch
    this.latestInteractiveJobId++;
    this.pendingInteractiveCompute = null;
    this.clearContactTableDisplay(
      this.isUpper ? "Surveying Upper Arch..." : "Surveying Lower Arch...",
    );

    // Clamp active stage index to incoming arch's actual stage count (e.g. Muhsina 43U -> 25L)
    const maxIncomingIdx = Math.max(0, this.getActiveArchStageCount() - 1);
    const stageWasClamped = this.currentStageIndex > maxIncomingIdx;
    if (stageWasClamped) {
      this.currentStageIndex = maxIncomingIdx;
    }

    const incomingKey: "U" | "L" = this.isUpper ? "U" : "L";
    const savedIncomingAxis = this.archAxisByKey.get(incomingKey);
    this.protocol.insertionAxis.y = this.isUpper ? -1 : 1;
    this.protocol.insertionAxis.tiltX = savedIncomingAxis?.tiltX ?? 0;
    this.protocol.insertionAxis.tiltY = savedIncomingAxis?.tiltY ?? 0;
    this.protocol.insertionAxis.autoOptimize =
      savedIncomingAxis?.autoOptimize ?? false;
    this.protocol.insertionAxis.locked = savedIncomingAxis?.locked ?? false;
    this.syncPitchBarDOM();
    this.clearStageResultsSafely();
    this.protocolResultCache.clear();
    const incomingSig = this.buildArchProtocolSignature();
    const cachedArch = this.archStageCache.get(arch);
    if (cachedArch && cachedArch.protocolKey === incomingSig) {
      cachedArch.results.forEach((res, k) => this.setStageResultCached(k, res));
    }
    this.lastAppliedResultRef = null;
    this.clearBuiltLayerKeys();
    this.lastMarkersKey = "";
    this.lastToothChartKey = "";
    this.stageSculptDeltas.clear();
    this.stageSculptStrokes.clear();
    for (const meshRef of [
      this.waxMesh,
      this.gingivalMesh,
      this.undercutMesh,
      this.sculptMesh,
    ]) {
      if (meshRef) {
        meshRef.visible = false;
        if (
          meshRef.geometry &&
          !this.isWaxGeomCachedElsewhere(meshRef.geometry)
        ) {
          meshRef.geometry.dispose();
        }
        meshRef.geometry = new BufferGeometry();
        if (meshRef.parent) {
          meshRef.parent.remove(meshRef);
        }
      }
    }
    if (this.liveSculptMesh) {
      this.liveSculptMesh.visible = false;
      if (this.liveSculptMesh.parent) {
        this.liveSculptMesh.parent.remove(this.liveSculptMesh);
      }
    }
    if (this.smartPocketHighlightMesh) {
      this.smartPocketHighlightMesh.visible = false;
      if (this.smartPocketHighlightMesh.parent) {
        this.smartPocketHighlightMesh.parent.remove(this.smartPocketHighlightMesh);
      }
    }
    if (this.contactMarkersGroup && this.contactMarkersGroup.parent) {
      this.contactMarkersGroup.parent.remove(this.contactMarkersGroup);
    }
    if (
      this.embrasureSilhouettesGroup &&
      this.embrasureSilhouettesGroup.parent
    ) {
      this.embrasureSilhouettesGroup.parent.remove(
        this.embrasureSilhouettesGroup,
      );
    }
    // Notify viewport to switch active visible layer FIRST before querying geometry
    if (this.onArchChangeCallback) {
      this.onArchChangeCallback(arch);
    }
    if (stageWasClamped && this.onStageChangeCallback) {
      this.onStageChangeCallback(this.currentStageIndex);
    }
    if (this.shouldEnterPitchSetupOnCurrentArch()) {
      this.enterPitchSetupMode();
    } else {
      this.exitPitchSetupUiOnly();
      this.loadCurrentStageBlockout();
      this.scheduleBackgroundPrewarm();
    }
    this.syncPitchBarDOM();
    this.updateUI();
    this.syncWaxModeUI();
  }

  private cloneProtocolSnapshot(): BlockoutProtocol {
    return {
      insertionAxis: { ...this.protocol.insertionAxis },
      interproximal: { ...this.protocol.interproximal },
      gingival: { ...this.protocol.gingival },
      undercut: {
        ...this.protocol.undercut,
        perTooth: { ...this.protocol.undercut.perTooth },
      },
      printPrep: {
        shrinkageScalePercent: this.protocol.printPrep.shrinkageScalePercent,
        drainHoles: this.protocol.printPrep.drainHoles.map((h) => ({
          ...h,
          position: [...h.position] as [number, number, number],
          normal: [...h.normal] as [number, number, number],
        })),
      },
      contactOverrides: this.protocol.contactOverrides
        ? Object.fromEntries(
            Object.entries(this.protocol.contactOverrides).map(([k, v]) => [
              k,
              [v[0], v[1], v[2]] as [number, number, number],
            ]),
          )
        : undefined,
      contactRotations: this.protocol.contactRotations
        ? { ...this.protocol.contactRotations }
        : undefined,
      customContacts: this.protocol.customContacts
        ? this.protocol.customContacts.map((c) => ({
            ...c,
            position: [c.position[0], c.position[1], c.position[2]] as [number, number, number],
          }))
        : undefined,
      disabledContacts: this.protocol.disabledContacts
        ? { ...this.protocol.disabledContacts }
        : undefined,
      singleGapFocusKey: this.protocol.singleGapFocusKey,
      selectedContactKey: this.protocol.selectedContactKey,
      colorMode: this.protocol.colorMode,
    };
  }

  private pushProtocolUndoSnapshot(): void {
    this.protocolUndoStack.push(this.cloneProtocolSnapshot());
    if (this.protocolUndoStack.length > this.maxProtocolHistory) {
      this.protocolUndoStack.shift();
    }
    this.protocolRedoStack = [];
    this.updateBlockoutUndoRedoButtons();
  }

  public undoBlockout(): boolean {
    const prev = this.protocolUndoStack.pop();
    if (!prev) return false;
    this.protocolRedoStack.push(this.cloneProtocolSnapshot());
    this.applyProtocolSnapshot(prev);
    return true;
  }

  public redoBlockout(): boolean {
    const next = this.protocolRedoStack.pop();
    if (!next) return false;
    this.protocolUndoStack.push(this.cloneProtocolSnapshot());
    this.applyProtocolSnapshot(next);
    return true;
  }

  private applyProtocolSnapshot(snap: BlockoutProtocol): void {
    this.cancelBackgroundPrewarm();
    this.protocol = snap;
    this.selectedContactKey =
      snap.selectedContactKey ??
      (snap.singleGapFocusKey && snap.singleGapFocusKey !== "all"
        ? snap.singleGapFocusKey
        : null);
    this.clearStageResultsSafely();
    this.archStageCache.clear();
    this.protocolResultCache.clear();
    this.lastAppliedResultRef = null;
    this.clearBuiltLayerKeys();
    this.lastMarkersKey = "";
    this.lastToothChartKey = "";
    this.syncAllProtocolControlsToDOM();
    this.recomputeCurrentBlockout();
    this.scheduleBackgroundPrewarm();
    this.updateBlockoutUndoRedoButtons();
  }

  private syncAllProtocolControlsToDOM(): void {
    if (!this.panelEl) return;
    const setChk = (sel: string, val: boolean) => {
      const el = this.panelEl?.querySelector<HTMLInputElement>(sel);
      if (el) el.checked = val;
    };
    setChk(".bo-chk-prox", this.protocol.interproximal.enabled);
    setChk(".bo-chk-bridge-spaces", this.protocol.interproximal.bridgeSpaces);
    setChk(".bo-chk-ging", this.protocol.gingival.enabled);
    setChk(".bo-chk-uc", this.protocol.undercut.enabled);
    setChk(".bo-chk-contrast-wax", this.protocol.colorMode === "contrast");

    const rngProx = this.panelEl.querySelector<HTMLInputElement>(".bo-range-prox");
    if (rngProx) rngProx.value = String(this.protocol.interproximal.thicknessMm);
    const valProx = this.panelEl.querySelector(".bo-val-prox");
    if (valProx) valProx.textContent = `${this.protocol.interproximal.thicknessMm.toFixed(2)} mm`;

    const rngGing = this.panelEl.querySelector<HTMLInputElement>(".bo-range-ging");
    if (rngGing) rngGing.value = String(this.protocol.gingival.reliefMm);
    const valGing = this.panelEl.querySelector(".bo-val-ging");
    if (valGing) valGing.textContent = `${this.protocol.gingival.reliefMm.toFixed(2)} mm`;

    const rngUc = this.panelEl.querySelector<HTMLInputElement>(".bo-range-uc");
    if (rngUc) rngUc.value = String(this.protocol.undercut.maxDepthMm);
    const valUc = this.panelEl.querySelector(".bo-val-uc");
    if (valUc) valUc.textContent = `${this.protocol.undercut.maxDepthMm.toFixed(2)} mm`;

    this.syncWaxModeUI();
    this.renderToothChart();
  }

  private updateBlockoutUndoRedoButtons(): void {
    if (!this.panelEl) return;
    const btnUndo = this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-blockout-undo");
    const btnRedo = this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-blockout-redo");
    if (btnUndo) {
      btnUndo.disabled = this.protocolUndoStack.length === 0;
      btnUndo.title =
        this.protocolUndoStack.length > 0
          ? `Undo last blockout change (${this.protocolUndoStack.length} available) • ⌘Z`
          : "Nothing to undo";
    }
    if (btnRedo) {
      btnRedo.disabled = this.protocolRedoStack.length === 0;
      btnRedo.title =
        this.protocolRedoStack.length > 0
          ? `Redo blockout change (${this.protocolRedoStack.length} available) • ⌘⇧Z`
          : "Nothing to redo";
    }
  }

  private snapPointToGap(
    rawPoint: [number, number, number],
    hintNormal?: [number, number, number],
    isAnterior?: boolean,
    isManualDrag = false,
  ): [number, number, number] {
    const baseGeom = this.getBaseGeometry();
    if (!baseGeom) return rawPoint;
    const cachedCtx = (baseGeom.userData?.__boPrecompute as { meshContext?: ReturnType<typeof buildConformalMeshContext> } | undefined)?.meshContext;
    const meshCtx = cachedCtx ?? buildConformalMeshContext(baseGeom, this.isUpper);
    if (!meshCtx) return rawPoint;
    const snapped = snapContactToLocalGap(rawPoint, hintNormal, meshCtx, {
      isCustomOrDragged: true,
      // On manual drags: preserve exact Y height and cap horizontal nudge to <= 0.40 mm (only inside open gaps)
      // while still auto-aligning the invisible contact axis behind the scenes.
      // On brand-new "+ Add Marker" clicks: allow full center + height snapping.
      snapYIfBuried: !isManualDrag,
      maxHorizontalNudgeMm: isManualDrag ? 0.40 : undefined,
      isAnterior,
    });
    return snapped.snapped ? snapped.position : rawPoint;
  }

  private syncWaxModeUI(): void {
    if (!this.panelEl) return;
    const isAll = !this.protocol.singleGapFocusKey || this.protocol.singleGapFocusKey === "all";
    const btnAll = this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-wax-mode--all");
    const btnSingle = this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-wax-mode--single");
    const pill = this.panelEl.querySelector<HTMLElement>(".bo-wax-focus-pill");
    const setActive = (btn: HTMLButtonElement | null, active: boolean) => {
      if (!btn) return;
      btn.style.borderColor = active ? "#e58189" : "rgba(255,255,255,0.15)";
      btn.style.background = active ? "rgba(229,129,137,0.18)" : "rgba(255,255,255,0.05)";
      btn.style.color = active ? "#e58189" : "#94a3b8";
    };
    setActive(btnAll, isAll);
    setActive(btnSingle, !isAll);
    if (pill) {
      if (isAll) {
        pill.innerHTML =
          "Showing full arch digital wax across all interproximal embrasures (Titan CAD standard).";
      } else {
        const activeKey =
          this.protocol.singleGapFocusKey ||
          this.selectedContactKey ||
          (this.isUpper ? "11-21" : "41-31");
        pill.innerHTML = `Active Focus: <strong style="color:#ffe600;">${activeKey}</strong> <span style="color:#64748b;">(Click any row or 3D sphere to inspect another gap)</span>`;
      }
    }
  }

  public setStageIndex(index: number): void {
    if (index === this.currentStageIndex) return;
    this.clearLockTrapPins3D();
    this.lastPullOffReport = null;
    this.currentStageIndex = index;
    if (this.onStageChangeCallback) {
      // Host (treatment-app) will navigate to the stage mesh and then call applyCurrentStageBlockout()
      this.onStageChangeCallback(index);
      return;
    }
    this.loadCurrentStageBlockout();
    this.updateUI();
    this.syncWaxModeUI();
  }

  private initWaxMesh(): void {
    if (!this.threeScene) return;
    const geom = new BufferGeometry();
    this.waxMesh = new Mesh(geom, this.waxMaterial);
    this.waxMesh.name = "digital-wax-overlay";
    this.waxMesh.renderOrder = 20;
    enableAcceleratedRaycast(this.waxMesh);
    this.threeScene.add(this.waxMesh);

    this.gingivalMesh = new Mesh(new BufferGeometry(), this.waxMaterial);
    this.gingivalMesh.name = "digital-wax-gingival-overlay";
    this.gingivalMesh.renderOrder = 20;
    this.gingivalMesh.visible = false;
    this.threeScene.add(this.gingivalMesh);

    this.undercutMesh = new Mesh(new BufferGeometry(), this.waxMaterial);
    this.undercutMesh.name = "digital-wax-undercut-overlay";
    this.undercutMesh.renderOrder = 20;
    this.undercutMesh.visible = false;
    this.threeScene.add(this.undercutMesh);

    this.sculptMesh = new Mesh(new BufferGeometry(), this.waxMaterial);
    this.sculptMesh.name = "digital-wax-sculpt-overlay";
    this.sculptMesh.renderOrder = 21;
    this.sculptMesh.visible = false;
    enableAcceleratedRaycast(this.sculptMesh);
    this.threeScene.add(this.sculptMesh);

    this.sculptor?.setSecondaryMeshes([this.waxMesh, this.sculptMesh]);

    this.liveSculptMesh = new Mesh(new BufferGeometry(), this.waxMaterial);
    this.liveSculptMesh.name = "digital-wax-live-sculpt-preview";
    this.liveSculptMesh.renderOrder = 21;
    this.liveSculptMesh.visible = false;
    this.threeScene.add(this.liveSculptMesh);

    this.smartPocketHighlightMat = new MeshBasicMaterial({
      color: 0x22c55e,
      transparent: true,
      opacity: 0.30,
      depthWrite: false,
      side: DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.smartPocketHighlightMesh = new Mesh(
      new BufferGeometry(),
      this.smartPocketHighlightMat,
    );
    this.smartPocketHighlightMesh.name = "smart-undercut-pocket-highlight";
    this.smartPocketHighlightMesh.renderOrder = 22;
    this.smartPocketHighlightMesh.visible = false;
    this.threeScene.add(this.smartPocketHighlightMesh);
  }

  private initSculptor(): void {
    if (!this.threeScene || !this.threeCamera || !this.container) return;
    const domEl = this.container.querySelector("canvas") || this.container;

    this.sculptor = new WaxSculptor(
      this.threeScene,
      this.threeCamera,
      domEl as HTMLElement,
      {
        onRenderNeeded: () => {
          this.viewport.requestRender?.();
        },
        onStrokeFinished: (evt: SculptStrokeEvent) => {
          this.stageSculptDeltas.set(this.currentStageIndex, evt.deltas);
          if (evt.strokes) {
            this.stageSculptStrokes.set(this.currentStageIndex, evt.strokes);
          }
          if (evt.isLivePreview) {
            this.updateLiveSculptPreview(evt);
            return;
          }
          // Offload print-grade volumetric solid refinement to the Web Worker (zero UI freeze!),
          // keeping `liveSculptMesh` visible until the high-res `sculptMesh` swaps in seamlessly.
          this.invalidateProtocolCacheForStage(this.currentStageIndex);
          if (this.blockoutWorker && evt.strokes) {
            this.recomputeCurrentBlockoutAsync({ hideLivePreviewOnFinish: true });
            this.updateUndoRedoButtons();
            return;
          }
          if (this.sculptRecomputeRafId !== null) {
            if (typeof cancelAnimationFrame === "function") {
              cancelAnimationFrame(this.sculptRecomputeRafId);
            } else {
              clearTimeout(this.sculptRecomputeRafId);
            }
          }
          const scheduleNextFrame =
            typeof requestAnimationFrame === "function"
              ? requestAnimationFrame
              : (cb: FrameRequestCallback) => setTimeout(cb, 0) as unknown as number;
          this.sculptRecomputeRafId = scheduleNextFrame(() => {
            this.sculptRecomputeRafId = null;
            if (!this.panelEl) return;
            this.recomputeCurrentBlockout();
            if (this.liveSculptMesh) {
              this.liveSculptMesh.visible = false;
            }
            this.syncWaxLayerVisibility();
            this.updateUndoRedoButtons();
          });
        },
        onOrbitLockChange: (locked: boolean) => {
          this.viewport.setCameraLocked?.(locked);
          const controls = this.viewport.getControls
            ? this.viewport.getControls()
            : null;
          if (controls) controls.enabled = !locked;
          const badge = this.panelEl?.querySelector<HTMLElement>(
            ".bo-sculpt-status-pill",
          );
          if (badge && this.sculptor) {
            const eff = this.sculptor.getEffectiveMode();
            badge.textContent = this.sculptor.isAltQuickDrawActive()
              ? `Alt Held: ${eff === "smooth" ? "Smoothing" : eff === "remove" ? "Carving" : "Quick Drawing"} (Camera Locked)`
              : eff === "off"
                ? "Mode: Orbit Camera (Hold Alt + Drag to Draw)"
                : `Active Brush: ${eff === "add" ? "+ Add Wax" : eff === "remove" ? "- Carve Wax" : "~ Smooth"} (Drag on Teeth)`;
          }
        },
        onSmartPocketChange: (preview: SmartPocketPreview | null) => {
          this.updateSmartPocketHighlight(preview);
        },
        onConfigSync: (cfg) => {
          if (!this.panelEl) return;
          this.panelEl
            .querySelectorAll<HTMLButtonElement>(".bo-mode-btn")
            .forEach((b) => {
              b.classList.toggle("bo-mode-btn--active", b.dataset["mode"] === cfg.mode);
            });
          const rngRad = this.panelEl.querySelector<HTMLInputElement>(".bo-range-radius");
          const lblRad = this.panelEl.querySelector(".bo-val-radius");
          if (rngRad) rngRad.value = String(cfg.radiusMm);
          if (lblRad) lblRad.textContent = `${cfg.radiusMm.toFixed(1)} mm`;
          const chkSmart = this.panelEl.querySelector<HTMLInputElement>(".bo-chk-smart-sculpt");
          if (chkSmart) chkSmart.checked = (cfg.boundaryMode ?? "smart") === "smart";
          const badge = this.panelEl.querySelector<HTMLElement>(".bo-sculpt-status-pill");
          if (badge) {
            const boundaryPrefix = (cfg.boundaryMode ?? "smart") === "smart" ? "Smart" : "Freeform";
            badge.textContent =
              cfg.mode === "off"
                ? "Mode: Orbit Camera (Hold Alt + Drag to Draw)"
                : `${boundaryPrefix} Brush: ${cfg.mode === "add" ? "+ Add Wax" : cfg.mode === "remove" ? "- Carve Wax" : "~ Smooth"} (Drag on Teeth)`;
          }
        },
        onShortcutUndo: () => {
          if (this.sculptor?.undo()) {
            this.updateUndoRedoButtons();
            return true;
          }
          return false;
        },
        onShortcutRedo: () => {
          if (this.sculptor?.redo()) {
            this.updateUndoRedoButtons();
            return true;
          }
          return false;
        },
      },
    );
    this.sculptor.setConfig({ radiusMm: 1.6, strength: 0.65, boundaryMode: "smart" });
    this.sculptor.setSculptTabActive(this.activeTab === "sculpt");
  }

  private updateSmartPocketHighlight(preview: SmartPocketPreview | null): void {
    const badge = this.panelEl?.querySelector<HTMLElement>(".bo-sculpt-status-pill");
    if (!preview || !this.smartPocketHighlightMesh || !this.smartPocketHighlightMat) {
      if (this.smartPocketHighlightMesh) {
        this.smartPocketHighlightMesh.visible = false;
        this.viewport.requestRender?.();
      }
      return;
    }

    if (badge) {
      const actionLabel =
        preview.mode === "add"
          ? "Smart Add"
          : preview.mode === "remove"
            ? "Smart Carve"
            : "Smart Smooth";
      badge.textContent =
        preview.kind === "none"
          ? `${actionLabel} · Move over undercut or tooth gap`
          : `${actionLabel} · ${preview.label}`;
    }

    if (preview.kind === "none" || !preview.vertices || preview.vertices.size === 0) {
      if (this.smartPocketHighlightMesh.visible) {
        this.smartPocketHighlightMesh.visible = false;
        this.viewport.requestRender?.();
      }
      return;
    }

    const baseGeom = this.getBaseGeometry();
    const layerMesh = this.viewport.getLayerMesh
      ? this.viewport.getLayerMesh(this.getLayerId())
      : null;
    if (!baseGeom || !layerMesh) return;

    const pos = baseGeom.getAttribute("position");
    const norm = baseGeom.getAttribute("normal");
    if (!pos) return;
    const index = baseGeom.getIndex();
    const { offsets, triIds } = this.ensureVertexTriTable(baseGeom);

    const triSet = new Set<number>();
    for (const vi of preview.vertices) {
      const start = offsets[vi]!;
      const end = offsets[vi + 1]!;
      for (let p = start; p < end; p++) {
        triSet.add(triIds[p]!);
        if (triSet.size >= 4500) break;
      }
      if (triSet.size >= 4500) break;
    }

    if (triSet.size === 0) {
      this.smartPocketHighlightMesh.visible = false;
      this.viewport.requestRender?.();
      return;
    }

    if (this.smartPocketHighlightMesh.parent !== layerMesh) {
      if (this.smartPocketHighlightMesh.parent) {
        this.smartPocketHighlightMesh.parent.remove(this.smartPocketHighlightMesh);
      }
      layerMesh.add(this.smartPocketHighlightMesh);
      this.smartPocketHighlightMesh.position.set(0, 0, 0);
      this.smartPocketHighlightMesh.rotation.set(0, 0, 0);
      this.smartPocketHighlightMesh.scale.set(1, 1, 1);
    }

    const outPos = new Float32Array(triSet.size * 9);
    let w = 0;
    const lift = 0.04;
    for (const t of triSet) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      const vs = [i0, i1, i2];
      for (let k = 0; k < 3; k++) {
        const vi = vs[k]!;
        const nx = norm ? norm.getX(vi) : 0;
        const ny = norm ? norm.getY(vi) : 0;
        const nz = norm ? norm.getZ(vi) : 0;
        outPos[w++] = pos.getX(vi) + nx * lift;
        outPos[w++] = pos.getY(vi) + ny * lift;
        outPos[w++] = pos.getZ(vi) + nz * lift;
      }
    }

    this.smartPocketHighlightMat.color.setHex(
      preview.mode === "remove"
        ? 0xef4444
        : preview.mode === "smooth"
          ? 0x38bdf8
          : 0x22c55e,
    );
    this.smartPocketHighlightMesh.geometry.dispose();
    const g = new BufferGeometry();
    g.setAttribute("position", new BufferAttribute(outPos, 3));
    this.smartPocketHighlightMesh.geometry = g;
    this.smartPocketHighlightMesh.visible = true;
    this.viewport.requestRender?.();
  }

  private getLayerId(): string {
    return this.isUpper ? "upper-arch" : "lower-arch";
  }

  private getBaseGeometry(): BufferGeometry | null {
    if (!this.viewport.getLayerGeometry) return null;
    const geom = this.viewport.getLayerGeometry(this.getLayerId());
    if (geom) {
      const pos = geom.getAttribute("position");
      if (pos) {
        if (
          !geom.userData.pristinePositions ||
          geom.userData.pristinePositions.length !== pos.array.length
        ) {
          geom.userData.pristinePositions = new Float32Array(pos.array);
        }
      }
    }
    return geom;
  }

  private buildProtocolCacheKey(stageIndex: number): string {
    const strokes = this.stageSculptStrokes.get(stageIndex);
    const deltas = this.stageSculptDeltas.get(stageIndex);
    return JSON.stringify({
      s: stageIndex,
      u: this.isUpper,
      p: {
        ip: this.protocol.interproximal,
        sg: this.protocol.singleGapFocusKey ?? "all",
        sk: this.protocol.selectedContactKey ?? null,
        cm: this.protocol.colorMode ?? "clinical",
        g: this.protocol.gingival,
        uc: this.protocol.undercut,
        ia: this.protocol.insertionAxis,
        co: this.protocol.contactOverrides ?? null,
      cr: this.protocol.contactRotations ?? null,
        cc: this.protocol.customContacts ?? null,
        dc: this.protocol.disabledContacts ?? null,
      },
      sc: strokes ? strokes.length : 0,
      dc: deltas ? deltas.size : 0,
    });
  }

  private invalidateProtocolCacheForStage(stageIndex: number): void {
    const prefix = `{"s":${stageIndex},`;
    for (const k of Array.from(this.protocolResultCache.keys())) {
      if (k.startsWith(prefix)) {
        this.protocolResultCache.delete(k);
      }
    }
  }

  private storeProtocolCache(key: string, result: StageBlockoutResult): void {
    if (this.protocolResultCache.size >= 48) {
      const oldest = this.protocolResultCache.keys().next().value;
      if (oldest !== undefined) {
        const evicted = this.protocolResultCache.get(oldest);
        this.protocolResultCache.delete(oldest);
        this.disposeStageResult(evicted);
      }
    }
    this.protocolResultCache.set(key, result);
  }

  private ensureVertexTriTable(geom: BufferGeometry): { offsets: Int32Array; triIds: Int32Array } {
    const pos = geom.getAttribute("position");
    const count = pos.count;
    const cached = geom.userData.__vertTris as
      | { count: number; offsets: Int32Array; triIds: Int32Array }
      | undefined;
    if (cached && cached.count === count) {
      return cached;
    }

    const index = geom.getIndex();
    const numTris = index ? Math.floor(index.count / 3) : Math.floor(count / 3);
    const counts = new Int32Array(count);
    for (let t = 0; t < numTris; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      counts[i0] = (counts[i0] ?? 0) + 1;
      counts[i1] = (counts[i1] ?? 0) + 1;
      counts[i2] = (counts[i2] ?? 0) + 1;
    }

    const offsets = new Int32Array(count + 1);
    for (let i = 0; i < count; i++) {
      offsets[i + 1] = offsets[i]! + counts[i]!;
    }
    const triIds = new Int32Array(offsets[count]!);
    const cursor = new Int32Array(offsets);

    for (let t = 0; t < numTris; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      triIds[cursor[i0]!] = t; cursor[i0] = cursor[i0]! + 1;
      triIds[cursor[i1]!] = t; cursor[i1] = cursor[i1]! + 1;
      triIds[cursor[i2]!] = t; cursor[i2] = cursor[i2]! + 1;
    }

    const table = { count, offsets, triIds };
    geom.userData.__vertTris = table;
    return table;
  }

  private updateLiveSculptPreview(evt: SculptStrokeEvent): void {
    const baseGeom = this.getBaseGeometry();
    const layerMesh = this.viewport.getLayerMesh
      ? this.viewport.getLayerMesh(this.getLayerId())
      : null;
    if (!baseGeom || !layerMesh) return;

    const curResult = this.stageResults.get(this.currentStageIndex);

    // `- Carve Wax`:
    // 1. On Step 1 wedges (`waxMesh`), ONLY indent front-facing vertices (dot(normal, viewDir) > 0.25)
    //    and cap depth to -0.45 mm so thin opposing back walls can NEVER push forward and turn inside-out!
    // 2. On Step 2 manual wax (`sculptMesh`), NEVER push mesh skins — fall through to fast mathematically
    //    subtractive volumetric carving on `liveSculptMesh` (impossible to bulge or flip inside-out!).
    if (evt.brushMode === "remove") {
      if (this.waxMesh && this.waxMesh.visible && evt.hitLocalPoint && evt.brushRadiusMm) {
        let waxGeom = this.waxMesh.geometry;
        const pos = waxGeom.getAttribute("position");
        const norm = waxGeom.getAttribute("normal");
        if (pos && norm && pos.count > 0) {
          if (!waxGeom.userData.__isLiveClone) {
            waxGeom = waxGeom.clone();
            waxGeom.userData.__isLiveClone = true;
            waxGeom.userData.__liveDisp = new Float32Array(pos.count);
            this.waxMesh.geometry = waxGeom;
          }
          const livePos = waxGeom.getAttribute("position") as BufferAttribute;
          const liveNorm = waxGeom.getAttribute("normal") as BufferAttribute;
          const liveDisp =
            (waxGeom.userData.__liveDisp as Float32Array) ??
            (waxGeom.userData.__liveDisp = new Float32Array(livePos.count));
          const [cx, cy, cz] = evt.hitLocalPoint;
          const viewNorm = evt.hitLocalNormal;
          const r = evt.brushRadiusMm;
          const rSq = r * r;
          const amount = 0.11;
          const minDisp = -0.45;
          let movedAny = false;
          for (let i = 0; i < livePos.count; i++) {
            const px = livePos.getX(i), py = livePos.getY(i), pz = livePos.getZ(i);
            const dx = px - cx, dy = py - cy, dz = pz - cz;
            const dSq = dx * dx + dy * dy + dz * dz;
            if (dSq < rSq) {
              const vnx = liveNorm.getX(i), vny = liveNorm.getY(i), vnz = liveNorm.getZ(i);
              if (viewNorm) {
                const facing = vnx * viewNorm[0] + vny * viewNorm[1] + vnz * viewNorm[2];
                if (facing <= 0.25) continue;
              }
              const prevDisp = liveDisp[i] ?? 0;
              const f = 1.0 - Math.sqrt(dSq) / r;
              const w3 = f * f * (3.0 - 2.0 * f);
              const nextDisp = Math.max(minDisp, prevDisp - amount * w3);
              const step = nextDisp - prevDisp;
              if (Math.abs(step) > 1e-4) {
                liveDisp[i] = nextDisp;
                livePos.setXYZ(i, px + vnx * step, py + vny * step, pz + vnz * step);
                movedAny = true;
              }
            }
          }
          if (movedAny) {
            livePos.needsUpdate = true;
            this.viewport.requestRender?.();
          }
        }
      }
      const hasAnyStep2Add = Boolean(evt.strokes?.some((s) => s.mode === "add"));
      if (!hasAnyStep2Add) return;
    }

    if (!this.liveSculptMesh) return;
    if (this.liveSculptMesh.parent !== layerMesh) {
      if (this.liveSculptMesh.parent) this.liveSculptMesh.parent.remove(this.liveSculptMesh);
      layerMesh.add(this.liveSculptMesh);
      this.liveSculptMesh.position.set(0, 0, 0);
      this.liveSculptMesh.rotation.set(0, 0, 0);
      this.liveSculptMesh.scale.set(1, 1, 1);
    }

    // Unified fast Volumetric Liquid-Wax live preview (~8–15 ms) for `+ Add Wax`, `- Carve Wax` (Step 2), and `~ Smooth`:
    if (evt.strokes && evt.strokes.length > 0) {
      const preArch = baseGeom.userData?.__boPrecompute as
        | {
            isGumVertex?: Uint8Array;
            midX: number;
            focalZ: number;
            maxSpanAngle: number;
            isFullArch: boolean;
            smoothPeak: Float32Array;
            minY: number;
            maxY: number;
            modelHeight: number;
          }
        | undefined;
      const wedgeGeom = this.protocol.interproximal.enabled
        ? curResult?.interproximalOverlayGeometry ?? this.waxMesh?.geometry
        : null;
      const wedgePosAttr = wedgeGeom?.getAttribute("position");
      const wedgeNormAttr = wedgeGeom?.getAttribute("normal");
      const existingWedgePositions =
        wedgePosAttr && wedgePosAttr.count >= 3
          ? (wedgePosAttr.array as Float32Array)
          : undefined;
      const existingWedgeNormals =
        wedgeNormAttr && wedgeNormAttr.count >= 3
          ? (wedgeNormAttr.array as Float32Array)
          : undefined;

      const liveVol = generateVolumetricSculptWax(evt.strokes, {
        isUpper: this.isUpper,
        colorMode: this.protocol.colorMode,
        voxelSizeMm: 0.24,
        taubinIterations: 4,
        maxVoxelsPerCluster: 18_000,
        existingWedgePositions,
        existingWedgeNormals,
        baseGeometry: baseGeom,
        isGumVertex: preArch?.isGumVertex,
        surveyDepths: curResult?.survey?.depths,
        contacts: curResult?.fittingSummary?.contacts,
        archFrame: preArch,
      });

      if (liveVol && liveVol.positions.length > 0) {
        this.liveSculptMesh.geometry.dispose();
        const previewGeom = new BufferGeometry();
        previewGeom.setAttribute("position", new BufferAttribute(liveVol.positions, 3));
        previewGeom.setAttribute("normal", new BufferAttribute(liveVol.normals, 3));
        previewGeom.setAttribute("color", new BufferAttribute(liveVol.colors, 3));
        this.liveSculptMesh.geometry = previewGeom;
        this.liveSculptMesh.visible = this.showWaxOverlay;
        if (this.sculptMesh) {
          this.sculptMesh.visible = false;
        }
        this.viewport.requestRender?.();
      } else {
        this.liveSculptMesh.visible = false;
        if (this.sculptMesh && evt.brushMode === "remove") {
          this.sculptMesh.visible = false;
        } else {
          this.syncWaxLayerVisibility();
        }
        this.viewport.requestRender?.();
      }
      return;
    }

    if (evt.deltas.size === 0) return;

    const pos = baseGeom.getAttribute("position");
    const norm = baseGeom.getAttribute("normal");
    if (!pos || !norm) return;
    const index = baseGeom.getIndex();
    const { offsets, triIds } = this.ensureVertexTriTable(baseGeom);

    // Only preview triangles touched by THIS stroke so existing wax on the rest of the model never shifts or flickers
    const activeStrokeVerts = evt.strokeVertices && evt.strokeVertices.size > 0
      ? evt.strokeVertices
      : evt.deltas.keys();
    const triSet = new Set<number>();
    for (const vi of activeStrokeVerts) {
      const d = evt.deltas.get(vi);
      if (!d || d[0] <= 0.025) continue;
      const start = offsets[vi]!;
      const end = offsets[vi + 1]!;
      for (let p = start; p < end; p++) {
        triSet.add(triIds[p]!);
      }
    }

    if (triSet.size === 0) {
      this.liveSculptMesh.visible = false;
      this.viewport.requestRender?.();
      return;
    }

    const triCount = triSet.size;
    const outPos = new Float32Array(triCount * 9);
    const outNorm = new Float32Array(triCount * 9);
    const outCol = new Float32Array(triCount * 9);
    const isContrast = this.protocol.colorMode === "contrast";
    const col = new Color(isContrast ? 0x22d3ee : 0xD83D56);

    const preArch = baseGeom.userData?.__boPrecompute as
      | { midX: number; focalZ: number; isFullArch: boolean }
      | undefined;

    let w = 0;
    for (const t of triSet) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      const verts = [i0, i1, i2];
      for (let k = 0; k < 3; k++) {
        const vi = verts[k]!;
        const px = pos.getX(vi), py = pos.getY(vi), pz = pos.getZ(vi);
        const nx = norm.getX(vi), ny = norm.getY(vi), nz = norm.getZ(vi);
        const delta = evt.deltas.get(vi)?.[0] ?? 0;
        const mag = delta > 0.025 ? Math.min(2.5, delta) + 0.018 : 0.005;
        let dirX = nx, dirY = ny, dirZ = nz;
        if (preArch?.isFullArch && delta > 0.025) {
          const rx = px - preArch.midX;
          const rz = pz - preArch.focalZ;
          const rHypot = Math.hypot(rx, rz);
          if (rHypot > 1.0) {
            const radX = rx / rHypot;
            const radZ = rz / rHypot;
            const dotRad = nx * radX + nz * radZ;
            const absDotRad = Math.abs(dotRad);
            if (absDotRad < 0.72) {
              const faceSign = dotRad >= -0.05 ? 1.0 : -1.0;
              const steer = (0.72 - absDotRad) / 0.72;
              dirX = nx * (1 - steer * 0.78) + radX * faceSign * (steer * 0.78);
              dirZ = nz * (1 - steer * 0.78) + radZ * faceSign * (steer * 0.78);
              dirY = ny * (1 - steer * 0.55);
              const dLen = Math.hypot(dirX, dirY, dirZ) || 1;
              dirX /= dLen;
              dirY /= dLen;
              dirZ /= dLen;
            }
          }
        }
        outPos[w] = px + dirX * mag;
        outPos[w + 1] = py + dirY * mag;
        outPos[w + 2] = pz + dirZ * mag;
        outNorm[w] = dirX;
        outNorm[w + 1] = dirY;
        outNorm[w + 2] = dirZ;
        outCol[w] = col.r;
        outCol[w + 1] = col.g;
        outCol[w + 2] = col.b;
        w += 3;
      }
    }

    this.liveSculptMesh.geometry.dispose();
    const previewGeom = new BufferGeometry();
    previewGeom.setAttribute("position", new BufferAttribute(outPos, 3));
    previewGeom.setAttribute("normal", new BufferAttribute(outNorm, 3));
    previewGeom.setAttribute("color", new BufferAttribute(outCol, 3));
    this.liveSculptMesh.geometry = previewGeom;
    this.liveSculptMesh.visible = this.showWaxOverlay;
    this.viewport.requestRender?.();
  }

  public applyCurrentStageBlockout(): void {
    this.loadCurrentStageBlockout();
    this.updateUI();
    this.syncWaxModeUI();
  }

  public reloadCurrentStage(): void {
    const prev = this.stageResults.get(this.currentStageIndex);
    this.stageResults.delete(this.currentStageIndex);
    this.disposeStageResult(prev);
    this.loadCurrentStageBlockout();
    this.updateUI();
    this.syncWaxModeUI();
  }

  private pickArchGeometry(
    geoms: {
      upper: BufferGeometry | null;
      lower: BufferGeometry | null;
      upperNoAttachments?: BufferGeometry | null;
      lowerNoAttachments?: BufferGeometry | null;
    },
    isUpper: boolean,
  ): BufferGeometry | null {
    const showAtt = this.isAttachmentsVisibleCallback
      ? this.isAttachmentsVisibleCallback()
      : false;
    if (isUpper) {
      return showAtt ? geoms.upper : (geoms.upperNoAttachments || geoms.upper);
    }
    return showAtt ? geoms.lower : (geoms.lowerNoAttachments || geoms.lower);
  }

  public async precomputeAllStages(
    totalStages: number,
    navigateToStage: (idx: number) => Promise<void>,
    onProgress?: (done: number, total: number) => void,
  ): Promise<void> {
    if (totalStages <= 0) return;

    // Cancel any background prewarmer while the boot parallel worker pool runs
    this.cancelBackgroundPrewarm();

    // Ensure Stage 0 (current reference stage) is computed immediately
    if (!this.stageResults.has(0)) {
      const baseGeom = this.getBaseGeometry();
      if (baseGeom) {
        const result = generateBlockout(
          baseGeom,
          this.isUpper,
          this.protocol,
          1,
          "stage-01",
          this.stageSculptDeltas.get(0),
          { skipMergedGeometry: true, sculptStrokes: this.stageSculptStrokes.get(0) },
        );
        this.setStageResultCached(0, result);
      }
    }
    let doneCount = 1;
    onProgress?.(doneCount, totalStages);

    // Hydrate any already-computed stages from IndexedDB (< 10 ms/stage) WITHOUT blocking
    // the loading overlay on all 15-23 cold stages. Stage 0 is ready in ~3-6s, and
    // runBackgroundPrewarm() computes the remaining stages across parallel workers right after!
    const archIsUpper = this.isUpper;
    const archSig = this.buildArchProtocolSignature();
    const canUseWorkerPool = typeof Worker !== "undefined";

    if (canUseWorkerPool) {
      for (let i = 1; i < totalStages; i++) {
        if (this.stageResults.has(i)) {
          doneCount++;
          continue;
        }
        const hydrated = await this.tryHydrateStageFromIdb(i, archIsUpper, archSig);
        if (hydrated && this.isMounted && this.isUpper === archIsUpper) {
          this.setStageResultCached(i, hydrated);
          doneCount++;
        }
      }
      onProgress?.(totalStages, totalStages);
    } else {
      // Sequential Node/Vitest fallback
      for (let i = 1; i < totalStages; i++) {
        if (this.stageResults.has(i)) {
          doneCount++;
          continue;
        }
        await navigateToStage(i);
        if (!this.stageResults.has(i)) {
          const baseGeom = this.getBaseGeometry();
          if (baseGeom) {
            const stageNum = i + 1;
            const stageId = `stage-${String(stageNum).padStart(2, "0")}`;
            const result = generateBlockout(
              baseGeom,
              this.isUpper,
              this.protocol,
              stageNum,
              stageId,
              this.stageSculptDeltas.get(i),
              { skipMergedGeometry: true, sculptStrokes: this.stageSculptStrokes.get(i) },
            );
            this.setStageResultCached(i, result);
          }
        }
        doneCount++;
        onProgress?.(Math.min(doneCount, totalStages), totalStages);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      this.currentStageIndex = 0;
      await navigateToStage(0);
    }

    this.currentStageIndex = 0;
    if (this.shouldEnterPitchSetupOnCurrentArch()) {
      this.enterPitchSetupMode();
    } else {
      this.loadCurrentStageBlockout();
      this.scheduleBackgroundPrewarm(30);
    }
    this.updateUI();
    this.syncWaxModeUI();
  }

  private loadCurrentStageBlockout(): void {
    if (this.isPitchSetupActive) {
      this.applyLivePitchSurveyPreview();
      this.syncPitchBarDOM();
      return;
    }
    const baseGeom = this.getBaseGeometry();
    if (!baseGeom) return;

    const stageNum = this.currentStageIndex + 1;
    const stageId = `stage-${String(stageNum).padStart(2, "0")}`;

    let result = this.stageResults.get(this.currentStageIndex);
    if (!result) {
      if (this.blockoutWorker && this.currentStageIndex > 0) {
        // NEVER leave stale wax from a previous stage impaling newly moved teeth!
        // Hide stale overlays immediately and check IndexedDB first (<15ms).
        this.hideAllWaxOverlaysTemporarily();
        const targetStage = this.currentStageIndex;
        const targetArch = this.isUpper;
        // During active Play, if our parallel prewarm pool is ALREADY computing this arch's stages
        // including targetStage, do NOT kill & respawn the pool (avoids 30+ worker churn & speeds Play 3x!).
        const prewarmWillDeliver =
          this.isPlaying &&
          this.prewarmWorkers.length > 0 &&
          this.prewarmPhase === "current-arch" &&
          this.prewarmQueuedStages.has(targetStage);
        if (!prewarmWillDeliver) {
          this.cancelBackgroundPrewarm();
        }
        this.setStageComputingIndicator(true);
        const archSig = this.buildArchProtocolSignature();
        void this.tryHydrateStageFromIdb(targetStage, targetArch, archSig).then((hydrated) => {
          if (!this.isMounted || this.currentStageIndex !== targetStage || this.isUpper !== targetArch) {
            return;
          }
          if (hydrated) {
            this.setStageResultCached(targetStage, hydrated);
            this.applyResultTo3D(hydrated);
            this.updateUI();
            if (this.playWaitingForStageIdx === targetStage) {
              this.playWaitingForStageIdx = null;
              this.clearPlayWaitFallback();
              this.scheduleNextPlayTick();
            }
            if (!prewarmWillDeliver) {
              this.scheduleBackgroundPrewarm(120);
            }
          } else if (
            prewarmWillDeliver &&
            this.prewarmWorkers.length > 0 &&
            this.prewarmPhase === "current-arch"
          ) {
            // Parallel pool is actively finishing this stage + lookahead stages;
            // runBackgroundPrewarm's wakeup hook will apply & advance Play the millisecond it finishes!
            if (this.isPlaying && this.playWaitingForStageIdx === null) {
              this.playWaitingForStageIdx = targetStage;
            }
          } else {
            this.recomputeCurrentBlockoutAsync({ schedulePrewarmOnFinish: true });
          }
        });
        return;
      }
      const deltas = this.stageSculptDeltas.get(this.currentStageIndex);
      const strokes = this.stageSculptStrokes.get(this.currentStageIndex);
      const refContacts = this.getReferenceContactsForStage(
        this.currentStageIndex,
        this.isUpper,
      );
      result = generateBlockout(
        baseGeom,
        this.isUpper,
        this.protocol,
        stageNum,
        stageId,
        deltas,
        {
          skipMergedGeometry: true,
          sculptStrokes: strokes,
          referenceContacts: refContacts,
        },
      );
      this.setStageResultCached(this.currentStageIndex, result);
    }

    this.applyResultTo3D(result);
    if (this.prewarmWorkers.length === 0 && this.prewarmTimerId === null) {
      const totalStages = this.getActiveArchStageCount();
      for (let ahead = 1; ahead <= 4; ahead++) {
        const checkIdx = this.currentStageIndex + ahead;
        if (checkIdx < totalStages && !this.stageResults.has(checkIdx)) {
          this.scheduleBackgroundPrewarm(this.isPlaying ? 40 : 200);
          break;
        }
      }
    }
    if (this.playWaitingForStageIdx === this.currentStageIndex) {
      this.playWaitingForStageIdx = null;
      this.clearPlayWaitFallback();
      this.scheduleNextPlayTick();
    }
  }

  private scheduleRecomputeDebounced(
    delayMs = 60,
    preferAsync = false,
    skipPersist = false,
  ): void {
    if (this.sliderDebounceId !== null) {
      clearTimeout(this.sliderDebounceId);
    }
    this.sliderDebounceId = setTimeout(() => {
      this.sliderDebounceId = null;
      if (preferAsync) {
        this.recomputeCurrentBlockoutAsync({ skipPersist });
      } else {
        this.recomputeCurrentBlockout(skipPersist);
      }
    }, delayMs);
  }

  private clearBuiltLayerKeys(): void {
    this.builtInterproxKey = "";
    this.builtGingivalKey = "";
    this.builtUndercutKey = "";
  }

  private getInterproxLayerKey(stageIndex: number): string {
    const strokes = this.stageSculptStrokes.get(stageIndex);
    return JSON.stringify({
      s: stageIndex,
      u: this.isUpper,
      t: this.protocol.interproximal.thicknessMm,
      b: this.protocol.interproximal.bridgeSpaces,
      sg: this.protocol.singleGapFocusKey ?? "all",
      cm: this.protocol.colorMode ?? "clinical",
      ia: this.protocol.insertionAxis,
      co: this.protocol.contactOverrides ?? null,
      cr: this.protocol.contactRotations ?? null,
      cc: this.protocol.customContacts ?? null,
      dc: this.protocol.disabledContacts ?? null,
      sc: strokes ? strokes.length : 0,
    });
  }

  private getGingivalLayerKey(stageIndex: number): string {
    return JSON.stringify({
      s: stageIndex,
      u: this.isUpper,
      r: this.protocol.gingival.reliefMm,
      ex: this.protocol.gingival.excludeEdentulous,
      cm: this.protocol.colorMode ?? "clinical",
      ia: this.protocol.insertionAxis,
      co: this.protocol.contactOverrides ?? null,
      cr: this.protocol.contactRotations ?? null,
      cc: this.protocol.customContacts ?? null,
      dc: this.protocol.disabledContacts ?? null,
    });
  }

  private getUndercutLayerKey(stageIndex: number): string {
    return JSON.stringify({
      s: stageIndex,
      u: this.isUpper,
      m: this.protocol.undercut.maxDepthMm,
      d: this.protocol.undercut.draftAngleDeg,
      pt: this.protocol.undercut.perTooth,
      cm: this.protocol.colorMode ?? "clinical",
      ia: this.protocol.insertionAxis,
    });
  }

  private hasPositions(mesh: Mesh | null): boolean {
    if (!mesh) return false;
    const p = mesh.geometry?.getAttribute("position");
    return Boolean(p && p.count > 0);
  }

  private syncWaxLayerVisibility(): void {
    if (this.waxMesh) {
      this.waxMesh.visible =
        this.showWaxOverlay &&
        this.protocol.interproximal.enabled &&
        this.hasPositions(this.waxMesh);
    }
    if (this.gingivalMesh) {
      this.gingivalMesh.visible =
        this.showWaxOverlay &&
        this.protocol.gingival.enabled &&
        this.hasPositions(this.gingivalMesh);
    }
    if (this.undercutMesh) {
      this.undercutMesh.visible =
        this.showWaxOverlay &&
        this.protocol.undercut.enabled &&
        this.hasPositions(this.undercutMesh);
    }
    if (this.sculptMesh) {
      const liveActive = Boolean(this.liveSculptMesh && this.liveSculptMesh.visible);
      this.sculptMesh.visible =
        this.showWaxOverlay &&
        !liveActive &&
        this.hasPositions(this.sculptMesh);
    }
  }

  private ensureMeshAttached(mesh: Mesh | null, layerMesh: Mesh | null): void {
    if (!mesh || !layerMesh || mesh.parent === layerMesh) return;
    if (mesh.parent) mesh.parent.remove(mesh);
    layerMesh.add(mesh);
    mesh.position.set(0, 0, 0);
    mesh.rotation.set(0, 0, 0);
    mesh.scale.set(1, 1, 1);
  }

  private assignLayerGeometry(
    mesh: Mesh | null,
    nextGeom: BufferGeometry | null | undefined,
    shouldShow: boolean,
  ): void {
    if (!mesh) return;
    if (nextGeom) {
      if (
        mesh.geometry !== nextGeom &&
        !this.isWaxGeomCachedElsewhere(mesh.geometry)
      ) {
        mesh.geometry.dispose();
      }
      mesh.geometry = nextGeom;
      mesh.visible = shouldShow && (nextGeom.getAttribute("position")?.count ?? 0) > 0;
    } else if (!shouldShow) {
      mesh.visible = false;
    }
  }

  private applyLiveGingivalReliefPreview(nextReliefMm: number): void {
    if (!this.gingivalMesh || !this.gingivalMesh.visible) return;
    let geom = this.gingivalMesh.geometry;
    const posAttr = geom.getAttribute("position");
    const normAttr = geom.getAttribute("normal");
    if (!posAttr || !normAttr || posAttr.count === 0) return;

    if (!geom.userData.__isSliderClone) {
      geom = geom.clone();
      geom.userData.__isSliderClone = true;
      geom.userData.__baseGingPos = new Float32Array(posAttr.array as Float32Array);
      geom.userData.__baseGingRelief = this.builtGingReliefMm;
      this.gingivalMesh.geometry = geom;
    }

    const basePos = geom.userData.__baseGingPos as Float32Array | undefined;
    const baseRelief = (geom.userData.__baseGingRelief as number | undefined) ?? this.builtGingReliefMm;
    if (!basePos) return;

    const livePos = geom.getAttribute("position") as BufferAttribute;
    const liveNorm = geom.getAttribute("normal") as BufferAttribute;
    const arr = livePos.array as Float32Array;
    const nArr = liveNorm.array as Float32Array;
    const deltaMm = Math.max(-0.22, Math.min(0.65, nextReliefMm - baseRelief));
    for (let i = 0; i < arr.length; i += 3) {
      arr[i] = basePos[i]! + nArr[i]! * deltaMm;
      arr[i + 1] = basePos[i + 1]! + nArr[i + 1]! * deltaMm;
      arr[i + 2] = basePos[i + 2]! + nArr[i + 2]! * deltaMm;
    }
    livePos.needsUpdate = true;
    this.viewport.requestRender?.();
  }

  private initBlockoutWorker(): void {
    if (this.blockoutWorker || typeof Worker === "undefined") return;
    try {
      const worker = new Worker(new URL("./blockout-worker.ts", import.meta.url), {
        type: "module",
      });
      worker.onmessage = (ev: MessageEvent<BlockoutWorkerResponse>) => {
        const resp = ev.data;
        if (!resp) return;
        const pending = this.workerPendingJobs.get(resp.jobId);
        if (!pending) return;
        this.workerPendingJobs.delete(resp.jobId);
        if (resp.type === "error") {
          pending.reject(new Error(resp.error || "Blockout worker error"));
        } else {
          pending.resolve(resp);
        }
      };
      worker.onerror = (ev) => {
        console.warn("[BlockoutStudio] Worker error, falling back to main thread:", ev);
        const err = new Error("Blockout worker failed");
        for (const p of this.workerPendingJobs.values()) p.reject(err);
        this.workerPendingJobs.clear();
        this.workerBusy = false;
        this.pendingInteractiveCompute = null;
        try {
          worker.terminate();
        } catch {}
        if (this.blockoutWorker === worker) {
          this.blockoutWorker = null;
          this.workerRegisteredMeshes.clear();
        }
      };
      this.blockoutWorker = worker;
    } catch {
      this.blockoutWorker = null;
    }
  }

  private cancelBackgroundPrewarm(): void {
    this.prewarmToken++;
    this.prewarmPhase = "idle";
    this.prewarmQueuedStages.clear();
    if (this.prewarmTimerId !== null) {
      clearTimeout(this.prewarmTimerId);
      this.prewarmTimerId = null;
    }
    for (const w of this.prewarmWorkers) {
      try {
        w.terminate();
      } catch {}
    }
    this.prewarmWorkers = [];
  }

  private disposeBlockoutWorker(): void {
    this.cancelBackgroundPrewarm();
    const err = new Error("BlockoutStudio unmounted");
    for (const p of this.workerPendingJobs.values()) p.reject(err);
    this.workerPendingJobs.clear();
    this.workerRegisteredMeshes.clear();
    this.workerBusy = false;
    this.pendingInteractiveCompute = null;
    if (this.blockoutWorker) {
      try {
        this.blockoutWorker.terminate();
      } catch {}
      this.blockoutWorker = null;
    }
  }

  private getStageMeshKey(stageIndex: number): string {
    return `${this.manifest.caseId}:${this.isUpper ? "U" : "L"}:${stageIndex}`;
  }

  private buildRegisterMeshPayload(
    meshKey: string,
    baseGeom: BufferGeometry,
  ): { msg: BlockoutWorkerRequest; transfer: Transferable[] } | null {
    const posAttr = baseGeom.getAttribute("position");
    if (!posAttr || posAttr.count === 0) return null;
    const count = posAttr.count;
    let positions: Float32Array;
    if (
      posAttr.itemSize === 3 &&
      !(posAttr as any).isInterleavedBufferAttribute &&
      posAttr.array instanceof Float32Array &&
      posAttr.array.length === count * 3
    ) {
      positions = new Float32Array(posAttr.array);
    } else {
      positions = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        positions[i * 3] = posAttr.getX(i);
        positions[i * 3 + 1] = posAttr.getY(i);
        positions[i * 3 + 2] = posAttr.getZ(i);
      }
    }
    const transfer: Transferable[] = [positions.buffer];

    const normAttr = baseGeom.getAttribute("normal");
    let normals: Float32Array | undefined;
    if (normAttr && normAttr.count === count) {
      if (
        normAttr.itemSize === 3 &&
        !(normAttr as any).isInterleavedBufferAttribute &&
        normAttr.array instanceof Float32Array &&
        normAttr.array.length === count * 3
      ) {
        normals = new Float32Array(normAttr.array);
      } else {
        normals = new Float32Array(count * 3);
        for (let i = 0; i < count; i++) {
          normals[i * 3] = normAttr.getX(i);
          normals[i * 3 + 1] = normAttr.getY(i);
          normals[i * 3 + 2] = normAttr.getZ(i);
        }
      }
      transfer.push(normals.buffer);
    }

    const baseColorAttr =
      baseGeom.userData.baseColors instanceof BufferAttribute &&
      baseGeom.userData.baseColors.count === count
        ? baseGeom.userData.baseColors
        : baseGeom.getAttribute("color");
    let colors: Float32Array | undefined;
    if (baseColorAttr && baseColorAttr.count === count) {
      const rawArr = baseColorAttr.array;
      const isU8 = rawArr instanceof Uint8Array || rawArr instanceof Uint8ClampedArray;
      const isU16 = rawArr instanceof Uint16Array;
      // Note: Three.js BufferAttribute.getX/Y/Z ALREADY denormalizes when `normalized === true`!
      const scale = baseColorAttr.normalized ? 1 : isU8 ? 1 / 255 : isU16 ? 1 / 65535 : 1;
      // Always pack cleanly as 3-component RGB Float32Array (handles RGBA itemSize===4 GLBs & InterleavedBufferAttributes!)
      if (
        baseColorAttr.itemSize === 3 &&
        !(baseColorAttr as any).isInterleavedBufferAttribute &&
        rawArr instanceof Float32Array &&
        rawArr.length === count * 3
      ) {
        colors = new Float32Array(rawArr);
      } else {
        colors = new Float32Array(count * 3);
        for (let i = 0; i < count; i++) {
          colors[i * 3] = baseColorAttr.getX(i) * scale;
          colors[i * 3 + 1] = baseColorAttr.getY(i) * scale;
          colors[i * 3 + 2] = baseColorAttr.getZ(i) * scale;
        }
      }
      transfer.push(colors.buffer);
    }

    const idxAttr = baseGeom.getIndex();
    let index: Uint32Array | Uint16Array | undefined;
    if (idxAttr && idxAttr.count > 0) {
      index =
        idxAttr.array instanceof Uint16Array
          ? new Uint16Array(idxAttr.array)
          : new Uint32Array(idxAttr.array);
      transfer.push(index.buffer);
    }

    return {
      msg: {
        type: "register-mesh",
        meshKey,
        positions,
        normals,
        colors,
        index,
      },
      transfer,
    };
  }

  private ensureMeshRegisteredInWorker(
    stageIndex: number,
    baseGeom: BufferGeometry,
  ): string | null {
    if (!this.blockoutWorker) return null;
    const meshKey = this.getStageMeshKey(stageIndex);
    if (this.workerRegisteredMeshes.has(meshKey)) return meshKey;
    const payload = this.buildRegisterMeshPayload(meshKey, baseGeom);
    if (!payload) return null;
    this.blockoutWorker.postMessage(payload.msg, payload.transfer);
    this.workerRegisteredMeshes.add(meshKey);
    return meshKey;
  }

  private deserializeLayer(
    buf: SerializedLayerBuffers | null | undefined,
  ): BufferGeometry | null {
    if (!buf || buf.positions.length === 0) return null;
    const g = new BufferGeometry();
    g.setAttribute("position", new BufferAttribute(buf.positions, 3));
    g.setAttribute("normal", new BufferAttribute(buf.normals, 3));
    g.setAttribute("color", new BufferAttribute(buf.colors, 3));
    return g;
  }

  private workerResponseToResult(
    resp: BlockoutWorkerResponse,
    stageIndex: number,
    baseGeom: BufferGeometry,
  ): StageBlockoutResult {
    const existing = this.stageResults.get(stageIndex);
    const survey = resp.survey
      ? {
          depths: resp.survey.depths,
          heatmapColors: resp.survey.heatmapColors,
          maxDepthMm: resp.survey.maxDepthMm,
          avgDepthMm: resp.survey.avgDepthMm,
          undercutAreaMm2: resp.survey.undercutAreaMm2,
          undercutIndices: resp.survey.undercutIndices,
        }
      : existing?.survey
        ? {
            ...existing.survey,
            avgDepthMm: resp.surveyAvgDepthMm ?? existing.survey.avgDepthMm,
            undercutAreaMm2:
              resp.surveyUndercutAreaMm2 ?? existing.survey.undercutAreaMm2,
          }
        : undefined;

    return {
      stageId: resp.stageId,
      stageNumber: resp.stageNum,
      baseGeometry: baseGeom,
      waxGeometry: this.deserializeLayer(resp.wax),
      interproximalOverlayGeometry: this.deserializeLayer(resp.interproximal),
      gingivalGeometry: this.deserializeLayer(resp.gingival),
      undercutGeometry: this.deserializeLayer(resp.undercut),
      sculptOverlayGeometry: this.deserializeLayer(resp.sculpt),
      interproximalGeometry: null,
      mergedGeometry: null,
      survey,
      sculptDeltas: this.stageSculptDeltas.get(stageIndex),
      lastUpdated: Date.now(),
      fittingSummary: resp.fittingSummary,
      adaptedAxis: resp.adaptedAxis,
    };
  }

  private extractDetectedContacts(result: StageBlockoutResult | null | undefined): DetectedContact[] | undefined {
    const diagContacts = result?.fittingSummary?.contacts;
    if (!diagContacts || diagContacts.length < 2) return undefined;
    return diagContacts.map((c, idx) => ({
      id: `ref-${c.contactKey}`,
      index: idx,
      contactKey: c.contactKey,
      label: c.label,
      toothA: c.toothA,
      toothB: c.toothB,
      position: [c.contactPoint[0], c.contactPoint[1], c.contactPoint[2]],
      normal: c.normal ? [c.normal[0], c.normal[1], c.normal[2]] : [1, 0, 0],
      clearanceMm: c.clearanceMm ?? 0.25,
      spanMm: c.spanMm ?? 0.85,
      apexY: c.apexY,
      baseY: c.baseY,
      buccalWidthMm: c.buccalWidthMm ?? 2.2,
      lingualWidthMm: c.lingualWidthMm ?? 2.2,
    }));
  }

  private getReferenceContactsForStage(
    stageIndex: number,
    archIsUpper: boolean,
  ): DetectedContact[] | undefined {
    if (stageIndex <= 0) return undefined;
    const archKey: "upper" | "lower" = archIsUpper ? "upper" : "lower";
    // Prefer immediately preceding stage's tracked contacts for smooth sequential propagation
    if (archIsUpper === this.isUpper) {
      const prevRes = this.stageResults.get(stageIndex - 1);
      const prevContacts = this.extractDetectedContacts(prevRes);
      if (prevContacts && prevContacts.length >= 2) return prevContacts;
      const stage0Contacts = this.extractDetectedContacts(this.stageResults.get(0));
      if (stage0Contacts && stage0Contacts.length >= 2) {
        this.archRefContacts.set(archKey, stage0Contacts);
        return stage0Contacts;
      }
    }
    return this.archRefContacts.get(archKey);
  }

  private recordStageReferenceContacts(
    stageIndex: number,
    archIsUpper: boolean,
    result: StageBlockoutResult | null | undefined,
  ): void {
    if (stageIndex !== 0 || !result) return;
    const raw = this.extractDetectedContacts(result);
    const contacts = raw?.filter((c) => this.isContactKeyForArch(c.contactKey, archIsUpper));
    if (contacts && contacts.length >= 2) {
      this.archRefContacts.set(archIsUpper ? "upper" : "lower", contacts);
    }
  }

  private computeStageOnStandaloneWorker(
    worker: Worker,
    stageIndex: number,
    baseGeom: BufferGeometry,
    protocol: BlockoutProtocol,
    sculptStrokes: SculptBrushStroke[] | undefined,
    includeSurvey: boolean,
    archIsUpperOverride?: boolean,
  ): Promise<StageBlockoutResult | null> {
    const targetUpper = archIsUpperOverride ?? this.isUpper;
    const meshKey = `${this.manifest.caseId}:${targetUpper ? "U" : "L"}:${stageIndex}:${Date.now()}`;
    const reg = this.buildRegisterMeshPayload(meshKey, baseGeom);
    if (!reg) return Promise.resolve(null);

    const jobId = ++this.workerJobSeq;
    const stageNum = stageIndex + 1;
    const stageId = `stage-${String(stageNum).padStart(2, "0")}`;
    const referenceContacts = this.getReferenceContactsForStage(stageIndex, targetUpper);

    return new Promise<StageBlockoutResult | null>((resolve, reject) => {
      const cleanup = () => {
        worker.removeEventListener("message", onMsg);
        worker.removeEventListener("error", onErr);
      };
      const onMsg = (ev: MessageEvent<BlockoutWorkerResponse>) => {
        const resp = ev.data;
        if (!resp || resp.jobId !== jobId) return;
        cleanup();
        if (resp.type === "error") {
          reject(new Error(resp.error || "Blockout pool worker error"));
        } else {
          const out = this.workerResponseToResult(resp, stageIndex, baseGeom);
          this.recordStageReferenceContacts(stageIndex, targetUpper, out);
          resolve(out);
        }
      };
      const onErr = () => {
        cleanup();
        reject(new Error("Blockout pool worker failed"));
      };
      worker.addEventListener("message", onMsg);
      worker.addEventListener("error", onErr);
      worker.postMessage(reg.msg, reg.transfer);
      const computeMsg: BlockoutWorkerRequest = {
        type: "compute",
        jobId,
        meshKey,
        isUpper: targetUpper,
        protocol,
        stageNum,
        stageId,
        sculptStrokes,
        includeSurvey,
        referenceContacts,
      };
      worker.postMessage(computeMsg);
    });
  }

  private async runWorkerBlockout(
    stageIndex: number,
    baseGeom: BufferGeometry,
    protocol: BlockoutProtocol,
    sculptStrokes: SculptBrushStroke[] | undefined,
    includeSurvey: boolean,
  ): Promise<StageBlockoutResult | null> {
    if (!this.blockoutWorker) return null;
    const meshKey = this.ensureMeshRegisteredInWorker(stageIndex, baseGeom);
    if (!meshKey) return null;

    const jobId = ++this.workerJobSeq;
    const stageNum = stageIndex + 1;
    const stageId = `stage-${String(stageNum).padStart(2, "0")}`;
    const referenceContacts = this.getReferenceContactsForStage(stageIndex, this.isUpper);

    const resp = await new Promise<BlockoutWorkerResponse>((resolve, reject) => {
      this.workerPendingJobs.set(jobId, { resolve, reject });
      const msg: BlockoutWorkerRequest = {
        type: "compute",
        jobId,
        meshKey,
        isUpper: this.isUpper,
        protocol,
        stageNum,
        stageId,
        sculptStrokes,
        includeSurvey,
        referenceContacts,
      };
      this.blockoutWorker!.postMessage(msg);
    });

    const out = this.workerResponseToResult(resp, stageIndex, baseGeom);
    this.recordStageReferenceContacts(stageIndex, this.isUpper, out);
    return out;
  }

  private recomputeCurrentBlockoutAsync(options?: {
    hideLivePreviewOnFinish?: boolean;
    schedulePrewarmOnFinish?: boolean;
    skipPersist?: boolean;
  }): void {
    const baseGeom = this.getBaseGeometry();
    if (!baseGeom) return;

    const deltas = this.stageSculptDeltas.get(this.currentStageIndex);
    const strokes = this.stageSculptStrokes.get(this.currentStageIndex);
    const hasLegacyDeltasOnly = Boolean(
      deltas && deltas.size > 0 && (!strokes || strokes.length === 0),
    );
    const canUseProtocolCache = !deltas || deltas.size === 0;
    const cacheKey = canUseProtocolCache
      ? this.buildProtocolCacheKey(this.currentStageIndex)
      : "";

    if (canUseProtocolCache) {
      const cached = this.protocolResultCache.get(cacheKey);
      if (cached) {
        this.setStageResultCached(this.currentStageIndex, cached);
        this.applyResultTo3D(cached);
        if (options?.hideLivePreviewOnFinish && this.liveSculptMesh) {
          this.liveSculptMesh.visible = false;
          this.syncWaxLayerVisibility();
          this.viewport.requestRender?.();
        }
        if (this.hasMountedHydration && !options?.skipPersist) this.schedulePersistProtocol();
        if (this.playWaitingForStageIdx === this.currentStageIndex) {
          this.playWaitingForStageIdx = null;
          this.scheduleNextPlayTick();
        }
        return;
      }
    }

    if (!this.blockoutWorker || hasLegacyDeltasOnly) {
      this.recomputeCurrentBlockout(options?.skipPersist);
      if (options?.hideLivePreviewOnFinish && this.liveSculptMesh) {
        this.liveSculptMesh.visible = false;
        this.syncWaxLayerVisibility();
        this.viewport.requestRender?.();
      }
      if (this.playWaitingForStageIdx === this.currentStageIndex) {
        this.playWaitingForStageIdx = null;
        this.scheduleNextPlayTick();
      }
      return;
    }

    // Single-slot latest-wins coalescing: NEVER flood the worker's FIFO queue with stale backlogs!
    if (this.workerBusy) {
      this.pendingInteractiveCompute = () => this.recomputeCurrentBlockoutAsync(options);
      return;
    }

    const stageAtStart = this.currentStageIndex;
    const archAtStart = this.isUpper;
    const jobSeq = ++this.latestInteractiveJobId;
    const protoSnap = this.cloneProtocolSnapshot();
    const strokesSnap = strokes ? strokes.map((s) => ({ ...s })) : undefined;
    const needSurvey = !this.stageResults.get(stageAtStart)?.survey;
    this.workerBusy = true;

    void this.runWorkerBlockout(
      stageAtStart,
      baseGeom,
      protoSnap,
      strokesSnap,
      needSurvey,
    )
      .then((result) => {
        if (!result) return;
        if (
          !this.isMounted ||
          archAtStart !== this.isUpper
        ) {
          result.waxGeometry?.dispose();
          result.interproximalOverlayGeometry?.dispose();
          result.gingivalGeometry?.dispose();
          result.undercutGeometry?.dispose();
          result.sculptOverlayGeometry?.dispose();
          return;
        }
        // Always cache valid completed stage results even if stage moved on!
        if (canUseProtocolCache) {
          this.storeProtocolCache(cacheKey, result);
        }
        this.setStageResultCached(stageAtStart, result);

        if (jobSeq === this.latestInteractiveJobId && stageAtStart === this.currentStageIndex) {
          if (options?.hideLivePreviewOnFinish && this.liveSculptMesh) {
            this.liveSculptMesh.visible = false;
          }
          this.applyResultTo3D(result);
          this.updateUI();
          if (this.hasMountedHydration && !options?.skipPersist) {
            this.schedulePersistProtocol();
          }
          if (options?.schedulePrewarmOnFinish) {
            this.scheduleBackgroundPrewarm(160);
          }
          if (this.playWaitingForStageIdx === stageAtStart) {
            this.playWaitingForStageIdx = null;
            this.clearPlayWaitFallback();
            this.scheduleNextPlayTick();
          }
        }
      })
      .catch((err) => {
        if (err instanceof Error && err.message.includes("not registered")) {
          this.workerRegisteredMeshes.delete(this.getStageMeshKey(stageAtStart));
        }
        if (
          this.isMounted &&
          jobSeq === this.latestInteractiveJobId &&
          stageAtStart === this.currentStageIndex &&
          archAtStart === this.isUpper
        ) {
          this.recomputeCurrentBlockout(options?.skipPersist);
          if (options?.hideLivePreviewOnFinish && this.liveSculptMesh) {
            this.liveSculptMesh.visible = false;
            this.syncWaxLayerVisibility();
            this.viewport.requestRender?.();
          }
          if (options?.schedulePrewarmOnFinish) {
            this.scheduleBackgroundPrewarm(160);
          }
          if (this.playWaitingForStageIdx === stageAtStart) {
            this.playWaitingForStageIdx = null;
            this.clearPlayWaitFallback();
            this.scheduleNextPlayTick();
          }
        }
      })
      .finally(() => {
        this.workerBusy = false;
        const next = this.pendingInteractiveCompute;
        this.pendingInteractiveCompute = null;
        if (next && this.isMounted) {
          next();
        }
      });
  }

  private computeMeshAreaMm2(mesh: Mesh | null, scale = 1.0): number {
    if (!mesh || !mesh.geometry) return 0;
    const pos = mesh.geometry.getAttribute("position");
    if (!pos || pos.count < 3) return 0;
    const arr = pos.array as Float32Array;
    const idx = mesh.geometry.getIndex();
    let area = 0;
    if (idx) {
      const iArr = idx.array;
      for (let t = 0; t + 2 < iArr.length; t += 3) {
        const a = iArr[t]! * 3, b = iArr[t + 1]! * 3, c = iArr[t + 2]! * 3;
        const abx = arr[b]! - arr[a]!, aby = arr[b + 1]! - arr[a + 1]!, abz = arr[b + 2]! - arr[a + 2]!;
        const acx = arr[c]! - arr[a]!, acy = arr[c + 1]! - arr[a + 1]!, acz = arr[c + 2]! - arr[a + 2]!;
        const cx = aby * acz - abz * acy;
        const cy = abz * acx - abx * acz;
        const cz = abx * acy - aby * acx;
        area += 0.5 * Math.hypot(cx, cy, cz);
      }
    } else {
      for (let o = 0; o + 8 < arr.length; o += 9) {
        const abx = arr[o + 3]! - arr[o]!, aby = arr[o + 4]! - arr[o + 1]!, abz = arr[o + 5]! - arr[o + 2]!;
        const acx = arr[o + 6]! - arr[o]!, acy = arr[o + 7]! - arr[o + 1]!, acz = arr[o + 8]! - arr[o + 2]!;
        const cx = aby * acz - abz * acy;
        const cy = abz * acx - abx * acz;
        const cz = abx * acy - aby * acx;
        area += 0.5 * Math.hypot(cx, cy, cz);
      }
    }
    return area * scale;
  }

  private refreshDisplayedBlockoutArea(): void {
    const areaEls = this.container?.querySelectorAll(".bo-metric-area");
    if (!areaEls || areaEls.length === 0) return;
    let total = 0;
    if (this.protocol.interproximal.enabled && this.hasPositions(this.waxMesh)) {
      total += this.computeMeshAreaMm2(this.waxMesh, 0.45);
    }
    if (this.protocol.gingival.enabled && this.hasPositions(this.gingivalMesh)) {
      total += this.computeMeshAreaMm2(this.gingivalMesh, 1.0);
    }
    if (this.protocol.undercut.enabled && this.hasPositions(this.undercutMesh)) {
      total += this.computeMeshAreaMm2(this.undercutMesh, 0.45);
    }
    const text = `${total.toFixed(1)} mm²`;
    areaEls.forEach((el) => {
      el.textContent = text;
    });
  }

  private handleInstantLayerToggle(layer: "interproximal" | "gingival" | "undercut"): void {
    const idx = this.currentStageIndex;
    this.clearStageResultsSafely(idx);
    const curCached = this.stageResults.get(idx);
    if (curCached && curCached.mergedGeometry) {
      curCached.mergedGeometry = null;
    }

    // Immediate < 0.5 ms GPU visibility toggle + live BLOCKOUT AREA KPI update
    this.syncWaxLayerVisibility();
    this.refreshDisplayedBlockoutArea();
    this.viewport.requestRender?.();

    const enabled =
      layer === "interproximal"
        ? this.protocol.interproximal.enabled
        : layer === "gingival"
          ? this.protocol.gingival.enabled
          : this.protocol.undercut.enabled;

    const alreadyBuilt =
      layer === "interproximal"
        ? this.builtInterproxKey === this.getInterproxLayerKey(idx) && this.hasPositions(this.waxMesh)
        : layer === "gingival"
          ? this.builtGingivalKey === this.getGingivalLayerKey(idx) && this.hasPositions(this.gingivalMesh)
          : this.builtUndercutKey === this.getUndercutLayerKey(idx) && this.hasPositions(this.undercutMesh);

    if (enabled && !alreadyBuilt) {
      this.recomputeCurrentBlockoutAsync();
    } else if (this.hasMountedHydration) {
      this.schedulePersistProtocol();
    }
    this.scheduleBackgroundPrewarm();
  }

  private serializeLayerForIdb(geom: BufferGeometry | null | undefined): SerializedLayerBuffer | null {
    if (!geom) return null;
    const p = geom.getAttribute("position");
    const n = geom.getAttribute("normal");
    const c = geom.getAttribute("color");
    if (!p || !n || !c || p.count === 0) return null;
    return {
      positions: new Float32Array(p.array as Float32Array),
      normals: new Float32Array(n.array as Float32Array),
      colors: new Float32Array(c.array as Float32Array),
    };
  }

  private async tryHydrateStageFromIdb(
    stageIndex: number,
    isUpper: boolean,
    protocolSig: string,
  ): Promise<StageBlockoutResult | null> {
    if (!this.manifest.caseId || typeof indexedDB === "undefined") return null;
    if ((this.stageSculptStrokes.get(stageIndex)?.length ?? 0) > 0) return null;
    const key = buildIdbStageKey(
      this.manifest.caseId,
      isUpper ? "upper" : "lower",
      protocolSig,
      stageIndex,
    );
    const cached = await getIdbCachedStage(key);
    if (!cached) return null;
    const stageDef = this.manifest.treatmentStages[stageIndex];
    if (!stageDef) return null;
    const loaded = await loadStageGeometries(stageDef);
    if (!loaded.ok) return null;
    const baseGeom = this.pickArchGeometry(loaded.geometries, isUpper);
    if (!baseGeom) return null;
    const survey =
      cached.surveyMaxDepthMm !== undefined &&
      cached.surveyAvgDepthMm !== undefined &&
      cached.surveyUndercutAreaMm2 !== undefined
        ? {
            depths: new Float32Array(0),
            heatmapColors: new Float32Array(0),
            maxDepthMm: cached.surveyMaxDepthMm,
            avgDepthMm: cached.surveyAvgDepthMm,
            undercutAreaMm2: cached.surveyUndercutAreaMm2,
            undercutIndices: new Uint32Array(0),
          }
        : undefined;
    return {
      stageId: cached.stageId,
      stageNumber: cached.stageNum,
      baseGeometry: baseGeom,
      waxGeometry: this.deserializeLayer(cached.wax),
      interproximalOverlayGeometry: this.deserializeLayer(cached.interproximal),
      gingivalGeometry: this.deserializeLayer(cached.gingival),
      undercutGeometry: this.deserializeLayer(cached.undercut),
      sculptOverlayGeometry: this.deserializeLayer(cached.sculpt),
      interproximalGeometry: null,
      mergedGeometry: null,
      survey,
      lastUpdated: cached.savedAt,
      fittingSummary: cached.fittingSummary,
      adaptedAxis: cached.adaptedAxis,
    };
  }

  private async persistStageToIdb(
    stageIndex: number,
    isUpper: boolean,
    protocolSig: string,
    res: StageBlockoutResult,
  ): Promise<void> {
    if (!this.manifest.caseId || typeof indexedDB === "undefined") return;
    if ((this.stageSculptStrokes.get(stageIndex)?.length ?? 0) > 0) return;
    const key = buildIdbStageKey(
      this.manifest.caseId,
      isUpper ? "upper" : "lower",
      protocolSig,
      stageIndex,
    );
    const payload: CachedStagePayload = {
      key,
      savedAt: Date.now(),
      stageId: res.stageId,
      stageNum: res.stageNumber,
      wax: this.serializeLayerForIdb(res.waxGeometry),
      interproximal: this.serializeLayerForIdb(res.interproximalOverlayGeometry),
      gingival: this.serializeLayerForIdb(res.gingivalGeometry),
      undercut: this.serializeLayerForIdb(res.undercutGeometry),
      sculpt: this.serializeLayerForIdb(res.sculptOverlayGeometry),
      surveyMaxDepthMm: res.survey?.maxDepthMm,
      surveyAvgDepthMm: res.survey?.avgDepthMm,
      surveyUndercutAreaMm2: res.survey?.undercutAreaMm2,
      fittingSummary: res.fittingSummary,
      adaptedAxis: res.adaptedAxis,
    };
    await putIdbCachedStage(payload);
  }

  private scheduleBackgroundPrewarm(delayMs = 240): void {
    if (typeof Worker === "undefined" || !this.isMounted || this.isPitchSetupActive) return;
    this.cancelBackgroundPrewarm();
    const token = this.prewarmToken;
    const archAtStart = this.isUpper;

    this.prewarmTimerId = setTimeout(() => {
      this.prewarmTimerId = null;
      void this.runBackgroundPrewarm(token, archAtStart);
    }, delayMs);
  }

  private async runBackgroundPrewarm(
    token: number,
    archAtStart: boolean,
  ): Promise<void> {
    if (!this.isMounted || typeof Worker === "undefined" || token !== this.prewarmToken || archAtStart !== this.isUpper) {
      return;
    }

    // Spawn up to 4 background pre-warm workers during playback (2 idle) for smooth multi-stage lookahead
    const hw =
      typeof navigator !== "undefined" && navigator.hardwareConcurrency
        ? navigator.hardwareConcurrency
        : 4;
    const maxPrewarm = this.isPlaying ? 4 : 2;
    const poolSize = Math.min(maxPrewarm, Math.max(1, hw - 1));
    const archSig = this.buildArchProtocolSignature();
    const pool: Worker[] = [];
    for (let w = 0; w < poolSize; w++) {
      try {
        pool.push(new Worker(new URL("./blockout-worker.ts", import.meta.url), { type: "module" }));
      } catch {
        break;
      }
    }
    if (pool.length === 0) return;
    this.prewarmWorkers = pool;

    try {
      // Step 1: Pre-warm current stage's hidden Gingival & Undercut layers off-thread
      const curIdx = this.currentStageIndex;
      const curGeom = this.getBaseGeometry();
      const needGingPrewarm =
        !this.protocol.gingival.enabled &&
        this.builtGingivalKey !== this.getGingivalLayerKey(curIdx);
      const needUcPrewarm =
        !this.protocol.undercut.enabled &&
        this.builtUndercutKey !== this.getUndercutLayerKey(curIdx);

      if (curGeom && (needGingPrewarm || needUcPrewarm)) {
        const prewarmProto = this.cloneProtocolSnapshot();
        prewarmProto.interproximal.enabled = false;
        prewarmProto.gingival.enabled = needGingPrewarm;
        prewarmProto.undercut.enabled = needUcPrewarm;
        try {
          const warmRes = await this.computeStageOnStandaloneWorker(
            pool[0]!,
            curIdx,
            curGeom,
            prewarmProto,
            undefined,
            false,
          );
          if (
            !this.isMounted ||
            token !== this.prewarmToken ||
            archAtStart !== this.isUpper ||
            curIdx !== this.currentStageIndex
          ) {
            warmRes?.waxGeometry?.dispose();
            warmRes?.interproximalOverlayGeometry?.dispose();
            warmRes?.gingivalGeometry?.dispose();
            warmRes?.undercutGeometry?.dispose();
            warmRes?.sculptOverlayGeometry?.dispose();
            return;
          }
          if (warmRes) {
            const layerMesh = this.viewport.getLayerMesh
              ? this.viewport.getLayerMesh(this.getLayerId())
              : null;
            if (needGingPrewarm && warmRes.gingivalGeometry && this.gingivalMesh) {
              this.ensureMeshAttached(this.gingivalMesh, layerMesh);
              this.assignLayerGeometry(
                this.gingivalMesh,
                warmRes.gingivalGeometry,
                this.showWaxOverlay && this.protocol.gingival.enabled,
              );
              this.builtGingivalKey = this.getGingivalLayerKey(curIdx);
              this.builtGingReliefMm = this.protocol.gingival.reliefMm;
            }
            if (needUcPrewarm && warmRes.undercutGeometry && this.undercutMesh) {
              this.ensureMeshAttached(this.undercutMesh, layerMesh);
              this.assignLayerGeometry(
                this.undercutMesh,
                warmRes.undercutGeometry,
                this.showWaxOverlay && this.protocol.undercut.enabled,
              );
              this.builtUndercutKey = this.getUndercutLayerKey(curIdx);
            }
            warmRes.waxGeometry?.dispose();
            warmRes.interproximalOverlayGeometry?.dispose();
            warmRes.sculptOverlayGeometry?.dispose();
          }
        } catch {
          // Silent best-effort prewarm
        }
      }

      // Step 2: Pre-warm all remaining forward stages on the CURRENT arch for stall-free playback
      const totalStages = this.getActiveArchStageCount(archAtStart);
      this.prewarmPhase = "current-arch";
      this.prewarmQueuedStages.clear();
      const missing: number[] = [];
      for (let dist = 1; dist < totalStages; dist++) {
        const fwd = curIdx + dist;
        if (fwd < totalStages && !this.stageResults.has(fwd)) {
          missing.push(fwd);
          this.prewarmQueuedStages.add(fwd);
        }
      }
      for (let dist = 1; dist <= 2; dist++) {
        const bwd = curIdx - dist;
        if (bwd >= 0 && !this.stageResults.has(bwd)) {
          missing.push(bwd);
          this.prewarmQueuedStages.add(bwd);
        }
      }

      const protoSnap = this.cloneProtocolSnapshot();
      if (missing.length > 0) {
        // Seed fingerprint map from already-computed stages so passive arches (identical meshes)
        // clone cached blockout in < 1 ms instead of burning full worker SDF compute!
        const fpToResult = new Map<string, StageBlockoutResult>();
        this.stageResults.forEach((existingRes) => {
          if (existingRes.baseGeometry) {
            fpToResult.set(this.computeArchGeomFingerprint(existingRes.baseGeometry), existingRes);
          }
        });

        let cursor = 0;
        await Promise.all(
          pool.map(async (worker) => {
            while (this.isMounted && token === this.prewarmToken && archAtStart === this.isUpper) {
              const slot = cursor++;
              if (slot >= missing.length) break;
              const stageIdx = missing[slot]!;
              if (this.stageResults.has(stageIdx)) continue;
              const stageDef = this.manifest.treatmentStages[stageIdx];
              if (!stageDef) continue;
              try {
                const hydrated = await this.tryHydrateStageFromIdb(stageIdx, archAtStart, archSig);
                let res = hydrated;
                let fromClone = false;
                if (!res) {
                  const loaded = await loadStageGeometries(stageDef);
                  if (!this.isMounted || token !== this.prewarmToken || archAtStart !== this.isUpper) return;
                  if (!loaded.ok) continue;
                  const archGeom = this.pickArchGeometry(loaded.geometries, archAtStart);
                  if (!archGeom) continue;

                  const hasCustomSculpt = (this.stageSculptStrokes.get(stageIdx)?.length ?? 0) > 0;
                  const fp = this.computeArchGeomFingerprint(archGeom);
                  const identicalRes = !hasCustomSculpt ? fpToResult.get(fp) : undefined;
                  if (identicalRes) {
                    res = this.cloneCachedStageResult(identicalRes, stageIdx, archGeom);
                    fromClone = true;
                  } else {
                    res = await this.computeStageOnStandaloneWorker(
                      worker,
                      stageIdx,
                      archGeom,
                      protoSnap,
                      this.stageSculptStrokes.get(stageIdx),
                      true,
                      archAtStart,
                    );
                    if (res && !hasCustomSculpt) {
                      fpToResult.set(fp, res);
                    }
                  }
                }
                if (!this.isMounted || token !== this.prewarmToken || archAtStart !== this.isUpper) {
                  res?.waxGeometry?.dispose();
                  res?.interproximalOverlayGeometry?.dispose();
                  res?.gingivalGeometry?.dispose();
                  res?.undercutGeometry?.dispose();
                  res?.sculptOverlayGeometry?.dispose();
                  return;
                }
                if (res && !this.stageResults.has(stageIdx)) {
                  this.setStageResultCached(stageIdx, res);
                  if (!hydrated && !fromClone) {
                    void this.persistStageToIdb(stageIdx, archAtStart, archSig, res);
                  }
                  if (this.playWaitingForStageIdx === stageIdx && this.isPlaying) {
                    this.playWaitingForStageIdx = null;
                    this.clearPlayWaitFallback();
                    this.setStageIndex(stageIdx);
                    this.scheduleNextPlayTick();
                  } else if (this.currentStageIndex === stageIdx) {
                    this.applyResultTo3D(res);
                  }
                }
              } catch {
                // If Play is actively blocked waiting for this exact stage, unblock via primary compute
                if (this.playWaitingForStageIdx === stageIdx && this.isPlaying && this.isMounted) {
                  this.playWaitingForStageIdx = null;
                  this.clearPlayWaitFallback();
                  this.setStageIndex(stageIdx);
                }
              }
            }
          }),
        );
      }

      // Step 3: Silently pre-warm the OPPOSITE arch into `archStageCache` so switching Upper <-> Lower
      // and pressing Play immediately has zero wait even on heavy 18+ stage cases!
      if (
        !this.isMounted ||
        token !== this.prewarmToken ||
        archAtStart !== this.isUpper ||
        totalStages <= 0
      ) {
        return;
      }
      this.prewarmPhase = "other-arch";
      this.prewarmQueuedStages.clear();
      const otherIsUpper = !archAtStart;
      const otherArchKey: "upper" | "lower" = otherIsUpper ? "upper" : "lower";
      const otherArchCode: "U" | "L" = otherIsUpper ? "U" : "L";
      const savedOtherAxis = this.archAxisByKey.get(otherArchCode);
      const otherProto = this.cloneProtocolSnapshot();
      otherProto.insertionAxis.y = otherIsUpper ? -1 : 1;
      otherProto.insertionAxis.tiltX = savedOtherAxis?.tiltX ?? 0;
      otherProto.insertionAxis.tiltY = savedOtherAxis?.tiltY ?? 0;
      otherProto.insertionAxis.autoOptimize =
        savedOtherAxis?.autoOptimize ?? false;
      if (otherProto.singleGapFocusKey && otherProto.singleGapFocusKey !== "all") {
        otherProto.singleGapFocusKey = otherIsUpper ? "11-21" : "41-31";
      }
      // Use the EXACT same protocol signature generator as buildArchProtocolSignature()!
      const otherSig = this.buildProtocolSignatureFor(otherProto);
      const otherTotalStages = this.getActiveArchStageCount(otherIsUpper);

      let otherEntry = this.archStageCache.get(otherArchKey);
      if (!otherEntry || otherEntry.protocolKey !== otherSig) {
        otherEntry = { protocolKey: otherSig, results: new Map<number, StageBlockoutResult>() };
        this.archStageCache.set(otherArchKey, otherEntry);
      }
      const priorityCandidates = Array.from(
        new Set([
          0,
          Math.max(0, otherTotalStages - 1),
          Math.floor(Math.max(0, otherTotalStages - 1) * 0.5),
          Math.min(1, Math.max(0, otherTotalStages - 1)),
        ]),
      ).slice(0, 4);
      const otherMissing: number[] = [];
      for (const i of priorityCandidates) {
        if (!otherEntry.results.has(i)) otherMissing.push(i);
      }
      if (otherMissing.length > 0) {
        let otherCursor = 0;
        await Promise.all(
          pool.map(async (worker) => {
            while (this.isMounted && token === this.prewarmToken && archAtStart === this.isUpper) {
              const slot = otherCursor++;
              if (slot >= otherMissing.length) break;
              const stageIdx = otherMissing[slot]!;
              if (otherEntry!.results.has(stageIdx)) continue;
              const stageDef = this.manifest.treatmentStages[stageIdx];
              if (!stageDef) continue;
              try {
                const loaded = await loadStageGeometries(stageDef);
                if (!this.isMounted || token !== this.prewarmToken || archAtStart !== this.isUpper) return;
                if (!loaded.ok) continue;
                const archGeom = this.pickArchGeometry(loaded.geometries, otherIsUpper);
                if (!archGeom) continue;

                const res = await this.computeStageOnStandaloneWorker(
                  worker,
                  stageIdx,
                  archGeom,
                  otherProto,
                  undefined,
                  true,
                  otherIsUpper,
                );
                if (!this.isMounted || token !== this.prewarmToken || archAtStart !== this.isUpper) {
                  res?.waxGeometry?.dispose();
                  res?.interproximalOverlayGeometry?.dispose();
                  res?.gingivalGeometry?.dispose();
                  res?.undercutGeometry?.dispose();
                  res?.sculptOverlayGeometry?.dispose();
                  return;
                }
                if (res && !otherEntry!.results.has(stageIdx)) {
                  otherEntry!.results.set(stageIdx, res);
                }
              } catch {
                // Best-effort opposite-arch prewarm
              }
            }
          }),
        );
      }
    } finally {
      for (const w of pool) {
        try {
          w.terminate();
        } catch {}
      }
      if (this.prewarmWorkers === pool) {
        this.prewarmWorkers = [];
        this.prewarmPhase = "idle";
        this.prewarmQueuedStages.clear();
      }
    }
  }

  private isMeshGeometryInUse(geom: BufferGeometry): boolean {
    return (
      this.waxMesh?.geometry === geom ||
      this.gingivalMesh?.geometry === geom ||
      this.undercutMesh?.geometry === geom ||
      this.sculptMesh?.geometry === geom ||
      this.liveSculptMesh?.geometry === geom
    );
  }

  private disposeStageResult(res: StageBlockoutResult | undefined): void {
    if (!res) return;
    const geoms = [
      res.waxGeometry,
      res.interproximalOverlayGeometry,
      res.gingivalGeometry,
      res.undercutGeometry,
      res.sculptOverlayGeometry,
      res.interproximalGeometry,
      res.mergedGeometry,
    ];
    for (const g of geoms) {
      if (g && !this.isMeshGeometryInUse(g) && !this.isWaxGeomCachedElsewhere(g)) {
        g.dispose();
      }
    }
  }

  private setStageResultCached(stageIndex: number, result: StageBlockoutResult): void {
    this.recordStageReferenceContacts(stageIndex, this.isUpper, result);
    const prev = this.stageResults.get(stageIndex);
    if (prev && prev !== result) {
      this.stageResults.delete(stageIndex);
      this.disposeStageResult(prev);
    }
    this.stageResults.delete(stageIndex);
    this.stageResults.set(stageIndex, result);
    while (this.stageResults.size > this.maxStageResultsCache) {
      let evictKey: number | undefined;
      for (const k of this.stageResults.keys()) {
        if (k !== 0 && k !== this.currentStageIndex) {
          evictKey = k;
          break;
        }
      }
      if (evictKey === undefined) break;
      const evicted = this.stageResults.get(evictKey);
      this.stageResults.delete(evictKey);
      this.disposeStageResult(evicted);
    }
  }

  private clearStageResultsSafely(keepStageIdx?: number): void {
    const preserved =
      keepStageIdx !== undefined ? this.stageResults.get(keepStageIdx) : undefined;
    const toDispose: StageBlockoutResult[] = [];
    for (const [k, res] of this.stageResults.entries()) {
      if (keepStageIdx === undefined || k !== keepStageIdx) {
        toDispose.push(res);
      }
    }
    this.stageResults.clear();
    if (keepStageIdx !== undefined && preserved) {
      this.stageResults.set(keepStageIdx, preserved);
    }
    for (const res of toDispose) {
      this.disposeStageResult(res);
    }
  }

  private isWaxGeomCachedElsewhere(geom: BufferGeometry): boolean {
    const matchesResult = (res: StageBlockoutResult) =>
      res.waxGeometry === geom ||
      res.interproximalOverlayGeometry === geom ||
      res.gingivalGeometry === geom ||
      res.undercutGeometry === geom ||
      res.sculptOverlayGeometry === geom ||
      res.interproximalGeometry === geom ||
      res.mergedGeometry === geom;
    for (const res of this.stageResults.values()) {
      if (matchesResult(res)) return true;
    }
    for (const res of this.protocolResultCache.values()) {
      if (matchesResult(res)) return true;
    }
    for (const entry of this.archStageCache.values()) {
      for (const res of entry.results.values()) {
        if (matchesResult(res)) return true;
      }
    }
    return false;
  }

  private recomputeCurrentBlockout(skipPersist = false): void {
    const baseGeom = this.getBaseGeometry();
    if (!baseGeom) return;

    const stageNum = this.currentStageIndex + 1;
    const stageId = `stage-${String(stageNum).padStart(2, "0")}`;
    const deltas = this.stageSculptDeltas.get(this.currentStageIndex);
    const strokes = this.stageSculptStrokes.get(this.currentStageIndex);
    const canUseProtocolCache = !deltas || deltas.size === 0;
    const cacheKey = canUseProtocolCache ? this.buildProtocolCacheKey(this.currentStageIndex) : "";

    let result = canUseProtocolCache ? this.protocolResultCache.get(cacheKey) : undefined;
    if (!result) {
      const refContacts = this.getReferenceContactsForStage(
        this.currentStageIndex,
        this.isUpper,
      );
      result = generateBlockout(
        baseGeom,
        this.isUpper,
        this.protocol,
        stageNum,
        stageId,
        deltas,
        {
          skipMergedGeometry: true,
          sculptStrokes: strokes,
          referenceContacts: refContacts,
        },
      );
      if (canUseProtocolCache) {
        this.storeProtocolCache(cacheKey, result);
      }
    }

    this.setStageResultCached(this.currentStageIndex, result);
    this.applyResultTo3D(result);
    if (this.hasMountedHydration && !skipPersist) {
      this.schedulePersistProtocol();
    }
  }

  private hydrateSavedProtocol(): void {
    const caseId = this.manifest.caseId;
    let saved: any = this.manifest.blockoutProtocol ?? null;
    if (!saved && typeof window !== "undefined" && caseId) {
      try {
        const raw = localStorage.getItem(`dental_blockout_${caseId}`);
        if (raw) saved = JSON.parse(raw);
      } catch {}
    }
    if (!saved || typeof saved !== "object") return;

    this.protocol = {
      ...this.protocol,
      ...saved,
      insertionAxis: { ...this.protocol.insertionAxis, ...(saved.insertionAxis || {}) },
      interproximal: { ...this.protocol.interproximal, ...(saved.interproximal || {}) },
      gingival: { ...this.protocol.gingival, ...(saved.gingival || {}) },
      undercut: {
        ...this.protocol.undercut,
        ...(saved.undercut || {}),
        perTooth: { ...this.protocol.undercut.perTooth, ...(saved.undercut?.perTooth || {}) },
      },
      printPrep: { ...this.protocol.printPrep, ...(saved.printPrep || {}) },
    };
    if (saved.archAxes && typeof saved.archAxes === "object") {
      for (const k of ["U", "L"] as const) {
        const entry = saved.archAxes[k];
        if (entry && typeof entry === "object") {
          this.archAxisByKey.set(k, {
            tiltX: Number(entry.tiltX) || 0,
            tiltY: Number(entry.tiltY) || 0,
            reductionPercent: Number(entry.reductionPercent) || 0,
            autoOptimize: Boolean(entry.autoOptimize),
            locked: entry.locked !== false,
          });
        }
      }
      const activeSaved = this.archAxisByKey.get(this.isUpper ? "U" : "L");
      if (activeSaved) {
        this.protocol.insertionAxis.tiltX = activeSaved.tiltX;
        this.protocol.insertionAxis.tiltY = activeSaved.tiltY;
        this.protocol.insertionAxis.autoOptimize = activeSaved.autoOptimize;
        this.protocol.insertionAxis.locked = activeSaved.locked;
      }
    } else if (saved.insertionAxis && saved.insertionAxis.locked === true) {
      this.archAxisByKey.set(this.isUpper ? "U" : "L", {
        tiltX: Number(saved.insertionAxis.tiltX) || 0,
        tiltY: Number(saved.insertionAxis.tiltY) || 0,
        reductionPercent: 0,
        autoOptimize: false,
        locked: true,
      });
    }
    // Safety guard: always open in Full Arch mode so a saved Single Gap inspection
    // can never silently hide 12/13 contacts when a technician reopens the case for export.
    this.protocol.singleGapFocusKey = "all";
    if (
      this.protocol.selectedContactKey &&
      !this.isContactKeyForArch(this.protocol.selectedContactKey, this.isUpper)
    ) {
      this.protocol.selectedContactKey = null;
    }
    if (saved.sculptStrokesByStage && typeof saved.sculptStrokesByStage === "object") {
      for (const [k, v] of Object.entries(saved.sculptStrokesByStage)) {
        const idx = Number(k);
        if (!Number.isNaN(idx) && Array.isArray(v)) {
          this.stageSculptStrokes.set(idx, v as SculptBrushStroke[]);
        }
      }
    }
  }

  private buildSerializableProtocol(): Record<string, unknown> {
    const sculptStrokesByStage: Record<string, SculptBrushStroke[]> = {};
    this.stageSculptStrokes.forEach((strokes, idx) => {
      if (strokes.length > 0) {
        sculptStrokesByStage[String(idx)] = strokes;
      }
    });
    const activeKey: "U" | "L" = this.isUpper ? "U" : "L";
    const curAxis = this.archAxisByKey.get(activeKey);
    const archAxes: Record<string, unknown> = {};
    this.archAxisByKey.forEach((val, key) => {
      archAxes[key] = { ...val };
    });
    archAxes[activeKey] = {
      tiltX: this.protocol.insertionAxis.tiltX,
      tiltY: this.protocol.insertionAxis.tiltY,
      reductionPercent: curAxis?.reductionPercent ?? 0,
      autoOptimize: this.protocol.insertionAxis.autoOptimize ?? false,
      locked: this.protocol.insertionAxis.locked ?? false,
    };
    return {
      ...this.protocol,
      singleGapFocusKey: "all",
      archAxes,
      sculptStrokesByStage,
    };
  }

  private schedulePersistProtocol(): void {
    if (this.persistDebounceId !== null) clearTimeout(this.persistDebounceId);
    this.persistDebounceId = setTimeout(() => {
      void this.persistProtocolNow();
    }, 1000);
  }

  public async saveProtocol(): Promise<"cloud" | "local"> {
    if (this.persistDebounceId !== null) {
      clearTimeout(this.persistDebounceId);
      this.persistDebounceId = null;
    }
    return this.persistProtocolNow(true);
  }

  public async resetProtocol(): Promise<"cloud" | "local"> {
    if (this.persistDebounceId !== null) {
      clearTimeout(this.persistDebounceId);
      this.persistDebounceId = null;
    }

    this.pushProtocolUndoSnapshot();
    this.exitPitchSetupUiOnly();

    this.protocol = {
      ...DEFAULT_BLOCKOUT_PROTOCOL,
      insertionAxis: {
        ...DEFAULT_BLOCKOUT_PROTOCOL.insertionAxis,
        y: this.isUpper ? -1 : 1,
        tiltX: 0,
        tiltY: 0,
        autoOptimize: false,
        locked: true,
      },
      interproximal: { ...DEFAULT_BLOCKOUT_PROTOCOL.interproximal },
      gingival: { ...DEFAULT_BLOCKOUT_PROTOCOL.gingival },
      undercut: { ...DEFAULT_BLOCKOUT_PROTOCOL.undercut, perTooth: {} },
      printPrep: { ...DEFAULT_BLOCKOUT_PROTOCOL.printPrep, drainHoles: [] },
    };
    this.cancelBackgroundPrewarm();
    this.stageSculptDeltas.clear();
    this.stageSculptStrokes.clear();
    this.clearStageResultsSafely();
    this.archStageCache.clear();
    this.protocolResultCache.clear();
    this.autoOptimizedArchKeys.clear();
    this.archAxisByKey.clear();
    this.archRefContacts.clear();
    // Lock active arch cleanly at 0.0° so round-trip arch switches never trap it in unlocked-wax mismatch
    this.archAxisByKey.set(this.isUpper ? "U" : "L", {
      tiltX: 0,
      tiltY: 0,
      reductionPercent: 0,
      autoOptimize: false,
      locked: true,
    });
    this.lastAppliedResultRef = null;
    this.clearBuiltLayerKeys();
    this.lastMarkersKey = "";
    this.selectedContactKey = null;
    this.manifest.blockoutProtocol = undefined;
    this.restoreBaseColors();
    this.isHeatmapApplied = false;
    // Purge stale geometry-level & worker precompute caches so Reset matches worker runs bit-for-bit!
    const resetBaseGeom = this.getBaseGeometry();
    if (resetBaseGeom?.userData) {
      delete resetBaseGeom.userData.__boPrecompute;
      delete resetBaseGeom.userData.__ucSurveyResult;
    }
    if (this.blockoutWorker) {
      try {
        this.blockoutWorker.postMessage({ type: "clear" });
      } catch {}
      this.workerRegisteredMeshes.clear();
    }
    this.clearContactTableDisplay("Resetting blockout...");

    const stageId = `stage-${String(this.currentStageIndex + 1).padStart(2, "0")}`;
    this.sculptor?.setStageDeltas(stageId, undefined, false, []);
    this.updateUndoRedoButtons();
    this.syncOverlayCheckboxes();
    this.syncPitchBarDOM();
    this.renderToothChart();
    this.renderHolesList();
    // Run Reset through the exact same worker compute pipeline (and skipPersist so Reset never fires duplicate POSTs)
    this.recomputeCurrentBlockoutAsync({
      schedulePrewarmOnFinish: true,
      skipPersist: true,
    });

    // Sync sliders/toggles in DOM if mounted
    if (this.panelEl) {
      const setChk = (sel: string, val: boolean) => {
        const el = this.panelEl?.querySelector<HTMLInputElement>(sel);
        if (el) el.checked = val;
      };
      setChk(".bo-chk-prox", this.protocol.interproximal.enabled);
      setChk(".bo-chk-bridge-spaces", this.protocol.interproximal.bridgeSpaces);
      setChk(".bo-chk-ging", this.protocol.gingival.enabled);
      setChk(".bo-chk-uc", this.protocol.undercut.enabled);
      setChk(".bo-chk-contrast-wax", this.protocol.colorMode === "contrast");

      const rngProx = this.panelEl.querySelector<HTMLInputElement>(".bo-range-prox");
      if (rngProx) rngProx.value = String(this.protocol.interproximal.thicknessMm);
      const valProx = this.panelEl.querySelector(".bo-val-prox");
      if (valProx) valProx.textContent = `${this.protocol.interproximal.thicknessMm.toFixed(2)} mm`;

      const rngGing = this.panelEl.querySelector<HTMLInputElement>(".bo-range-ging");
      if (rngGing) rngGing.value = String(this.protocol.gingival.reliefMm);
      const valGing = this.panelEl.querySelector(".bo-val-ging");
      if (valGing) valGing.textContent = `${this.protocol.gingival.reliefMm.toFixed(2)} mm`;

      const rngUc = this.panelEl.querySelector<HTMLInputElement>(".bo-range-uc");
      if (rngUc) rngUc.value = String(this.protocol.undercut.maxDepthMm);
      const valUc = this.panelEl.querySelector(".bo-val-uc");
      if (valUc) valUc.textContent = `${this.protocol.undercut.maxDepthMm.toFixed(2)} mm`;
      this.syncWaxModeUI();
    }

    const caseId = this.manifest.caseId;
    if (caseId && typeof window !== "undefined") {
      try {
        localStorage.removeItem(`dental_blockout_${caseId}`);
      } catch {}
    }
    if (caseId && typeof fetch === "function" && !this.cloudPersistUnauthorized) {
      try {
        const res = await fetch(`/api/cases/${encodeURIComponent(caseId)}/blockout`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ blockoutProtocol: null }),
        });
        if (res.status === 401 || res.status === 403) {
          this.cloudPersistUnauthorized = true;
        } else if (res.ok) {
          return "cloud";
        }
      } catch {}
    }
    return "local";
  }

  private async persistProtocolNow(forceCloud = false): Promise<"cloud" | "local"> {
    const caseId = this.manifest.caseId;
    if (!caseId) return "local";
    const payload = this.buildSerializableProtocol();
    this.manifest.blockoutProtocol = payload;

    if (typeof window !== "undefined") {
      try {
        localStorage.setItem(`dental_blockout_${caseId}`, JSON.stringify(payload));
      } catch {}
    }

    if (typeof fetch === "function" && (forceCloud || !this.cloudPersistUnauthorized)) {
      try {
        const res = await fetch(`/api/cases/${encodeURIComponent(caseId)}/blockout`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ blockoutProtocol: payload }),
        });
        if (res.status === 401 || res.status === 403) {
          this.cloudPersistUnauthorized = true;
        } else if (res.ok) {
          this.cloudPersistUnauthorized = false;
          return "cloud";
        }
      } catch {}
    }
    return "local";
  }

  /**
   * Synchronizes wax overlay vertex colors to match `this.protocol.colorMode`
   * ("contrast" Cyan vs "clinical" Pink) in < 0.5 ms without recomputing SDFs,
   * preserving yellow Single-Gap highlight vertices and green Gingival Relief.
   */
  private syncWaxLayerColorMode(geom: BufferGeometry | null | undefined): void {
    if (!geom) return;
    const mode = this.protocol.colorMode ?? "clinical";
    if (geom.userData?.__appliedColorMode === mode) return;
    const colAttr = geom.getAttribute("color");
    if (!colAttr || colAttr.count === 0) return;
    const arr = colAttr.array as Float32Array;
    const itemSize = colAttr.itemSize;
    // Match exact palette used by blockout-generator (0x22d3ee cyan vs 0xe58189 clinical pink)
    const targetCol = new Color(mode === "contrast" ? 0x22d3ee : 0xe58189);
    for (let i = 0; i < colAttr.count; i++) {
      const off = i * itemSize;
      const r = arr[off]!;
      const g = arr[off + 1]!;
      const b = arr[off + 2]!;
      // Preserve yellow Single-Gap highlight (r > 0.85, g > 0.70, b < 0.40) and green gingival relief (g > 0.65, r < 0.55, b < 0.65)
      if ((r > 0.82 && g > 0.68 && b < 0.42) || (g > 0.62 && r < 0.58 && b < 0.62)) {
        continue;
      }
      arr[off] = targetCol.r;
      arr[off + 1] = targetCol.g;
      arr[off + 2] = targetCol.b;
    }
    colAttr.needsUpdate = true;
    geom.userData.__appliedColorMode = mode;
  }

  private applyResultTo3D(result: StageBlockoutResult): void {
    if (this.isStageComputing) {
      this.setStageComputingIndicator(false);
    }
    this.syncWaxLayerColorMode(result.interproximalOverlayGeometry);
    this.syncWaxLayerColorMode(result.undercutGeometry);
    this.syncWaxLayerColorMode(result.waxGeometry);
    this.syncWaxLayerColorMode(result.sculptOverlayGeometry);
    const layerMesh = this.viewport.getLayerMesh
      ? this.viewport.getLayerMesh(this.getLayerId())
      : null;
    if (layerMesh) {
      layerMesh.visible = true;
    }

    // Deduplicate identical same-frame applies (e.g. loadAndDisplayStage + onStageChange.then)
    // Never skip when waxMesh or gingivalMesh holds a temporary __isSliderClone preview!
    const hasSliderPreviewClone = Boolean(
      this.waxMesh?.geometry?.userData?.__isSliderClone ||
        this.gingivalMesh?.geometry?.userData?.__isSliderClone,
    );
    if (
      !hasSliderPreviewClone &&
      this.lastAppliedResultRef === result &&
      this.isHeatmapApplied === this.showHeatmap &&
      (!layerMesh || this.waxMesh?.parent === layerMesh) &&
      !this.showEmbrasureSilhouettes &&
      !this.showContactMarkers
    ) {
      return;
    }
    this.lastAppliedResultRef = result;

    // 1. 4 Independent Digital Wax GPU Overlay Layers (attached directly to active arch layer mesh
    //    so they inherit separation lift & transforms, and toggle ON/OFF in < 0.1 ms!)
    const hasSplitLayers =
      result.interproximalOverlayGeometry !== undefined ||
      result.gingivalGeometry !== undefined ||
      result.undercutGeometry !== undefined ||
      result.sculptOverlayGeometry !== undefined;

    this.ensureMeshAttached(this.waxMesh, layerMesh);
    this.ensureMeshAttached(this.gingivalMesh, layerMesh);
    this.ensureMeshAttached(this.undercutMesh, layerMesh);
    this.ensureMeshAttached(this.sculptMesh, layerMesh);

    const idx = this.currentStageIndex;
    if (hasSplitLayers) {
      if (result.interproximalOverlayGeometry) {
        this.assignLayerGeometry(
          this.waxMesh,
          result.interproximalOverlayGeometry,
          this.showWaxOverlay && this.protocol.interproximal.enabled,
        );
        this.builtInterproxKey = this.getInterproxLayerKey(idx);
      } else if (this.waxMesh) {
        this.waxMesh.visible = false;
        if (!this.protocol.interproximal.enabled) {
          if (!this.isWaxGeomCachedElsewhere(this.waxMesh.geometry)) {
            this.waxMesh.geometry.dispose();
          }
          this.waxMesh.geometry = new BufferGeometry();
          this.builtInterproxKey = "";
        } else {
          this.builtInterproxKey = "";
        }
      }

      if (result.gingivalGeometry) {
        this.assignLayerGeometry(
          this.gingivalMesh,
          result.gingivalGeometry,
          this.showWaxOverlay && this.protocol.gingival.enabled,
        );
        this.builtGingivalKey = this.getGingivalLayerKey(idx);
        this.builtGingReliefMm = this.protocol.gingival.reliefMm;
      } else if (this.gingivalMesh) {
        this.gingivalMesh.visible = false;
        if (!this.protocol.gingival.enabled) {
          if (!this.isWaxGeomCachedElsewhere(this.gingivalMesh.geometry)) {
            this.gingivalMesh.geometry.dispose();
          }
          this.gingivalMesh.geometry = new BufferGeometry();
          this.builtGingivalKey = "";
        } else {
          this.builtGingivalKey = "";
        }
      }

      if (result.undercutGeometry) {
        this.assignLayerGeometry(
          this.undercutMesh,
          result.undercutGeometry,
          this.showWaxOverlay && this.protocol.undercut.enabled,
        );
        this.builtUndercutKey = this.getUndercutLayerKey(idx);
      } else if (this.undercutMesh) {
        this.undercutMesh.visible = false;
        if (!this.protocol.undercut.enabled) {
          if (!this.isWaxGeomCachedElsewhere(this.undercutMesh.geometry)) {
            this.undercutMesh.geometry.dispose();
          }
          this.undercutMesh.geometry = new BufferGeometry();
          this.builtUndercutKey = "";
        } else {
          this.builtUndercutKey = "";
        }
      }

      const liveActive = Boolean(this.liveSculptMesh && this.liveSculptMesh.visible);
      if (result.sculptOverlayGeometry) {
        this.assignLayerGeometry(
          this.sculptMesh,
          result.sculptOverlayGeometry,
          this.showWaxOverlay && !liveActive,
        );
      } else if (this.sculptMesh) {
        this.sculptMesh.visible = false;
      }
    } else if (this.waxMesh) {
      this.assignLayerGeometry(
        this.waxMesh,
        result.waxGeometry,
        this.showWaxOverlay && Boolean(result.waxGeometry),
      );
      if (this.gingivalMesh) this.gingivalMesh.visible = false;
      if (this.undercutMesh) this.undercutMesh.visible = false;
      if (this.sculptMesh) this.sculptMesh.visible = false;
    }

    // 2. Physical Interdental Contact Markers (Milestone 4.1 Visual Verification)
    if (!this.contactMarkersGroup) {
      this.contactMarkersGroup = new Group();
      this.contactMarkersGroup.name = "contact-markers-group";
    }

    const targetParent = layerMesh || this.threeScene;
    if (targetParent && this.contactMarkersGroup.parent !== targetParent) {
      if (this.contactMarkersGroup.parent) {
        this.contactMarkersGroup.parent.remove(this.contactMarkersGroup);
      }
      targetParent.add(this.contactMarkersGroup);
      this.contactMarkersGroup.position.set(0, 0, 0);
      this.contactMarkersGroup.rotation.set(0, 0, 0);
      this.contactMarkersGroup.scale.set(1, 1, 1);
    }

    // Dispose old markers only when marker configuration actually changed
    const activeFocus =
      this.selectedContactKey || (this.isUpper ? "11-21" : "41-31");
    const contactsList = this.filterActiveContacts(result.fittingSummary?.contacts);
    const nextMarkersKey = this.showContactMarkers && contactsList.length > 0
      ? `${this.currentStageIndex}|${activeFocus}|${contactsList.map((c) => `${c.contactKey}:${c.contactPoint[0]},${c.contactPoint[1]},${c.contactPoint[2]}:${Boolean(this.protocol.contactOverrides?.[c.contactKey])}`).join(";")}`
      : "hidden";

    if (nextMarkersKey !== this.lastMarkersKey) {
      this.lastMarkersKey = nextMarkersKey;
      while (this.contactMarkersGroup.children.length > 0) {
        const child = this.contactMarkersGroup.children[0] as Mesh;
        this.contactMarkersGroup.remove(child);
        if (child.geometry) child.geometry.dispose();
        if (child.material) {
          if (Array.isArray(child.material))
            child.material.forEach((m) => m.dispose());
          else child.material.dispose();
        }
      }

      if (
        this.showContactMarkers &&
        contactsList &&
        contactsList.length > 0
      ) {
        const markerGeom = new SphereGeometry(0.46, 16, 16);

        for (const c of contactsList) {
          const isCustom = Boolean(
            this.protocol.contactOverrides?.[c.contactKey],
          );
          const isSelected = c.contactKey === activeFocus;
          const markerMat = new MeshStandardMaterial({
            color: isSelected ? 0x38bdf8 : isCustom ? 0xfb7185 : 0xfacc15,
            emissive: isSelected ? 0x0284c7 : isCustom ? 0xe11d48 : 0xca8a04,
            emissiveIntensity: isSelected ? 1.0 : 0.9,
            roughness: 0.2,
            metalness: 0.1,
            transparent: true,
            opacity: 0.94,
            depthTest: false,
            depthWrite: false,
          });

          const marker = new Mesh(markerGeom, markerMat);
          marker.renderOrder = 1000;
          marker.position.set(
            c.contactPoint[0],
            c.contactPoint[1],
            c.contactPoint[2],
          );
          marker.name = `contact-marker-${c.contactKey}`;
          marker.userData = {
            contactKey: c.contactKey,
            contact: c,
            isCustom,
          };
          this.contactMarkersGroup.add(marker);
        }
        this.contactMarkersGroup.visible = this.showContactMarkers;
      } else {
        this.contactMarkersGroup.visible = false;
      }
    }

    // 3. Embrasure Boundary Silhouettes (Milestone 4.2 Visual Verification)
    if (!this.embrasureSilhouettesGroup) {
      this.embrasureSilhouettesGroup = new Group();
      this.embrasureSilhouettesGroup.name = "embrasure-silhouettes-group";
    }

    if (
      targetParent &&
      this.embrasureSilhouettesGroup.parent !== targetParent
    ) {
      if (this.embrasureSilhouettesGroup.parent) {
        this.embrasureSilhouettesGroup.parent.remove(
          this.embrasureSilhouettesGroup,
        );
      }
      targetParent.add(this.embrasureSilhouettesGroup);
      this.embrasureSilhouettesGroup.position.set(0, 0, 0);
      this.embrasureSilhouettesGroup.rotation.set(0, 0, 0);
      this.embrasureSilhouettesGroup.scale.set(1, 1, 1);
    }

    // Dispose old silhouettes
    while (this.embrasureSilhouettesGroup.children.length > 0) {
      const child = this.embrasureSilhouettesGroup.children[0] as Group;
      this.embrasureSilhouettesGroup.remove(child);
      child.traverse((c) => {
        if ((c as Mesh).geometry) (c as Mesh).geometry.dispose();
        if ((c as Mesh).material) {
          const mat = (c as Mesh).material;
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
          else mat.dispose();
        }
      });
    }

    const baseGeom = this.getBaseGeometry();
    if (
      this.showWaxOverlay &&
      this.showEmbrasureSilhouettes &&
      baseGeom &&
      result.fittingSummary?.contacts &&
      result.fittingSummary.contacts.length > 0
    ) {
      const detectedContacts: DetectedContact[] =
        result.fittingSummary.contacts.map((c, idx) => ({
          id: `contact-${idx + 1}`,
          index: idx,
          contactKey: c.contactKey,
          label: c.label,
          toothA: c.toothA,
          toothB: c.toothB,
          position: [c.contactPoint[0], c.contactPoint[1], c.contactPoint[2]],
          normal: [0, 0, 1],
          clearanceMm: c.clearanceMm ?? 0.35,
          spanMm: c.spanMm,
          apexY: c.apexY,
          baseY: c.baseY,
          buccalWidthMm: c.buccalWidthMm,
          lingualWidthMm: c.lingualWidthMm,
        }));

      this.silhouettes = extractEmbrasureSilhouettes(
        baseGeom,
        this.isUpper,
        detectedContacts,
      );

      for (const sil of this.silhouettes) {
        const isSelected = sil.contactKey === this.selectedContactKey;
        const silObj = createSilhouette3DObject(sil, isSelected, false);
        this.embrasureSilhouettesGroup.add(silObj);
      }
      this.embrasureSilhouettesGroup.visible = true;
    } else {
      this.embrasureSilhouettesGroup.visible = false;
    }

    // 4. Base Mesh Shading (Heatmap or Anatomical — tracks per-geometry mutation so non-active
    //    stages like Stage 15 can NEVER stay permanently baked in magenta after toggling OFF!)
    if (baseGeom) {
      const posCount = baseGeom.getAttribute("position")?.count ?? 0;
      if (this.showHeatmap && result.survey) {
        if (
          !baseGeom.userData.__heatmapApplied &&
          (!(baseGeom.userData.baseColors instanceof BufferAttribute) ||
            baseGeom.userData.baseColors.count !== posCount)
        ) {
          const existingCol = baseGeom.getAttribute("color");
          if (existingCol && existingCol.count === posCount) {
            baseGeom.userData.baseColors = existingCol.clone();
          } else {
            computeAnatomicalColors(baseGeom, this.isUpper ? "Upper Jaw" : "Lower Jaw");
            const compCol = baseGeom.getAttribute("color");
            if (compCol) baseGeom.userData.baseColors = compCol.clone();
          }
        }
        let hmColors = result.survey.heatmapColors;
        const expectedLen = posCount * 3;
        if (!hmColors || hmColors.length !== expectedLen) {
          const hmAxis = result.adaptedAxis
            ? {
                ...this.protocol.insertionAxis,
                tiltX: result.adaptedAxis.tiltXDeg,
                tiltY: result.adaptedAxis.tiltYDeg,
              }
            : this.protocol.insertionAxis;
          const freshSurvey = analyzeUndercuts(
            baseGeom,
            this.isUpper,
            hmAxis,
            this.protocol.undercut.draftAngleDeg,
            this.protocol.undercut.maxDepthMm,
          );
          hmColors = freshSurvey.heatmapColors;
          (result.survey as { heatmapColors: Float32Array }).heatmapColors = hmColors;
        }
        baseGeom.setAttribute("color", new BufferAttribute(hmColors, 3));
        if (baseGeom.attributes["color"]) {
          baseGeom.attributes["color"].needsUpdate = true;
        }
        if (layerMesh && layerMesh.material instanceof MeshStandardMaterial) {
          layerMesh.material.vertexColors = true;
          layerMesh.material.needsUpdate = true;
        }
        baseGeom.userData.__heatmapApplied = true;
        baseGeom.userData.__heatmapIsUpper = this.isUpper;
        this.heatmapMutatedGeoms.add(baseGeom);
        this.isHeatmapApplied = true;
      } else if (
        this.isHeatmapApplied ||
        baseGeom.userData.__heatmapApplied ||
        this.heatmapMutatedGeoms.size > 0
      ) {
        this.restoreBaseColors();
        this.isHeatmapApplied = false;
      }
    }

    // 3. Connect target mesh to sculptor (preserve undo/redo history on same-stage recompute)
    if (result.sculptDeltas && !this.stageSculptDeltas.has(this.currentStageIndex)) {
      this.stageSculptDeltas.set(this.currentStageIndex, new Map(result.sculptDeltas));
    }
    if (this.sculptor && layerMesh) {
      this.sculptor.setTargetMesh(layerMesh, result.stageId);
      const secondaryMeshes: Mesh[] = [];
      if (this.waxMesh) secondaryMeshes.push(this.waxMesh);
      if (this.sculptMesh) secondaryMeshes.push(this.sculptMesh);
      this.sculptor.setSecondaryMeshes(secondaryMeshes);
      if (result.survey && baseGeom) {
        const pre = baseGeom.userData.__boPrecompute as
          | {
              isGumVertex?: Uint8Array;
              midX: number;
              focalZ: number;
              maxSpanAngle: number;
              isFullArch: boolean;
              smoothPeak: Float32Array;
              minY: number;
              maxY: number;
              modelHeight: number;
            }
          | undefined;
        const wedgeKeys = new Set<string>();
        if (
          this.protocol.interproximal.enabled &&
          (result.interproximalOverlayGeometry || result.interproximalGeometry)
        ) {
          const focusKey = this.protocol.singleGapFocusKey;
          for (const c of contactsList) {
            if (!focusKey || focusKey === "all" || focusKey === c.contactKey) {
              wedgeKeys.add(c.contactKey);
            }
          }
        }
        const boundaryCtx: SculptBoundaryContext = {
          undercutDepths: result.survey.depths,
          isGumVertex: pre?.isGumVertex,
          isUpper: this.isUpper,
          contacts: contactsList,
          hasInterproximalWedgeKeys: wedgeKeys,
          archFrame: pre
            ? {
                midX: pre.midX,
                focalZ: pre.focalZ,
                maxSpanAngle: pre.maxSpanAngle,
                isFullArch: pre.isFullArch,
                smoothPeak: pre.smoothPeak,
                minY: pre.minY,
                maxY: pre.maxY,
                modelHeight: pre.modelHeight,
              }
            : undefined,
        };
        this.sculptor.setBoundaryContext(boundaryCtx);
      } else {
        this.sculptor.setBoundaryContext(null);
      }
      this.sculptor.setStageDeltas(
        result.stageId,
        this.stageSculptDeltas.get(this.currentStageIndex) ?? result.sculptDeltas,
        true,
        this.stageSculptStrokes.get(this.currentStageIndex),
      );
      this.updateUndoRedoButtons();
    }

    this.updateMetricsDisplay(result);
    this.viewport.requestRender?.();
  }

  private restoreBaseColorsForGeometry(
    geom: BufferGeometry,
    archIsUpper: boolean,
    layerMesh?: Mesh | null,
  ): void {
    const pos = geom.getAttribute("position");
    const posCount = pos ? pos.count : 0;
    if (posCount === 0) return;

    if (
      geom.userData.baseColors instanceof BufferAttribute &&
      geom.userData.baseColors.count === posCount
    ) {
      geom.setAttribute("color", geom.userData.baseColors.clone());
    } else {
      const currentColor = geom.getAttribute("color");
      if (
        currentColor &&
        currentColor.count === posCount &&
        !this.showHeatmap &&
        !geom.userData.__heatmapApplied
      ) {
        geom.userData.baseColors = currentColor.clone();
      } else {
        computeAnatomicalColors(
          geom,
          archIsUpper ? "Upper Jaw" : "Lower Jaw",
        );
        if (geom.getAttribute("color")) {
          geom.userData.baseColors = geom
            .getAttribute("color")!
            .clone();
        }
      }
    }
    geom.userData.__heatmapApplied = false;
    if (geom.attributes["color"]) {
      geom.attributes["color"].needsUpdate = true;
    }
    if (layerMesh) {
      layerMesh.visible = true;
      if (layerMesh.material instanceof MeshStandardMaterial) {
        const nextVertexColors = Boolean(geom.getAttribute("color"));
        if (layerMesh.material.vertexColors !== nextVertexColors) {
          layerMesh.material.vertexColors = nextVertexColors;
          layerMesh.material.needsUpdate = true;
        }
      }
    }
  }

  private restoreBaseColors(): void {
    const activeGeom = this.getBaseGeometry();
    const layerMesh = this.viewport.getLayerMesh
      ? this.viewport.getLayerMesh(this.getLayerId())
      : null;
    for (const mutated of this.heatmapMutatedGeoms) {
      const mutatedUpper =
        typeof mutated.userData.__heatmapIsUpper === "boolean"
          ? mutated.userData.__heatmapIsUpper
          : this.isUpper;
      this.restoreBaseColorsForGeometry(
        mutated,
        mutatedUpper,
        mutated === activeGeom ? layerMesh : null,
      );
    }
    this.heatmapMutatedGeoms.clear();
    if (activeGeom) {
      this.restoreBaseColorsForGeometry(activeGeom, this.isUpper, layerMesh);
    }
  }

  // ─── Draggable Contact Marker Interactivity ─────────────────────────────────

  private getCanvasDomElement(): HTMLElement | null {
    if (this.viewport.getThreeRenderer) {
      return this.viewport.getThreeRenderer().domElement;
    }
    return (
      (this.container?.querySelector("canvas") as HTMLElement) || this.container
    );
  }

  private initMarkerInteraction(): void {
    const domEl = this.getCanvasDomElement();
    if (!domEl || typeof domEl.addEventListener !== "function") return;

    if (this.markerBoundTarget && this.onPointerMoveBound && this.onPointerDownBound) {
      this.markerBoundTarget.removeEventListener("pointermove", this.onPointerMoveBound, { capture: true });
      this.markerBoundTarget.removeEventListener("pointerdown", this.onPointerDownBound, { capture: true });
      if (this.onDblClickBound) {
        this.markerBoundTarget.removeEventListener("dblclick", this.onDblClickBound);
      }
    }
    if (this.onPointerUpBound && typeof window !== "undefined") {
      window.removeEventListener("pointerup", this.onPointerUpBound, { capture: true });
      window.removeEventListener("pointercancel", this.onPointerUpBound, { capture: true });
    }
    if (this.onBlockoutKeyDownBound && typeof window !== "undefined") {
      window.removeEventListener("keydown", this.onBlockoutKeyDownBound);
      this.onBlockoutKeyDownBound = null;
    }

    this.onPointerMoveBound = (e: PointerEvent) =>
      this.handleMarkerPointerMove(e);
    this.onPointerDownBound = (e: PointerEvent) =>
      this.handleMarkerPointerDown(e);
    this.onPointerUpBound = (e: PointerEvent) => this.handleMarkerPointerUp(e);
    this.onDblClickBound = (e: MouseEvent) => this.handleMarkerDblClick(e);

    // Capture phase runs before `installOrbitDrag` and `installLongPress` so dragging a marker
    // freezes camera rotation & holds immediately instead of tumbling the model.
    domEl.addEventListener("pointermove", this.onPointerMoveBound, { capture: true, passive: false });
    domEl.addEventListener("pointerdown", this.onPointerDownBound, { capture: true, passive: false });
    if (typeof window !== "undefined") {
      window.addEventListener("pointerup", this.onPointerUpBound, { capture: true });
      window.addEventListener("pointercancel", this.onPointerUpBound, { capture: true });
    }
    domEl.addEventListener("dblclick", this.onDblClickBound);
    this.markerBoundTarget = domEl;
  }

  private updatePointerPos(
    e: MouseEvent | PointerEvent,
    domEl: HTMLElement,
  ): void {
    const rect = domEl.getBoundingClientRect();
    this.markerPointerPos.x =
      ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    this.markerPointerPos.y = -(
      ((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 -
      1
    );
  }

  private handleMarkerPointerMove(e: PointerEvent): void {
    if (e.pointerType === "touch" && (this.markerActiveTouchPointers.size >= 2 || this.markerSuppressTouchUntilAllUp)) {
      return;
    }
    if (this.activeTab !== "blockout" || !this.showWaxOverlay) return;
    const domEl = this.markerBoundTarget ?? this.getCanvasDomElement();
    if (!domEl) return;

    this.updatePointerPos(e, domEl);
    const camera = this.viewport.getThreeCamera
      ? this.viewport.getThreeCamera()
      : this.threeCamera;
    if (!camera) return;

    this.markerRaycaster.setFromCamera(this.markerPointerPos, camera);

    if (this.activeDraggedMarker) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      // Require >= 5px pointer movement before starting a real drag so normal clicks/taps
      // (with tiny 1-2px hand jitter) NEVER snap a buried contact marker out onto the tooth face.
      if (!this.markerHasDragged) {
        const movePx = Math.hypot(
          e.clientX - this.markerDownClientX,
          e.clientY - this.markerDownClientY,
        );
        if (movePx < 5) return;
        this.markerHasDragged = true;
        (this.activeDraggedMarker.material as MeshStandardMaterial).color.set(0xff9900);
        (this.activeDraggedMarker.material as MeshStandardMaterial).emissive.set(0xff5500);
      }

      // Glide smoothly along the drag plane anchored at drag start; only snap onto enamel
      // when the mesh hit sits right next to the drag plane (<= 1.5 mm) so the marker never jumps in depth.
      const layerMesh = this.viewport.getLayerMesh
        ? this.viewport.getLayerMesh(this.getLayerId())
        : null;
      const hasPlaneHit = this.markerRaycaster.ray.intersectPlane(
        this.dragFallbackPlane,
        this.dragPlaneHit,
      );

      let worldPoint: Vector3 | null = null;
      if (layerMesh) {
        const hits = this.markerRaycaster.intersectObject(layerMesh, false);
        if (hits.length > 0 && hits[0]) {
          const hitPt = hits[0].point;
          const nearPlane = !hasPlaneHit || hitPt.distanceTo(this.dragPlaneHit) <= 1.5;
          if (nearPlane) {
            worldPoint = hitPt.clone();
          }
        }
      }
      if (!worldPoint && hasPlaneHit) {
        worldPoint = this.dragPlaneHit.clone();
      }
        if (worldPoint) {
          if (this.activeDraggedMarker.parent) {
            this.activeDraggedMarker.parent.worldToLocal(worldPoint);
          }
          this.activeDraggedMarker.position.copy(worldPoint);
          domEl.style.cursor = "grabbing";
          this.viewport.requestRender?.();

          const key = this.activeDraggedMarker.userData?.contactKey;
          if (key) {
            this.previewMarkerDragInTable(key, worldPoint.y);
          }
        }
    } else {
      // Hovering over markers
      if (!this.contactMarkersGroup || !this.contactMarkersGroup.visible)
        return;

      const hits = this.markerRaycaster.intersectObjects(
        this.contactMarkersGroup.children,
        false,
      );
      if (hits.length > 0 && hits[0]) {
        const marker = hits[0].object as Mesh;
        if (this.hoveredMarker !== marker) {
          if (
            this.hoveredMarker &&
            this.hoveredMarker !== this.activeDraggedMarker
          ) {
            (this.hoveredMarker.material as MeshStandardMaterial).color.set(
              0xe58189,
            );
            (this.hoveredMarker.material as MeshStandardMaterial).emissive.set(
              0x9d414a,
            );
          }
          this.hoveredMarker = marker;
          (marker.material as MeshStandardMaterial).color.set(0xfacc15);
          (marker.material as MeshStandardMaterial).emissive.set(0xd97706);
          this.viewport.requestRender?.();
        }
        domEl.style.cursor = "grab";
      } else {
        if (
          this.hoveredMarker &&
          this.hoveredMarker !== this.activeDraggedMarker
        ) {
          (this.hoveredMarker.material as MeshStandardMaterial).color.set(
            0xe58189,
          );
          (this.hoveredMarker.material as MeshStandardMaterial).emissive.set(
            0x9d414a,
          );
          this.hoveredMarker = null;
          this.viewport.requestRender?.();
        }
        if (domEl.style.cursor === "grab") {
          domEl.style.cursor = "default";
        }
      }
    }
  }

  private handleMarkerPointerDown(e: PointerEvent): void {
    if (e.pointerType === "touch") {
      this.markerActiveTouchPointers.add(e.pointerId);
      if (this.markerActiveTouchPointers.size >= 2 || !e.isPrimary || this.markerSuppressTouchUntilAllUp) {
        this.markerSuppressTouchUntilAllUp = true;
        if (this.activeDraggedMarker) {
          this.activeDraggedMarker = null;
          this.viewport.setCameraLocked?.(false);
          const controls = this.viewport.getControls ? this.viewport.getControls() : null;
          if (controls) controls.enabled = true;
        }
        return;
      }
    }
    if (this.activeTab !== "blockout" || !this.showWaxOverlay) return;
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const domEl = this.markerBoundTarget ?? this.getCanvasDomElement();
    if (!domEl) return;

    this.updatePointerPos(e, domEl);
    const camera = this.viewport.getThreeCamera
      ? this.viewport.getThreeCamera()
      : this.threeCamera;
    if (!camera) return;

    // Click-to-place new custom contact marker on the 3D jaw mesh
    if (this.isAddingContactMode) {
      this.markerRaycaster.setFromCamera(this.markerPointerPos, camera);
      const layerMesh = this.viewport.getLayerMesh
        ? this.viewport.getLayerMesh(this.getLayerId())
        : null;
      if (layerMesh) {
        const meshHits = this.markerRaycaster.intersectObject(layerMesh, false);
        if (meshHits.length > 0 && meshHits[0]) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();

          const pt = meshHits[0].point.clone();
          layerMesh.worldToLocal(pt);

          this.pushProtocolUndoSnapshot();
          const existing = this.protocol.customContacts ?? [];
          const archTag: "upper" | "lower" = this.isUpper ? "upper" : "lower";
          const prefix = this.isUpper ? "UC" : "LC";
          let nextIdx = existing.filter((c) => c.arch === archTag).length + 1;
          while (existing.some((c) => c.key === `${prefix}${nextIdx}`)) nextIdx++;
          const key = `${prefix}${nextIdx}`;
          const rawPos: [number, number, number] = [
            parseFloat(pt.x.toFixed(2)),
            parseFloat(pt.y.toFixed(2)),
            parseFloat(pt.z.toFixed(2)),
          ];
          // Auto-snap newly placed marker cleanly into the local interdental gap corridor
          const pos = this.snapPointToGap(rawPos);

          this.protocol.customContacts = [
            ...existing,
            { key, position: pos, label: `Custom ${this.isUpper ? "Upper" : "Lower"} ${nextIdx}`, arch: archTag },
          ];
          this.setAddingContactMode(false);
          this.selectedContactKey = key;
          if (this.protocol.singleGapFocusKey && this.protocol.singleGapFocusKey !== "all") {
            this.protocol.singleGapFocusKey = key;
            this.syncWaxModeUI();
          }
          this.clearStageResultsSafely();
          this.recomputeCurrentBlockout();
          return;
        }
      }
      return;
    }

    if (!this.contactMarkersGroup || !this.contactMarkersGroup.visible)
      return;

    this.markerRaycaster.setFromCamera(this.markerPointerPos, camera);
    const hits = this.markerRaycaster.intersectObjects(
      this.contactMarkersGroup.children,
      false,
    );

    let hitMarker: Mesh | null = hits.length > 0 && hits[0] ? (hits[0].object as Mesh) : null;

    if (hitMarker && this.isRemovingContactMode) {
      const key = hitMarker.userData?.contactKey as string | undefined;
      if (key) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.pushProtocolUndoSnapshot();
        const isCustom = Boolean(
          this.protocol.customContacts?.some((c) => c.key === key),
        );
        if (isCustom) {
          this.protocol.customContacts = (
            this.protocol.customContacts ?? []
          ).filter((c) => c.key !== key);
        } else {
          if (!this.protocol.disabledContacts) {
            this.protocol.disabledContacts = {};
          }
          this.protocol.disabledContacts[key] = true;
        }
        if (this.protocol.contactOverrides?.[key]) {
          delete this.protocol.contactOverrides[key];
        }
        if (this.protocol.contactRotations?.[key] !== undefined) {
          delete this.protocol.contactRotations[key];
        }
        if (this.selectedContactKey === key) {
          this.selectedContactKey = null;
        }
        if (this.protocol.singleGapFocusKey === key) {
          this.protocol.singleGapFocusKey = "all";
          this.syncWaxModeUI();
        }
        // Immediately hide & remove the clicked marker sphere on the click frame so
        // deletion feels instant and never flickers before the async worker finishes.
        if (this.contactMarkersGroup && hitMarker.parent === this.contactMarkersGroup) {
          this.contactMarkersGroup.remove(hitMarker);
        }
        this.lastMarkersKey = "";
        this.setRemovingContactMode(false);
        this.clearStageResultsSafely();
        this.recomputeCurrentBlockout();
        return;
      }
    }

    // On touchscreens/iPads, forgive slightly offset fingertip taps within 28px of a marker sphere
    if (!hitMarker && e.pointerType === "touch") {
      const rect = domEl.getBoundingClientRect();
      let bestDistSq = 28 * 28;
      const worldV = new Vector3();
      for (const child of this.contactMarkersGroup.children) {
        if (!child.visible) continue;
        child.getWorldPosition(worldV);
        worldV.project(camera);
        if (worldV.z >= 1 || worldV.z <= -1) continue;
        const sx = rect.left + (worldV.x * 0.5 + 0.5) * rect.width;
        const sy = rect.top + (-worldV.y * 0.5 + 0.5) * rect.height;
        const dSq = (sx - e.clientX) * (sx - e.clientX) + (sy - e.clientY) * (sy - e.clientY);
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          hitMarker = child as Mesh;
        }
      }
    }

    if (hitMarker) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      this.viewport.setCameraLocked?.(true);
      const controls = this.viewport.getControls
        ? this.viewport.getControls()
        : null;
      if (controls) {
        controls.enabled = false;
      }

      const key = hitMarker.userData?.contactKey as string | undefined;
      if (key) {
        this.selectContact(key);
      }
      // `selectContact` rebuilds `contactMarkersGroup`, so re-bind to the live marker mesh
      const liveMarker = key
        ? ((this.contactMarkersGroup?.children.find(
            (c) => c.userData?.contactKey === key,
          ) as Mesh | undefined) ?? hitMarker)
        : hitMarker;
      this.activeDraggedMarker = liveMarker;
      this.dragStartPos.copy(liveMarker.position);
      this.markerDownClientX = e.clientX;
      this.markerDownClientY = e.clientY;
      this.markerHasDragged = false;
      const worldMarkerPos = liveMarker.getWorldPosition(new Vector3());
      camera.getWorldDirection(this.dragPlaneNormal).negate();
      this.dragFallbackPlane.setFromNormalAndCoplanarPoint(
        this.dragPlaneNormal,
        worldMarkerPos,
      );
      domEl.style.cursor = "grabbing";

      try {
        domEl.setPointerCapture(e.pointerId);
      } catch {}
    }
  }

  private handleMarkerPointerUp(e: PointerEvent): void {
    if (e.pointerType === "touch") {
      this.markerActiveTouchPointers.delete(e.pointerId);
      if (this.markerActiveTouchPointers.size === 0) {
        this.markerSuppressTouchUntilAllUp = false;
      }
    }
    if (!this.activeDraggedMarker) return;
    const domEl = this.markerBoundTarget ?? this.getCanvasDomElement();

    try {
      if (domEl) {
        domEl.releasePointerCapture(e.pointerId);
      }
    } catch {}

    this.viewport.setCameraLocked?.(false);
    const controls = this.viewport.getControls
      ? this.viewport.getControls()
      : null;
    if (controls) {
      controls.enabled = true;
    }

    const key = this.activeDraggedMarker.userData?.contactKey;
    const movedDist = this.activeDraggedMarker.position.distanceTo(this.dragStartPos);
    if (key && this.markerHasDragged && movedDist >= 0.15) {
      this.pushProtocolUndoSnapshot();
      const pos = this.activeDraggedMarker.position;
      const rawPos: [number, number, number] = [
        parseFloat(pos.x.toFixed(2)),
        parseFloat(pos.y.toFixed(2)),
        parseFloat(pos.z.toFixed(2)),
      ];
      const contactMeta = this.activeDraggedMarker.userData?.contact as
        | { normal?: [number, number, number]; toothA?: number; toothB?: number }
        | undefined;
      const isAnt =
        contactMeta?.toothA && contactMeta?.toothB
          ? Math.abs(contactMeta.toothA % 10) <= 3 && Math.abs(contactMeta.toothB % 10) <= 3
          : undefined;
      // Smart Hybrid manual drag: preserve clinician's exact Y & tight-contact position (micro-nudge <= 0.40mm only in open gaps)
      const newPos = this.snapPointToGap(rawPos, contactMeta?.normal, isAnt, true);

      if (!this.protocol.contactOverrides) {
        this.protocol.contactOverrides = {};
      }
      this.protocol.contactOverrides[key] = newPos;

      // Immediately settle the marker visually and release cursor before deferring the single-wedge rebuild
      this.activeDraggedMarker.position.set(newPos[0], newPos[1], newPos[2]);
      (this.activeDraggedMarker.material as MeshStandardMaterial).color.set(0x38bdf8);
      (this.activeDraggedMarker.material as MeshStandardMaterial).emissive.set(0x0284c7);
      this.viewport.requestRender?.();

      console.log(
        `%c[Clinical Blockout] Contact override saved: %c${key} %c-> [${newPos.join(", ")}]`,
        "color: #e58189; font-weight: bold;",
        "color: #facc15; font-weight: bold;",
        "color: #fda4af;",
      );

      // Invalidate cached results and compute off-main-thread (or yield 1 frame fallback) so pointerup never freezes
      this.clearStageResultsSafely();
      this.clearBuiltLayerKeys();
      if (this.blockoutWorker) {
        this.recomputeCurrentBlockoutAsync();
        this.scheduleBackgroundPrewarm();
      } else {
        if (this.markerRecomputeRafId !== null) {
          if (typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(this.markerRecomputeRafId);
          } else {
            clearTimeout(this.markerRecomputeRafId);
          }
        }
        const scheduleNextFrame =
          typeof requestAnimationFrame === "function"
            ? requestAnimationFrame
            : (cb: FrameRequestCallback) => setTimeout(cb, 0) as unknown as number;
        this.markerRecomputeRafId = scheduleNextFrame(() => {
          this.markerRecomputeRafId = null;
          if (!this.panelEl) return;
          this.recomputeCurrentBlockout();
        });
      }
    } else if (key) {
      // Restore selected marker color after a stationary tap (avoid turning accidental taps into overrides)
      (this.activeDraggedMarker.material as MeshStandardMaterial).color.set(0x38bdf8);
      (this.activeDraggedMarker.material as MeshStandardMaterial).emissive.set(0x0284c7);
      this.viewport.requestRender?.();
    }

    if (domEl) {
      domEl.style.cursor = "default";
    }
    this.markerHasDragged = false;
    this.activeDraggedMarker = null;
    this.hoveredMarker = null;
  }

  private handleMarkerDblClick(e: MouseEvent): void {
    if (this.activeTab !== "blockout" || !this.showWaxOverlay) return;
    const domEl = this.getCanvasDomElement();
    if (!domEl) return;

    this.updatePointerPos(e, domEl);
    const camera = this.viewport.getThreeCamera
      ? this.viewport.getThreeCamera()
      : this.threeCamera;
    if (
      !camera ||
      !this.contactMarkersGroup ||
      !this.contactMarkersGroup.visible
    )
      return;

    this.markerRaycaster.setFromCamera(this.markerPointerPos, camera);
    const hits = this.markerRaycaster.intersectObjects(
      this.contactMarkersGroup.children,
      false,
    );

    if (hits.length > 0 && hits[0]) {
      const marker = hits[0].object as Mesh;
      const key = marker.userData?.contactKey as string | undefined;
      if (!key) return;

      const isCustom = Boolean(
        this.protocol.customContacts?.some((c) => c.key === key),
      );
      if (isCustom) {
        this.pushProtocolUndoSnapshot();
        this.protocol.customContacts = (
          this.protocol.customContacts ?? []
        ).filter((c) => c.key !== key);
        if (this.protocol.contactOverrides?.[key]) {
          delete this.protocol.contactOverrides[key];
        }
        if (this.protocol.contactRotations?.[key] !== undefined) {
          delete this.protocol.contactRotations[key];
        }
        this.clearStageResultsSafely();
        this.recomputeCurrentBlockout();
      } else if (
        this.protocol.contactOverrides &&
        this.protocol.contactOverrides[key]
      ) {
        this.pushProtocolUndoSnapshot();
        delete this.protocol.contactOverrides[key];
        console.log(
          `[Clinical Blockout] Reset contact override for ${key} to auto-detected position`,
        );
        this.clearStageResultsSafely();
        this.recomputeCurrentBlockout();
      }
    }
  }

  private setAddingContactMode(enabled: boolean): void {
    if (enabled && this.isRemovingContactMode) {
      this.setRemovingContactMode(false);
    }
    this.isAddingContactMode = enabled;
    if (enabled && !this.showContactMarkers) {
      this.toggleContactMarkers(true);
    }
    this.container
      ?.querySelectorAll<HTMLButtonElement>(".bo-btn-add-contact")
      .forEach((btn) => {
        btn.textContent = enabled ? "Click Gap on 3D... (Cancel)" : "+ Add Marker";
        btn.style.background = enabled
          ? "rgba(250,204,21,0.22)"
          : "rgba(14,165,233,0.18)";
        btn.style.borderColor = enabled
          ? "rgba(250,204,21,0.6)"
          : "rgba(56,189,248,0.45)";
        btn.style.color = enabled ? "#fde047" : "#38bdf8";
      });
    const domEl = this.markerBoundTarget ?? this.getCanvasDomElement();
    if (domEl) {
      domEl.style.cursor = enabled ? "crosshair" : "default";
    }
  }

  private setRemovingContactMode(enabled: boolean): void {
    if (enabled && this.isAddingContactMode) {
      this.setAddingContactMode(false);
    }
    this.isRemovingContactMode = enabled;
    if (enabled && !this.showContactMarkers) {
      this.toggleContactMarkers(true);
    }
    this.container
      ?.querySelectorAll<HTMLButtonElement>(".bo-btn-remove-contact")
      .forEach((btn) => {
        btn.textContent = enabled
          ? "Click Marker to Remove (Cancel)"
          : "- Remove Marker";
        btn.style.background = enabled
          ? "rgba(239,68,68,0.28)"
          : "rgba(239,68,68,0.14)";
        btn.style.borderColor = enabled
          ? "rgba(248,113,113,0.75)"
          : "rgba(248,113,113,0.4)";
        btn.style.color = enabled ? "#fecaca" : "#f87171";
      });
    const domEl = this.markerBoundTarget ?? this.getCanvasDomElement();
    if (domEl) {
      domEl.style.cursor = enabled ? "pointer" : "default";
    }
  }

  private previewMarkerDragInTable(contactKey: string, y: number): void {
    const row = this.container?.querySelector(`.bo-contact-row-${contactKey}`);
    if (row) {
      const apexCell = row.querySelector(".bo-contact-apex");
      if (apexCell) {
        apexCell.textContent = `${y.toFixed(1)}*`;
        (apexCell as HTMLElement).style.color = "#facc15";
      }
      const fitCell = row.querySelector(".bo-contact-fit");
      if (fitCell) {
        fitCell.innerHTML = `<span style="color:#facc15;font-weight:600;">Moving...</span>`;
      }
    }
  }

  // ─── Batch Propagation to All Transitional Models ─────────────────────────

  private async propagateToAllStages(): Promise<void> {
    if (this.isBatchProcessing) return;
    this.isBatchProcessing = true;

    const totalStages = this.getActiveArchStageCount();
    const progressEls = this.container?.querySelectorAll<HTMLElement>(
      ".bo-propagate-progress",
    );
    const progressBars = this.container?.querySelectorAll<HTMLElement>(
      ".bo-progress-bar-fill",
    );
    const progressLabels =
      this.container?.querySelectorAll<HTMLElement>(".bo-progress-label");

    progressEls?.forEach((el) => {
      el.hidden = false;
    });

    try {
      const srcIdx = this.currentStageIndex;
      const archIsUpper = this.isUpper;
      const refStrokes = this.stageSculptStrokes.get(srcIdx);

      // Copy current stage's spatial sculpt edits and clear downstream cached results before batch computation
      for (let i = 0; i < totalStages; i++) {
        if (i === srcIdx) continue;
        if (refStrokes && refStrokes.length > 0) {
          this.stageSculptStrokes.set(i, refStrokes.map((s) => ({ ...s })));
        } else {
          this.stageSculptStrokes.delete(i);
        }
        this.stageSculptDeltas.delete(i);
      }
      this.clearStageResultsSafely(srcIdx);

      const priority = [
        0,
        Math.max(0, totalStages - 1),
        Math.floor(Math.max(0, totalStages - 1) * 0.5),
      ];
      const stageOrder: number[] = [];
      const seen = new Set<number>();
      for (const idx of priority) {
        if (idx >= 0 && idx < totalStages && !seen.has(idx)) {
          seen.add(idx);
          stageOrder.push(idx);
        }
      }
      for (let i = 0; i < totalStages; i++) {
        if (!seen.has(i)) {
          seen.add(i);
          stageOrder.push(i);
        }
      }

      let completed = 0;
      const updateProgress = (stageIndex: number) => {
        completed++;
        const pct = `${(completed / Math.max(1, totalStages)) * 100}%`;
        const text = `Processing Stage ${stageIndex + 1} of ${totalStages} (${completed}/${totalStages})...`;
        progressBars?.forEach((b) => (b.style.width = pct));
        progressLabels?.forEach((l) => (l.textContent = text));
      };

      const protoSnap = this.cloneProtocolSnapshot();
      const canUseWorkerPool =
        typeof Worker !== "undefined" && stageOrder.length > 0;
      let cursor = 0;

      if (canUseWorkerPool) {
        const poolSize = Math.min(2, stageOrder.length);
        const workers: Worker[] = [];
        for (let w = 0; w < poolSize; w++) {
          try {
            workers.push(
              new Worker(new URL("./blockout-worker.ts", import.meta.url), {
                type: "module",
              }),
            );
          } catch {
            break;
          }
        }

        if (workers.length > 0) {
          try {
            await Promise.all(
              workers.map(async (worker) => {
                while (this.isMounted && this.isUpper === archIsUpper) {
                  const slot = cursor++;
                  if (slot >= stageOrder.length) break;
                  const stageIdx = stageOrder[slot]!;
                  const stageDef = this.manifest.treatmentStages[stageIdx];
                  if (!stageDef) {
                    updateProgress(stageIdx);
                    continue;
                  }
                  try {
                    const loaded = await loadStageGeometries(stageDef);
                    if (
                      loaded.ok &&
                      this.isMounted &&
                      this.isUpper === archIsUpper
                    ) {
                      const archGeom = this.pickArchGeometry(
                        loaded.geometries,
                        archIsUpper,
                      );
                      if (archGeom) {
                        const res = await this.computeStageOnStandaloneWorker(
                          worker,
                          stageIdx,
                          archGeom,
                          protoSnap,
                          this.stageSculptStrokes.get(stageIdx),
                          true,
                          archIsUpper,
                        );
                        if (
                          res &&
                          this.isMounted &&
                          this.isUpper === archIsUpper
                        ) {
                          this.storeProtocolCache(
                            this.buildProtocolCacheKey(stageIdx),
                            res,
                          );
                          this.setStageResultCached(stageIdx, res);
                        }
                      }
                    }
                  } catch {
                    // Individual stage fallback computes on demand
                  }
                  updateProgress(stageIdx);
                }
              }),
            );
          } finally {
            for (const w of workers) {
              try {
                w.terminate();
              } catch {}
            }
          }
        }
      }

      if (completed === 0) {
        const fallbackGeom = this.getBaseGeometry();
        for (const stageIdx of stageOrder) {
          if (!this.isMounted || this.isUpper !== archIsUpper) break;
          const stageDef = this.manifest.treatmentStages[stageIdx];
          let stageGeom = stageIdx === this.currentStageIndex ? fallbackGeom : null;
          if (!stageGeom && stageDef) {
            const loaded = await loadStageGeometries(stageDef);
            if (loaded.ok) {
              stageGeom = this.pickArchGeometry(loaded.geometries, archIsUpper) ?? fallbackGeom;
            }
          }
          if (stageGeom) {
            const stageNum = stageIdx + 1;
            const res = generateBlockout(
              stageGeom,
              archIsUpper,
              this.protocol,
              stageNum,
              `stage-${String(stageNum).padStart(2, "0")}`,
              this.stageSculptDeltas.get(stageIdx),
              {
                skipMergedGeometry: true,
                sculptStrokes: this.stageSculptStrokes.get(stageIdx),
              },
            );
            this.setStageResultCached(stageIdx, res);
          }
          updateProgress(stageIdx);
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      await this.persistProtocolNow();

      const curRes = this.stageResults.get(this.currentStageIndex);
      if (curRes && this.isMounted && this.isUpper === archIsUpper) {
        this.applyResultTo3D(curRes);
        this.updateMetricsDisplay(curRes);
      }

      progressLabels?.forEach((l) => {
        l.textContent = `✓ Protocol adapted & applied across all ${totalStages} stages!`;
      });
      setTimeout(() => {
        progressEls?.forEach((el) => {
          el.hidden = true;
        });
      }, 2500);
    } finally {
      this.isBatchProcessing = false;
    }
  }

  // ─── Export Dialogs ─────────────────────────────────────────────────────────

  private ensureMergedGeometry(
    stageIdx: number,
    res?: StageBlockoutResult,
  ): StageBlockoutResult | undefined {
    const baseGeom = this.getBaseGeometry();
    if (!baseGeom) return res;
    if (res && res.mergedGeometry) return res;
    const full = generateBlockout(
      baseGeom,
      this.isUpper,
      this.protocol,
      stageIdx + 1,
      `stage-${String(stageIdx + 1).padStart(2, "0")}`,
      this.stageSculptDeltas.get(stageIdx),
      { skipMergedGeometry: false, sculptStrokes: this.stageSculptStrokes.get(stageIdx) },
    );
    this.setStageResultCached(stageIdx, full);
    return full;
  }

  private async collectAllStageBlockoutsForExport(
    labelPrefix: string,
  ): Promise<StageBlockoutResult[]> {
    const list: StageBlockoutResult[] = [];
    const total = this.getActiveArchStageCount();
    const fallbackBaseGeom = this.getBaseGeometry();
    if (!fallbackBaseGeom) return list;

    const progressEls = this.container?.querySelectorAll<HTMLElement>(
      ".bo-propagate-progress",
    );
    const progressBars = this.container?.querySelectorAll<HTMLElement>(
      ".bo-progress-bar-fill",
    );
    const progressLabels =
      this.container?.querySelectorAll<HTMLElement>(".bo-progress-label");
    progressEls?.forEach((el) => {
      el.hidden = false;
    });

    try {
      for (let i = 0; i < total; i++) {
        const pct = `${((i + 1) / total) * 100}%`;
        progressBars?.forEach((b) => (b.style.width = pct));
        progressLabels?.forEach((l) => {
          l.textContent = `${labelPrefix} Stage ${i + 1} of ${total}...`;
        });
        await new Promise((r) => setTimeout(r, 0));

        const cached = this.stageResults.get(i);
        if (cached && cached.mergedGeometry) {
          list.push(cached);
          continue;
        }

        const stageNum = i + 1;
        const stageId = `stage-${String(stageNum).padStart(2, "0")}`;
        const deltas = this.stageSculptDeltas.get(i);
        const strokes = this.stageSculptStrokes.get(i);
        let stageGeom: BufferGeometry | null = null;

        if (i === this.currentStageIndex) {
          stageGeom = fallbackBaseGeom;
        } else {
          const stageDef = this.manifest.treatmentStages[i];
          if (stageDef) {
            const loaded = await loadStageGeometries(stageDef);
            if (loaded.ok) {
              const rawArch = this.pickArchGeometry(loaded.geometries, this.isUpper);
              if (rawArch) {
                stageGeom = rawArch.clone();
              }
            }
          }
        }

        const resolvedGeom = stageGeom || fallbackBaseGeom;
        const res = generateBlockout(
          resolvedGeom,
          this.isUpper,
          this.protocol,
          stageNum,
          stageId,
          deltas,
          { skipMergedGeometry: false, sculptStrokes: strokes },
        );
        if (i === this.currentStageIndex) {
          this.setStageResultCached(i, res);
        }
        list.push(res);
      }

      progressLabels?.forEach((l) => {
        l.textContent = `✓ Ready: ${total} stages packaged cleanly!`;
      });
      setTimeout(() => {
        progressEls?.forEach((el) => {
          el.hidden = true;
        });
      }, 2200);
    } finally {
      // Progress hide handled on success timer or next export
    }
    return list;
  }

  private clearLockTrapPins3D(): void {
    if (!this.lockTrapPinsGroup) return;
    if (this.lockTrapPinsGroup.parent) {
      this.lockTrapPinsGroup.parent.remove(this.lockTrapPinsGroup);
    } else if (this.threeScene) {
      this.threeScene.remove(this.lockTrapPinsGroup);
    }
    while (this.lockTrapPinsGroup.children.length > 0) {
      const ch = this.lockTrapPinsGroup.children[0] as Mesh;
      this.lockTrapPinsGroup.remove(ch);
      ch.geometry?.dispose?.();
      if (Array.isArray(ch.material)) {
        ch.material.forEach((m) => m.dispose());
      } else {
        ch.material?.dispose?.();
      }
    }
    this.lockTrapPinsGroup = null;
  }

  private renderLockTrapPins3D(report: ThermoformingPullOffReport): void {
    this.clearLockTrapPins3D();
    if (
      !this.showLockTrapPins ||
      this.activeTab !== "prep" ||
      report.traps.length === 0
    ) {
      this.viewport.requestRender?.();
      return;
    }
    const parent = this.viewport.getLayerMesh?.(this.getLayerId()) ?? this.threeScene;
    if (!parent) return;

    const grp = new Group();
    grp.name = "thermoforming-lock-traps-group";
    for (let i = 0; i < report.traps.length; i++) {
      const trap = report.traps[i]!;
      const isHigh = trap.severity === "high";
      const color = isHigh ? 0xef4444 : 0xf59e0b;
      const coreGeo = new SphereGeometry(isHigh ? 0.85 : 0.70, 14, 14);
      const coreMat = new MeshBasicMaterial({
        color,
        depthTest: false,
        transparent: true,
        opacity: 0.92,
      });
      const pin = new Mesh(coreGeo, coreMat);
      pin.position.set(trap.position[0], trap.position[1], trap.position[2]);
      pin.renderOrder = 999;
      pin.userData = { trapId: trap.id, fdi: trap.fdi };
      grp.add(pin);

      const haloGeo = new SphereGeometry(isHigh ? 1.35 : 1.12, 14, 14);
      const haloMat = new MeshBasicMaterial({
        color,
        depthTest: false,
        transparent: true,
        opacity: 0.28,
      });
      const halo = new Mesh(haloGeo, haloMat);
      halo.position.copy(pin.position);
      halo.renderOrder = 998;
      grp.add(halo);
    }
    parent.add(grp);
    this.lockTrapPinsGroup = grp;
    this.viewport.requestRender?.();
  }

  private getActiveWaxGeometriesForCheck(
    result: StageBlockoutResult | undefined,
  ): BufferGeometry[] {
    const layers: BufferGeometry[] = [];
    if (!result) return layers;
    if (this.protocol.interproximal.enabled) {
      const ip = result.interproximalGeometry ?? result.interproximalOverlayGeometry;
      if (ip) layers.push(ip);
    }
    if (this.protocol.undercut.enabled && result.undercutGeometry) {
      layers.push(result.undercutGeometry);
    }
    if (this.protocol.gingival.enabled && result.gingivalGeometry) {
      layers.push(result.gingivalGeometry);
    }
    if (result.sculptOverlayGeometry) {
      layers.push(result.sculptOverlayGeometry);
    }
    return layers;
  }

  private refreshPreExportStatus(): void {
    const verifyEl = this.panelEl?.querySelector<HTMLElement>(".bo-verify-export-status");
    if (!verifyEl) return;
    const baseGeom = this.getBaseGeometry();
    const result = this.stageResults.get(this.currentStageIndex);
    const targetGeom = result?.mergedGeometry ?? baseGeom;
    if (!targetGeom) return;

    const pullDir = getInsertionVector(this.protocol.insertionAxis, this.isUpper);
    const activeWax = this.getActiveWaxGeometriesForCheck(result);

    // 1. Separate Blockout Wax watertight verification from any raw-scan base mesh notice
    const health = verifyBlockoutAndScanHealth(targetGeom, activeWax, pullDir);
    verifyEl.textContent = health.waxWatertight
      ? `✓ ${health.waxSummary}`
      : `⚠ ${health.waxSummary}`;
    verifyEl.style.color = health.waxWatertight ? "#4ade80" : "#fbbf24";

    const scanNoteEl = this.panelEl?.querySelector<HTMLElement>(".bo-scan-note");
    if (scanNoteEl) {
      if (health.scanNotice) {
        scanNoteEl.textContent = health.scanNotice;
        scanNoteEl.style.display = "block";
      } else {
        scanNoteEl.textContent = "";
        scanNoteEl.style.display = "none";
      }
    }

    // 2. Thermoforming Pull-Off Lock-In Simulation on combined model (base + all active wax)
    const pullOffEl = this.panelEl?.querySelector<HTMLElement>(".bo-pulloff-status");
    const trapsListEl = this.panelEl?.querySelector<HTMLElement>(".bo-pulloff-traps-list");
    if (pullOffEl) {
      const contactPositions = (result?.fittingSummary?.contacts ?? []).map(
        (c) => c.contactPoint,
      );
      const report = analyzeThermoformingPullOffTraps(
        baseGeom ?? targetGeom,
        activeWax,
        pullDir,
        this.isUpper,
        { contactPositions },
      );
      this.lastPullOffReport = report;
      pullOffEl.textContent = report.passed
        ? `✓ ${report.summary}`
        : `⚠ ${report.summary}`;
      pullOffEl.style.color = report.passed
        ? "#4ade80"
        : report.highSeverityCount > 0
          ? "#f87171"
          : "#fbbf24";

      if (trapsListEl) {
        if (report.traps.length === 0) {
          trapsListEl.innerHTML = "";
          trapsListEl.style.display = "none";
        } else {
          trapsListEl.style.display = "flex";
          trapsListEl.innerHTML = report.traps
            .slice(0, 6)
            .map(
              (t) => `
              <div class="bo-trap-row">
                <span class="bo-trap-tooth">#${t.fdi} ${t.zone}</span>
                <span class="bo-trap-badge ${t.severity === "high" ? "bo-trap-badge--high" : "bo-trap-badge--mod"}">${t.depthMm.toFixed(2)} mm</span>
              </div>`,
            )
            .join("");
        }
      }
      this.renderLockTrapPins3D(report);
    }
  }

  private async exportCurrentStageStl(): Promise<void> {
    const result = this.ensureMergedGeometry(
      this.currentStageIndex,
      this.stageResults.get(this.currentStageIndex),
    );
    if (!result) return;

    const raw = buildCombinedPrintableGeometry(result);
    const prep = prepareGeometryForPrint(raw, this.protocol.printPrep);
    this.refreshPreExportStatus();
    const pad = String(this.currentStageIndex + 1).padStart(2, "0");
    const patientName = this.manifest.patientName ?? this.manifest.caseId;
    const filename = `${patientName}_${this.isUpper ? "Upper" : "Lower"}_Stage_${pad}_Blocked.stl`;

    const bytes = exportBinaryStl(prep, filename);
    downloadFile(bytes, filename);
  }

  private shouldEnterPitchSetupOnCurrentArch(): boolean {
    if (!this.isMounted) return false;
    if (typeof this.viewport.setPitchOnlyMode !== "function") return false;
    const saved = this.archAxisByKey.get(this.isUpper ? "U" : "L");
    const isLocked = this.protocol.insertionAxis.locked === true || saved?.locked === true;
    return !isLocked;
  }

  public isPitchSetupModeActive(): boolean {
    return this.isPitchSetupActive;
  }

  /**
   * Enters Nevin's guided Step 1: Occlusal Pitch-Only Setup mode.
   * Aligns camera to the arch's occlusal aspect, locks Yaw & Lateral Roll (tiltY = 0),
   * enables live vertex-level undercut heatmap preview, and defers heavy SDF/prewarm until locked.
   */
  public enterPitchSetupMode(): void {
    this.cancelBackgroundPrewarm();
    this.stopPlayback();
    this.isPitchSetupActive = true;
    this.protocol.insertionAxis.locked = false;
    this.protocol.insertionAxis.tiltY = 0;
    this.protocol.insertionAxis.autoOptimize = false;

    if (this.prePitchHeatmapState === null) {
      this.prePitchHeatmapState = this.showHeatmap;
    }
    this.showHeatmap = true;

    // Hide stale wax overlays & markers while surveying occlusal pitch
    for (const meshRef of [
      this.waxMesh,
      this.gingivalMesh,
      this.undercutMesh,
      this.sculptMesh,
      this.liveSculptMesh,
    ]) {
      if (meshRef) meshRef.visible = false;
    }
    if (this.contactMarkersGroup) this.contactMarkersGroup.visible = false;
    if (this.embrasureSilhouettesGroup) this.embrasureSilhouettesGroup.visible = false;

    this.viewport.setOcclusalPitchView?.(
      this.isUpper,
      this.protocol.insertionAxis.tiltX,
      false,
    );
    this.onViewChangeCallback?.("bottom");
    this.viewport.setPitchOnlyMode?.((dy: number) => {
      this.adjustPitchDeg(dy * 0.16);
    });
    this.clearContactTableDisplay("Lock Pull-Off Axis to compute contacts");

    this.applyLivePitchSurveyPreview();
    this.syncPitchBarDOM();
    this.updateUI();
  }

  private exitPitchSetupUiOnly(): void {
    this.isPitchSetupActive = false;
    if (this.pitchPreviewRafId !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.pitchPreviewRafId);
      } else {
        clearTimeout(this.pitchPreviewRafId);
      }
      this.pitchPreviewRafId = null;
    }
    this.viewport.setPitchOnlyMode?.(null);
    if (this.prePitchHeatmapState !== null) {
      this.showHeatmap = this.prePitchHeatmapState;
      this.prePitchHeatmapState = null;
    }
    this.syncPitchBarDOM();
  }

  public setPitchDeg(deg: number, preserveZoom = true): void {
    const clamped = Math.max(-30, Math.min(30, Math.round(deg * 2) / 2));
    this.protocol.insertionAxis.tiltX = clamped;
    this.protocol.insertionAxis.tiltY = 0;
    this.protocol.insertionAxis.autoOptimize = false;
    const key: "U" | "L" = this.isUpper ? "U" : "L";
    // Reset stale auto-suggest reduction badge whenever pitch is changed manually or reset to 0°
    this.archAxisByKey.set(key, {
      tiltX: clamped,
      tiltY: 0,
      reductionPercent: 0,
      autoOptimize: false,
      locked: this.protocol.insertionAxis.locked ?? false,
    });

    if (this.isPitchSetupActive) {
      this.viewport.setOcclusalPitchView?.(this.isUpper, clamped, preserveZoom);
      if (this.pitchPreviewRafId === null) {
        const run = () => {
          this.pitchPreviewRafId = null;
          this.applyLivePitchSurveyPreview();
        };
        if (typeof requestAnimationFrame === "function") {
          this.pitchPreviewRafId = requestAnimationFrame(run);
        } else {
          run();
        }
      }
    }
    this.syncPitchBarDOM();
  }

  public adjustPitchDeg(deltaDeg: number): void {
    this.setPitchDeg(this.protocol.insertionAxis.tiltX + deltaDeg, true);
  }

  /**
   * Locks the operator's chosen A-P pitch (with 0° lateral roll) as the single fixed
   * pull-off axis across Stage 1 -> Final Stage, unlocks full 3D orbit, and starts blockout generation.
   */
  public lockPullOffAxis(): void {
    if (!this.isMounted) return;
    this.pushProtocolUndoSnapshot();
    const lockedPitch = Math.max(
      -30,
      Math.min(30, Math.round(this.protocol.insertionAxis.tiltX * 2) / 2),
    );
    this.isPitchSetupActive = false;
    if (this.pitchPreviewRafId !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.pitchPreviewRafId);
      } else {
        clearTimeout(this.pitchPreviewRafId);
      }
      this.pitchPreviewRafId = null;
    }

    this.protocol.insertionAxis.tiltX = lockedPitch;
    this.protocol.insertionAxis.tiltY = 0;
    this.protocol.insertionAxis.autoOptimize = false;
    this.protocol.insertionAxis.locked = true;

    const archKey: "U" | "L" = this.isUpper ? "U" : "L";
    const prev = this.archAxisByKey.get(archKey);
    this.archAxisByKey.set(archKey, {
      tiltX: lockedPitch,
      tiltY: 0,
      reductionPercent: prev?.reductionPercent ?? 0,
      autoOptimize: false,
      locked: true,
    });

    this.viewport.setPitchOnlyMode?.(null);
    if (this.prePitchHeatmapState !== null) {
      this.showHeatmap = this.prePitchHeatmapState;
      this.prePitchHeatmapState = null;
    }
    if (!this.showHeatmap && this.isHeatmapApplied) {
      this.restoreBaseColors();
      this.isHeatmapApplied = false;
    }

    this.syncPitchBarDOM();
    this.clearStageResultsSafely();
    this.archStageCache.delete(this.isUpper ? "upper" : "lower");
    this.protocolResultCache.clear();
    this.lastAppliedResultRef = null;
    this.clearBuiltLayerKeys();
    this.setStageComputingIndicator(true);
    this.clearContactTableDisplay("Computing blockout...");
    // Prioritize finishing the active stage's blockout at 100% CPU before launching background prewarm
    // so switching arches mid-case (e.g. Upper Stage 15 -> Lower Arch + Lock) renders wax immediately.
    this.recomputeCurrentBlockoutAsync({ schedulePrewarmOnFinish: true });
    this.schedulePersistProtocol();
    this.updateUI();
  }

  /**
   * Fast vertex-level survey heatmap preview used during Pitch-Only setup (~2-5 ms, zero SDF rebuild).
   */
  private applyLivePitchSurveyPreview(): void {
    const baseGeom = this.getBaseGeometry();
    if (!baseGeom) return;
    const posCount = baseGeom.getAttribute("position")?.count ?? 0;
    if (
      !baseGeom.userData.__heatmapApplied &&
      (!(baseGeom.userData.baseColors instanceof BufferAttribute) ||
        baseGeom.userData.baseColors.count !== posCount)
    ) {
      const existingColor = baseGeom.getAttribute("color");
      if (existingColor && existingColor.count === posCount) {
        baseGeom.userData.baseColors = existingColor.clone();
      } else {
        computeAnatomicalColors(baseGeom, this.isUpper ? "Upper Jaw" : "Lower Jaw");
        const compCol = baseGeom.getAttribute("color");
        if (compCol) baseGeom.userData.baseColors = compCol.clone();
      }
    }
    const layerMesh = this.viewport.getLayerMesh
      ? this.viewport.getLayerMesh(this.getLayerId())
      : null;

    const survey = analyzeUndercuts(
      baseGeom,
      this.isUpper,
      {
        ...this.protocol.insertionAxis,
        tiltY: 0,
        autoOptimize: false,
      },
      this.protocol.undercut.draftAngleDeg,
      this.protocol.undercut.maxDepthMm,
    );

    const hmColors = survey.heatmapColors;
    const expectedLen = posCount * 3;
    if (hmColors && hmColors.length === expectedLen) {
      baseGeom.setAttribute("color", new BufferAttribute(hmColors, 3));
      if (baseGeom.attributes["color"]) {
        baseGeom.attributes["color"].needsUpdate = true;
      }
      if (layerMesh && layerMesh.material instanceof MeshStandardMaterial) {
        layerMesh.material.vertexColors = true;
        layerMesh.material.needsUpdate = true;
      }
      baseGeom.userData.__heatmapApplied = true;
      baseGeom.userData.__heatmapIsUpper = this.isUpper;
      this.heatmapMutatedGeoms.add(baseGeom);
      this.isHeatmapApplied = true;
    }

    const maxEls = this.container?.querySelectorAll(".bo-metric-max");
    const avgEls = this.container?.querySelectorAll(".bo-metric-avg");
    const areaEls = this.container?.querySelectorAll(".bo-metric-area");
    maxEls?.forEach((el) => {
      el.textContent = `${survey.maxDepthMm.toFixed(2)} mm`;
    });
    avgEls?.forEach((el) => {
      el.textContent = `${survey.avgDepthMm.toFixed(2)} mm`;
    });
    areaEls?.forEach((el) => {
      el.textContent = `${survey.undercutAreaMm2.toFixed(1)} mm²`;
    });

    this.viewport.requestRender?.();
  }

  private syncPitchBarDOM(): void {
    const tx = this.protocol.insertionAxis.tiltX;
    const ty = this.protocol.insertionAxis.tiltY;
    const locked = this.protocol.insertionAxis.locked === true;

    if (this.pitchBarEl) {
      this.pitchBarEl.classList.toggle("bo-pitch-bar--hidden", !this.isPitchSetupActive);
      const archTag = this.pitchBarEl.querySelector<HTMLElement>(".bo-pitch-arch-tag");
      if (archTag) archTag.textContent = this.isUpper ? "Upper Arch" : "Lower Arch";
      const slider = this.pitchBarEl.querySelector<HTMLInputElement>(".bo-pitch-slider");
      if (slider) {
        slider.value = String(tx);
        slider.style.setProperty("--attr-min", slider.min || "-30");
        slider.style.setProperty("--attr-max", slider.max || "30");
        slider.style.setProperty("--control-value", String(tx));
        slider.setAttribute("aria-valuetext", `${tx > 0 ? "+" : ""}${tx.toFixed(1)} degrees anterior-posterior pitch`);
      }
      const valEl = this.pitchBarEl.querySelector<HTMLElement>(".bo-pitch-val");
      if (valEl) valEl.textContent = `${tx > 0 ? "+" : ""}${tx.toFixed(1)}°`;
      const cautionEl = this.pitchBarEl.querySelector<HTMLElement>(".bo-pitch-caution");
      if (cautionEl) {
        cautionEl.style.display = Math.abs(tx) > 20 ? "inline-flex" : "none";
      }
      const totalStages = this.getActiveArchStageCount();
      const peekWrap = this.pitchBarEl.querySelector<HTMLElement>(".bo-pitch-peek");
      if (peekWrap) {
        peekWrap.style.display = totalStages > 1 ? "inline-flex" : "none";
        const firstBtn = peekWrap.querySelector<HTMLButtonElement>(".bo-pitch-peek-first");
        const lastBtn = peekWrap.querySelector<HTMLButtonElement>(".bo-pitch-peek-last");
        if (firstBtn) {
          firstBtn.classList.toggle("bo-pitch-peek-btn--active", this.currentStageIndex === 0);
        }
        if (lastBtn) {
          lastBtn.textContent = `Stage ${totalStages}`;
          lastBtn.classList.toggle(
            "bo-pitch-peek-btn--active",
            this.currentStageIndex === totalStages - 1,
          );
        }
      }
    }

    const lockBtn = this.panelEl?.querySelector<HTMLButtonElement>(".bo-btn-lock-axis");
    if (lockBtn) {
      lockBtn.textContent = this.isPitchSetupActive
        ? "🔒 Lock Pull-Off Axis"
        : locked
          ? "🔓 Adjust Pull-Off Pitch"
          : "📐 Set Occlusal Pitch";
    }
    const statusEl = this.panelEl?.querySelector<HTMLElement>(".bo-axis-status");
    if (statusEl) {
      const saved = this.archAxisByKey.get(this.isUpper ? "U" : "L");
      const pct =
        saved && saved.reductionPercent > 0
          ? ` • -${saved.reductionPercent.toFixed(1)}% undercut`
          : "";
      const prefix = locked ? "Locked " : "";
      statusEl.textContent = `${prefix}Tilt (${tx.toFixed(1)}°, ${ty.toFixed(1)}°)${pct}`;
    }
    const chkHm = this.panelEl?.querySelector<HTMLInputElement>(".bo-chk-heatmap");
    if (chkHm) chkHm.checked = this.showHeatmap;
  }

  private async runAutoOptimizeAxis(opts?: { skipUndo?: boolean }): Promise<void> {
    const baseGeom = this.getBaseGeometry();
    if (!baseGeom) return;
    const archAtStart = this.isUpper;
    if (!opts?.skipUndo && !this.isPitchSetupActive) {
      this.pushProtocolUndoSnapshot();
    }
    const statusEl = this.panelEl?.querySelector<HTMLElement>(".bo-axis-status");
    if (statusEl) statusEl.textContent = "Suggesting optimal A-P pitch...";
    this.cancelBackgroundPrewarm();

    let tiltXDeg = 0;
    let tiltYDeg = 0;
    let reductionPercent = 0;

    let workerOk = false;
    if (this.blockoutWorker && this.ensureMeshRegisteredInWorker(this.currentStageIndex, baseGeom)) {
      try {
        const jobId = ++this.workerJobSeq;
        const meshKey = this.getStageMeshKey(this.currentStageIndex);
        const resp = await new Promise<BlockoutWorkerResponse>((resolve, reject) => {
          this.workerPendingJobs.set(jobId, { resolve, reject });
          this.blockoutWorker!.postMessage({
            type: "optimize-axis",
            jobId,
            meshKey,
            isUpper: archAtStart,
            lockLateralRoll: true,
          } satisfies BlockoutWorkerRequest);
        });
        if (resp.axisOptimization) {
          tiltXDeg = resp.axisOptimization.tiltXDeg;
          tiltYDeg = 0;
          reductionPercent = resp.axisOptimization.reductionPercent;
          workerOk = true;
        }
      } catch {
        this.workerRegisteredMeshes.delete(this.getStageMeshKey(this.currentStageIndex));
      }
    }
    if (!workerOk) {
      const seg = segmentDentalArch(baseGeom, undefined, undefined, archAtStart);
      const opt = optimizePullOffAxis(baseGeom, seg, archAtStart, {
        lockLateralRoll: true,
      });
      tiltXDeg = opt.tiltXDeg;
      tiltYDeg = 0;
      reductionPercent = opt.reductionPercent;
    }

    if (!this.isMounted || this.isUpper !== archAtStart) return;
    this.protocol.insertionAxis.tiltX = tiltXDeg;
    this.protocol.insertionAxis.tiltY = tiltYDeg;
    this.protocol.insertionAxis.autoOptimize = false;
    this.archAxisByKey.set(archAtStart ? "U" : "L", {
      tiltX: tiltXDeg,
      tiltY: 0,
      reductionPercent,
      autoOptimize: false,
      locked: this.protocol.insertionAxis.locked ?? false,
    });

    if (this.isPitchSetupActive) {
      // Snap occlusal pitch camera + live heatmap so operator can verify & tweak before locking
      this.viewport.setOcclusalPitchView?.(this.isUpper, tiltXDeg, true);
      this.applyLivePitchSurveyPreview();
      this.syncPitchBarDOM();
      return;
    }

    this.syncPitchBarDOM();
    this.clearStageResultsSafely();
    this.archStageCache.clear();
    this.protocolResultCache.clear();
    this.clearBuiltLayerKeys();
    this.setStageComputingIndicator(true);
    this.recomputeCurrentBlockoutAsync({ schedulePrewarmOnFinish: true });
    if (!opts?.skipUndo) {
      this.schedulePersistProtocol();
    }
  }

  private async exportAllStagesZip(): Promise<void> {
    if (this.isBatchProcessing) return;
    this.isBatchProcessing = true;
    try {
      const list = await this.collectAllStageBlockoutsForExport("Generating STL");
      if (list.length === 0) return;

      const patientName = this.manifest.patientName ?? this.manifest.caseId;
      const zipBlob = await createBatchStlZip(
        patientName,
        this.isUpper ? "Upper" : "Lower",
        list,
        this.protocol.printPrep,
      );
      downloadFile(
        zipBlob,
        `${patientName}_${this.isUpper ? "Upper" : "Lower"}_All_Stages_Blocked_STLs.zip`,
      );
    } finally {
      this.isBatchProcessing = false;
    }
  }

  private async exportNestedBuildPlateStl(): Promise<void> {
    if (this.isBatchProcessing) return;
    this.isBatchProcessing = true;
    try {
      const list = await this.collectAllStageBlockoutsForExport("Nesting");
      if (list.length === 0) return;

      const nested = createNestedBuildPlateGeometry(
        list,
        this.protocol.printPrep,
      );
      if (!nested) return;

      const patientName = this.manifest.patientName ?? this.manifest.caseId;
      const filename = `${patientName}_${this.isUpper ? "Upper" : "Lower"}_Nested_BuildPlate.stl`;
      const bytes = exportBinaryStl(nested, filename);
      downloadFile(bytes, filename);
    } finally {
      this.isBatchProcessing = false;
    }
  }

  // ─── UI Rendering (Responsive Drawer / Bottom Sheet) ──────────────────────

  private renderUI(): void {
    if (!this.container) return;

    this.panelEl?.remove();
    this.dockEl?.remove();
    this.expandPillEl?.remove();

    const activeGapKey =
      (this.protocol.singleGapFocusKey && this.protocol.singleGapFocusKey !== "all"
        ? this.protocol.singleGapFocusKey
        : this.selectedContactKey) || (this.isUpper ? "11-21" : "41-31");
    const focusPillContent =
      this.protocol.singleGapFocusKey === "all"
        ? "Showing full arch digital wax across all interproximal embrasures (Titan CAD standard)."
        : 'Active Focus: <strong style="color:#ffe600;">' +
          activeGapKey +
          '</strong> <span style="color:#64748b;">(Click any row or 3D sphere to inspect another gap)</span>';

    const panel = document.createElement("div");
    panel.className = "bo-studio-panel";
    this.panelEl = panel;

    panel.innerHTML = `
      <div class="bo-header">
        <div class="bo-title-group">
          <h2 class="bo-title">Undercut &amp; Blockout Studio</h2>
          <span class="bo-panel-mode-label">Step 1: Undercut Survey &amp; Blockout</span>
        </div>
        <div class="bo-mobile-steps" aria-label="Studio Steps">
          <button type="button" class="bo-mobile-step-btn bo-mobile-step-btn--active" data-tab="blockout" title="Step 1: Blockout">1</button>
          <button type="button" class="bo-mobile-step-btn" data-tab="sculpt" title="Step 2: Wax Carver">2</button>
          <button type="button" class="bo-mobile-step-btn" data-tab="prep" title="Step 3: Print Prep">3</button>
        </div>
        <button type="button" class="bo-btn-minimize" title="Minimize Tools panel">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
      </div>

      <!-- Quick Metrics Strip -->
      <div class="bo-metrics-strip">
        <div class="bo-metric" title="Maximum detected undercut depth">
          <span class="bo-metric-label">Max Undercut</span>
          <span class="bo-metric-val bo-metric-max">-</span>
        </div>
        <div class="bo-metric" title="Average retention depth across blocked areas">
          <span class="bo-metric-label">Avg Undercut</span>
          <span class="bo-metric-val bo-metric-avg">-</span>
        </div>
        <div class="bo-metric" title="Total digital wax blockout area">
          <span class="bo-metric-label">Blockout Area</span>
          <span class="bo-metric-val bo-metric-area">-</span>
        </div>
      </div>

      <!-- Tab Content Area -->
      <div class="bo-tab-body">
        <!-- TAB 1: BLOCKOUT CONFIG -->
        <div class="bo-pane bo-pane-blockout ${this.activeTab === "blockout" ? "" : "bo-pane--hidden"}">
          <!-- Step 1 Quick Undo / Redo Bar -->
          <div class="bo-undo-row" style="margin-bottom: 10px;">
            <button type="button" class="bo-btn-blockout-undo" ${this.protocolUndoStack.length === 0 ? "disabled" : ""} title="Undo last blockout change (⌘Z)">↶ Undo</button>
            <button type="button" class="bo-btn-blockout-redo" ${this.protocolRedoStack.length === 0 ? "disabled" : ""} title="Redo blockout change (⌘⇧Z)">↷ Redo</button>
          </div>
          <!-- Collapsible 3D Wax Fit & Contact Inspector -->
          <details class="bo-section bo-fitting-details" style="background: rgba(14, 165, 233, 0.05); border: 1px solid rgba(14, 165, 233, 0.25); border-radius: 8px; padding: 10px; margin-bottom: 12px;">
            <summary style="font-weight: 600; font-size: 13px; color: #38bdf8; cursor: pointer; display: flex; align-items: center; justify-content: space-between; list-style: none;">
              <span>🔍 Contact Joints &amp; Tuning</span>
              <span class="bo-fit-badge" style="font-size: 11px; background: #0284c7; color: white; padding: 2px 8px; border-radius: 10px; font-weight: 500;">Scanning...</span>
            </summary>
            <div style="margin-top: 10px; font-size: 12px; line-height: 1.5; color: #cbd5e1;">
              <div hidden style="display: none;">
                <div class="bo-model-bounds">-</div>
                <div class="bo-wax-bounds">-</div>
                <strong class="bo-contacts-sealed">- / -</strong>
              </div>
              <div style="display: flex; justify-content: space-between; padding: 5px 8px; background: rgba(15, 23, 42, 0.5); border-radius: 4px; margin-bottom: 8px; font-size: 11px;">
                <span>Est. Wax Volume: <strong class="bo-wax-volume" style="color: #38bdf8;">- mm³</strong></span>
                <span style="color: #94a3b8;">Click row to highlight</span>
              </div>
              <div style="max-height: 140px; overflow-y: auto; background: rgba(15, 23, 42, 0.85); border-radius: 4px; padding: 4px 6px; border: 1px solid rgba(255,255,255,0.08);">
                <table style="width: 100%; border-collapse: collapse; font-size: 10px; font-family: monospace;">
                  <thead>
                    <tr style="color: #94a3b8; text-align: left; border-bottom: 1px solid rgba(255,255,255,0.12);">
                      <th style="padding: 2px 4px;">Joint</th>
                      <th style="padding: 2px 4px;">Embrasure</th>
                      <th style="padding: 2px 4px;">Status</th>
                    </tr>
                  </thead>
                  <tbody class="bo-contacts-table-body">
                    <tr><td colspan="3" style="text-align: center; color: #64748b; padding: 6px;">Detecting contact joints...</td></tr>
                  </tbody>
                </table>
              </div>
              <div class="bo-contacts-tip-container" style="display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-top: 6px; font-size: 10px; color: #94a3b8;">
                <span>💡 Drag markers in 3D • Dbl-click to reset/remove</span>
                <div style="display: flex; gap: 4px; flex-shrink: 0;">
                  <button type="button" class="bo-btn-add-contact" style="background: rgba(14,165,233,0.18); border: 1px solid rgba(56,189,248,0.45); color: #38bdf8; border-radius: 3px; font-size: 10px; font-weight: 600; padding: 2px 7px; cursor: pointer;">+ Add Marker</button>
                  <button type="button" class="bo-btn-remove-contact" style="background: rgba(239,68,68,0.14); border: 1px solid rgba(248,113,113,0.4); color: #f87171; border-radius: 3px; font-size: 10px; font-weight: 600; padding: 2px 7px; cursor: pointer;">- Remove Marker</button>
                  <button type="button" class="bo-btn-copy-coords" style="display: none; background: rgba(250,204,21,0.15); border: 1px solid rgba(250,204,21,0.3); color: #fde047; border-radius: 3px; font-size: 9px; padding: 2px 6px; cursor: pointer;">📋 Copy Coords</button>
                </div>
              </div>
              <div class="bo-contact-rotate-row" style="display: flex; align-items: center; gap: 6px; margin-top: 6px; padding: 5px 7px; background: rgba(15,23,42,0.55); border: 1px solid rgba(148,163,184,0.18); border-radius: 4px; font-size: 10px; color: #cbd5e1;">
                <span style="white-space: nowrap;">↻ Rotate Plane (<strong class="bo-rotate-key" style="color: #38bdf8;">${this.selectedContactKey || (this.isUpper ? "11-21" : "41-31")}</strong>)</span>
                <input type="range" class="bo-sld-contact-rotate" min="-45" max="45" step="1" value="0" style="flex: 1; min-width: 70px; accent-color: #38bdf8; cursor: pointer;" />
                <span class="bo-val-contact-rotate" style="min-width: 30px; text-align: right; font-variant-numeric: tabular-nums; color: #f8fafc;">0°</span>
                <button type="button" class="bo-btn-reset-rotate" title="Reset plane angle to 0°" style="background: rgba(148,163,184,0.15); border: 1px solid rgba(148,163,184,0.3); color: #cbd5e1; border-radius: 3px; font-size: 9px; padding: 1px 5px; cursor: pointer;">0°</button>
              </div>
            </div>
          </details>

          <!-- Display Overlays -->
          <div class="bo-section bo-section-overlays">
            <h4 class="bo-section-title">Display Overlays</h4>
            <div class="bo-toggle-row">
              <label class="bo-switch">
                <input type="checkbox" class="bo-chk-wax" ${this.showWaxOverlay ? "checked" : ""}>
                <span class="bo-slider"></span>
              </label>
              <span class="bo-toggle-label">Clinical Digital Wax</span>
            </div>
            <div class="bo-toggle-row">
              <label class="bo-switch">
                <input type="checkbox" class="bo-chk-contrast-wax" ${this.protocol.colorMode === "contrast" ? "checked" : ""}>
                <span class="bo-slider"></span>
              </label>
              <span class="bo-toggle-label">High-Contrast Wax View (Cyan)</span>
            </div>
            <div class="bo-toggle-row">
              <label class="bo-switch">
                <input type="checkbox" class="bo-chk-markers" ${this.showContactMarkers ? "checked" : ""}>
                <span class="bo-slider"></span>
              </label>
              <span class="bo-toggle-label">Contact Markers (Draggable)</span>
            </div>
            <div class="bo-toggle-row">
              <label class="bo-switch">
                <input type="checkbox" class="bo-chk-silhouettes" ${this.showEmbrasureSilhouettes ? "checked" : ""}>
                <span class="bo-slider"></span>
              </label>
              <span class="bo-toggle-label">Embrasure Silhouettes</span>
            </div>
          </div>

          <!-- Component 1: Interproximal Wax -->
          <div class="bo-section bo-section-interproximal">
            <div class="bo-section-header">
              <h4 class="bo-section-title">1. Interproximal Wax <span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:#D83D56;margin-left:5px;vertical-align:middle;" title="Interproximal Digital Wax"></span></h4>
              <label class="bo-switch">
                <input type="checkbox" class="bo-chk-prox" ${this.protocol.interproximal.enabled ? "checked" : ""}>
                <span class="bo-slider"></span>
              </label>
            </div>
            <p class="bo-desc">Conformal wax filling embrasures between adjacent teeth.</p>

            <div style="margin: 8px 0;">
              <div style="display:flex; gap:6px; margin-bottom: 6px;">
                <button type="button" class="bo-btn-wax-mode bo-btn-wax-mode--all" style="flex:1; padding:6px 8px; font-size:11px; font-weight:600; border-radius:6px; cursor:pointer; transition:all 0.2s ease; border: 1px solid ${this.protocol.singleGapFocusKey === "all" ? "#e58189" : "rgba(255,255,255,0.15)"}; background: ${this.protocol.singleGapFocusKey === "all" ? "rgba(229,129,137,0.18)" : "rgba(255,255,255,0.05)"}; color: ${this.protocol.singleGapFocusKey === "all" ? "#e58189" : "#94a3b8"};">
                  ★ Full Arch
                </button>
                <button type="button" class="bo-btn-wax-mode bo-btn-wax-mode--single" style="flex:1; padding:6px 8px; font-size:11px; font-weight:600; border-radius:6px; cursor:pointer; transition:all 0.2s ease; border: 1px solid ${this.protocol.singleGapFocusKey !== "all" ? "#e58189" : "rgba(255,255,255,0.15)"}; background: ${this.protocol.singleGapFocusKey !== "all" ? "rgba(229,129,137,0.18)" : "rgba(255,255,255,0.05)"}; color: ${this.protocol.singleGapFocusKey !== "all" ? "#e58189" : "#94a3b8"};">
                  Single Gap
                </button>
              </div>
              <div class="bo-wax-focus-pill" style="font-size:11px; color:#cbd5e1; padding:6px 8px; background:rgba(229,129,137,0.08); border-left:3px solid #e58189; border-radius:4px; line-height:1.4;">
                ${focusPillContent}
              </div>
            </div>
            <div class="bo-range-group">
              <div class="bo-range-meta">
                <span>Wax Thickness</span>
                <span class="bo-range-val bo-val-prox">${this.protocol.interproximal.thicknessMm.toFixed(2)} mm</span>
              </div>
              <input type="range" class="bo-range-input bo-range-prox" min="0.1" max="1.5" step="0.05" value="${this.protocol.interproximal.thicknessMm}">
            </div>
            <div class="bo-toggle-row" style="margin-top: 8px;">
              <label class="bo-switch">
                <input type="checkbox" class="bo-chk-bridge-spaces" ${this.protocol.interproximal.bridgeSpaces ? "checked" : ""}>
                <span class="bo-slider"></span>
              </label>
              <span class="bo-toggle-label">Gap Filler (Bridge Diastemas)</span>
            </div>
          </div>

          <!-- Component 2: Gingival Line Relief -->
          <div class="bo-section bo-section-gingival">
            <div class="bo-section-header">
              <h4 class="bo-section-title">2. Gingival Margin Relief <span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:#4ade80;margin-left:5px;vertical-align:middle;" title="Gingival Margin Relief"></span></h4>
              <label class="bo-switch">
                <input type="checkbox" class="bo-chk-ging" ${this.protocol.gingival.enabled ? "checked" : ""}>
                <span class="bo-slider"></span>
              </label>
            </div>
            <p class="bo-desc">Relieves cervical constriction along the tooth-gum CEJ boundary.</p>
            <div class="bo-range-group">
              <div class="bo-range-meta">
                <span>Margin Relief</span>
                <span class="bo-range-val bo-val-ging">${this.protocol.gingival.reliefMm.toFixed(2)} mm</span>
              </div>
              <input type="range" class="bo-range-input bo-range-ging" min="0.1" max="0.8" step="0.05" value="${this.protocol.gingival.reliefMm}">
            </div>
          </div>

          <!-- Component 3: Dentition Undercut Blockout & Heatmap -->
          <div class="bo-section bo-section-undercut">
            <div class="bo-section-header">
              <h4 class="bo-section-title">3. Dentition Undercuts <span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:#38bdf8;margin-left:5px;vertical-align:middle;" title="Blue Undercut Blockout"></span></h4>
              <label class="bo-switch">
                <input type="checkbox" class="bo-chk-uc" ${this.protocol.undercut.enabled ? "checked" : ""}>
                <span class="bo-slider"></span>
              </label>
            </div>
            <p class="bo-desc">Blocks retentive crown undercuts in blue along the draw path.</p>
            <div class="bo-toggle-row" style="margin-bottom: 8px;">
              <label class="bo-switch">
                <input type="checkbox" class="bo-chk-heatmap" ${this.showHeatmap ? "checked" : ""}>
                <span class="bo-slider"></span>
              </label>
              <span class="bo-toggle-label">Undercut Heatmap Overlay</span>
            </div>
            <div class="bo-range-group">
              <div class="bo-range-meta">
                <span>Max Allowable Depth</span>
                <span class="bo-range-val bo-val-uc">${this.protocol.undercut.maxDepthMm.toFixed(2)} mm</span>
              </div>
              <input type="range" class="bo-range-input bo-range-uc" min="0.00" max="1.00" step="0.05" value="${this.protocol.undercut.maxDepthMm}">
            </div>

            <div style="margin: 8px 0 10px 0;">
              <div style="display:flex; gap:6px; margin-bottom:6px;">
                <button type="button" class="bo-btn-action bo-btn-lock-axis" style="flex:1; font-size:11px; padding:6px 8px;">${this.protocol.insertionAxis.locked ? "🔓 Adjust Pull-Off Pitch" : "📐 Set Occlusal Pitch"}</button>
                <button type="button" class="bo-btn-action bo-btn-reset-axis" title="Reset pull-off pitch to 0°" style="font-size:11px; padding:6px 8px;">0°</button>
              </div>
              <button type="button" class="bo-btn-action bo-btn-auto-axis" style="width:100%; font-size:11px; padding:6px 8px;">⚡ Auto-Suggest Pitch (0° Roll)</button>
              <div class="bo-axis-status" style="font-size:10px; color:#94a3b8; margin-top:4px;">${this.protocol.insertionAxis.locked ? "Locked " : ""}Tilt (${this.protocol.insertionAxis.tiltX.toFixed(1)}°, ${this.protocol.insertionAxis.tiltY.toFixed(1)}°)</div>
            </div>

            <!-- Interactive FDI Tooth Chart -->
            <div class="bo-tooth-chart">
              <div class="bo-chart-title">Tooth-by-Tooth Exclusions (FDI)</div>
              <div class="bo-tooth-grid bo-tooth-grid-quad1"></div>
              <div class="bo-tooth-grid bo-tooth-grid-quad2"></div>
            </div>
          </div>
        </div>

        <!-- TAB 2: DIGITAL WAX CARVER (SCULPT) -->
        <div class="bo-pane bo-pane-sculpt ${this.activeTab === "sculpt" ? "" : "bo-pane--hidden"}">
          <div class="bo-section">
            <h4 class="bo-section-title">Digital Wax Carver (Hot Spatula)</h4>
            <p class="bo-desc">Sculpt with 1 finger / Apple Pencil; use 2 fingers anytime to pan &amp; pinch-zoom (or hold <kbd>Alt</kbd> on desktop).</p>
            <div class="bo-brush-modes">
              <button type="button" class="bo-mode-btn bo-mode-btn--active" data-mode="off">Off (Rotate)</button>
              <button type="button" class="bo-mode-btn" data-mode="add">+ Add Wax</button>
              <button type="button" class="bo-mode-btn" data-mode="remove">- Carve Wax</button>
              <button type="button" class="bo-mode-btn" data-mode="smooth">~ Smooth</button>
            </div>

            <div class="bo-smart-boundary-card">
              <div class="bo-toggle-row" style="margin-bottom: 4px;">
                <label class="bo-switch">
                  <input type="checkbox" class="bo-chk-smart-sculpt" checked>
                  <span class="bo-slider"></span>
                </label>
                <span class="bo-toggle-label">Smart Undercut Boundary</span>
              </div>
              <p class="bo-desc" style="margin-bottom: 0;">Fills &amp; carves strictly inside detected undercuts and tooth gaps—prevents circular labial overspill. Turn off for Freeform.</p>
            </div>

            <div class="bo-sculpt-status-pill">Mode: Orbit Camera (Hold Alt + Drag to Draw)</div>

            <div class="bo-sculpt-shortcuts">
              <span><kbd>Alt</kbd>+Drag Quick Draw</span>
              <span><kbd>Shift</kbd>+Drag Smooth</span>
              <span><kbd>[</kbd> / <kbd>]</kbd> Size</span>
              <span><kbd>⌘Z</kbd> Undo</span>
            </div>

            <div class="bo-range-group" style="margin-top: 12px;">
              <div class="bo-range-meta">
                <span>Brush Radius</span>
                <span class="bo-range-val bo-val-radius">1.6 mm</span>
              </div>
              <input type="range" class="bo-range-input bo-range-radius" min="0.6" max="5.0" step="0.2" value="1.6">
            </div>

            <div class="bo-range-group">
              <div class="bo-range-meta">
                <span>Carving Strength</span>
                <span class="bo-range-val bo-val-strength">65%</span>
              </div>
              <input type="range" class="bo-range-input bo-range-strength" min="0.1" max="1.0" step="0.05" value="0.65">
            </div>

            <div class="bo-undo-row">
              <button type="button" class="bo-btn-undo" disabled>↶ Undo</button>
              <button type="button" class="bo-btn-redo" disabled>↷ Redo</button>
              <button type="button" class="bo-btn-clear-sculpt" disabled>Clear</button>
            </div>
          </div>
        </div>

        <!-- TAB 3: PRINT PREP & EXPORT -->
        <div class="bo-pane bo-pane-prep ${this.activeTab === "prep" ? "" : "bo-pane--hidden"}">
          <div class="bo-section">
            <h4 class="bo-section-title">Photopolymer Resin Shrinkage</h4>
            <p class="bo-desc">Scales models to compensate for 3D printer post-curing shrinkage.</p>
            <div class="bo-range-group">
              <div class="bo-range-meta">
                <span>Shrinkage Scale</span>
                <span class="bo-range-val bo-val-shrink">${this.protocol.printPrep.shrinkageScalePercent.toFixed(1)}%</span>
              </div>
              <input type="range" class="bo-range-input bo-range-shrink" min="100.0" max="102.0" step="0.1" value="${this.protocol.printPrep.shrinkageScalePercent}">
            </div>
          </div>

          <div class="bo-section">
            <h4 class="bo-section-title">Base Drainage &amp; Suction Holes</h4>
            <p class="bo-desc">Place hollow suction and drainage holes for vacuum thermoforming and resin drainage.</p>
            <button type="button" class="bo-btn-action bo-btn-add-hole">+ Add Standard Base Suction Holes</button>
            <div class="bo-holes-list"></div>
          </div>

          <div class="bo-section">
            <h4 class="bo-section-title">Thermoforming &amp; Print Readiness</h4>
            <div class="bo-readiness-card">
              <div class="bo-readiness-row">
                <span class="bo-readiness-label">Wax &amp; Mesh Integrity</span>
                <div class="bo-verify-export-status">Verify-Before-Export ready</div>
                <div class="bo-scan-note" style="display:none;"></div>
              </div>
              <div class="bo-readiness-divider"></div>
              <div class="bo-readiness-row">
                <div class="bo-pulloff-head">
                  <span class="bo-readiness-label">Thermoforming Pull-Off Check</span>
                  <button type="button" class="bo-btn-recheck-pulloff" title="Re-run vertical pull-off trap simulation along locked axis">Re-Check</button>
                </div>
                <div class="bo-pulloff-status">Ready to inspect along locked pull-off axis</div>
                <label class="bo-checkbox-label" style="margin-top:4px;">
                  <input type="checkbox" class="bo-chk-lock-spots" checked>
                  <span>Highlight Lock Spots on 3D Model</span>
                </label>
                <div class="bo-pulloff-traps-list" style="display:none;"></div>
              </div>
            </div>
          </div>

          <div class="bo-section">
            <h4 class="bo-section-title">Export Slicing Files</h4>
            <div class="bo-export-btns">
              <button type="button" class="bo-btn-export bo-btn-export-stage">Download Current Stage STL</button>
              <button type="button" class="bo-btn-export bo-btn-export-all">Export All Stages (.ZIP STLs)</button>
              <button type="button" class="bo-btn-export bo-btn-export-nested">Export Single Nested Build-Plate STL</button>
            </div>
          </div>
        </div>
      </div>

      <!-- Master Action CTA Footer (Pinned to Side Panel) -->
      <div class="bo-action-footer">
        <div class="bo-propagate-progress" hidden>
          <div class="bo-progress-label">Processing transitional models...</div>
          <div class="bo-progress-bar-bg">
            <div class="bo-progress-bar-fill" style="width: 0%"></div>
          </div>
        </div>
        <button type="button" class="bo-btn-propagate" title="Apply reference protocol across all transitional stages">
          <span>Apply to All Stages</span>
        </button>
      </div>
    `;

    // 2. CAD Studio Floating Center Dock (Compact & purpose-built)
    const totalStages = this.getActiveArchStageCount();
    const dock = document.createElement("div");
    dock.className = "bo-bottom-dock";
    this.dockEl = dock;

    dock.innerHTML = `
      <!-- Playback Control (Play / Pause) -->
      <div class="bo-dock-group bo-dock-playback">
        <button type="button" class="bo-dock-btn-play ${this.isPlaying ? "bo-dock-btn-play--active" : ""}" title="${this.isPlaying ? "Pause treatment playback" : "Play treatment progression"}" aria-label="${this.isPlaying ? "Pause" : "Play"}">
          ${this.getPlayPauseIconSvg(this.isPlaying)}
        </button>
      </div>

      <div class="bo-dock-divider"></div>

      <!-- Stage Timeline Stepper & Scrubber -->
      <div class="bo-dock-group bo-dock-timeline bo-dock-stepper">
        <button type="button" class="bo-dock-step-btn bo-dock-step-prev" title="Previous stage" ${this.currentStageIndex === 0 ? "disabled" : ""}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="15 18 9 12 15 6"></polyline>
          </svg>
        </button>
        <input type="range" class="bo-dock-slider" min="0" max="${totalStages - 1}" step="1" value="${this.currentStageIndex}" title="Scrub through treatment stages">
        <button type="button" class="bo-dock-step-btn bo-dock-step-next" title="Next stage" ${this.currentStageIndex >= totalStages - 1 ? "disabled" : ""}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="9 18 15 12 9 6"></polyline>
          </svg>
        </button>
        <span class="bo-dock-stage-badge ${this.currentStageIndex === 0 ? "bo-dock-stage-badge--ref" : ""}">
          ${this.currentStageIndex === 0 ? "★ Ref" : `Stage ${this.currentStageIndex + 1}/${totalStages}`}
        </span>
      </div>
    `;

    // 3. Floating Restore Pill (When panel is minimized)
    const expandPill = document.createElement("button");
    expandPill.type = "button";
    expandPill.className = "bo-expand-pill";
    expandPill.title = "Restore Tools Panel";
    expandPill.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="12" cy="12" r="3"></circle>
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
      </svg>
      <span>Tools</span>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <polyline points="15 18 9 12 15 6"></polyline>
      </svg>
    `;
    expandPill.addEventListener("click", () => {
      this.setMinimized(false);
    });
    this.expandPillEl = expandPill;

    // 4. Floating Step 1 Occlusal Pitch Setup Bar (Luxury Clinical Glassmorphic Studio UI)
    this.pitchBarEl?.remove();
    const pitchBar = document.createElement("div");
    pitchBar.className = "bo-pitch-bar bo-pitch-bar--hidden";
    const pitchTotalStages = this.getActiveArchStageCount();
    const initTx = this.protocol.insertionAxis.tiltX;
    pitchBar.innerHTML = `
      <div class="bo-pitch-bar__top">
        <div class="bo-pitch-bar__head-left">
          <span class="bo-pitch-arch-tag">${this.isUpper ? "Upper Arch" : "Lower Arch"}</span>
          <span class="bo-pitch-title">Pull-Off Axis Setup</span>
          <span class="bo-pitch-lock-badge">Yaw &amp; Roll Locked · 0°</span>
        </div>
        <div class="bo-pitch-bar__head-right">
          <span class="bo-pitch-caution" style="display:none;">Steep (&gt;20°)</span>
          <span class="bo-pitch-val">${initTx > 0 ? "+" : ""}${initTx.toFixed(1)}°</span>
        </div>
      </div>
      <div class="bo-pitch-bar__hint">Drag vertically on model or scrub pitch to balance anterior/posterior red undercut zones</div>
      <div class="bo-pitch-bar__controls">
        <button type="button" class="bo-pitch-step-btn bo-pitch-dec" title="Pitch -1°">-1°</button>
        <input type="range" class="bo-pitch-slider" min="-30" max="30" step="0.5" value="${initTx}" aria-label="Occlusal A-P Pitch Angle" style="--attr-min:-30;--attr-max:30;--control-value:${initTx};">
        <button type="button" class="bo-pitch-step-btn bo-pitch-inc" title="Pitch +1°">+1°</button>
        <button type="button" class="bo-pitch-step-btn bo-pitch-zero" title="Reset pitch to 0°">0°</button>
      </div>
      <div class="bo-pitch-bar__actions">
        <div class="bo-pitch-peek" style="display:${pitchTotalStages > 1 ? "inline-flex" : "none"};">
          <button type="button" class="bo-pitch-peek-btn bo-pitch-peek-first bo-pitch-peek-btn--active" title="Preview undercut survey on Stage 1">Stage 1</button>
          <button type="button" class="bo-pitch-peek-btn bo-pitch-peek-last" title="Preview undercut survey on Final Stage">Stage ${pitchTotalStages}</button>
        </div>
        <div class="bo-pitch-bar__cta-group">
          <button type="button" class="bo-pitch-btn bo-pitch-auto" title="Suggest optimal pure A-P pitch (0° lateral roll)">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>
            <span>Auto-Suggest</span>
          </button>
          <button type="button" class="bo-pitch-btn bo-pitch-lock">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
            <span>Lock Pull-Off Axis</span>
          </button>
        </div>
      </div>
    `;
    pitchBar.querySelector<HTMLInputElement>(".bo-pitch-slider")?.addEventListener("input", (e) => {
      const v = parseFloat((e.target as HTMLInputElement).value);
      if (Number.isFinite(v)) this.setPitchDeg(v, true);
    });
    pitchBar.querySelector(".bo-pitch-dec")?.addEventListener("click", () => this.adjustPitchDeg(-1));
    pitchBar.querySelector(".bo-pitch-inc")?.addEventListener("click", () => this.adjustPitchDeg(1));
    pitchBar.querySelector(".bo-pitch-zero")?.addEventListener("click", () => this.setPitchDeg(0, true));
    pitchBar.querySelector(".bo-pitch-peek-first")?.addEventListener("click", () => {
      this.setStageIndex(0);
    });
    pitchBar.querySelector(".bo-pitch-peek-last")?.addEventListener("click", () => {
      const lastIdx = Math.max(0, this.getActiveArchStageCount() - 1);
      this.setStageIndex(lastIdx);
    });
    pitchBar.querySelector(".bo-pitch-auto")?.addEventListener("click", () => void this.runAutoOptimizeAxis());
    pitchBar.querySelector(".bo-pitch-lock")?.addEventListener("click", () => this.lockPullOffAxis());
    this.pitchBarEl = pitchBar;

    this.container.appendChild(panel);
    this.container.appendChild(dock);
    this.container.appendChild(expandPill);
    this.container.appendChild(pitchBar);
    this.bindPanelEvents();
    this.bindDockEvents();
    this.renderToothChart();
    this.syncPitchBarDOM();
  }

  private renderToothChart(): void {
    if (!this.panelEl) return;
    const q1 = this.panelEl.querySelector(".bo-tooth-grid-quad1");
    const q2 = this.panelEl.querySelector(".bo-tooth-grid-quad2");
    if (!q1 || !q2) return;

    q1.innerHTML = "";
    q2.innerHTML = "";

    // Quadrants based on arch
    const quad1Teeth = this.isUpper
      ? [18, 17, 16, 15, 14, 13, 12, 11]
      : [48, 47, 46, 45, 44, 43, 42, 41];
    const quad2Teeth = this.isUpper
      ? [21, 22, 23, 24, 25, 26, 27, 28]
      : [31, 32, 33, 34, 35, 36, 37, 38];

    const createBtn = (fdi: number) => {
      const btn = document.createElement("button");
      btn.type = "button";
      const isAllowed = this.protocol.undercut.perTooth[fdi] !== false;
      btn.className = `bo-tooth-btn ${isAllowed ? "bo-tooth-btn--active" : "bo-tooth-btn--disabled"}`;
      btn.textContent = String(fdi);
      btn.title = `Tooth ${fdi}: Click to toggle undercut blockout`;
      btn.addEventListener("click", () => {
        this.protocol.undercut.perTooth[fdi] = !isAllowed;
        this.builtUndercutKey = "";
        this.renderToothChart();
        this.recomputeCurrentBlockoutAsync();
        this.scheduleBackgroundPrewarm();
      });
      return btn;
    };

    quad1Teeth.forEach((t) => q1.appendChild(createBtn(t)));
    quad2Teeth.forEach((t) => q2.appendChild(createBtn(t)));
  }

  private bindPanelEvents(): void {
    if (!this.panelEl) return;

    // Minimize Panel (Does not exit studio to 3D progression viewer)
    this.panelEl
      .querySelector(".bo-btn-minimize")
      ?.addEventListener("click", () => {
        this.setMinimized(true);
      });

    // Arch Selector
    this.panelEl
      .querySelectorAll<HTMLButtonElement>(".bo-pill-btn")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const arch = btn.dataset["arch"] as "upper" | "lower";
          this.setArch(arch);
        });
      });

    // Internal Tabs if present
    this.panelEl
      .querySelectorAll<HTMLButtonElement>(".bo-tab, .bo-mobile-step-btn")
      .forEach((tab) => {
        tab.addEventListener("click", () => {
          const t = tab.dataset["tab"] as "blockout" | "sculpt" | "prep";
          if (t) this.setActiveTab(t);
        });
      });

    // Horizontal touch swipe between Steps 1 -> 2 -> 3 on mobile bottom sheet
    let swipeStartX = 0;
    let swipeStartY = 0;
    let swipeIgnored = false;
    this.panelEl.addEventListener(
      "touchstart",
      (e: TouchEvent) => {
        const touch = e.touches[0];
        if (e.touches.length !== 1 || !touch) {
          swipeIgnored = true;
          return;
        }
        const target = e.target as HTMLElement | null;
        swipeIgnored = Boolean(
          target?.closest("input[type='range'], select, textarea"),
        );
        swipeStartX = touch.clientX;
        swipeStartY = touch.clientY;
      },
      { passive: true },
    );
    this.panelEl.addEventListener(
      "touchend",
      (e: TouchEvent) => {
        const touch = e.changedTouches[0];
        if (swipeIgnored || e.changedTouches.length !== 1 || !touch) return;
        const dx = touch.clientX - swipeStartX;
        const dy = touch.clientY - swipeStartY;
        if (Math.abs(dx) < 55 || Math.abs(dx) <= Math.abs(dy) * 1.5) return;
        const steps: Array<"blockout" | "sculpt" | "prep"> = [
          "blockout",
          "sculpt",
          "prep",
        ];
        const idx = steps.indexOf(this.activeTab);
        const nextIdx = dx < 0 ? Math.min(2, idx + 1) : Math.max(0, idx - 1);
        const nextTab = steps[nextIdx];
        if (nextTab && nextIdx !== idx) {
          this.setActiveTab(nextTab);
        }
      },
      { passive: true },
    );

    // Overlays
    const chkWax = this.panelEl.querySelector<HTMLInputElement>(".bo-chk-wax");
    chkWax?.addEventListener("change", () => {
      this.toggleWaxOverlay(chkWax.checked);
    });

    const chkContrastWax = this.panelEl.querySelector<HTMLInputElement>(
      ".bo-chk-contrast-wax",
    );
    chkContrastWax?.addEventListener("change", () => {
      this.protocol.colorMode = chkContrastWax.checked ? "contrast" : "clinical";
      this.lastAppliedResultRef = null;
      const curRes = this.stageResults.get(this.currentStageIndex);
      if (curRes) {
        this.applyResultTo3D(curRes);
        this.viewport.requestRender?.();
      } else {
        this.recomputeCurrentBlockoutAsync();
      }
    });

    const chkMarkers =
      this.panelEl.querySelector<HTMLInputElement>(".bo-chk-markers");
    chkMarkers?.addEventListener("change", () => {
      this.toggleContactMarkers(chkMarkers.checked);
    });

    const chkSilhouettes = this.panelEl.querySelector<HTMLInputElement>(
      ".bo-chk-silhouettes",
    );
    chkSilhouettes?.addEventListener("change", () => {
      this.toggleEmbrasureSilhouettes(chkSilhouettes.checked);
    });

    const chkHeatmap =
      this.panelEl.querySelector<HTMLInputElement>(".bo-chk-heatmap");
    chkHeatmap?.addEventListener("change", () => {
      this.toggleHeatmap(chkHeatmap.checked);
    });

    // Step 1 Blockout Undo / Redo buttons & keyboard shortcuts
    const btnBlockoutUndo = this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-blockout-undo");
    btnBlockoutUndo?.addEventListener("click", () => {
      this.undoBlockout();
    });
    const btnBlockoutRedo = this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-blockout-redo");
    btnBlockoutRedo?.addEventListener("click", () => {
      this.redoBlockout();
    });
    if (!this.onBlockoutKeyDownBound && typeof window !== "undefined") {
      this.onBlockoutKeyDownBound = (e: KeyboardEvent) => {
        if (this.activeTab !== "blockout") return;
        const target = e.target as HTMLElement | null;
        if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
        const mod = e.metaKey || e.ctrlKey;
        if (!mod) return;
        const k = e.key.toLowerCase();
        if (k === "z" && !e.shiftKey) {
          if (this.undoBlockout()) e.preventDefault();
        } else if ((k === "z" && e.shiftKey) || k === "y") {
          if (this.redoBlockout()) e.preventDefault();
        }
      };
      window.addEventListener("keydown", this.onBlockoutKeyDownBound);
    }

    // Component 1: Interproximal (instant < 0.1 ms GPU layer toggle)
    const chkProx =
      this.panelEl.querySelector<HTMLInputElement>(".bo-chk-prox");
    chkProx?.addEventListener("change", () => {
      this.pushProtocolUndoSnapshot();
      this.protocol.interproximal.enabled = chkProx.checked;
      this.handleInstantLayerToggle("interproximal");
    });

    const btnModeSingle = this.panelEl.querySelector<HTMLButtonElement>(
      ".bo-btn-wax-mode--single",
    );
    const btnModeAll = this.panelEl.querySelector<HTMLButtonElement>(
      ".bo-btn-wax-mode--all",
    );
    // Make text labels inside overlay rows clickable to toggle their switch
    this.panelEl
      .querySelectorAll<HTMLElement>(".bo-toggle-label")
      .forEach((lbl) => {
        lbl.style.cursor = "pointer";
        lbl.addEventListener("click", () => {
          const row = lbl.closest(".bo-toggle-row");
          const input = row?.querySelector<HTMLInputElement>(
            "input[type='checkbox']",
          );
          if (input) {
            input.checked = !input.checked;
            input.dispatchEvent(new Event("change", { bubbles: true }));
          }
        });
      });

    btnModeSingle?.addEventListener("click", () => {
      this.pushProtocolUndoSnapshot();
      this.protocol.singleGapFocusKey =
        this.selectedContactKey || (this.isUpper ? "11-21" : "41-31");
      this.renderUI();
      this.recomputeCurrentBlockout();
    });
    btnModeAll?.addEventListener("click", () => {
      this.pushProtocolUndoSnapshot();
      this.protocol.singleGapFocusKey = "all";
      this.renderUI();
      this.recomputeCurrentBlockout();
    });

    const rngProx =
      this.panelEl.querySelector<HTMLInputElement>(".bo-range-prox");
    rngProx?.addEventListener("pointerdown", () => {
      this.pushProtocolUndoSnapshot();
      // Pause background stage prewarming while interactively dragging so the worker stays 100% responsive
      this.cancelBackgroundPrewarm();
    });
    rngProx?.addEventListener("input", () => {
      const val = parseFloat(rngProx.value);
      this.protocol.interproximal.thicknessMm = val;
      const lbl = this.panelEl?.querySelector(".bo-val-prox");
      if (lbl) lbl.textContent = `${val.toFixed(2)} mm`;
      this.cancelBackgroundPrewarm();
      // Instant <1ms apply if this exact thickness tick is already in protocolResultCache,
      // otherwise fast 45ms latest-wins real rolling-ball compute on the cached voxel field
      // (zero fake normal-puff bloat, zero jump/shrink on release!).
      const deltas = this.stageSculptDeltas.get(this.currentStageIndex);
      if ((!deltas || deltas.size === 0) && this.protocolResultCache.has(this.buildProtocolCacheKey(this.currentStageIndex))) {
        if (this.sliderDebounceId !== null) {
          clearTimeout(this.sliderDebounceId);
          this.sliderDebounceId = null;
        }
        this.recomputeCurrentBlockoutAsync({ skipPersist: true });
      } else {
        this.scheduleRecomputeDebounced(45, true, true);
      }
    });
    rngProx?.addEventListener("change", () => {
      if (this.sliderDebounceId !== null) {
        clearTimeout(this.sliderDebounceId);
        this.sliderDebounceId = null;
      }
      this.clearStageResultsSafely(this.currentStageIndex);
      this.recomputeCurrentBlockoutAsync({ skipPersist: false });
      // Defer background prewarm by 2.4s so quick slider re-adjustments never stall behind prewarm workers
      this.scheduleBackgroundPrewarm(2400);
    });

    const chkBridgeSpaces = this.panelEl.querySelector<HTMLInputElement>(
      ".bo-chk-bridge-spaces",
    );
    chkBridgeSpaces?.addEventListener("change", () => {
      this.pushProtocolUndoSnapshot();
      this.protocol.interproximal.bridgeSpaces = chkBridgeSpaces.checked;
      this.clearStageResultsSafely();
      this.builtInterproxKey = "";
      this.recomputeCurrentBlockoutAsync();
      this.scheduleBackgroundPrewarm();
    });

    // Component 2: Gingival (instant < 0.1 ms GPU layer toggle + 60fps live relief slider)
    const chkGing =
      this.panelEl.querySelector<HTMLInputElement>(".bo-chk-ging");
    chkGing?.addEventListener("change", () => {
      this.pushProtocolUndoSnapshot();
      this.protocol.gingival.enabled = chkGing.checked;
      this.handleInstantLayerToggle("gingival");
    });

    const rngGing =
      this.panelEl.querySelector<HTMLInputElement>(".bo-range-ging");
    rngGing?.addEventListener("pointerdown", () => this.pushProtocolUndoSnapshot());
    rngGing?.addEventListener("input", () => {
      const val = parseFloat(rngGing.value);
      this.protocol.gingival.reliefMm = val;
      const lbl = this.panelEl?.querySelector(".bo-val-ging");
      if (lbl) lbl.textContent = `${val.toFixed(2)} mm`;
      this.applyLiveGingivalReliefPreview(val);
      this.scheduleRecomputeDebounced(260, true);
    });
    rngGing?.addEventListener("change", () => {
      if (this.sliderDebounceId !== null) {
        clearTimeout(this.sliderDebounceId);
        this.sliderDebounceId = null;
      }
      this.clearStageResultsSafely(this.currentStageIndex);
      this.recomputeCurrentBlockoutAsync();
      this.scheduleBackgroundPrewarm();
    });

    // Component 3: Undercut (instant < 0.1 ms GPU layer toggle + off-thread depth slider)
    const chkUc = this.panelEl.querySelector<HTMLInputElement>(".bo-chk-uc");
    chkUc?.addEventListener("change", () => {
      this.pushProtocolUndoSnapshot();
      this.protocol.undercut.enabled = chkUc.checked;
      this.handleInstantLayerToggle("undercut");
    });

    const rngUc = this.panelEl.querySelector<HTMLInputElement>(".bo-range-uc");
    rngUc?.addEventListener("pointerdown", () => this.pushProtocolUndoSnapshot());
    rngUc?.addEventListener("input", () => {
      const val = parseFloat(rngUc.value);
      this.protocol.undercut.maxDepthMm = val;
      const lbl = this.panelEl?.querySelector(".bo-val-uc");
      if (lbl) lbl.textContent = `${val.toFixed(2)} mm`;
      this.scheduleRecomputeDebounced(140, true);
    });
    rngUc?.addEventListener("change", () => {
      if (this.sliderDebounceId !== null) {
        clearTimeout(this.sliderDebounceId);
        this.sliderDebounceId = null;
      }
      this.clearStageResultsSafely(this.currentStageIndex);
      this.recomputeCurrentBlockoutAsync();
      this.scheduleBackgroundPrewarm();
    });

    // Component 4: Pull-Off Axis & Sculpt Tools
    this.panelEl
      .querySelector(".bo-btn-lock-axis")
      ?.addEventListener("click", () => {
        if (this.isPitchSetupActive) {
          this.lockPullOffAxis();
        } else {
          this.enterPitchSetupMode();
        }
      });
    this.panelEl
      .querySelector(".bo-btn-reset-axis")
      ?.addEventListener("click", () => {
        this.setPitchDeg(0, true);
        if (!this.isPitchSetupActive) {
          this.cancelBackgroundPrewarm();
          this.clearStageResultsSafely();
          this.archStageCache.delete(this.isUpper ? "upper" : "lower");
          this.protocolResultCache.clear();
          this.clearBuiltLayerKeys();
          this.setStageComputingIndicator(true);
          this.recomputeCurrentBlockoutAsync({ schedulePrewarmOnFinish: true });
          this.schedulePersistProtocol();
        }
      });
    this.panelEl
      .querySelector(".bo-btn-auto-axis")
      ?.addEventListener("click", () => void this.runAutoOptimizeAxis());
    this.panelEl
      .querySelectorAll<HTMLButtonElement>(".bo-mode-btn")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const mode = btn.dataset["mode"] as SculptMode;
          this.panelEl
            ?.querySelectorAll(".bo-mode-btn")
            .forEach((b) => b.classList.remove("bo-mode-btn--active"));
          btn.classList.add("bo-mode-btn--active");
          if (this.sculptor) {
            this.sculptor.setConfig({ mode });
          }
        });
      });

    const chkSmartSculpt =
      this.panelEl.querySelector<HTMLInputElement>(".bo-chk-smart-sculpt");
    chkSmartSculpt?.addEventListener("change", () => {
      this.sculptor?.setConfig({
        boundaryMode: chkSmartSculpt.checked ? "smart" : "freeform",
      });
    });

    const rngRadius =
      this.panelEl.querySelector<HTMLInputElement>(".bo-range-radius");
    rngRadius?.addEventListener("input", () => {
      const val = parseFloat(rngRadius.value);
      const lbl = this.panelEl?.querySelector(".bo-val-radius");
      if (lbl) lbl.textContent = `${val.toFixed(1)} mm`;
      if (this.sculptor) this.sculptor.setConfig({ radiusMm: val });
    });

    const rngStrength =
      this.panelEl.querySelector<HTMLInputElement>(".bo-range-strength");
    rngStrength?.addEventListener("input", () => {
      const val = parseFloat(rngStrength.value);
      const lbl = this.panelEl?.querySelector(".bo-val-strength");
      if (lbl) lbl.textContent = `${Math.round(val * 100)}%`;
      if (this.sculptor) this.sculptor.setConfig({ strength: val });
    });

    const btnUndo =
      this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-undo");
    btnUndo?.addEventListener("click", () => {
      if (this.sculptor?.undo()) this.updateUndoRedoButtons();
    });

    const btnRedo =
      this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-redo");
    btnRedo?.addEventListener("click", () => {
      if (this.sculptor?.redo()) this.updateUndoRedoButtons();
    });

    const btnClearSculpt =
      this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-clear-sculpt");
    btnClearSculpt?.addEventListener("click", () => {
      if (this.sculptor?.clearAllDeltas()) this.updateUndoRedoButtons();
    });

    // Component 5: Print Prep & Scale
    const rngShrink =
      this.panelEl.querySelector<HTMLInputElement>(".bo-range-shrink");
    rngShrink?.addEventListener("input", () => {
      const val = parseFloat(rngShrink.value);
      this.protocol.printPrep.shrinkageScalePercent = val;
      const lbl = this.panelEl?.querySelector(".bo-val-shrink");
      if (lbl) lbl.textContent = `${val.toFixed(1)}%`;
    });

    const btnAddHole =
      this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-add-hole");
    btnAddHole?.addEventListener("click", () => {
      // Snap bilateral suction/drain holes onto the actual arch base cut plane & posterior heels
      const baseGeom = this.getBaseGeometry();
      let holeXOffset = 18;
      let holeY = this.isUpper ? 10 : -8;
      let holeZ = -10;
      let centerX = 0;
      if (baseGeom) {
        baseGeom.computeBoundingBox();
        const box = baseGeom.boundingBox;
        if (box) {
          centerX = (box.min.x + box.max.x) * 0.5;
          const spanX = box.max.x - box.min.x;
          const spanZ = box.max.z - box.min.z;
          holeXOffset = Math.max(10, Number((spanX * 0.25).toFixed(1)));
          holeY = Number((this.isUpper ? box.max.y : box.min.y).toFixed(2));
          holeZ = Number((box.min.z + spanZ * 0.28).toFixed(1));
        }
      }
      const nDir: [number, number, number] = [0, this.isUpper ? -1 : 1, 0];
      this.protocol.printPrep.drainHoles = [
        {
          id: "hole-left",
          position: [Number((centerX - holeXOffset).toFixed(1)), holeY, holeZ],
          normal: nDir,
          diameterMm: 3.0,
        },
        {
          id: "hole-right",
          position: [Number((centerX + holeXOffset).toFixed(1)), holeY, holeZ],
          normal: nDir,
          diameterMm: 3.0,
        },
      ];
      this.renderHolesList();
      this.recomputeCurrentBlockout();
    });

    // Add Custom Contact Marker
    this.panelEl
      .querySelectorAll<HTMLButtonElement>(".bo-btn-add-contact")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          this.setAddingContactMode(!this.isAddingContactMode);
        });
      });

    // Remove Contact Marker (custom or auto-detected)
    this.panelEl
      .querySelectorAll<HTMLButtonElement>(".bo-btn-remove-contact")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          this.setRemovingContactMode(!this.isRemovingContactMode);
        });
      });

    // Rotate Selected Contact Plane (-45° to +45°)
    this.panelEl
      .querySelectorAll<HTMLInputElement>(".bo-sld-contact-rotate")
      .forEach((sld) => {
        sld.addEventListener("input", () => {
          const deg = Math.max(-45, Math.min(45, parseInt(sld.value, 10) || 0));
          const key =
            this.selectedContactKey || (this.isUpper ? "11-21" : "41-31");
          if (!this.protocol.contactRotations) {
            this.protocol.contactRotations = {};
          }
          if (deg === 0) {
            delete this.protocol.contactRotations[key];
          } else {
            this.protocol.contactRotations[key] = deg;
          }
          this.syncContactRotateUI();
          this.clearStageResultsSafely();
          this.recomputeCurrentBlockout();
        });
      });
    this.panelEl
      .querySelectorAll<HTMLButtonElement>(".bo-btn-reset-rotate")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const key =
            this.selectedContactKey || (this.isUpper ? "11-21" : "41-31");
          if (this.protocol.contactRotations?.[key] !== undefined) {
            this.pushProtocolUndoSnapshot();
            delete this.protocol.contactRotations[key];
            this.syncContactRotateUI();
            this.clearStageResultsSafely();
            this.recomputeCurrentBlockout();
          }
        });
      });

    // Copy Tuned Contact Coordinates
    this.panelEl
      .querySelectorAll<HTMLButtonElement>(".bo-btn-copy-coords")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          if (
            !this.protocol.contactOverrides ||
            Object.keys(this.protocol.contactOverrides).length === 0
          )
            return;
          const text = JSON.stringify(this.protocol.contactOverrides, null, 2);
          if (navigator.clipboard) {
            navigator.clipboard.writeText(text);
            btn.textContent = "✓ Copied!";
            setTimeout(() => {
              btn.textContent = "📋 Copy Coords";
            }, 2000);
          }
        });
      });

    // Thermoforming Pull-Off Check controls
    this.panelEl
      .querySelector(".bo-btn-recheck-pulloff")
      ?.addEventListener("click", () => this.refreshPreExportStatus());
    this.panelEl
      .querySelector<HTMLInputElement>(".bo-chk-lock-spots")
      ?.addEventListener("change", (e) => {
        this.showLockTrapPins = (e.target as HTMLInputElement).checked;
        if (this.lastPullOffReport) {
          this.renderLockTrapPins3D(this.lastPullOffReport);
        } else {
          this.clearLockTrapPins3D();
        }
      });

    // Export Buttons
    this.panelEl
      .querySelector(".bo-btn-export-stage")
      ?.addEventListener("click", () => this.exportCurrentStageStl());
    this.panelEl
      .querySelector(".bo-btn-export-all")
      ?.addEventListener("click", () => this.exportAllStagesZip());
    this.panelEl
      .querySelector(".bo-btn-export-nested")
      ?.addEventListener("click", () => this.exportNestedBuildPlateStl());

    // Batch Propagate CTA
    this.panelEl
      .querySelector(".bo-btn-propagate")
      ?.addEventListener("click", () => this.propagateToAllStages());
  }

  private getPlayPauseIconSvg(playing: boolean): string {
    return playing
      ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="none"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`
      : `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="6 4 20 12 6 20 6 4"/></svg>`;
  }

  private clearPlayWaitFallback(): void {
    if (this.playWaitFallbackTimerId !== null) {
      clearTimeout(this.playWaitFallbackTimerId);
      this.playWaitFallbackTimerId = null;
    }
  }

  private scheduleNextPlayTick(): void {
    if (!this.isPlaying) return;
    if (this.playTimeoutId !== null) {
      clearTimeout(this.playTimeoutId);
      this.playTimeoutId = null;
    }
    this.playTimeoutId = setTimeout(() => {
      this.playTimeoutId = null;
      if (!this.isPlaying) return;
      const total = this.getActiveArchStageCount();
      if (this.currentStageIndex < total - 1) {
        const nextIdx = this.currentStageIndex + 1;
        const hasWaxReady = this.stageResults.has(nextIdx);
        if (hasWaxReady) {
          // Atomic frame swap: wax is already cached so teeth + wax swap in the exact same frame
          this.setStageIndex(nextIdx);
          this.scheduleNextPlayTick();
        } else if (typeof Worker === "undefined") {
          this.setStageIndex(nextIdx);
          this.scheduleNextPlayTick();
        } else {
          // Hold current stage (teeth + wax stay locked in sync) until nextIdx wax lands, then swap atomically.
          // Restart prewarm immediately if prewarm is idle, working on the opposite arch, or didn't queue nextIdx!
          this.playWaitingForStageIdx = nextIdx;
          if (
            (this.prewarmWorkers.length === 0 && this.prewarmTimerId === null) ||
            this.prewarmPhase !== "current-arch" ||
            !this.prewarmQueuedStages.has(nextIdx)
          ) {
            this.scheduleBackgroundPrewarm(0);
          }
          // Safety deadline: never deadlock Play if a background worker drops a stage
          this.clearPlayWaitFallback();
          this.playWaitFallbackTimerId = setTimeout(() => {
            this.playWaitFallbackTimerId = null;
            if (this.isPlaying && this.playWaitingForStageIdx === nextIdx && this.isMounted) {
              this.setStageIndex(nextIdx);
            }
          }, 4500);
        }
      } else {
        this.stopPlayback();
      }
    }, 550);
  }

  public togglePlayback(play?: boolean): boolean {
    const nextState = typeof play === "boolean" ? play : !this.isPlaying;
    if (nextState) {
      const totalStages = this.getActiveArchStageCount();
      if (this.currentStageIndex >= totalStages - 1) {
        this.setStageIndex(0);
      }
      this.isPlaying = true;
      this.playWaitingForStageIdx = null;
      this.clearPlayWaitFallback();
      if (this.playIntervalId !== null) {
        clearInterval(this.playIntervalId);
        this.playIntervalId = null;
      }
      if (this.prewarmWorkers.length === 0 || this.prewarmPhase !== "current-arch") {
        this.scheduleBackgroundPrewarm(0);
      }
      this.scheduleNextPlayTick();
    } else {
      this.stopPlayback();
    }
    this.syncPlaybackUI();
    return this.isPlaying;
  }

  private stopPlayback(): void {
    const wasPlaying = this.isPlaying;
    this.isPlaying = false;
    this.playWaitingForStageIdx = null;
    this.clearPlayWaitFallback();
    if (this.playIntervalId !== null) {
      clearInterval(this.playIntervalId);
      this.playIntervalId = null;
    }
    if (this.playTimeoutId !== null) {
      clearTimeout(this.playTimeoutId);
      this.playTimeoutId = null;
    }
    this.syncPlaybackUI();
    if (wasPlaying) {
      const cur = this.stageResults.get(this.currentStageIndex);
      if (cur) this.updateMetricsDisplay(cur);
    }
  }

  private syncPlaybackUI(): void {
    const playBtn =
      this.dockEl?.querySelector<HTMLButtonElement>(".bo-dock-btn-play");
    if (!playBtn) return;
    playBtn.classList.toggle("bo-dock-btn-play--active", this.isPlaying);
    playBtn.title = this.isPlaying
      ? "Pause treatment playback"
      : "Play treatment progression";
    playBtn.setAttribute("aria-label", this.isPlaying ? "Pause" : "Play");
    playBtn.innerHTML = this.getPlayPauseIconSvg(this.isPlaying);
  }

  private bindDockEvents(): void {
    if (!this.dockEl) return;

    this.dockEl
      .querySelector(".bo-dock-btn-play")
      ?.addEventListener("click", () => {
        this.togglePlayback();
      });

    const prevBtn =
      this.dockEl.querySelector<HTMLButtonElement>(".bo-dock-step-prev");
    const nextBtn =
      this.dockEl.querySelector<HTMLButtonElement>(".bo-dock-step-next");
    const slider =
      this.dockEl.querySelector<HTMLInputElement>(".bo-dock-slider");

    prevBtn?.addEventListener("click", () => {
      if (this.isPlaying) this.stopPlayback();
      if (this.currentStageIndex > 0) {
        this.setStageIndex(this.currentStageIndex - 1);
      }
    });

    nextBtn?.addEventListener("click", () => {
      if (this.isPlaying) this.stopPlayback();
      const total = this.getActiveArchStageCount();
      if (this.currentStageIndex < total - 1) {
        this.setStageIndex(this.currentStageIndex + 1);
      }
    });

    slider?.addEventListener("input", () => {
      if (this.isPlaying) this.stopPlayback();
      const target = parseInt(slider.value, 10);
      if (!isNaN(target)) {
        this.setStageIndex(target);
      }
    });
  }

  private updateActiveTabPanes(): void {
    if (!this.panelEl) return;
    const paneBlockout = this.panelEl.querySelector(".bo-pane-blockout");
    const paneSculpt = this.panelEl.querySelector(".bo-pane-sculpt");
    const panePrep = this.panelEl.querySelector(".bo-pane-prep");
    const modeLabel = this.panelEl.querySelector(".bo-panel-mode-label");

    paneBlockout?.classList.toggle(
      "bo-pane--hidden",
      this.activeTab !== "blockout",
    );
    paneSculpt?.classList.toggle(
      "bo-pane--hidden",
      this.activeTab !== "sculpt",
    );
    panePrep?.classList.toggle("bo-pane--hidden", this.activeTab !== "prep");

    if (modeLabel) {
      if (this.activeTab === "blockout")
        modeLabel.textContent = "Step 1: Undercut Survey & Wax Blockout";
      else if (this.activeTab === "sculpt")
        modeLabel.textContent = "Step 2: Digital Wax Carver (Hot Spatula)";
      else if (this.activeTab === "prep")
        modeLabel.textContent = "Step 3: Print Prep, Drainage & STL Export";
    }

    this.panelEl
      .querySelectorAll<HTMLButtonElement>(".bo-tab")
      .forEach((btn) => {
        btn.classList.toggle(
          "bo-tab--active",
          btn.dataset["tab"] === this.activeTab,
        );
      });

    this.panelEl
      .querySelectorAll<HTMLButtonElement>(".bo-mobile-step-btn")
      .forEach((btn) => {
        btn.classList.toggle(
          "bo-mobile-step-btn--active",
          btn.dataset["tab"] === this.activeTab,
        );
      });
  }

  private syncOverlayCheckboxes(): void {
    const waxChks =
      this.container?.querySelectorAll<HTMLInputElement>(".bo-chk-wax");
    waxChks?.forEach((chk) => {
      chk.checked = this.showWaxOverlay;
    });
    const markerChks =
      this.container?.querySelectorAll<HTMLInputElement>(".bo-chk-markers");
    markerChks?.forEach((chk) => {
      chk.checked = this.showContactMarkers;
    });
    const silChks = this.container?.querySelectorAll<HTMLInputElement>(
      ".bo-chk-silhouettes",
    );
    silChks?.forEach((chk) => {
      chk.checked = this.showEmbrasureSilhouettes;
    });
    const heatChks =
      this.container?.querySelectorAll<HTMLInputElement>(".bo-chk-heatmap");
    heatChks?.forEach((chk) => {
      chk.checked = this.showHeatmap;
    });
  }

  private renderHolesList(): void {
    if (!this.panelEl) return;
    const listEl = this.panelEl.querySelector(".bo-holes-list");
    if (!listEl) return;
    listEl.innerHTML = "";

    this.protocol.printPrep.drainHoles.forEach((hole, idx) => {
      const item = document.createElement("div");
      item.className = "bo-hole-item";
      item.innerHTML = `
        <span>Hole #${idx + 1} (${hole.diameterMm.toFixed(1)} mm)</span>
        <button type="button" class="bo-hole-del">&times;</button>
      `;
      item.querySelector(".bo-hole-del")?.addEventListener("click", () => {
        this.protocol.printPrep.drainHoles.splice(idx, 1);
        this.renderHolesList();
        this.recomputeCurrentBlockout();
      });
      listEl.appendChild(item);
    });
  }

  private updateMetricsDisplay(result: StageBlockoutResult): void {
    if (result.survey) {
      const maxEls = this.container?.querySelectorAll(".bo-metric-max");
      const avgEls = this.container?.querySelectorAll(".bo-metric-avg");
      const areaEls = this.container?.querySelectorAll(".bo-metric-area");

      maxEls?.forEach((el) => {
        el.textContent = `${result.survey!.maxDepthMm.toFixed(2)} mm`;
      });
      avgEls?.forEach((el) => {
        el.textContent = `${result.survey!.avgDepthMm.toFixed(2)} mm`;
      });
      areaEls?.forEach((el) => {
        el.textContent = `${result.survey!.undercutAreaMm2.toFixed(1)} mm²`;
      });
    }

    const statusEl = this.panelEl?.querySelector<HTMLElement>(".bo-axis-status");
    if (statusEl) {
      if (result.adaptedAxis && result.stageNumber > 1) {
        const { tiltXDeg, tiltYDeg, reductionPercent } = result.adaptedAxis;
        statusEl.textContent = `Stage ${result.stageNumber} Tilt (${tiltXDeg.toFixed(1)}°, ${tiltYDeg.toFixed(1)}°) • -${reductionPercent.toFixed(1)}% undercut`;
      } else {
        const saved = this.archAxisByKey.get(this.isUpper ? "U" : "L");
        const tx = saved?.tiltX ?? this.protocol.insertionAxis.tiltX;
        const ty = saved?.tiltY ?? this.protocol.insertionAxis.tiltY;
        const pct = saved && saved.reductionPercent > 0 ? ` • -${saved.reductionPercent.toFixed(1)}% undercut` : "";
        const prefix = (saved?.locked || this.protocol.insertionAxis.locked) ? "Locked " : "";
        statusEl.textContent = `${prefix}Tilt (${tx.toFixed(1)}°, ${ty.toFixed(1)}°)${pct}`;
      }
    }

    // Populate 3D Model & Wax Fitting Inspector
    if (result.fittingSummary) {
      const summary = result.fittingSummary;
      const modelBoundsEls =
        this.container?.querySelectorAll(".bo-model-bounds");
      const waxBoundsEls = this.container?.querySelectorAll(".bo-wax-bounds");
      const waxVolEls = this.container?.querySelectorAll(".bo-wax-volume");
      const sealedEls = this.container?.querySelectorAll(".bo-contacts-sealed");
      const badgeEls = this.container?.querySelectorAll(".bo-fit-badge");
      const tableBodyEls = this.container?.querySelectorAll(
        ".bo-contacts-table-body",
      );

      const mb = summary.modelBounds;
      const modelBoundsStr = `X:[${mb.min[0].toFixed(1)}, ${mb.max[0].toFixed(1)}] Y:[${mb.min[1].toFixed(1)}, ${mb.max[1].toFixed(1)}] Z:[${mb.min[2].toFixed(1)}, ${mb.max[2].toFixed(1)}]`;
      modelBoundsEls?.forEach((el) => {
        el.textContent = modelBoundsStr;
      });

      if (summary.waxBounds) {
        const wb = summary.waxBounds;
        const waxBoundsStr = `X:[${wb.min[0].toFixed(1)}, ${wb.max[0].toFixed(1)}] Y:[${wb.min[1].toFixed(1)}, ${wb.max[1].toFixed(1)}] Z:[${wb.min[2].toFixed(1)}, ${wb.max[2].toFixed(1)}]`;
        waxBoundsEls?.forEach((el) => {
          el.textContent = waxBoundsStr;
        });
      } else {
        waxBoundsEls?.forEach((el) => {
          el.textContent = "None";
        });
      }

      waxVolEls?.forEach((el) => {
        el.textContent = `${summary.totalWaxVolumeMm3.toFixed(1)} mm³`;
      });

      const isAllSealed =
        summary.sealedContacts >= summary.totalContacts &&
        summary.totalContacts > 0;
      sealedEls?.forEach((el) => {
        el.textContent = `${summary.sealedContacts} / ${summary.totalContacts} (${isAllSealed ? "100%" : Math.round((summary.sealedContacts / Math.max(1, summary.totalContacts)) * 100) + "%"})`;
      });

      const activeSummaryContacts = this.filterActiveContacts(summary.contacts);
      badgeEls?.forEach((el) => {
        (el as HTMLElement).style.background = "#0284c7";
        el.textContent = `✓ ${activeSummaryContacts.length} Contacts Found`;
      });

      if (!this.isPlaying && tableBodyEls && activeSummaryContacts.length > 0) {
        const rowsHtml = activeSummaryContacts
          .map((c) => {
            const isTuned = Boolean(
              this.protocol.contactOverrides?.[c.contactKey],
            );
            const isSelected = c.contactKey === this.selectedContactKey;
            const sil = this.silhouettes.find(
              (s) => s.contactKey === c.contactKey,
            );
            const dimSpan = sil
              ? `<span style="color: ${isSelected ? "#fbbf24" : "#38bdf8"}; font-weight: 600;" title="Embrasure Silhouette: H=${sil.heightMm}mm, W=${sil.spanMm}mm, D=${sil.depthMm}mm">${sil.spanMm}mm <small style="color: #94a3b8; font-size: 8px;">(H:${sil.heightMm})</small></span>`
              : `${c.spanMm.toFixed(1)}mm`;
            const fitText = isTuned
              ? `<span style="color: #facc15; font-weight: 600;" title="User calibrated: [${c.contactPoint.map((v) => v.toFixed(1)).join(", ")}]">★ Tuned</span>`
              : `<span style="color: #4ade80;">✓ Auto</span>`;
            return `
            <tr class="bo-contact-row bo-contact-row-${c.contactKey}" data-contact-key="${c.contactKey}" style="cursor: pointer; transition: background 0.15s ease; border-bottom: 1px solid rgba(255,255,255,0.05); ${isSelected ? "background: rgba(56, 189, 248, 0.18); border-left: 3px solid #38bdf8;" : isTuned ? "background: rgba(250, 204, 21, 0.08);" : ""}">
              <td style="padding: 2px 4px; color: ${isSelected ? "#38bdf8" : isTuned ? "#fde047" : "#f8fafc"}; font-weight: ${isSelected ? "700" : "normal"};" title="${c.label} (Click to inspect, drag marker in 3D to tune)">${c.contactKey}${isTuned ? " ★" : ""}</td>
              <td style="padding: 2px 4px;">${dimSpan}</td>
              <td class="bo-contact-fit" style="padding: 2px 4px;">${fitText}</td>
            </tr>
          `;
          })
          .join("");
        tableBodyEls.forEach((el) => {
          el.innerHTML = rowsHtml;
          el.querySelectorAll<HTMLTableRowElement>(".bo-contact-row").forEach(
            (tr) => {
              tr.addEventListener("click", () => {
                const key = tr.getAttribute("data-contact-key");
                if (key) {
                  this.selectContact(key);
                }
              });
            },
          );
        });
      }

      const copyBtns = this.container?.querySelectorAll<HTMLButtonElement>(
        ".bo-btn-copy-coords",
      );
      const hasOverrides = Boolean(
        this.protocol.contactOverrides &&
        Object.keys(this.protocol.contactOverrides).length > 0,
      );
      copyBtns?.forEach((btn) => {
        btn.style.display = hasOverrides ? "inline-block" : "none";
      });
    }
  }

  private updateUndoRedoButtons(): void {
    if (!this.panelEl || !this.sculptor) return;
    const btnUndo =
      this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-undo");
    const btnRedo =
      this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-redo");
    const btnClear =
      this.panelEl.querySelector<HTMLButtonElement>(".bo-btn-clear-sculpt");
    if (btnUndo) btnUndo.disabled = !this.sculptor.canUndo();
    if (btnRedo) btnRedo.disabled = !this.sculptor.canRedo();
    if (btnClear) btnClear.disabled = this.sculptor.getStageDeltas().size === 0;
  }

  private updateUI(): void {
    const totalStages = this.getActiveArchStageCount();

    // Update all stage tags across panel and bottom dock
    const stageTags = this.container?.querySelectorAll(".bo-stage-tag");
    stageTags?.forEach((stageTag) => {
      if (this.currentStageIndex === 0) {
        stageTag.className = "bo-stage-tag bo-stage-tag--ref";
        stageTag.textContent = "★ Stage 1 (Reference Model)";
      } else {
        stageTag.className = "bo-stage-tag";
        stageTag.textContent = `Transitional Model (Stage ${this.currentStageIndex + 1})`;
      }
    });

    // Update dock stepper indicator, slider max/value and button disabled states
    if (this.dockEl) {
      const stageBadgeEl = this.dockEl.querySelector(".bo-dock-stage-badge");
      if (stageBadgeEl && !this.isStageComputing) {
        if (this.currentStageIndex === 0) {
          stageBadgeEl.className =
            "bo-dock-stage-badge bo-dock-stage-badge--ref";
          stageBadgeEl.textContent = "★ Ref";
        } else {
          stageBadgeEl.className = "bo-dock-stage-badge";
          stageBadgeEl.textContent = `Stage ${this.currentStageIndex + 1}/${totalStages}`;
        }
      }
      const prevBtn =
        this.dockEl.querySelector<HTMLButtonElement>(".bo-dock-step-prev");
      const nextBtn =
        this.dockEl.querySelector<HTMLButtonElement>(".bo-dock-step-next");
      if (prevBtn) prevBtn.disabled = this.currentStageIndex <= 0;
      if (nextBtn) nextBtn.disabled = this.currentStageIndex >= totalStages - 1;

      const slider =
        this.dockEl.querySelector<HTMLInputElement>(".bo-dock-slider");
      if (slider) {
        slider.max = String(Math.max(0, totalStages - 1));
        slider.value = String(this.currentStageIndex);
      }
    }

    // Update arch pill buttons
    this.container
      ?.querySelectorAll<HTMLButtonElement>(".bo-pill-btn")
      .forEach((btn) => {
        const arch = btn.dataset["arch"] === "upper";
        btn.classList.toggle("bo-pill-btn--active", arch === this.isUpper);
      });

    this.syncOverlayCheckboxes();
    this.syncContactRotateUI();
    this.updateActiveTabPanes();
    const chartKey = `${this.isUpper ? 1 : 0}:${JSON.stringify(this.protocol.undercut.perTooth)}`;
    if (chartKey !== this.lastToothChartKey) {
      this.lastToothChartKey = chartKey;
      this.renderToothChart();
    }
  }

  /**
   * Sync the Contact Plane Rotation slider & label to the currently selected contact marker.
   */
  private syncContactRotateUI(): void {
    const key = this.selectedContactKey || (this.isUpper ? "11-21" : "41-31");
    const deg = this.protocol.contactRotations?.[key] ?? 0;
    this.container?.querySelectorAll(".bo-rotate-key").forEach((el) => {
      el.textContent = key;
    });
    this.container
      ?.querySelectorAll<HTMLInputElement>(".bo-sld-contact-rotate")
      .forEach((sld) => {
        sld.value = String(deg);
      });
    this.container?.querySelectorAll(".bo-val-contact-rotate").forEach((el) => {
      el.textContent = `${deg > 0 ? "+" : ""}${deg}°`;
    });
  }

  /**
   * Filter out disabled auto contacts and deleted custom contacts so stale in-flight
   * worker results can never flash a deleted marker back into the 3D scene or contact table.
   */
  private filterActiveContacts<T extends { readonly contactKey: string }>(
    contacts: ReadonlyArray<T> | undefined,
  ): T[] {
    if (!contacts || contacts.length === 0) return [];
    const disabled = this.protocol.disabledContacts;
    const customKeys = new Set(
      (this.protocol.customContacts ?? []).map((cc) => cc.key),
    );
    return contacts.filter((c) => {
      if (disabled?.[c.contactKey]) return false;
      if (c.contactKey.startsWith("custom-") && !customKeys.has(c.contactKey)) {
        return false;
      }
      return true;
    });
  }
}
