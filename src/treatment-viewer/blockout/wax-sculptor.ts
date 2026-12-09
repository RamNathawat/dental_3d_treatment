/**
 * 3D Interactive Digital Wax Carver (Sculpting Engine).
 *
 * Implements the digital analogue of the laboratory wax spatula:
 * - Add Wax: Deposits material outward along local surface normals.
 * - Carve / Scrape Wax: Shaves material down toward base dental envelope.
 * - Smooth Wax: Laplacian relaxation for seamless thermoforming transitions.
 *
 * Supports desktop mouse and mobile touch interaction with undo/redo history.
 */

import {
  BufferGeometry,
  Color,
  LineBasicMaterial,
  LineLoop,
  Mesh,
  PerspectiveCamera,
  Raycaster,
  RingGeometry,
  Scene,
  Vector2,
  Vector3,
} from "three";
import { enableAcceleratedRaycast } from "../../viewer/mesh-bvh";
import type {
  SculptBoundaryContext,
  SculptBoundaryMode,
  SculptBrushStroke,
  SculptConfig,
} from "./types";

export interface SmartPocketPreview {
  readonly kind: "contact" | "undercut" | "none";
  readonly label: string;
  readonly contactKey?: string;
  readonly vertices?: ReadonlySet<number>;
  readonly mode: "add" | "remove" | "smooth";
}

interface ResolvedSmartPocket {
  readonly kind: "contact" | "undercut" | "none";
  readonly label: string;
  readonly contactKey?: string;
  readonly contact?: SculptBoundaryContext["contacts"][number];
  readonly contactFrame?: {
    readonly cx: number;
    readonly cy: number;
    readonly cz: number;
    readonly tx: number;
    readonly tz: number;
    readonly bx: number;
    readonly bz: number;
    readonly uLimit: number;
    readonly hTop: number;
    readonly hBot: number;
  };
  readonly coreVerts?: Set<number>;
  readonly rimVerts?: Set<number>;
  readonly previewVerts?: Set<number>;
}

export interface SculptStrokeEvent {
  stageId: string;
  affectedVerticesCount: number;
  deltas: Map<number, [number, number, number]>;
  strokes?: SculptBrushStroke[];
  isLivePreview?: boolean;
  hitLocalPoint?: [number, number, number];
  /** Local-space direction from hit point toward camera so Carve never pushes back walls forward. */
  hitLocalNormal?: [number, number, number];
  brushMode?: "add" | "remove" | "smooth";
  brushRadiusMm?: number;
  strokeVertices?: ReadonlySet<number>;
  lockedContactKey?: string;
  smartBounded?: boolean;
}

export interface WaxSculptorCallbacks {
  onStrokeFinished?: (evt: SculptStrokeEvent) => void;
  onOrbitLockChange?: (locked: boolean) => void;
  onConfigSync?: (config: SculptConfig) => void;
  onSmartPocketChange?: (preview: SmartPocketPreview | null) => void;
  onShortcutUndo?: () => boolean;
  onShortcutRedo?: () => boolean;
  onRenderNeeded?: () => void;
}

export class WaxSculptor {
  private config: SculptConfig = {
    mode: "off",
    radiusMm: 3.5,
    strength: 0.5,
    boundaryMode: "smart",
  };

  private scene: Scene;
  private camera: PerspectiveCamera;
  private domElement: HTMLElement;
  private targetMesh: Mesh | null = null;
  private secondaryMesh: Mesh | null = null;
  private secondaryMeshes: Mesh[] = [];
  private baseGeometry: BufferGeometry | null = null;

  // Active stage deltas, spatial strokes, and undo/redo stacks
  private currentStageId = "stage-01";
  private activeDeltas = new Map<number, [number, number, number]>();
  private spatialStrokes: SculptBrushStroke[] = [];
  private undoStack: Array<Map<number, [number, number, number]>> = [];
  private redoStack: Array<Map<number, [number, number, number]>> = [];
  private undoStrokesStack: SculptBrushStroke[][] = [];
  private redoStrokesStack: SculptBrushStroke[][] = [];

  // Modifier keys for ergonomic CAD combo controls (Alt+Draw, Shift+Smooth)
  private isSculptTabActive = false;
  private lastActiveBrush: "add" | "remove" | "smooth" = "add";
  private altHeld = false;
  private shiftHeld = false;
  private orbitLocked = false;

  // 3D Cursor Indicator
  private cursorRing: LineLoop | null = null;
  private raycaster = new Raycaster();
  private pointerPos = new Vector2();
  private isPointerDown = false;
  private hasStrokeModified = false;
  private strokeStrokeMode: "add" | "remove" | "smooth" = "add";
  private strokeAffectedVerts = new Set<number>();
  private rafMoveId: number | null = null;
  private pendingMoveEvent: PointerEvent | null = null;
  private activeTouchPointers = new Set<number>();
  private strokeStartTimeMs = 0;
  private suppressTouchUntilAllUp = false;

  // Lazy 3D spatial hash grid for O(1) brush vertex lookup instead of scanning 100k+ vertices
  private readonly VERTEX_GRID_CELL = 2.5;
  private vertexGridGeom: BufferGeometry | null = null;
  private vertexGrid = new Map<number, number[]>();
  private readonly tmpZAxis = new Vector3(0, 0, 1);
  private readonly tmpWorldNorm = new Vector3();

  // Smart Undercut Boundary context & active pocket lock
  private boundaryContext: SculptBoundaryContext | null = null;
  private activeSmartPocket: ResolvedSmartPocket | null = null;
  private lastHoverPocketTime = 0;
  private lastHoverKey = "";

  private onStrokeFinished?: (evt: SculptStrokeEvent) => void;
  private onOrbitLockChange?: (locked: boolean) => void;
  private onConfigSync?: (config: SculptConfig) => void;
  private onSmartPocketChange?: (preview: SmartPocketPreview | null) => void;
  private onShortcutUndo?: () => boolean;
  private onShortcutRedo?: () => boolean;
  private onRenderNeeded?: () => void;

  constructor(
    scene: Scene,
    camera: PerspectiveCamera,
    domElement: HTMLElement,
    onStrokeFinishedOrCallbacks?:
      | ((evt: SculptStrokeEvent) => void)
      | WaxSculptorCallbacks,
  ) {
    this.scene = scene;
    this.camera = camera;
    this.domElement = domElement;
    if (typeof onStrokeFinishedOrCallbacks === "function") {
      this.onStrokeFinished = onStrokeFinishedOrCallbacks;
    } else if (onStrokeFinishedOrCallbacks) {
      this.onStrokeFinished = onStrokeFinishedOrCallbacks.onStrokeFinished;
      this.onOrbitLockChange = onStrokeFinishedOrCallbacks.onOrbitLockChange;
      this.onConfigSync = onStrokeFinishedOrCallbacks.onConfigSync;
      this.onSmartPocketChange = onStrokeFinishedOrCallbacks.onSmartPocketChange;
      this.onShortcutUndo = onStrokeFinishedOrCallbacks.onShortcutUndo;
      this.onShortcutRedo = onStrokeFinishedOrCallbacks.onShortcutRedo;
      this.onRenderNeeded = onStrokeFinishedOrCallbacks.onRenderNeeded;
    }

    this.createCursorRing();
    this.bindEvents();
  }

