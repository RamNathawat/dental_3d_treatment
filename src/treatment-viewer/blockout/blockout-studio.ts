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
import { computeAnatomicalColors } from "../../viewer/three-viewport";
import type { CaseManifest } from "../stage-manifest";
import { loadStageGeometries } from "../model-loader";
import {
  DEFAULT_BLOCKOUT_PROTOCOL,
  type BlockoutProtocol,
  type SculptBrushStroke,
  type SculptMode,
  type StageBlockoutResult,
} from "./types";
import { generateBlockout } from "./blockout-generator";
import { WaxSculptor, type SculptStrokeEvent } from "./wax-sculptor";
import {
  buildCombinedPrintableGeometry,
  createBatchStlZip,
  createNestedBuildPlateGeometry,
  downloadFile,
  exportBinaryStl,
  prepareGeometryForPrint,
} from "./print-prep";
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

  // Active protocol (starts on Stage 1 as the reference)
  private protocol: BlockoutProtocol = {
    insertionAxis: { x: 0, y: -1, z: 0, tiltX: 0, tiltY: 0 },
    interproximal: { enabled: true, thicknessMm: 0.6, bridgeSpaces: false },
    singleGapFocusKey: "all",
    selectedContactKey: null,
    gingival: { enabled: false, reliefMm: 0.3, excludeEdentulous: true },
    undercut: {
      enabled: false,
      maxDepthMm: 0.25,
      draftAngleDeg: 2.0,
      perTooth: {},
    },
    printPrep: {
      shrinkageScalePercent: 100.5,
      drainHoles: [],
    },
  };

  // Cache of processed stages for the current arch
  private stageResults = new Map<number, StageBlockoutResult>();
  // Distinct sculpt deltas & spatial strokes per stage
  private stageSculptDeltas = new Map<
    number,
    Map<number, [number, number, number]>
  >();
  private stageSculptStrokes = new Map<number, SculptBrushStroke[]>();

  // 3D Objects in Viewport Scene
  private threeScene: Scene | null = null;
  private threeCamera: PerspectiveCamera | null = null;
  private waxMesh: Mesh | null = null;
  private waxMaterial: MeshPhysicalMaterial;
  private sculptor: WaxSculptor | null = null;
  private contactMarkersGroup: Group | null = null;
  private embrasureSilhouettesGroup: Group | null = null;
  private showEmbrasureSilhouettes = false;
  private showContactMarkers = false;
  private selectedContactKey: string | null = null;
  private silhouettes: EmbrasureSilhouette[] = [];

  // Draggable Contact Markers Interaction
  private isAddingContactMode = false;
  private activeDraggedMarker: Mesh | null = null;
  private hoveredMarker: Mesh | null = null;
  private markerRaycaster = new Raycaster();
  private markerPointerPos = new Vector2();
  private dragFallbackPlane = new Plane();
  private dragPlaneNormal = new Vector3();
  private dragPlaneHit = new Vector3();
  private markerBoundTarget: HTMLElement | null = null;
  private onPointerMoveBound: ((e: PointerEvent) => void) | null = null;
  private onPointerDownBound: ((e: PointerEvent) => void) | null = null;
  private onPointerUpBound: ((e: PointerEvent) => void) | null = null;
  private onDblClickBound: ((e: MouseEvent) => void) | null = null;

  // UI State
  private activeTab: "blockout" | "sculpt" | "prep" = "blockout";
  private showHeatmap = false;
  private showWaxOverlay = true;
  private isPlaying = false;
  private playIntervalId: ReturnType<typeof setInterval> | null = null;
  private sliderDebounceId: ReturnType<typeof setTimeout> | null = null;
  private persistDebounceId: ReturnType<typeof setTimeout> | null = null;
  private hasMountedHydration = false;

  private onExitCallback?: () => void;
  private onStageChangeCallback?: (stageIndex: number) => void;
  private onArchChangeCallback?: (arch: "upper" | "lower") => void;
  private onTabChangeCallback?: (tab: "blockout" | "sculpt" | "prep") => void;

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

    this.threeScene = this.viewport.getThreeScene
      ? this.viewport.getThreeScene()
      : null;
    this.threeCamera = this.viewport.getThreeCamera
      ? this.viewport.getThreeCamera()
      : null;

    // Creamy satin lab-wax material (soft studio specular matching client reference)
    this.waxMaterial = new MeshPhysicalMaterial({
      color: new Color(0xffffff),
      vertexColors: true,
      roughness: 0.28,
      metalness: 0.02,
      clearcoat: 0.30,
      clearcoatRoughness: 0.22,
      sheen: 0.0,
      transparent: false,
      opacity: 1.0,
      side: DoubleSide,
      depthTest: true,
      depthWrite: true,
      polygonOffset: true,
      polygonOffsetFactor: -0.5,
      polygonOffsetUnits: -1.0,
    });
  }

  public mount(container: HTMLElement): void {
    this.container = container;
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
      this.loadCurrentStageBlockout();
    } catch (e) {
      console.warn("loadCurrentStageBlockout warning:", e);
    }
  }

  public unmount(): void {
    this.stopPlayback();
    if (this.sliderDebounceId !== null) {
      clearTimeout(this.sliderDebounceId);
      this.sliderDebounceId = null;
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
    if (this.waxMesh) {
      if (this.waxMesh.parent) {
        this.waxMesh.parent.remove(this.waxMesh);
      } else if (this.threeScene) {
        this.threeScene.remove(this.waxMesh);
      }
      this.waxMesh.geometry.dispose();
      this.waxMesh = null;
    }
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
    if (this.waxMesh) {
      this.waxMesh.visible = this.showWaxOverlay;
    }
    if (this.contactMarkersGroup) {
      this.contactMarkersGroup.visible = this.showContactMarkers;
    }
    if (this.embrasureSilhouettesGroup) {
      this.embrasureSilhouettesGroup.visible =
        this.showWaxOverlay && this.showEmbrasureSilhouettes;
    }
    this.syncOverlayCheckboxes();
    return this.showWaxOverlay;
  }

  public toggleEmbrasureSilhouettes(show?: boolean): boolean {
    this.showEmbrasureSilhouettes =
      typeof show === "boolean" ? show : !this.showEmbrasureSilhouettes;
    if (this.embrasureSilhouettesGroup) {
      this.embrasureSilhouettesGroup.visible =
        this.showEmbrasureSilhouettes && this.showWaxOverlay;
    }
    this.syncOverlayCheckboxes();
    return this.showEmbrasureSilhouettes;
  }

  public toggleContactMarkers(show?: boolean): boolean {
    this.showContactMarkers =
      typeof show === "boolean" ? show : !this.showContactMarkers;
    if (this.contactMarkersGroup) {
      this.contactMarkersGroup.visible = this.showContactMarkers;
    }
    this.syncOverlayCheckboxes();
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

    const focusPill = this.container?.querySelector(".bo-wax-focus-pill");
    if (focusPill && this.protocol.singleGapFocusKey !== "all" && key) {
      focusPill.innerHTML = `Active Focus: <strong style="color:#facc15;">${key}</strong> <span style="color:#64748b;">(Click any row or 3D sphere to inspect another gap)</span>`;
    }

    this.protocol.selectedContactKey = key;
    if (this.protocol.singleGapFocusKey !== "all" && key) {
      if (this.protocol.singleGapFocusKey !== key) {
        this.protocol.singleGapFocusKey = key;
        this.recomputeCurrentBlockout();
      }
    } else if (key) {
      this.recomputeCurrentBlockout();
    }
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

  public setArch(arch: "upper" | "lower"): void {
    if ((arch === "upper") === this.isUpper) return;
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
    this.protocol.insertionAxis.y = this.isUpper ? -1 : 1;
    this.stageResults.clear();
    this.stageSculptDeltas.clear();
    this.stageSculptStrokes.clear();
    if (this.waxMesh && this.waxMesh.parent) {
      this.waxMesh.parent.remove(this.waxMesh);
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
    this.loadCurrentStageBlockout();
    this.updateUI();
  }

  public setStageIndex(index: number): void {
    if (index === this.currentStageIndex) return;
    this.currentStageIndex = index;
    this.loadCurrentStageBlockout();
    this.updateUI();
    if (this.onStageChangeCallback) {
      this.onStageChangeCallback(index);
    }
  }

  private initWaxMesh(): void {
    if (!this.threeScene) return;
    const geom = new BufferGeometry();
    this.waxMesh = new Mesh(geom, this.waxMaterial);
    this.waxMesh.name = "digital-wax-overlay";
    this.waxMesh.renderOrder = 20;
    this.threeScene.add(this.waxMesh);
    this.sculptor?.setSecondaryMesh(this.waxMesh);
  }

  private initSculptor(): void {
    if (!this.threeScene || !this.threeCamera || !this.container) return;
    const domEl = this.container.querySelector("canvas") || this.container;

    this.sculptor = new WaxSculptor(
      this.threeScene,
      this.threeCamera,
      domEl as HTMLElement,
      {
        onStrokeFinished: (evt: SculptStrokeEvent) => {
          this.stageSculptDeltas.set(this.currentStageIndex, evt.deltas);
          if (evt.strokes) {
            this.stageSculptStrokes.set(this.currentStageIndex, evt.strokes);
          }
          this.recomputeCurrentBlockout();
          this.updateUndoRedoButtons();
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
          const badge = this.panelEl.querySelector<HTMLElement>(".bo-sculpt-status-pill");
          if (badge) {
            badge.textContent =
              cfg.mode === "off"
                ? "Mode: Orbit Camera (Hold Alt + Drag to Draw)"
                : `Active Brush: ${cfg.mode === "add" ? "+ Add Wax" : cfg.mode === "remove" ? "- Carve Wax" : "~ Smooth"} (Drag on Teeth)`;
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
    this.sculptor.setConfig({ radiusMm: 1.6, strength: 0.65 });
    this.sculptor.setSculptTabActive(this.activeTab === "sculpt");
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
        } else {
          (pos as any).array.set(geom.userData.pristinePositions);
          pos.needsUpdate = true;
        }
      }
    }
    return geom;
  }

  public reloadCurrentStage(): void {
    this.stageResults.delete(this.currentStageIndex);
    this.loadCurrentStageBlockout();
    this.updateUI();
  }

  private loadCurrentStageBlockout(): void {
    const baseGeom = this.getBaseGeometry();
    if (!baseGeom) return;

    const stageNum = this.currentStageIndex + 1;
    const stageId = `stage-${String(stageNum).padStart(2, "0")}`;

    let result = this.stageResults.get(this.currentStageIndex);
    if (!result) {
      const deltas = this.stageSculptDeltas.get(this.currentStageIndex);
      const strokes = this.stageSculptStrokes.get(this.currentStageIndex);
      result = generateBlockout(
        baseGeom,
        this.isUpper,
        this.protocol,
        stageNum,
        stageId,
        deltas,
        { skipMergedGeometry: true, sculptStrokes: strokes },
      );
      this.stageResults.set(this.currentStageIndex, result);
    }

    this.applyResultTo3D(result);
  }

  private scheduleRecomputeDebounced(delayMs = 60): void {
    if (this.sliderDebounceId !== null) {
      clearTimeout(this.sliderDebounceId);
    }
    this.sliderDebounceId = setTimeout(() => {
      this.sliderDebounceId = null;
      this.recomputeCurrentBlockout();
    }, delayMs);
  }

  private isWaxGeomCachedElsewhere(geom: BufferGeometry): boolean {
    for (const res of this.stageResults.values()) {
      if (res.waxGeometry === geom) return true;
    }
    return false;
  }

  private recomputeCurrentBlockout(): void {
    const baseGeom = this.getBaseGeometry();
    if (!baseGeom) return;

    const stageNum = this.currentStageIndex + 1;
    const stageId = `stage-${String(stageNum).padStart(2, "0")}`;
    const deltas = this.stageSculptDeltas.get(this.currentStageIndex);
    const strokes = this.stageSculptStrokes.get(this.currentStageIndex);

    const result = generateBlockout(
      baseGeom,
      this.isUpper,
      this.protocol,
      stageNum,
      stageId,
      deltas,
      { skipMergedGeometry: true, sculptStrokes: strokes },
    );
    this.stageResults.set(this.currentStageIndex, result);
    this.applyResultTo3D(result);
    if (this.hasMountedHydration) {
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
    return {
      ...this.protocol,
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
    return this.persistProtocolNow();
  }

  public async resetProtocol(): Promise<"cloud" | "local"> {
    if (this.persistDebounceId !== null) {
      clearTimeout(this.persistDebounceId);
      this.persistDebounceId = null;
    }

    this.protocol = {
      ...DEFAULT_BLOCKOUT_PROTOCOL,
      insertionAxis: { ...DEFAULT_BLOCKOUT_PROTOCOL.insertionAxis },
      interproximal: { ...DEFAULT_BLOCKOUT_PROTOCOL.interproximal },
      gingival: { ...DEFAULT_BLOCKOUT_PROTOCOL.gingival },
      undercut: { ...DEFAULT_BLOCKOUT_PROTOCOL.undercut, perTooth: {} },
      printPrep: { ...DEFAULT_BLOCKOUT_PROTOCOL.printPrep, drainHoles: [] },
    };
    this.stageSculptDeltas.clear();
    this.stageSculptStrokes.clear();
    this.stageResults.clear();
    this.selectedContactKey = null;
    this.manifest.blockoutProtocol = undefined;

    const stageId = `stage-${String(this.currentStageIndex + 1).padStart(2, "0")}`;
    this.sculptor?.setStageDeltas(stageId, undefined, false, []);
    this.updateUndoRedoButtons();
    this.syncOverlayCheckboxes();
    this.renderToothChart();
    this.renderHolesList();
    this.recomputeCurrentBlockout();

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
    }

    const caseId = this.manifest.caseId;
    if (caseId && typeof window !== "undefined") {
      try {
        localStorage.removeItem(`dental_blockout_${caseId}`);
      } catch {}
    }
    if (caseId && typeof fetch === "function") {
      try {
        const res = await fetch(`/api/cases/${encodeURIComponent(caseId)}/blockout`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ blockoutProtocol: null }),
        });
        if (res.ok) return "cloud";
      } catch {}
    }
    return "local";
  }

  private async persistProtocolNow(): Promise<"cloud" | "local"> {
    const caseId = this.manifest.caseId;
    if (!caseId) return "local";
    const payload = this.buildSerializableProtocol();
    this.manifest.blockoutProtocol = payload;

    if (typeof window !== "undefined") {
      try {
        localStorage.setItem(`dental_blockout_${caseId}`, JSON.stringify(payload));
      } catch {}
    }

    if (typeof fetch === "function") {
      try {
        const res = await fetch(`/api/cases/${encodeURIComponent(caseId)}/blockout`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ blockoutProtocol: payload }),
        });
        if (res.ok) return "cloud";
      } catch {}
    }
    return "local";
  }

  private applyResultTo3D(result: StageBlockoutResult): void {
    const layerMesh = this.viewport.getLayerMesh
      ? this.viewport.getLayerMesh(this.getLayerId())
      : null;
    if (layerMesh) {
      layerMesh.visible = true;
    }

    // 1. Digital Wax Overlay Mesh (attached directly to active arch layer mesh so it inherits separation lift & transforms)
    if (this.waxMesh) {
      if (layerMesh && this.waxMesh.parent !== layerMesh) {
        if (this.waxMesh.parent) {
          this.waxMesh.parent.remove(this.waxMesh);
        }
        layerMesh.add(this.waxMesh);
        this.waxMesh.position.set(0, 0, 0);
        this.waxMesh.rotation.set(0, 0, 0);
        this.waxMesh.scale.set(1, 1, 1);
      }
      if (this.showWaxOverlay && result.waxGeometry) {
        if (
          this.waxMesh.geometry !== result.waxGeometry &&
          !this.isWaxGeomCachedElsewhere(this.waxMesh.geometry)
        ) {
          this.waxMesh.geometry.dispose();
        }
        this.waxMesh.geometry = result.waxGeometry;
        this.waxMesh.visible = true;
      } else {
        this.waxMesh.visible = false;
      }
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

    // Dispose old markers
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
      result.fittingSummary?.contacts &&
      result.fittingSummary.contacts.length > 0
    ) {
      const markerGeom = new SphereGeometry(0.46, 16, 16);
      const activeFocus =
        this.selectedContactKey || (this.isUpper ? "11-21" : "41-31");

      for (const c of result.fittingSummary.contacts) {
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

    // 4. Base Mesh Shading (Heatmap or Anatomical)
    if (baseGeom) {
      if (this.showHeatmap && result.survey) {
        baseGeom.setAttribute(
          "color",
          new BufferAttribute(result.survey.heatmapColors, 3),
        );
        if (baseGeom.attributes["color"]) {
          baseGeom.attributes["color"].needsUpdate = true;
        }
        if (layerMesh && layerMesh.material instanceof MeshStandardMaterial) {
          layerMesh.material.vertexColors = true;
          layerMesh.material.needsUpdate = true;
        }
      } else {
        this.restoreBaseColors();
      }
    }

    // 3. Connect target mesh to sculptor (preserve undo/redo history on same-stage recompute)
    if (this.sculptor && layerMesh) {
      this.sculptor.setTargetMesh(layerMesh, result.stageId);
      this.sculptor.setSecondaryMesh(this.waxMesh);
      this.sculptor.setStageDeltas(
        result.stageId,
        result.sculptDeltas,
        true,
        this.stageSculptStrokes.get(this.currentStageIndex),
      );
      this.updateUndoRedoButtons();
    }

    this.updateMetricsDisplay(result);
  }

  private restoreBaseColors(): void {
    const baseGeom = this.getBaseGeometry();
    if (!baseGeom) return;
    const pos = baseGeom.getAttribute("position");
    const posCount = pos ? pos.count : 0;

    if (
      baseGeom.userData.baseColors instanceof BufferAttribute &&
      baseGeom.userData.baseColors.count === posCount
    ) {
      baseGeom.setAttribute("color", baseGeom.userData.baseColors.clone());
    } else {
      const currentColor = baseGeom.getAttribute("color");
      if (
        currentColor &&
        currentColor.count === posCount &&
        !this.showHeatmap
      ) {
        baseGeom.userData.baseColors = currentColor.clone();
      } else {
        computeAnatomicalColors(
          baseGeom,
          this.isUpper ? "Upper Jaw" : "Lower Jaw",
        );
        if (baseGeom.getAttribute("color")) {
          baseGeom.userData.baseColors = baseGeom
            .getAttribute("color")!
            .clone();
        }
      }
    }
    if (baseGeom.attributes["color"]) {
      baseGeom.attributes["color"].needsUpdate = true;
    }
    const layerMesh = this.viewport.getLayerMesh
      ? this.viewport.getLayerMesh(this.getLayerId())
      : null;
    if (layerMesh) {
      layerMesh.visible = true;
      if (layerMesh.material instanceof MeshStandardMaterial) {
        layerMesh.material.vertexColors = Boolean(
          baseGeom.getAttribute("color"),
        );
        layerMesh.material.needsUpdate = true;
      }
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

      // While dragging: snap sphere onto enamel surface, or glide across open diastema gaps via camera plane
      const layerMesh = this.viewport.getLayerMesh
        ? this.viewport.getLayerMesh(this.getLayerId())
        : null;
      let worldPoint: Vector3 | null = null;
      if (layerMesh) {
        const hits = this.markerRaycaster.intersectObject(layerMesh, false);
        if (hits.length > 0 && hits[0]) {
          worldPoint = hits[0].point.clone();
        }
      }
      if (!worldPoint) {
        const worldMarkerPos = this.activeDraggedMarker.getWorldPosition(new Vector3());
        camera.getWorldDirection(this.dragPlaneNormal).negate();
        this.dragFallbackPlane.setFromNormalAndCoplanarPoint(this.dragPlaneNormal, worldMarkerPos);
        if (this.markerRaycaster.ray.intersectPlane(this.dragFallbackPlane, this.dragPlaneHit)) {
          worldPoint = this.dragPlaneHit.clone();
        }
      }
      if (worldPoint) {
        if (this.activeDraggedMarker.parent) {
          this.activeDraggedMarker.parent.worldToLocal(worldPoint);
        }
        this.activeDraggedMarker.position.copy(worldPoint);
        domEl.style.cursor = "grabbing";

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
        }
        if (domEl.style.cursor === "grab") {
          domEl.style.cursor = "default";
        }
      }
    }
  }

  private handleMarkerPointerDown(e: PointerEvent): void {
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

          const existing = this.protocol.customContacts ?? [];
          const archTag: "upper" | "lower" = this.isUpper ? "upper" : "lower";
          const prefix = this.isUpper ? "UC" : "LC";
          let nextIdx = existing.filter((c) => c.arch === archTag).length + 1;
          while (existing.some((c) => c.key === `${prefix}${nextIdx}`)) nextIdx++;
          const key = `${prefix}${nextIdx}`;
          const pos: [number, number, number] = [
            parseFloat(pt.x.toFixed(2)),
            parseFloat(pt.y.toFixed(2)),
            parseFloat(pt.z.toFixed(2)),
          ];

          this.protocol.customContacts = [
            ...existing,
            { key, position: pos, label: `Custom ${this.isUpper ? "Upper" : "Lower"} ${nextIdx}`, arch: archTag },
          ];
          this.setAddingContactMode(false);
          this.selectedContactKey = key;
          this.stageResults.clear();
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

    if (hits.length > 0 && hits[0]) {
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

      const hitMarker = hits[0].object as Mesh;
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
      (liveMarker.material as MeshStandardMaterial).color.set(0xff9900);
      (liveMarker.material as MeshStandardMaterial).emissive.set(0xff5500);
      domEl.style.cursor = "grabbing";

      try {
        domEl.setPointerCapture(e.pointerId);
      } catch {}
    }
  }

  private handleMarkerPointerUp(e: PointerEvent): void {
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
    if (key) {
      const pos = this.activeDraggedMarker.position;
      const newPos: [number, number, number] = [
        parseFloat(pos.x.toFixed(2)),
        parseFloat(pos.y.toFixed(2)),
        parseFloat(pos.z.toFixed(2)),
      ];

      if (!this.protocol.contactOverrides) {
        this.protocol.contactOverrides = {};
      }
      this.protocol.contactOverrides[key] = newPos;

      console.log(
        `%c[Clinical Blockout] Contact override saved: %c${key} %c-> [${newPos.join(", ")}]`,
        "color: #e58189; font-weight: bold;",
        "color: #facc15; font-weight: bold;",
        "color: #fda4af;",
      );

      // Invalidate cached results so all stages adopt the calibrated contact point
      this.stageResults.clear();
      this.recomputeCurrentBlockout();
    }

    if (domEl) {
      domEl.style.cursor = "default";
    }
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
        this.protocol.customContacts = (
          this.protocol.customContacts ?? []
        ).filter((c) => c.key !== key);
        if (this.protocol.contactOverrides?.[key]) {
          delete this.protocol.contactOverrides[key];
        }
        this.stageResults.clear();
        this.recomputeCurrentBlockout();
      } else if (
        this.protocol.contactOverrides &&
        this.protocol.contactOverrides[key]
      ) {
        delete this.protocol.contactOverrides[key];
        console.log(
          `[Clinical Blockout] Reset contact override for ${key} to auto-detected position`,
        );
        this.stageResults.clear();
        this.recomputeCurrentBlockout();
      }
    }
  }

  private setAddingContactMode(enabled: boolean): void {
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

    const totalStages = this.manifest.treatmentStages.length;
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
      const refStrokes = this.stageSculptStrokes.get(srcIdx);
      // Clear downstream stage caches so they regenerate with approved protocol (+ current stage's spatial sculpt edits)
      for (let i = 0; i < totalStages; i++) {
        if (i === srcIdx) continue;
        const pct = `${((i + 1) / totalStages) * 100}%`;
        const text = `Processing Stage ${i + 1} of ${totalStages}...`;
        progressBars?.forEach((b) => (b.style.width = pct));
        progressLabels?.forEach((l) => (l.textContent = text));

        // Small yield so browser UI stays responsive
        await new Promise((r) => setTimeout(r, 40));

        if (refStrokes && refStrokes.length > 0) {
          this.stageSculptStrokes.set(i, refStrokes.map((s) => ({ ...s })));
        } else {
          this.stageSculptStrokes.delete(i);
        }
        this.stageSculptDeltas.delete(i);
        // Note: For full batch slicing, stage geometries are processed using the approved protocol
        this.stageResults.delete(i);
      }

      await this.persistProtocolNow();

      progressLabels?.forEach((l) => {
        l.textContent = `✓ Protocol applied to all ${totalStages} transitional stages!`;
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
    this.stageResults.set(stageIdx, full);
    return full;
  }

  private async collectAllStageBlockoutsForExport(
    labelPrefix: string,
  ): Promise<StageBlockoutResult[]> {
    const list: StageBlockoutResult[] = [];
    const total = this.manifest.treatmentStages.length;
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
              const rawArch = this.isUpper
                ? loaded.geometries.upper
                : loaded.geometries.lower;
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
          this.stageResults.set(i, res);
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

  private async exportCurrentStageStl(): Promise<void> {
    const result = this.ensureMergedGeometry(
      this.currentStageIndex,
      this.stageResults.get(this.currentStageIndex),
    );
    if (!result) return;

    const raw = buildCombinedPrintableGeometry(result);
    const prep = prepareGeometryForPrint(raw, this.protocol.printPrep);
    const pad = String(this.currentStageIndex + 1).padStart(2, "0");
    const patientName = this.manifest.patientName ?? this.manifest.caseId;
    const filename = `${patientName}_${this.isUpper ? "Upper" : "Lower"}_Stage_${pad}_Blocked.stl`;

    const bytes = exportBinaryStl(prep, filename);
    downloadFile(bytes, filename);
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
      this.selectedContactKey || (this.isUpper ? "11-21" : "41-31");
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
          <span class="bo-metric-label">Avg Retention</span>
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
                  <button type="button" class="bo-btn-copy-coords" style="display: none; background: rgba(250,204,21,0.15); border: 1px solid rgba(250,204,21,0.3); color: #fde047; border-radius: 3px; font-size: 9px; padding: 2px 6px; cursor: pointer;">📋 Copy Coords</button>
                </div>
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
            <p class="bo-desc">Sculpt custom relief along tooth walls or hold <kbd>Alt</kbd> to draw without rotating the camera.</p>
            <div class="bo-brush-modes">
              <button type="button" class="bo-mode-btn bo-mode-btn--active" data-mode="off">Off (Rotate)</button>
              <button type="button" class="bo-mode-btn" data-mode="add">+ Add Wax</button>
              <button type="button" class="bo-mode-btn" data-mode="remove">- Carve Wax</button>
              <button type="button" class="bo-mode-btn" data-mode="smooth">~ Smooth</button>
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
    const totalStages = this.manifest.treatmentStages.length || 1;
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

    this.container.appendChild(panel);
    this.container.appendChild(dock);
    this.container.appendChild(expandPill);
    this.bindPanelEvents();
    this.bindDockEvents();
    this.renderToothChart();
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
        this.renderToothChart();
        this.recomputeCurrentBlockout();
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
      this.stageResults.clear();
      this.recomputeCurrentBlockout();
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

    // Component 1: Interproximal
    const chkProx =
      this.panelEl.querySelector<HTMLInputElement>(".bo-chk-prox");
    chkProx?.addEventListener("change", () => {
      this.protocol.interproximal.enabled = chkProx.checked;
      this.recomputeCurrentBlockout();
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
      this.protocol.singleGapFocusKey =
        this.selectedContactKey || (this.isUpper ? "11-21" : "41-31");
      this.renderUI();
      this.recomputeCurrentBlockout();
    });
    btnModeAll?.addEventListener("click", () => {
      this.protocol.singleGapFocusKey = "all";
      this.renderUI();
      this.recomputeCurrentBlockout();
    });

    const rngProx =
      this.panelEl.querySelector<HTMLInputElement>(".bo-range-prox");
    rngProx?.addEventListener("input", () => {
      const val = parseFloat(rngProx.value);
      this.protocol.interproximal.thicknessMm = val;
      const lbl = this.panelEl?.querySelector(".bo-val-prox");
      if (lbl) lbl.textContent = `${val.toFixed(2)} mm`;
      this.scheduleRecomputeDebounced();
    });

    const chkBridgeSpaces = this.panelEl.querySelector<HTMLInputElement>(
      ".bo-chk-bridge-spaces",
    );
    chkBridgeSpaces?.addEventListener("change", () => {
      this.protocol.interproximal.bridgeSpaces = chkBridgeSpaces.checked;
      this.stageResults.clear();
      this.recomputeCurrentBlockout();
    });

    // Component 2: Gingival
    const chkGing =
      this.panelEl.querySelector<HTMLInputElement>(".bo-chk-ging");
    chkGing?.addEventListener("change", () => {
      this.protocol.gingival.enabled = chkGing.checked;
      this.recomputeCurrentBlockout();
    });

    const rngGing =
      this.panelEl.querySelector<HTMLInputElement>(".bo-range-ging");
    rngGing?.addEventListener("input", () => {
      const val = parseFloat(rngGing.value);
      this.protocol.gingival.reliefMm = val;
      const lbl = this.panelEl?.querySelector(".bo-val-ging");
      if (lbl) lbl.textContent = `${val.toFixed(2)} mm`;
      this.scheduleRecomputeDebounced();
    });

    // Component 3: Undercut
    const chkUc = this.panelEl.querySelector<HTMLInputElement>(".bo-chk-uc");
    chkUc?.addEventListener("change", () => {
      this.protocol.undercut.enabled = chkUc.checked;
      this.recomputeCurrentBlockout();
    });

    const rngUc = this.panelEl.querySelector<HTMLInputElement>(".bo-range-uc");
    rngUc?.addEventListener("input", () => {
      const val = parseFloat(rngUc.value);
      this.protocol.undercut.maxDepthMm = val;
      const lbl = this.panelEl?.querySelector(".bo-val-uc");
      if (lbl) lbl.textContent = `${val.toFixed(2)} mm`;
      this.scheduleRecomputeDebounced();
    });

    // Component 4: Sculpt Tools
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

  public togglePlayback(play?: boolean): boolean {
    const nextState = typeof play === "boolean" ? play : !this.isPlaying;
    if (nextState) {
      const totalStages = this.manifest.treatmentStages.length || 1;
      if (this.currentStageIndex >= totalStages - 1) {
        this.setStageIndex(0);
      }
      this.isPlaying = true;
      if (this.playIntervalId !== null) clearInterval(this.playIntervalId);
      this.playIntervalId = setInterval(() => {
        const total = this.manifest.treatmentStages.length || 1;
        if (this.currentStageIndex < total - 1) {
          this.setStageIndex(this.currentStageIndex + 1);
        } else {
          this.stopPlayback();
        }
      }, 900);
    } else {
      this.stopPlayback();
    }
    this.syncPlaybackUI();
    return this.isPlaying;
  }

  private stopPlayback(): void {
    this.isPlaying = false;
    if (this.playIntervalId !== null) {
      clearInterval(this.playIntervalId);
      this.playIntervalId = null;
    }
    this.syncPlaybackUI();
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
      const total = this.manifest.treatmentStages.length;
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

      badgeEls?.forEach((el) => {
        (el as HTMLElement).style.background = "#0284c7";
        el.textContent = `✓ ${summary.contacts.length} Contacts Found`;
      });

      if (tableBodyEls && summary.contacts.length > 0) {
        const rowsHtml = summary.contacts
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
    const totalStages = this.manifest.treatmentStages.length || 1;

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

    // Update dock stepper indicator, slider and button disabled states
    if (this.dockEl) {
      const stageBadgeEl = this.dockEl.querySelector(".bo-dock-stage-badge");
      if (stageBadgeEl) {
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
    this.updateActiveTabPanes();
    this.renderToothChart();
  }
}