  public setSculptTabActive(active: boolean): void {
    this.isSculptTabActive = active;
    if (!active) {
      this.altHeld = false;
      this.shiftHeld = false;
      if (this.cursorRing) this.cursorRing.visible = false;
      this.updateOrbitLock(false);
    } else {
      this.syncCursorAppearance();
      this.updateOrbitLock(this.shouldLockOrbitForAlt());
    }
  }

  public isAltQuickDrawActive(): boolean {
    return this.isSculptTabActive && this.altHeld;
  }

  public getEffectiveMode(): "off" | "add" | "remove" | "smooth" {
    if (this.isPointerDown) {
      return this.shiftHeld ? "smooth" : this.strokeStrokeMode;
    }
    if (this.isSculptTabActive && this.altHeld) {
      if (this.shiftHeld) return "smooth";
      return this.config.mode !== "off" ? this.config.mode : this.lastActiveBrush;
    }
    if (this.config.mode !== "off") {
      return this.shiftHeld ? "smooth" : this.config.mode;
    }
    return "off";
  }

  private shouldLockOrbitForAlt(): boolean {
    return this.isPointerDown || (this.isSculptTabActive && this.altHeld);
  }

  private updateOrbitLock(lock: boolean): void {
    if (this.orbitLocked !== lock) {
      this.orbitLocked = lock;
      this.onOrbitLockChange?.(lock);
    }
  }

  private syncCursorAppearance(): void {
    if (!this.cursorRing) return;
    const mode = this.getEffectiveMode();
    const mat = this.cursorRing.material as LineBasicMaterial;
    if (mode === "add") mat.color.setHex(0x22c55e); // Emerald green: Add Wax
    else if (mode === "remove") mat.color.setHex(0xef4444); // Coral red: Carve Wax
    else if (mode === "smooth") mat.color.setHex(0x38bdf8); // Sky cyan: Smooth
    else mat.color.setHex(0xffc107);

    const scale = this.config.radiusMm;
    this.cursorRing.scale.set(scale, scale, scale);
    if (mode === "off") {
      this.cursorRing.visible = false;
    }
    this.domElement.style.cursor = mode === "off" ? "grab" : "crosshair";
    this.onRenderNeeded?.();
  }

  public setConfig(config: Partial<SculptConfig>): void {
    Object.assign(this.config, config);
    if (this.config.mode !== "off") {
      this.lastActiveBrush = this.config.mode;
    }
    if (this.config.mode === "off" || this.config.boundaryMode === "freeform") {
      this.lastHoverKey = "";
      this.onSmartPocketChange?.(null);
    }
    this.syncCursorAppearance();
    this.onConfigSync?.(this.getConfig());
  }

  public setBoundaryContext(context: SculptBoundaryContext | null): void {
    this.boundaryContext = context;
    this.activeSmartPocket = null;
    this.lastHoverKey = "";
  }

  public isSmartBoundaryActive(): boolean {
    return (
      (this.config.boundaryMode ?? "smart") === "smart" &&
      this.boundaryContext !== null
    );
  }

  public getBoundaryMode(): SculptBoundaryMode {
    return this.config.boundaryMode ?? "smart";
  }

  public getConfig(): SculptConfig {
    return { ...this.config };
  }

  public setTargetMesh(mesh: Mesh | null, stageId = "stage-01"): void {
    this.targetMesh = mesh;
    this.currentStageId = stageId;
    if (mesh) {
      enableAcceleratedRaycast(mesh);
      if (!this.baseGeometry) {
        this.baseGeometry = mesh.geometry.clone();
      }
    }
  }

  public setSecondaryMesh(mesh: Mesh | null): void {
    this.secondaryMesh = mesh;
    this.secondaryMeshes = mesh ? [mesh] : [];
    if (mesh) {
      enableAcceleratedRaycast(mesh);
    }
  }

  public setSecondaryMeshes(meshes: Mesh[]): void {
    this.secondaryMeshes = meshes;
    this.secondaryMesh = meshes[0] ?? null;
    for (let i = 0; i < meshes.length; i++) {
      enableAcceleratedRaycast(meshes[i]!);
    }
  }

  public setStageDeltas(
    stageId: string,
    deltas?: Map<number, [number, number, number]>,
    preserveHistory = false,
    strokes?: SculptBrushStroke[],
  ): void {
    const isSameStage = stageId === this.currentStageId;
    this.currentStageId = stageId;
    this.activeDeltas = deltas ? new Map(deltas) : new Map();
    if (strokes !== undefined || !isSameStage) {
      this.spatialStrokes = strokes ? strokes.map((s) => ({ ...s })) : [];
    }
    if (!preserveHistory || !isSameStage) {
      this.undoStack = [];
      this.redoStack = [];
      this.undoStrokesStack = [];
      this.redoStrokesStack = [];
      // Seed undo history from persisted spatial strokes so Undo works across saved sessions
      if (this.spatialStrokes.length > 0) {
        const startIdx = Math.max(0, this.spatialStrokes.length - 30);
        for (let k = startIdx; k < this.spatialStrokes.length; k++) {
          this.undoStack.push(new Map());
          this.undoStrokesStack.push(
            this.spatialStrokes.slice(0, k).map((s) => ({ ...s })),
          );
        }
      }
    }
  }

  public getStageDeltas(): Map<number, [number, number, number]> {
    return new Map(this.activeDeltas);
  }

  public getStageStrokes(): SculptBrushStroke[] {
    return this.spatialStrokes.map((s) => ({ ...s }));
  }

  public clearAllDeltas(): boolean {
    if (this.activeDeltas.size === 0 && this.spatialStrokes.length === 0) return false;
    this.undoStack.push(new Map(this.activeDeltas));
    this.undoStrokesStack.push(this.spatialStrokes.map((s) => ({ ...s })));
    if (this.undoStack.length > 30) {
      this.undoStack.shift();
      this.undoStrokesStack.shift();
    }
    this.redoStack = [];
    this.redoStrokesStack = [];
    this.activeDeltas.clear();
    this.spatialStrokes = [];
    this.notifyStroke(false);
    return true;
  }

  public canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public undo(): boolean {
    if (this.undoStack.length === 0) return false;
    const prev = this.undoStack.pop()!;
    const prevStrokes = this.undoStrokesStack.pop() ?? [];
    this.redoStack.push(new Map(this.activeDeltas));
    this.redoStrokesStack.push(this.spatialStrokes.map((s) => ({ ...s })));
    this.activeDeltas = prev;
    this.spatialStrokes = prevStrokes;
    this.notifyStroke(false);
    return true;
  }

  public redo(): boolean {
    if (this.redoStack.length === 0) return false;
    const next = this.redoStack.pop()!;
    const nextStrokes = this.redoStrokesStack.pop() ?? [];
    this.undoStack.push(new Map(this.activeDeltas));
    this.undoStrokesStack.push(this.spatialStrokes.map((s) => ({ ...s })));
    this.activeDeltas = next;
    this.spatialStrokes = nextStrokes;
    this.notifyStroke(false);
    return true;
  }

  public dispose(): void {
    this.updateOrbitLock(false);
    this.unbindEvents();
    if (this.cursorRing) {
      this.scene.remove(this.cursorRing);
      this.cursorRing.geometry.dispose();
      (this.cursorRing.material as any).dispose();
      this.cursorRing = null;
    }
  }

  private createCursorRing(): void {
    const segments = 32;
    const ringGeom = new RingGeometry(0.95, 1.0, segments);
    const pos = ringGeom.getAttribute("position");
    const points: Vector3[] = [];
    for (let i = 0; i < pos.count; i++) {
      points.push(new Vector3(pos.getX(i), pos.getY(i), pos.getZ(i)));
    }
    const loopGeom = new BufferGeometry().setFromPoints(points);

    // Emerald/gold surface cursor ring
    const mat = new LineBasicMaterial({
      color: new Color(0x22c55e),
      depthTest: false,
      transparent: true,
      opacity: 0.9,
    });
    this.cursorRing = new LineLoop(loopGeom, mat);
    this.cursorRing.renderOrder = 9999;
    this.cursorRing.visible = false;
    this.scene.add(this.cursorRing);
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (!this.isSculptTabActive) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable)
    ) {
      return;
    }

    if (e.key === "Alt") {
      if (!this.altHeld) {
        this.altHeld = true;
        this.syncCursorAppearance();
        this.updateOrbitLock(true);
      }
      return;
    }
    if (e.key === "Shift") {
      if (!this.shiftHeld) {
        this.shiftHeld = true;
        this.syncCursorAppearance();
      }
      return;
    }

    // Undo / Redo shortcuts (Cmd+Z / Ctrl+Z, Cmd+Shift+Z / Ctrl+Y)
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) {
        if (this.onShortcutRedo) this.onShortcutRedo();
        else this.redo();
      } else {
        if (this.onShortcutUndo) this.onShortcutUndo();
        else this.undo();
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "y") {
      e.preventDefault();
      if (this.onShortcutRedo) this.onShortcutRedo();
      else this.redo();
      return;
    }

    // Brush size bracket hotkeys [ and ]
    if (e.key === "[") {
      const next = Math.max(1.0, Number((this.config.radiusMm - 0.5).toFixed(1)));
      this.setConfig({ radiusMm: next });
      return;
    }
    if (e.key === "]") {
      const next = Math.min(8.0, Number((this.config.radiusMm + 0.5).toFixed(1)));
      this.setConfig({ radiusMm: next });
      return;
    }

    // Quick tool mode switching: 0/Escape -> Rotate, 1 -> Add, 2 -> Carve, 3 -> Smooth
    if (e.key === "Escape" || e.key === "0") {
      this.setConfig({ mode: "off" });
    } else if (e.key === "1") {
      this.setConfig({ mode: "add" });
    } else if (e.key === "2") {
      this.setConfig({ mode: "remove" });
    } else if (e.key === "3") {
      this.setConfig({ mode: "smooth" });
    }
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    if (e.key === "Alt") {
      this.altHeld = false;
      this.syncCursorAppearance();
      if (!this.isPointerDown) this.updateOrbitLock(false);
    } else if (e.key === "Shift") {
      this.shiftHeld = false;
      this.syncCursorAppearance();
    }
  };

  private onWindowBlur = (): void => {
    this.altHeld = false;
    this.shiftHeld = false;
    if (!this.isPointerDown) {
      this.syncCursorAppearance();
      this.updateOrbitLock(false);
    }
  };

  private bindEvents(): void {
    this.onPointerMove = this.onPointerMove.bind(this);
    this.onPointerDown = this.onPointerDown.bind(this);
    this.onPointerUp = this.onPointerUp.bind(this);

    // Use capture phase so we can intercept events when in sculpt mode before orbit drag claims them
    this.domElement.addEventListener("pointermove", this.onPointerMove, { capture: true, passive: false });
    this.domElement.addEventListener("pointerdown", this.onPointerDown, { capture: true, passive: false });
    window.addEventListener("pointerup", this.onPointerUp, { capture: true });
    window.addEventListener("pointercancel", this.onPointerUp, { capture: true });
    if (typeof window !== "undefined") {
      window.addEventListener("keydown", this.onKeyDown);
      window.addEventListener("keyup", this.onKeyUp);
      window.addEventListener("blur", this.onWindowBlur);
    }
  }

  private unbindEvents(): void {
    if (this.rafMoveId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafMoveId);
      this.rafMoveId = null;
    }
    this.pendingMoveEvent = null;
    this.activeTouchPointers.clear();
    this.suppressTouchUntilAllUp = false;
    this.domElement.removeEventListener("pointermove", this.onPointerMove, { capture: true });
    this.domElement.removeEventListener("pointerdown", this.onPointerDown, { capture: true });
    window.removeEventListener("pointerup", this.onPointerUp, { capture: true });
    window.removeEventListener("pointercancel", this.onPointerUp, { capture: true });
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", this.onKeyDown);
      window.removeEventListener("keyup", this.onKeyUp);
      window.removeEventListener("blur", this.onWindowBlur);
    }
  }

  private updatePointerCoord(e: PointerEvent): void {
    const rect = this.domElement.getBoundingClientRect();
    this.pointerPos.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerPos.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  }

  private getRaycastTargets(): Mesh[] {
    const targets: Mesh[] = [];
    if (this.targetMesh && this.targetMesh.visible) targets.push(this.targetMesh);
    for (let i = 0; i < this.secondaryMeshes.length; i++) {
      const m = this.secondaryMeshes[i]!;
      if (m.visible && m.geometry?.getAttribute("position")?.count) {
        targets.push(m);
      }
    }
    return targets;
  }

  private isSecondaryHit(obj: unknown): boolean {
    if (obj === this.secondaryMesh) return true;
    for (let i = 0; i < this.secondaryMeshes.length; i++) {
      if (obj === this.secondaryMeshes[i]) return true;
    }
    return false;
  }

  private onPointerMove(e: PointerEvent): void {
    if (e.pointerType === "touch" && (this.activeTouchPointers.size >= 2 || this.suppressTouchUntilAllUp)) {
      return;
    }

    if (this.isSculptTabActive) {
      if (e.altKey !== this.altHeld || e.shiftKey !== this.shiftHeld) {
        this.altHeld = e.altKey;
        this.shiftHeld = e.shiftKey;
        this.syncCursorAppearance();
        this.updateOrbitLock(this.shouldLockOrbitForAlt());
      }
    }

    const activeMode = this.getEffectiveMode();
    if (activeMode === "off" || !this.targetMesh) return;

    if (this.isPointerDown) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }

    this.pendingMoveEvent = e;
    if (this.rafMoveId !== null) return;

    const schedule =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : (cb: FrameRequestCallback) => setTimeout(cb, 0) as unknown as number;

    this.rafMoveId = schedule(() => {
      this.rafMoveId = null;
      const evt = this.pendingMoveEvent;
      this.pendingMoveEvent = null;
      if (!evt) return;
      this.processPointerMoveFrame(evt);
    });
  }

  private processPointerMoveFrame(e: PointerEvent): void {
    const activeMode = this.getEffectiveMode();
    if (activeMode === "off" || !this.targetMesh) return;

    this.updatePointerCoord(e);
    this.raycaster.setFromCamera(this.pointerPos, this.camera);
    const targets = this.getRaycastTargets();
    const hits = this.raycaster.intersectObjects(targets, false);

    if (hits.length > 0 && hits[0]) {
      const hit = hits[0];
      if (this.cursorRing) {
        this.cursorRing.visible = true;
        if (hit.face) {
          const hitObj = hit.object as Mesh;
          this.tmpWorldNorm
            .copy(hit.face.normal)
            .transformDirection(hitObj.matrixWorld)
            .normalize();
          this.cursorRing.position.copy(hit.point).addScaledVector(this.tmpWorldNorm, 0.08);
          this.cursorRing.quaternion.setFromUnitVectors(
            this.tmpZAxis,
            this.tmpWorldNorm,
          );
        } else {
          this.cursorRing.position.copy(hit.point);
        }
        this.onRenderNeeded?.();
      }

      const hitOnWax = this.isSecondaryHit(hit.object);
      if (this.isPointerDown) {
        this.applyBrushStroke(hit.point, activeMode, hitOnWax);
      } else if (this.isSmartBoundaryActive() && this.targetMesh) {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (now - this.lastHoverPocketTime > 70) {
          this.lastHoverPocketTime = now;
          const localPt = hit.point.clone();
          this.targetMesh.worldToLocal(localPt);
          const pocket = this.resolveSmartPocket(localPt, this.config.radiusMm, hitOnWax);
          const hoverKey =
            pocket.kind === "contact"
              ? `c:${pocket.contactKey}:${activeMode}`
              : pocket.kind === "undercut"
                ? `u:${Math.round(localPt.x)}:${Math.round(localPt.y)}:${Math.round(localPt.z)}:${activeMode}`
                : `none:${activeMode}`;
          if (hoverKey !== this.lastHoverKey) {
            this.lastHoverKey = hoverKey;
            if (this.cursorRing) {
              const mat = this.cursorRing.material as LineBasicMaterial;
              mat.opacity = pocket.kind === "none" ? 0.42 : 0.95;
            }
            this.onSmartPocketChange?.({
              kind: pocket.kind,
              label: pocket.label,
              contactKey: pocket.contactKey,
              vertices: pocket.previewVerts,
              mode: activeMode,
            });
          }
        }
      }
    } else if (this.cursorRing && !this.isPointerDown) {
      if (this.cursorRing.visible) {
        this.cursorRing.visible = false;
        this.lastHoverKey = "";
        this.onSmartPocketChange?.(null);
        this.onRenderNeeded?.();
      }
    }
  }

  private onPointerDown(e: PointerEvent): void {
    if (e.pointerType === "touch") {
      this.activeTouchPointers.add(e.pointerId);
      if (this.activeTouchPointers.size >= 2 || !e.isPrimary || this.suppressTouchUntilAllUp) {
        this.suppressTouchUntilAllUp = true;
        if (this.isPointerDown) {
          const elapsed = Date.now() - this.strokeStartTimeMs;
          try {
            this.domElement.releasePointerCapture(e.pointerId);
          } catch {}
          if (elapsed < 220 && this.undoStack.length > 0) {
            this.activeDeltas = this.undoStack.pop()!;
            this.spatialStrokes = this.undoStrokesStack.pop() ?? [];
            if (this.hasStrokeModified) {
              this.notifyStroke(false);
            }
          }
          this.isPointerDown = false;
          this.hasStrokeModified = false;
        }
        this.updateOrbitLock(false);
        return;
      }
    }

    if (this.isSculptTabActive) {
      this.altHeld = e.altKey;
      this.shiftHeld = e.shiftKey;
      this.syncCursorAppearance();
    }

    const activeMode = this.getEffectiveMode();
    if (activeMode === "off" || !this.targetMesh) return;
    if (e.button !== 0 && e.pointerType === "mouse") return; // Primary button only

    this.updatePointerCoord(e);
    this.raycaster.setFromCamera(this.pointerPos, this.camera);
    const targets = this.getRaycastTargets();
    const hits = this.raycaster.intersectObjects(targets, false);

    if (hits.length > 0 && hits[0]) {
      // Lock camera orbit completely during sculpt stroke
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      this.strokeStrokeMode = activeMode;
      this.updateOrbitLock(true);

      try {
        this.domElement.setPointerCapture(e.pointerId);
      } catch {}

      // Record undo state at start of stroke
      this.undoStack.push(new Map(this.activeDeltas));
      this.undoStrokesStack.push(this.spatialStrokes.map((s) => ({ ...s })));
      if (this.undoStack.length > 30) {
        this.undoStack.shift();
        this.undoStrokesStack.shift();
      }
      this.redoStack = [];
      this.redoStrokesStack = [];

      this.isPointerDown = true;
      this.strokeStartTimeMs = Date.now();
      this.hasStrokeModified = false;
      this.strokeAffectedVerts.clear();
      this.activeSmartPocket = null;
      const hitOnWax = this.isSecondaryHit(hits[0].object);
      if (this.isSmartBoundaryActive() && this.targetMesh) {
        const localStart = hits[0].point.clone();
        this.targetMesh.worldToLocal(localStart);
        this.activeSmartPocket = this.resolveSmartPocket(localStart, this.config.radiusMm, hitOnWax);
        this.onSmartPocketChange?.({
          kind: this.activeSmartPocket.kind,
          label: this.activeSmartPocket.label,
          contactKey: this.activeSmartPocket.contactKey,
          vertices: this.activeSmartPocket.previewVerts,
          mode: activeMode,
        });
      }
      this.applyBrushStroke(hits[0].point, activeMode, hitOnWax);
    } else if (this.altHeld) {
      // Holding Alt outside mesh still keeps camera locked so accidental clicks don't jump the view
      e.preventDefault();
      e.stopPropagation();
      this.updateOrbitLock(true);
    }
  }

  private onPointerUp(e?: PointerEvent): void {
    if (e?.pointerType === "touch") {
      this.activeTouchPointers.delete(e.pointerId);
      if (this.activeTouchPointers.size === 0) {
        this.suppressTouchUntilAllUp = false;
      }
    }
    if (this.isPointerDown) {
      this.isPointerDown = false;
      if (e) {
        try {
          this.domElement.releasePointerCapture(e.pointerId);
        } catch {}
      }
      this.updateOrbitLock(this.isSculptTabActive && this.altHeld);
      this.syncCursorAppearance();
      const finishedLockedKey = this.activeSmartPocket?.contactKey;
      const wasSmart = this.isSmartBoundaryActive();
      this.activeSmartPocket = null;
      if (this.hasStrokeModified) {
        this.notifyStroke(false, undefined, undefined, undefined, finishedLockedKey, wasSmart);
      }
    }
  }

  /** Programmatic brush application (used by interactive strokes and unit tests). */
  public applyStrokeAtWorldPoint(
    worldPoint: Vector3,
    mode: "add" | "remove" | "smooth",
  ): void {
    if (!this.targetMesh) return;
    this.strokeAffectedVerts.clear();
    this.hasStrokeModified = false;
    this.activeSmartPocket = null;
    if (this.isSmartBoundaryActive()) {
      const localStart = worldPoint.clone();
      this.targetMesh.worldToLocal(localStart);
      this.activeSmartPocket = this.resolveSmartPocket(localStart, this.config.radiusMm);
    }
    this.applyBrushStroke(worldPoint, mode);
    const finishedLockedKey = this.activeSmartPocket?.contactKey;
    const wasSmart = this.isSmartBoundaryActive();
    this.activeSmartPocket = null;
    if (this.hasStrokeModified) {
      this.notifyStroke(false, undefined, undefined, undefined, finishedLockedKey, wasSmart);
    }
  }

  private hasSecondaryVertexNear(localCenter: Vector3, maxDist: number): boolean {
    if (!this.secondaryMesh || !this.secondaryMesh.visible) return false;
    const pos = this.secondaryMesh.geometry?.getAttribute("position");
    if (!pos || pos.count === 0) return false;
    const maxDistSq = maxDist * maxDist;
    const cx = localCenter.x, cy = localCenter.y, cz = localCenter.z;
    const stride = pos.count > 12000 ? 3 : 1;
    for (let i = 0; i < pos.count; i += stride) {
      const dx = pos.getX(i) - cx;
      if (dx > maxDist || dx < -maxDist) continue;
      const dy = pos.getY(i) - cy;
      if (dy > maxDist || dy < -maxDist) continue;
      const dz = pos.getZ(i) - cz;
      if (dz > maxDist || dz < -maxDist) continue;
      if (dx * dx + dy * dy + dz * dz <= maxDistSq) return true;
    }
    return false;
  }

  private ensureVertexGrid(geom: BufferGeometry): void {
    const pos = geom.getAttribute("position");
    if (!pos) return;
    const count = pos.count;
    const cellSize = this.VERTEX_GRID_CELL;
    const hashCell = (cx: number, cy: number, cz: number): number =>
      ((cx + 512) * 1024 + (cy + 512)) * 1024 + (cz + 512);

    if (this.vertexGridGeom === geom) return;
    this.vertexGridGeom = geom;
    const cachedGrid = geom.userData.__sculptVertexGrid as Map<number, number[]> | undefined;
    if (cachedGrid && geom.userData.__sculptVertexGridCount === count) {
      this.vertexGrid = cachedGrid;
      return;
    }
    const grid = new Map<number, number[]>();
    for (let i = 0; i < count; i++) {
      const cx = Math.floor(pos.getX(i) / cellSize);
      const cy = Math.floor(pos.getY(i) / cellSize);
      const cz = Math.floor(pos.getZ(i) / cellSize);
      const key = hashCell(cx, cy, cz);
      let list = grid.get(key);
      if (!list) {
        list = [];
        grid.set(key, list);
      }
      list.push(i);
    }
    this.vertexGrid = grid;
    geom.userData.__sculptVertexGrid = grid;
    geom.userData.__sculptVertexGridCount = count;
  }

  private isVertexProtectedOcclusalOrBase(
    px: number,
    py: number,
    pz: number,
    ctx: SculptBoundaryContext,
  ): boolean {
    const af = ctx.archFrame;
    if (!af) return false;
    if (af.modelHeight > 12.0 && (ctx.isUpper ? py >= af.maxY - 2.2 : py <= af.minY + 2.2)) {
      return true;
    }
    if (af.isFullArch && af.smoothPeak.length >= 120) {
      const rx = px - af.midX;
      const rz = pz - af.focalZ;
      const angle = Math.atan2(rx, rz);
      const s = Math.max(
        0,
        Math.min(119, Math.floor(((angle + af.maxSpanAngle) / (2 * af.maxSpanAngle)) * 120)),
      );
      const tip = af.smoothPeak[s]!;
      const distFromTip = ctx.isUpper ? py - tip : tip - py;
      if (distFromTip <= 1.25) return true;
    }
    return false;
  }

  private resolveSmartPocket(
    localCenter: Vector3,
    radius: number,
    hitOnWax = false,
  ): ResolvedSmartPocket {
    const ctx = this.boundaryContext;
    if (!ctx || !this.targetMesh) {
      return { kind: "none", label: "No undercut here" };
    }
    const geom = this.targetMesh.geometry;
    const pos = geom.getAttribute("position");
    if (!pos) return { kind: "none", label: "No undercut here" };
    this.ensureVertexGrid(geom);

    const signY = ctx.isUpper ? -1 : 1;
    const midX = ctx.archFrame?.midX ?? 0;
    const focalZ = ctx.archFrame?.focalZ ?? 0;

    // 1. Check if pointer sits inside an interproximal contact / embrasure pocket
    let bestContact: SculptBoundaryContext["contacts"][number] | null = null;
    let bestFrame: ResolvedSmartPocket["contactFrame"] | undefined;
    let bestScore = Infinity;

    for (let ci = 0; ci < ctx.contacts.length; ci++) {
      const c = ctx.contacts[ci]!;
      const [cx, cy, cz] = c.contactPoint;
      let tx = c.normal?.[0] ?? 0;
      let tz = c.normal?.[2] ?? 0;
      const tLen = Math.hypot(tx, tz);
      if (tLen > 0.1) {
        tx /= tLen;
        tz /= tLen;
      } else {
        const rx = cx - midX;
        const rz = cz - focalZ;
        const rLen = Math.hypot(rx, rz) || 1;
        tx = -rz / rLen;
        tz = rx / rLen;
      }
      let bx = -tz;
      let bz = tx;
      if (bx * (cx - midX) + bz * (cz - focalZ) < 0) {
        bx = -bx;
        bz = -bz;
      }

      const dx = localCenter.x - cx;
      const dz = localCenter.z - cz;
      const u = dx * tx + dz * tz;
      const d = dx * bx + dz * bz;
      const h = signY * localCenter.y;
      const halfGap = Math.max(0.15, (c.clearanceMm ?? 0.35) * 0.5);
      const uLimit = Math.min(2.65, halfGap + 1.20);
      // Open diastemas can bridge higher than the raw contact marker's apexY; honor direct wax hits seamlessly
      let hTop = signY * c.apexY + 0.65;
      if (hitOnWax) {
        hTop = Math.max(hTop, h + 1.0);
      } else if ((c.clearanceMm ?? 0) >= 0.40) {
        hTop += 1.6;
      }
      const hBot = Math.min(signY * c.baseY, hTop - 3.0) - 0.85;
      const dLimit = Math.max(4.0, c.spanMm * 0.65);

      if (
        Math.abs(u) <= uLimit + (hitOnWax ? 1.0 : 0.45) &&
        Math.abs(d) <= dLimit + (hitOnWax ? 1.0 : 0.0) &&
        h >= hBot - 0.8 &&
        h <= hTop + 0.8
      ) {
        const score = Math.abs(u) + Math.abs(d) * 0.18;
        if (score < bestScore) {
          bestScore = score;
          bestContact = c;
          bestFrame = { cx, cy, cz, tx, tz, bx, bz, uLimit, hTop, hBot };
        }
      }
    }

    const cellSize = this.VERTEX_GRID_CELL;
    const hashCell = (cx: number, cy: number, cz: number): number =>
      ((cx + 512) * 1024 + (cy + 512)) * 1024 + (cz + 512);

    if (bestContact && bestFrame) {
      // Collect preview vertices strictly inside this contact's embrasure corridor
      const previewVerts = new Set<number>();
      const scanR = Math.max(bestFrame.uLimit + 1.5, 4.2);
      const minCx = Math.floor((bestFrame.cx - scanR) / cellSize);
      const maxCx = Math.floor((bestFrame.cx + scanR) / cellSize);
      const minCy = Math.floor((bestFrame.cy - scanR) / cellSize);
      const maxCy = Math.floor((bestFrame.cy + scanR) / cellSize);
      const minCz = Math.floor((bestFrame.cz - scanR) / cellSize);
      const maxCz = Math.floor((bestFrame.cz + scanR) / cellSize);

      for (let gx = minCx; gx <= maxCx; gx++) {
        for (let gy = minCy; gy <= maxCy; gy++) {
          for (let gz = minCz; gz <= maxCz; gz++) {
            const bucket = this.vertexGrid.get(hashCell(gx, gy, gz));
            if (!bucket) continue;
            for (let b = 0; b < bucket.length; b++) {
              const vi = bucket[b]!;
              const vx = pos.getX(vi), vy = pos.getY(vi), vz = pos.getZ(vi);
              if (this.isVertexProtectedOcclusalOrBase(vx, vy, vz, ctx)) continue;
              const u = (vx - bestFrame.cx) * bestFrame.tx + (vz - bestFrame.cz) * bestFrame.tz;
              if (Math.abs(u) > bestFrame.uLimit) continue;
              const h = signY * vy;
              if (h > bestFrame.hTop || h < bestFrame.hBot) continue;
              const d = (vx - bestFrame.cx) * bestFrame.bx + (vz - bestFrame.cz) * bestFrame.bz;
              if (Math.abs(d) > Math.max(3.6, bestContact.spanMm * 0.58)) continue;
              previewVerts.add(vi);
              if (previewVerts.size >= 3000) break;
            }
          }
        }
      }

      return {
        kind: "contact",
        label: `${bestContact.contactKey} Gap`,
        contactKey: bestContact.contactKey,
        contact: bestContact,
        contactFrame: bestFrame,
        previewVerts,
      };
    }

    // 2. Otherwise detect the contiguous undercut pocket under the pointer via local 0.70mm micro-cell BFS
    const depths = ctx.undercutDepths;
    const scanR = Math.min(8.5, Math.max(radius * 2.1, 4.8));
    const seedMaxDistSq = Math.pow(Math.max(radius * 0.95, 1.6), 2);
    const microSize = 0.70;
    const invMicro = 1.0 / microSize;
    const microKey = (mx: number, my: number, mz: number): number =>
      ((mx + 2048) * 4096 + (my + 2048)) * 4096 + (mz + 2048);

    const ucMicroCells = new Map<number, number[]>();
    const allMicroCells = new Map<number, number[]>();
    let bestSeedKey: number | null = null;
    let bestSeedDistSq = seedMaxDistSq;

    const minCx = Math.floor((localCenter.x - scanR) / cellSize);
    const maxCx = Math.floor((localCenter.x + scanR) / cellSize);
    const minCy = Math.floor((localCenter.y - scanR) / cellSize);
    const maxCy = Math.floor((localCenter.y + scanR) / cellSize);
    const minCz = Math.floor((localCenter.z - scanR) / cellSize);
    const maxCz = Math.floor((localCenter.z + scanR) / cellSize);
    const scanRSq = scanR * scanR;

    for (let gx = minCx; gx <= maxCx; gx++) {
      for (let gy = minCy; gy <= maxCy; gy++) {
        for (let gz = minCz; gz <= maxCz; gz++) {
          const bucket = this.vertexGrid.get(hashCell(gx, gy, gz));
          if (!bucket) continue;
          for (let b = 0; b < bucket.length; b++) {
            const vi = bucket[b]!;
            const vx = pos.getX(vi), vy = pos.getY(vi), vz = pos.getZ(vi);
            const dx = vx - localCenter.x;
            const dy = vy - localCenter.y;
            const dz = vz - localCenter.z;
            const dSq = dx * dx + dy * dy + dz * dz;
            if (dSq > scanRSq) continue;
            if (this.isVertexProtectedOcclusalOrBase(vx, vy, vz, ctx)) continue;

            const mx = Math.floor(vx * invMicro);
            const my = Math.floor(vy * invMicro);
            const mz = Math.floor(vz * invMicro);
            const mk = microKey(mx, my, mz);
            let aList = allMicroCells.get(mk);
            if (!aList) {
              aList = [];
              allMicroCells.set(mk, aList);
            }
            aList.push(vi);

            const depth = depths[vi] ?? 0;
            if (depth > 0.04) {
              let uList = ucMicroCells.get(mk);
              if (!uList) {
                uList = [];
                ucMicroCells.set(mk, uList);
              }
              uList.push(vi);
              if (dSq < bestSeedDistSq) {
                bestSeedDistSq = dSq;
                bestSeedKey = mk;
              }
            }
          }
        }
      }
    }

    if (bestSeedKey === null) {
      return { kind: "none", label: "No undercut here" };
    }

    // Flood-fill 26-connected undercut micro-cells to capture only THIS undercut silhouette
    const visitedCells = new Set<number>([bestSeedKey]);
    const queue: number[] = [bestSeedKey];
    const coreVerts = new Set<number>();
    const rimCellKeys = new Set<number>();
    const strideX = 4096 * 4096;
    const strideY = 4096;

    let qIdx = 0;
    while (qIdx < queue.length && coreVerts.size < 3200) {
      const ck = queue[qIdx++]!;
      const verts = ucMicroCells.get(ck);
      if (verts) {
        for (let k = 0; k < verts.length; k++) coreVerts.add(verts[k]!);
      }
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          for (let oz = -1; oz <= 1; oz++) {
            if (ox === 0 && oy === 0 && oz === 0) continue;
            const nk = ck + ox * strideX + oy * strideY + oz;
            if (visitedCells.has(nk)) continue;
            if (ucMicroCells.has(nk)) {
              visitedCells.add(nk);
              queue.push(nk);
            } else if (allMicroCells.has(nk)) {
              rimCellKeys.add(nk);
            }
          }
        }
      }
    }

    const rimVerts = new Set<number>();
    for (const rk of rimCellKeys) {
      const verts = allMicroCells.get(rk);
      if (!verts) continue;
      for (let k = 0; k < verts.length; k++) {
        const vi = verts[k]!;
        if (!coreVerts.has(vi)) rimVerts.add(vi);
      }
    }

    return {
      kind: "undercut",
      label: "Undercut Pocket",
      coreVerts,
      rimVerts,
      previewVerts: coreVerts,
    };
  }

  private computeSmartVertexCeiling(
    vertIdx: number,
    vx: number,
    vy: number,
    vz: number,
    pocket: ResolvedSmartPocket,
  ): number {
    const ctx = this.boundaryContext;
    if (!ctx) return 3.0;
    if (this.isVertexProtectedOcclusalOrBase(vx, vy, vz, ctx)) return 0.0;

    const depth = ctx.undercutDepths[vertIdx] ?? 0;

    if (pocket.kind === "contact" && pocket.contactFrame && pocket.contact) {
      const f = pocket.contactFrame;
      const signY = ctx.isUpper ? -1 : 1;
      const u = (vx - f.cx) * f.tx + (vz - f.cz) * f.tz;
      const absU = Math.abs(u);
      if (absU > f.uLimit) return 0.0;
      const h = signY * vy;
      if (h > f.hTop || h < f.hBot) return 0.0;
      const d = (vx - f.cx) * f.bx + (vz - f.cz) * f.bz;
      if (Math.abs(d) > Math.max(3.6, pocket.contact.spanMm * 0.58)) return 0.0;

      const uFrac = Math.max(0, 1.0 - absU / f.uLimit);
      const wU = uFrac * uFrac * (3.0 - 2.0 * uFrac);
      const wHTop = Math.max(0, Math.min(1, (f.hTop - h) / 0.55));
      const wHBot = Math.max(0, Math.min(1, (h - f.hBot) / 0.55));
      const embrasureCeil = 0.92 * wU * wHTop * wHBot;
      const ucCeil = depth > 0.04 ? Math.min(1.45, depth + 0.14) : 0.0;
      return Math.max(ucCeil, embrasureCeil);
    }

    if (pocket.kind === "undercut") {
      if (pocket.coreVerts?.has(vertIdx)) {
        return Math.min(1.45, depth + 0.14);
      }
      if (pocket.rimVerts?.has(vertIdx)) {
        // Gentle clinical feather just outside the undercut boundary (strictly << 1.0 mm)
        return Math.min(0.18, Math.max(0.08, depth + 0.08));
      }
      return 0.0;
    }

    return 0.0;
  }

  private lastStrokeUpdateTime = 0;

  private applyBrushStroke(
    center: Vector3,
    mode: "add" | "remove" | "smooth",
    hitOnWax = false,
  ): void {
    if (!this.targetMesh) return;
    const geom = this.targetMesh.geometry;
    const pos = geom.getAttribute("position");
    if (!pos) return;

    // Convert world hit point & camera view direction into mesh local space
    const localCenter = center.clone();
    this.targetMesh.worldToLocal(localCenter);
    const localCam = this.camera.position.clone();
    this.targetMesh.worldToLocal(localCam);
    const localViewDir = localCam.sub(localCenter);
    if (localViewDir.lengthSq() > 1e-8) {
      localViewDir.normalize();
    } else {
      localViewDir.set(0, 0, 1);
    }
    const hitLocalNormal: [number, number, number] = [
      parseFloat(localViewDir.x.toFixed(3)),
      parseFloat(localViewDir.y.toFixed(3)),
      parseFloat(localViewDir.z.toFixed(3)),
    ];

    const radius = this.config.radiusMm;
    const radiusSq = radius * radius;
    const strength = this.config.strength;

    const cellSize = this.VERTEX_GRID_CELL;
    const hashCell = (cx: number, cy: number, cz: number): number =>
      ((cx + 512) * 1024 + (cy + 512)) * 1024 + (cz + 512);

    this.ensureVertexGrid(geom);

    const smartActive = this.isSmartBoundaryActive();
    let pocket = this.activeSmartPocket;
    if (smartActive && !pocket) {
      pocket = this.resolveSmartPocket(localCenter, radius, hitOnWax);
      this.activeSmartPocket = pocket;
    }
    const lockedContactKey = smartActive ? pocket?.contactKey : undefined;

    // For `- Carve Wax` on an existing Step 1 wedge, target only the wedge without carving tooth vertices.
    // `+ Add Wax` and `~ Smooth` ALWAYS run through the Volumetric Liquid-Wax Fusion Engine so thin
    // Step 1 wedges (like lower incisors 42-41) never twist or invert from raw vertex normal pushing!
    const wedgeOnlyStroke = Boolean(
      mode === "remove" &&
        smartActive &&
        lockedContactKey &&
        this.boundaryContext?.hasInterproximalWedgeKeys?.has(lockedContactKey) &&
        (hitOnWax || this.hasSecondaryVertexNear(localCenter, Math.max(radius * 1.15, 1.5))),
    );

    // Pass 1: Find vertices within brush sphere using numeric spatial grid
    const affectedIndices: number[] = [];
    const falloffs: number[] = [];
    const ceilings: number[] = [];
    let sumDelta = 0;

    if (!wedgeOnlyStroke) {
      const minCx = Math.floor((localCenter.x - radius) / cellSize);
      const maxCx = Math.floor((localCenter.x + radius) / cellSize);
      const minCy = Math.floor((localCenter.y - radius) / cellSize);
      const maxCy = Math.floor((localCenter.y + radius) / cellSize);
      const minCz = Math.floor((localCenter.z - radius) / cellSize);
      const maxCz = Math.floor((localCenter.z + radius) / cellSize);

      for (let cx = minCx; cx <= maxCx; cx++) {
        for (let cy = minCy; cy <= maxCy; cy++) {
          for (let cz = minCz; cz <= maxCz; cz++) {
            const bucket = this.vertexGrid.get(hashCell(cx, cy, cz));
            if (!bucket) continue;
            for (let b = 0; b < bucket.length; b++) {
              const i = bucket[b]!;
              const vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
              const dx = vx - localCenter.x;
              const dy = vy - localCenter.y;
              const dz = vz - localCenter.z;
              const distSq = dx * dx + dy * dy + dz * dz;

              if (distSq <= radiusSq) {
                let ceil = 3.0;
                if (smartActive && pocket) {
                  ceil = this.computeSmartVertexCeiling(i, vx, vy, vz, pocket);
                  // In Smart mode, Add & Smooth stop cleanly at the undercut / gap boundary;
                  // Carve only removes inside the locked pocket or existing manual wax inside that pocket.
                  if (mode === "add" && ceil <= 0.025) continue;
                  if (mode === "remove" && ceil <= 0.01 && !pocket.rimVerts?.has(i)) continue;
                }
                const dist = Math.sqrt(distSq);
                const f = Math.max(0, 1.0 - dist / radius);
                // Smoothstep mound falloff builds rounded volumetric wax piles rather than thin painted rings
                const falloff = f * f * (3.0 - 2.0 * f);

                affectedIndices.push(i);
                falloffs.push(falloff);
                ceilings.push(ceil);

                const d = this.activeDeltas.get(i);
                sumDelta += d ? d[0] : 0;
              }
            }
          }
        }
      }
    }

    // In Smart mode, if clicking over flat non-undercut enamel (not on existing wax) with no matching pocket, ignore spillover
    if (smartActive && !wedgeOnlyStroke && !hitOnWax && pocket?.kind === "none" && affectedIndices.length === 0) {
      return;
    }

    const stepAmt =
      mode === "add"
        ? strength * 0.48
        : mode === "remove"
          ? -strength * 0.55
          : strength * 0.14;
    const prev = this.spatialStrokes[this.spatialStrokes.length - 1];
    const coalesceDist = Math.max(0.25, radius * 0.28);
    if (
      prev &&
      prev.mode === mode &&
      Boolean(prev.smartBounded) === smartActive &&
      prev.lockedContactKey === lockedContactKey &&
      Math.hypot(
        localCenter.x - prev.center[0],
        localCenter.y - prev.center[1],
        localCenter.z - prev.center[2],
      ) < coalesceDist
    ) {
      const nextDelta =
        mode === "smooth"
          ? Math.min(0.8, prev.deltaMm + stepAmt)
          : Math.max(-3.0, Math.min(3.0, prev.deltaMm + stepAmt));
      this.spatialStrokes[this.spatialStrokes.length - 1] = {
        ...prev,
        radiusMm: Math.max(prev.radiusMm, radius),
        deltaMm: nextDelta,
        normal: hitLocalNormal,
      };
    } else {
      this.spatialStrokes.push({
        center: [
          parseFloat(localCenter.x.toFixed(2)),
          parseFloat(localCenter.y.toFixed(2)),
          parseFloat(localCenter.z.toFixed(2)),
        ],
        radiusMm: radius,
        mode,
        deltaMm: stepAmt,
        normal: hitLocalNormal,
        ...(smartActive ? { smartBounded: true } : {}),
        ...(lockedContactKey ? { lockedContactKey } : {}),
      });
    }

    if (affectedIndices.length === 0) {
      this.hasStrokeModified = true;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (now - this.lastStrokeUpdateTime > 32) {
        this.lastStrokeUpdateTime = now;
        this.notifyStroke(true, [localCenter.x, localCenter.y, localCenter.z], mode, radius, lockedContactKey, smartActive, hitLocalNormal);
      }
      return;
    }

    const avgDelta = sumDelta / affectedIndices.length;

    // Pass 2: Apply wax adjustment based on selected tool mode
    // (Never mutates the base tooth scan geometry; only modulates digital wax thickness)
    for (let k = 0; k < affectedIndices.length; k++) {
      const i = affectedIndices[k]!;
      const falloff = falloffs[k]!;
      const ceil = ceilings[k]!;
      const step = strength * falloff * 0.48;

      const d = this.activeDeltas.get(i);
      if (mode === "smooth") {
        // Only smooth vertices that already have wax; never expand new wax onto clean enamel
        if (!d || d[0] <= 0.002) continue;
        const blendFactor = strength * falloff * 0.45;
        const blended = d[0] * (1.0 - blendFactor) + avgDelta * blendFactor;
        d[0] = smartActive ? Math.min(ceil, blended) : blended;
        this.strokeAffectedVerts.add(i);
        if (Math.abs(d[0]) < 0.002) {
          this.activeDeltas.delete(i);
        } else {
          this.activeDeltas.set(i, d);
        }
        continue;
      }

      const nextD: [number, number, number] = d || [0, 0, 0];
      if (mode === "add") {
        const cap = smartActive ? ceil : 3.0;
        // Never force Add Wax to climb out of invisible negative carve debt; start building immediately from >= 0
        const baseVal = nextD[0] < 0 ? 0 : nextD[0];
        nextD[0] = Math.min(cap, baseVal + step);
        this.strokeAffectedVerts.add(i);
      } else if (mode === "remove") {
        // Clamp negative surface carve delta to -0.8 mm (enough to erase auto-undercut wax without creating huge negative debt)
        nextD[0] = Math.max(-0.8, nextD[0] - step * 1.15);
        this.strokeAffectedVerts.add(i);
      }

      if (Math.abs(nextD[0]) < 0.002) {
        this.activeDeltas.delete(i);
      } else {
        this.activeDeltas.set(i, nextD);
      }
    }

    this.hasStrokeModified = true;

    // Throttle live preview update during drag (~30fps without cloning Maps)
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (now - this.lastStrokeUpdateTime > 32) {
      this.lastStrokeUpdateTime = now;
      this.notifyStroke(true, [localCenter.x, localCenter.y, localCenter.z], mode, radius, lockedContactKey, smartActive, hitLocalNormal);
    }
  }

  private notifyStroke(
    isLivePreview = false,
    hitLocalPoint?: [number, number, number],
    brushMode?: "add" | "remove" | "smooth",
    brushRadiusMm?: number,
    lockedContactKey?: string,
    smartBounded?: boolean,
    hitLocalNormal?: [number, number, number],
  ): void {
    if (this.onStrokeFinished) {
      this.onStrokeFinished({
        stageId: this.currentStageId,
        affectedVerticesCount: Math.max(this.activeDeltas.size, this.spatialStrokes.length),
        deltas: isLivePreview ? this.activeDeltas : new Map(this.activeDeltas),
        strokes: isLivePreview ? this.spatialStrokes : this.getStageStrokes(),
        isLivePreview,
        hitLocalPoint,
        hitLocalNormal,
        brushMode,
        brushRadiusMm,
        strokeVertices: isLivePreview ? this.strokeAffectedVerts : undefined,
        lockedContactKey,
        smartBounded,
      });
    }
  }
}
