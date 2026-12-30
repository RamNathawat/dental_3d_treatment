import {
  ACESFilmicToneMapping,
  Box3,
  BufferAttribute,
  type BufferGeometry,
  Color,
  DirectionalLight,
  DoubleSide,
  GridHelper,
  Group,
  HemisphereLight,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  PerspectiveCamera,
  PMREMGenerator,
  type Quaternion,
  Scene,
  type Texture,
  Timer,
  TOUCH,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { capPlanarOpenings } from "./cap-planar";
import { computeAnatomicalColors } from "./dental-segmentation";
import { WELD_FRACTION, type CurvatureKind } from "../domain/curvature";
import { separationOffsets, type Bounds } from "../domain/explode";
import type { Matrix4Entries } from "../domain/matrix4";
import {
  DEFAULT_SMOOTHING,
  clampSmoothing,
  clampUnit,
  type CameraView,
  type LayerSurface,
} from "../domain/view-settings";
import { errorMessage } from "../support/errors";
import {
  DEFAULT_DIRECTION,
  GRID_EXTENT_MM,
  extentOf,
  framingFor,
  gridPlacementFor,
  poseFor,
  resizeFor,
  visibleBoundsOf,
  zoomLimitsFor,
  type ViewSize,
} from "./camera-framing";
import { appearanceOf } from "./layer-appearance";
import { layerPlacement } from "./layer-placement";
import {
  applySurfaceReply,
  showOwnColour,
  type SurfaceLayer,
  type SurfaceMaterial,
} from "./layer-surface";
import { installLongPress } from "./long-press";
import { enableAcceleratedRaycast } from "./mesh-bvh";
import { installOrbitDrag } from "./orbit-drag";
import { turnAbout, turnFor } from "./orbit";
import {
  pickedPoint,
  pickedMesh,
} from "./picking";
import {
  createSurfacePainter,
  replyFor,
  type PaintRequest,
  type SurfaceEvent,
  type SurfacePainter,
} from "./surface-painter";
import {
  STATS_INTERVAL_SECONDS,
  createStatsWindow,
  visibleTrianglesOf,
  type DrawnContent,
} from "./viewport-stats";
import type {
  AddLayerOutcome,
  LayerSpec,
  ScreenPoint,
  StandardView,
  SurfaceProgress,
  Viewport,
  ViewportOptions,
} from "./viewport";

// Studio neutral alabaster — clinical backdrop with calibrated contrast.
const BACKGROUND_COLOUR = 0xebe7e0;

const GRID_DIVISIONS = 40;
const GRID_COLOUR_LINES = 0xd8d3ca;  // subtle warm grid lines
const GRID_COLOUR_AXIS  = 0xc2bcb0;  // slightly stronger axis



/**
 * A layer as this viewport keeps it: what it is drawn with, and where it sits.
 *
 * How a surface is shown on it is `layer-surface`'s business, which is what the rest of these
 * fields are declared for.
 */
interface RenderedLayer extends Omit<SurfaceLayer, "geometry"> {
  geometry: BufferGeometry;
  /** The layer's own colour, kept while a curvature ramp is the thing on screen. */
  colour: string;
  triangles: number;
  bounds: Bounds;
  /** Distance along the occlusal axis at full separation, taken from the scan geometry. */
  separationOffset: number;
  /** The user's visibility setting; `isolate` overlays on top of it. */
  visible: boolean;
  opacity: number;
  transform: Matrix4Entries | null;
}

/**
 * Renders the bundle with three.js: one mesh per scan, orbit/pan/zoom input, and an
 * environment map so the surfaces read clearly without a studio setup.
 */
class ThreeViewport implements Viewport {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera: PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly grid: GridHelper;
  private roomEnvironment: RoomEnvironment;
  private environment: Texture;
  private readonly content = new Group();
  private readonly layers = new Map<string, RenderedLayer>();
  private readonly resizeObserver: ResizeObserver;
  private readonly loader = new STLLoader();
  private readonly timer = new Timer();
  private readonly options: ViewportOptions;
  private readonly painter: SurfacePainter = createSurfacePainter();
  private readonly stats = createStatsWindow(STATS_INTERVAL_SECONDS);

  private isolatedId: string | null = null;
  private separationFactor = 0;
  private lastSize: ViewSize | null = null;
  /** Layer id the cursor is currently over, for change-detection in the hover callback. */
  private hoveredLayerId: string | null = null;
  /** rAF token used to throttle mousemove raycasts. */
  private hoverRafPending = false;
  /**
   * The point the camera turns about, which the user sets and `OrbitControls` is never told about.
   *
   * Kept apart from what the camera looks at on purpose: setting it must move nothing, and the way
   * to do that is to leave the camera — and so what it looks at — exactly where it was.
   */
  private readonly orbitCentre = new Vector3();
  private readonly lastControlsTarget = new Vector3();
  private readonly lastControlsCamPos = new Vector3();
  private readonly tmpCamDelta = new Vector3();
  private readonly tmpTargetDelta = new Vector3();
  private readonly canvas: HTMLCanvasElement;
  private isDisposed = false;
  private needsRender = true;
  private hoverEnabled = true;
  private isOrbitDragging = false;

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault();
    console.warn("ThreeViewport: WebGL context lost. Rendering suspended.");
    try {
      this.renderer.setAnimationLoop(null);
    } catch {}
  };

  private readonly handleContextRestored = (): void => {
    if (this.isDisposed) return;
    console.info("ThreeViewport: WebGL context restored. Rebuilding GPU resources.");
    try {
      this.roomEnvironment?.dispose();
      this.environment?.dispose();
      this.roomEnvironment = new RoomEnvironment();
      const pmrem = new PMREMGenerator(this.renderer);
      this.environment = pmrem.fromScene(this.roomEnvironment, 0.04).texture;
      pmrem.dispose();
      this.scene.environment = this.environment;
      this.needsRender = true;
      this.renderer.setAnimationLoop(this.render);
    } catch (e) {
      console.warn("ThreeViewport: Error restoring context resources:", e);
    }
  };

  constructor(canvas: HTMLCanvasElement, options: ViewportOptions = {}) {
    this.options = options;
    this.canvas = canvas;

    canvas.addEventListener("webglcontextlost", this.handleContextLost, false);
    canvas.addEventListener("webglcontextrestored", this.handleContextRestored, false);

    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({
        canvas,
        antialias: true,
        alpha: options.transparentBackground ?? false,
        powerPreference: "high-performance",
      });
    } catch (err) {
      console.warn("ThreeViewport: Primary WebGL context creation failed, retrying with fallback options:", err);
      try {
        renderer = new WebGLRenderer({
          canvas,
          antialias: false,
          alpha: options.transparentBackground ?? false,
          powerPreference: "default",
          precision: "mediump",
        });
      } catch (fallbackErr) {
        throw new Error(
          "WebGL context could not be created: " +
            (fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr))
        );
      }
    }

    this.renderer = renderer;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.78;

    this.camera = new PerspectiveCamera(45, 1, 0.1, 10_000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.copy(DEFAULT_DIRECTION).multiplyScalar(200);

    if (!options.transparentBackground) {
      this.scene.background = new Color(BACKGROUND_COLOUR);
    }
    this.scene.add(this.content);
    this.addLights();

    this.roomEnvironment = new RoomEnvironment();
    const pmrem = new PMREMGenerator(this.renderer);
    this.environment = pmrem.fromScene(this.roomEnvironment, 0.04).texture;
    pmrem.dispose();
    this.scene.environment = this.environment;

    this.grid = new GridHelper(
      GRID_EXTENT_MM,
      GRID_DIVISIONS,
      GRID_COLOUR_AXIS,
      GRID_COLOUR_LINES,
    );
    this.grid.rotation.x = Math.PI / 2; // the helper is built in XZ; scans are XY
    this.scene.add(this.grid);

    // Initialise grid colors based on user theme
    const savedTheme =
      typeof localStorage !== "undefined"
        ? localStorage.getItem("dental_theme")
        : null;
    const isDark =
      savedTheme === "dark" ||
      (!savedTheme &&
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-color-scheme: dark)").matches);
    if (isDark) {
      this.setGridTheme(true);
    }

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.zoomToCursor = true;
    // Turning is left to `orbit.ts` (one finger / primary drag rotates about the user's orbitCentre).
    // Two-finger touch gestures pan and pinch-zoom natively via OrbitControls (`TOUCH.DOLLY_PAN`).
    this.controls.enableRotate = false;
    this.controls.enablePan = true;
    this.controls.enableZoom = true;
    this.controls.touches = {
      ONE: TOUCH.ROTATE,
      TWO: TOUCH.DOLLY_PAN,
    };
    this.controls.addEventListener("change", this.handleControlsChanged);
    this.controls.addEventListener("end", this.handleCameraSettled);
    canvas.style.touchAction = "none";
    installOrbitDrag(canvas, {
      onTurn: (drag) => {
        if (this.isCameraLocked) return;
        if (this.pitchOnlyHandler) {
          this.isOrbitDragging = true;
          this.pitchOnlyHandler(drag.y);
          return;
        }
        this.isOrbitDragging = true;
        this.turnCamera(drag);
      },
      onPan: (drag) => {
        if (this.isCameraLocked || this.pitchOnlyHandler) return;
        this.isOrbitDragging = true;
        this.panCamera(drag);
      },
      onEnd: () => {
        this.isOrbitDragging = false;
        this.handleCameraSettled();
      },
      isLocked: () => this.isCameraLocked,
      isPanMode: () => this.panMode && !this.pitchOnlyHandler,
    });
    // A held finger asks for a new orbit centre, which is what a touch screen has instead of the
    // right-drag that moves one around with a mouse.
    installLongPress(canvas, {
      onLongPress: (point) => {
        this.setOrbitCentreAt(point);
      },
      isLocked: () => this.isCameraLocked,
    });
    canvas.addEventListener("wheel", this.handleWheelZoom, {
      capture: true,
      passive: true,
    });
    this.syncTrackedControlsState();

    // The timer is deliberately not connected to the Page Visibility API: nothing here is
    // animated against wall-clock time, and that API reports a zero delta whenever the tab
    // is in the background, which would stall the readout instead of just slowing it.
    this.resizeObserver = new ResizeObserver(this.handleResize);
    this.resizeObserver.observe(canvas);
    this.handleResize();

    // Curvature is measured off the main thread; what comes back is turned into colours here.
    this.painter.onEvent(this.handleSurface);

    // Hover raycasting — throttled with rAF and skipped during active drag or when disabled.
    if (options.onToothHover) {
      canvas.addEventListener("mousemove", (e: MouseEvent) => {
        if (!this.hoverEnabled || this.isOrbitDragging || (e.buttons & 7) !== 0) {
          if (this.hoveredLayerId !== null) {
            this.hoveredLayerId = null;
            this.options.onToothHover?.(null);
          }
          return;
        }
        if (this.hoverRafPending) return;
        this.hoverRafPending = true;
        requestAnimationFrame(() => {
          this.hoverRafPending = false;
          if (!this.hoverEnabled || this.isOrbitDragging || (e.buttons & 7) !== 0) return;
          this.handleHoverMove(e);
        });
      });
      canvas.addEventListener("mouseleave", () => {
        if (this.hoveredLayerId !== null) {
          this.hoveredLayerId = null;
          this.options.onToothHover?.(null);
        }
      });
    }

    this.renderer.setAnimationLoop(this.render);
  }

  addLayer(spec: LayerSpec): AddLayerOutcome {
    let layer: RenderedLayer;
    try {
      layer = this.createLayer(spec);
    } catch (error) {
      return { ok: false, reason: errorMessage(error) };
    }

    this.layers.set(layer.id, layer);
    this.content.add(layer.mesh);
    this.refreshSeparation();
    return { ok: true };
  }

  private readonly geometryCache = new Map<ArrayBuffer, BufferGeometry>();

  private createLayer(spec: LayerSpec): RenderedLayer {
    let geometry = spec.geometry;
    if (!geometry) {
      if (spec.stl) {
        geometry = this.geometryCache.get(spec.stl);
        if (!geometry) {
          const raw = this.loader.parse(spec.stl);
          const isUpper = !spec.label.toLowerCase().includes("lower");
          geometry = capPlanarOpenings(raw, isUpper);
          if (geometry.getAttribute("color")) {
            geometry.userData.baseColors = geometry.getAttribute("color")!.clone();
          }
          // Scanner exports often carry unusable facet normals, so shading is derived from
          // the triangles themselves.
          geometry.computeVertexNormals();
          geometry.computeBoundingBox();
          this.geometryCache.set(spec.stl, geometry);
        }
      } else {
        throw new Error(`Layer ${spec.id} missing both geometry and stl buffer`);
      }
    }

    // Only compute anatomical colors if the geometry does not already have native pre-baked colors
    if (spec.colour === "anatomical") {
      if (!geometry.getAttribute("color")) {
        computeAnatomicalColors(geometry, spec.label);
      }
    }

    const isAnatomical = spec.colour === "anatomical";
    const baseColor = isAnatomical ? "#ffffff" : spec.colour;

    const material = new MeshPhysicalMaterial({
      color: new Color(baseColor),
      roughness: 0.35,
      metalness: 0.01,
      clearcoat: 0.42,
      clearcoatRoughness: 0.18,
      ior: 1.50,
      envMapIntensity: 0.18,
      vertexColors: isAnatomical && Boolean(geometry.getAttribute("color")),
      side: DoubleSide,
    });

    if (isAnatomical) {
      material.onBeforeCompile = (shader) => {
        shader.fragmentShader = shader.fragmentShader.replace(
          "#include <lights_physical_fragment>",
          `#include <lights_physical_fragment>
          #if defined( USE_COLOR )
            // Distinguish Gum vs Attachment vs Tooth Enamel:
            // Attachment: Deep contrast orange
            bool isAttachment = ((vColor.r > 0.75 && vColor.g > 0.16 && vColor.g < 0.55 && vColor.b < 0.18) || (vColor.r > 0.85 && vColor.g > 0.35 && vColor.g < 0.72 && vColor.b < 0.28));
            // Gum: rich vascular oral mucosa (r > 0.35, r - g > 0.10, not attachment)
            bool isGum = (!isAttachment && vColor.r > 0.35 && (vColor.r - vColor.g) > 0.10);

            if (isAttachment) {
              // Clinical composite resin engager / attachment finish (deep contrast, semi-gloss, clean reflections)
              material.roughness = 0.24;
              #ifdef USE_CLEARCOAT
                material.clearcoat = 0.45;
                material.clearcoatRoughness = 0.15;
              #endif
            } else if (isGum) {
              // Moist biological oral mucosa (soft satin clearcoat to avoid white glare on scan micro-facets)
              material.roughness = 0.44;
              #ifdef USE_CLEARCOAT
                material.clearcoat = 0.20;
                material.clearcoatRoughness = 0.34;
              #endif
            } else {
              // Glazed natural dental enamel
              material.roughness = 0.32;
              #ifdef USE_CLEARCOAT
                material.clearcoat = 0.28;
                material.clearcoatRoughness = 0.20;
              #endif
              // Occlusal fissure & groove depth enhancement based on normal derivative curvature
              float crevice = clamp((length(dxy) - 0.04) * 1.8, 0.0, 0.42);
              material.diffuseColor *= (1.0 - crevice);
            }
          #endif
          `
        );
      };
    }

    // White on its own, because the ramp that arrives in the vertex colours is the reading.
    const measuredMaterial = new MeshBasicMaterial({
      vertexColors: true,
      // The ramp was chosen by what it looks like on a screen, and a tone curve would print it as
      // something else again.
      toneMapped: false,
      side: DoubleSide,
    });

    const mesh: Mesh<BufferGeometry, SurfaceMaterial> = new Mesh(
      geometry,
      material,
    );
    mesh.name = spec.label;
    // Placement is composed by hand, so three must not overwrite it each frame.
    mesh.matrixAutoUpdate = false;
    enableAcceleratedRaycast(mesh);

    return {
      id: spec.id,
      label: spec.label,
      colour: spec.colour,
      mesh,
      geometry,
      material,
      measuredMaterial,
      triangles: triangleCountOf(geometry),
      bounds: boundsOf(geometry),
      separationOffset: 0,
      visible: true,
      opacity: 1,
      transform: null,
      surface: "colour",
      smoothing: DEFAULT_SMOOTHING,
      measured: false,
    };
  }

  clearLayers(): void {
    for (const layer of this.layers.values()) {
      this.content.remove(layer.mesh);
      let isCached = false;
      for (const cached of this.geometryCache.values()) {
        if (cached === layer.geometry) {
          isCached = true;
          break;
        }
      }
      if (!isCached) {
        layer.geometry.dispose();
      }
      layer.material.dispose();
      layer.measuredMaterial.dispose();
    }
    this.layers.clear();
    this.isolatedId = null;
    this.hoveredLayerId = null;

    // Whatever the thread was measuring was measured from meshes that no longer exist, and a new
    // bundle's layers can reuse the same ids, so its work is stopped rather than inherited.
    this.painter.discard();
    this.needsRender = true;
  }

  removeLayer(id: string): void {
    const layer = this.layers.get(id);
    if (!layer) return;
    this.content.remove(layer.mesh);
    let isCached = false;
    for (const cached of this.geometryCache.values()) {
      if (cached === layer.geometry) {
        isCached = true;
        break;
      }
    }
    if (!isCached) {
      layer.geometry.dispose();
    }
    layer.material.dispose();
    layer.measuredMaterial.dispose();
    this.layers.delete(id);
    if (this.isolatedId === id) this.isolatedId = null;
    if (this.hoveredLayerId === id) this.hoveredLayerId = null;
    this.needsRender = true;
  }

  getLayerGeometry(id: string): BufferGeometry | null {
    if (this.layers.has(id)) return this.layers.get(id)!.geometry;
    let match: RenderedLayer | null = null;
    for (const [key, layer] of this.layers.entries()) {
      if (key === id || key.startsWith(`${id}-`)) {
        match = layer;
        if (layer.visible && layer.opacity > 0) return layer.geometry;
      }
    }
    return match?.geometry ?? null;
  }

  getLayerMesh(id: string): Mesh | null {
    if (this.layers.has(id)) return this.layers.get(id)!.mesh;
    let match: RenderedLayer | null = null;
    for (const [key, layer] of this.layers.entries()) {
      if (key === id || key.startsWith(`${id}-`)) {
        match = layer;
        if (layer.visible && layer.opacity > 0) return layer.mesh;
      }
    }
    return match?.mesh ?? null;
  }

  getThreeScene(): Scene {
    return this.scene;
  }

  getThreeCamera(): PerspectiveCamera {
    return this.camera;
  }

  getThreeRenderer(): WebGLRenderer {
    return this.renderer;
  }

  private isCameraLocked = false;
  private panMode = false;
  private pitchOnlyHandler: ((dy: number) => void) | null = null;

  getControls(): OrbitControls {
    return this.controls;
  }

  setCameraLocked(locked: boolean): void {
    this.isCameraLocked = locked;
    this.controls.enabled = !locked;
  }

  getCameraLocked(): boolean {
    return this.isCameraLocked;
  }

  setPitchOnlyMode(onPitchDeltaPx: ((dy: number) => void) | null): void {
    this.pitchOnlyHandler = onPitchDeltaPx;
    if (onPitchDeltaPx) {
      this.controls.enablePan = false;
      this.renderer.domElement.style.cursor = "ns-resize";
    } else {
      this.controls.enablePan = true;
      this.renderer.domElement.style.cursor = this.panMode ? "move" : "";
    }
  }

  setOcclusalPitchView(
    isUpper: boolean,
    pitchDeg: number,
    preserveZoom = false,
  ): void {
    const rad = (pitchDeg * Math.PI) / 180;
    const xAxis = new Vector3(1, 0, 0);
    const direction = new Vector3(0, isUpper ? -1 : 1, 0)
      .applyAxisAngle(xAxis, rad)
      .normalize();
    const up = new Vector3(0, 0, 1).applyAxisAngle(xAxis, rad).normalize();

    this.camera.up.copy(up);
    this.syncControlsUpAxis();

    const box = this.contentBounds();
    if (preserveZoom && box !== null) {
      const target = this.controls.target.clone();
      const dist = Math.max(10, this.camera.position.distanceTo(target));
      this.camera.position.copy(target).addScaledVector(direction, dist);
      this.camera.lookAt(target);
      this.controls.update();
      this.syncTrackedControlsState();
    } else if (box !== null) {
      this.frame(box, direction);
    }
    this.needsRender = true;
  }

  setPanMode(enabled: boolean): void {
    this.panMode = enabled;
    this.renderer.domElement.style.cursor = enabled ? "move" : "";
  }

  getPanMode(): boolean {
    return this.panMode;
  }

  setHoverEnabled(enabled: boolean): void {
    this.hoverEnabled = enabled;
    if (!enabled && this.hoveredLayerId !== null) {
      this.hoveredLayerId = null;
      this.options.onToothHover?.(null);
    }
  }

  requestRender(): void {
    this.needsRender = true;
  }

  projectPoint(
    point: { x: number; y: number; z: number },
    layerId?: string,
  ): { x: number; y: number; visible: boolean; depth?: number } | null {
    const width = this.lastSize?.width || this.renderer.domElement.clientWidth;
    const height = this.lastSize?.height || this.renderer.domElement.clientHeight;
    if (width <= 0 || height <= 0) return null;

    const v = new Vector3(point.x, point.y, point.z);
    if (layerId) {
      const layer = this.layers.get(layerId);
      if (layer) {
        layer.mesh.updateWorldMatrix(true, false);
        v.applyMatrix4(layer.mesh.matrixWorld);
      }
    }
    v.project(this.camera);

    const visible = v.z < 1.0 && v.z > -1.0;
    const x = (v.x * 0.5 + 0.5) * width;
    const y = (-v.y * 0.5 + 0.5) * height;

    return { x, y, visible, depth: v.z };
  }

  pickLayerPoint(
    clientX: number,
    clientY: number,
    targetLayerId?: string,
  ): { layerId: string; point: { x: number; y: number; z: number } } | null {
    const canvas = this.renderer.domElement;
    const { left, top, width, height } = canvas.getBoundingClientRect();
    if (width <= 0 || height <= 0) return null;
    const x = clientX - left;
    const y = clientY - top;

    let surfaces: Mesh[];
    if (targetLayerId) {
      const targetLayer = this.layers.get(targetLayerId);
      if (!targetLayer || !targetLayer.mesh.visible) return null;
      surfaces = [targetLayer.mesh];
    } else {
      surfaces = [...this.layers.values()]
        .map((l) => l.mesh)
        .filter((m) => m.visible);
    }

    const hit = pickedMesh({
      camera: this.camera,
      surfaces,
      point: { x, y },
      size: { width, height },
    });
    if (!hit) return null;

    let hitLayerId: string | null = null;
    for (const [id, layer] of this.layers) {
      if (layer.mesh === hit.mesh) {
        hitLayerId = id;
        break;
      }
    }
    if (!hitLayerId) return null;

    hit.mesh.updateWorldMatrix(true, false);
    const localPt = hit.point.clone();
    hit.mesh.worldToLocal(localPt);

    return {
      layerId: hitLayerId,
      point: {
        x: Number(localPt.x.toFixed(3)),
        y: Number(localPt.y.toFixed(3)),
        z: Number(localPt.z.toFixed(3)),
      },
    };
  }

  setLayerGeometry(id: string, geometry: BufferGeometry): void {
    const layer = this.layers.get(id);
    if (!layer) return;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    layer.geometry = geometry;
    layer.mesh.geometry = geometry;
    layer.bounds = boundsOf(geometry);
    layer.triangles = triangleCountOf(geometry);
    if (layer.colour === "anatomical") {
      if (geometry.userData.baseColors instanceof BufferAttribute && !geometry.getAttribute("color")) {
        geometry.setAttribute("color", geometry.userData.baseColors.clone());
      } else if (!geometry.getAttribute("color")) {
        computeAnatomicalColors(geometry, layer.label);
      }
      const hasColors = Boolean(geometry.getAttribute("color"));
      if (layer.material.vertexColors !== hasColors) {
        layer.material.vertexColors = hasColors;
        layer.material.needsUpdate = true;
      }
    }
    this.refreshSeparation();
    this.needsRender = true;
  }

  setLayerVisible(id: string, visible: boolean): void {
    const layer = this.layerFor(id);
    if (layer.visible === visible) return;
    layer.visible = visible;
    this.applyLayerState(layer);
    this.needsRender = true;
  }

  setLayerOpacity(id: string, opacity: number): void {
    const layer = this.layerFor(id);
    const clamped = clampUnit(opacity);
    if (layer.opacity === clamped) return;
    layer.opacity = clamped;
    this.applyLayerState(layer);
    this.needsRender = true;
  }

  setLayerColour(id: string, colour: string): void {
    const layer = this.layerFor(id);
    layer.colour = colour;
    if (colour === "anatomical") {
      // Restore clean base colors if present (e.g. after contacts mode is disabled)
      const posCount = layer.geometry.getAttribute("position")?.count;
      if (
        layer.geometry.userData.baseColors instanceof BufferAttribute &&
        layer.geometry.userData.baseColors.count === posCount
      ) {
        layer.geometry.setAttribute("color", layer.geometry.userData.baseColors.clone());
        layer.geometry.attributes["color"]!.needsUpdate = true;
      } else if (
        !layer.geometry.getAttribute("color") ||
        layer.geometry.getAttribute("color")?.count !== posCount
      ) {
        // ONLY compute if no vertex colors exist at all; NEVER overwrite existing vertex colors!
        computeAnatomicalColors(layer.geometry, layer.label);
        if (layer.geometry.getAttribute("color")) {
          layer.geometry.userData.baseColors = layer.geometry.getAttribute("color")!.clone();
        }
      }
      layer.material.vertexColors = Boolean(layer.geometry.getAttribute("color"));
      layer.material.color.set("#ffffff");
    } else if (colour === "contacts") {
      // Retain the contact collision heatmap vertex colors computed on the geometry
      layer.material.vertexColors = Boolean(layer.geometry.getAttribute("color"));
      layer.material.color.set("#ffffff");
    } else {
      layer.material.vertexColors = false;
      layer.material.color.set(colour);
    }
    layer.material.needsUpdate = true;
    this.needsRender = true;
  }

  setLayerTransform(id: string, transform: Matrix4Entries | null): void {
    const layer = this.layerFor(id);
    layer.transform = transform;
    this.applyPlacement(layer);
    this.needsRender = true;
  }

  setLayerSurface(id: string, surface: LayerSurface): void {
    const layer = this.layerFor(id);
    if (layer.surface === surface) return;

    layer.surface = surface;
    this.refreshSurface(layer);
    this.needsRender = true;
  }

  setLayerSmoothing(id: string, smoothing: number): void {
    const layer = this.layerFor(id);
    const passes = clampSmoothing(smoothing);
    if (layer.smoothing === passes) return;

    layer.smoothing = passes;
    this.refreshSurface(layer);
    this.needsRender = true;
  }

  /**
   * Spreads the layers apart, and pulls the camera back with them when they open.
   *
   * Being asked for the separation the layers already have is not a request to reframe: every
   * settings change comes through here, so reframing on each one would throw away a zoom or a pan
   * as soon as the user touched anything — switching the surface, moving an opacity slider,
   * soloing a layer.
   */
  setSeparation(factor: number): void {
    const wanted = clampUnit(factor);
    if (wanted === this.separationFactor) return;

    this.separationFactor = wanted;
    for (const layer of this.layers.values()) {
      this.applyPlacement(layer);
    }
    this.pullBackToFit();
  }

  isolate(id: string | null): void {
    this.isolatedId = id;
    for (const layer of this.layers.values()) {
      this.applyLayerState(layer);
    }
    this.needsRender = true;
  }

  fitAll(): void {
    const box = this.contentBounds();
    if (box === null) return;

    this.frame(box, this.currentDirection());
    this.syncGrid(box);
    this.needsRender = true;
  }

  fitLayer(id: string): void {
    this.frame(
      new Box3().setFromObject(this.layerFor(id).mesh),
      this.currentDirection(),
    );
    this.needsRender = true;
  }

  setView(view: StandardView): void {
    const pose = poseFor(view);
    this.camera.up.copy(pose.up);
    this.syncControlsUpAxis();

    const box = this.contentBounds();
    if (box !== null) this.frame(box, pose.direction);
    this.needsRender = true;
  }

  setGridVisible(visible: boolean): void {
    this.grid.visible = visible;
    this.needsRender = true;
  }

  setGridTheme(isDark: boolean): void {
    const axisColor = new Color(isDark ? 0x38bdf8 : GRID_COLOUR_AXIS); // luminous medical cyan in dark mode
    const lineColor = new Color(isDark ? 0x27354a : GRID_COLOUR_LINES); // crisp visible slate lines in dark mode
    const colors = this.grid.geometry.attributes.color;
    const positions = this.grid.geometry.attributes.position;
    if (!colors || !positions) return;

    for (let i = 0; i < colors.count; i += 2) {
      const x1 = positions.getX(i);
      const z1 = positions.getZ(i);
      const x2 = positions.getX(i + 1);
      const z2 = positions.getZ(i + 1);
      const isCenter =
        (Math.abs(x1) < 0.001 && Math.abs(x2) < 0.001) ||
        (Math.abs(z1) < 0.001 && Math.abs(z2) < 0.001);
      const col = isCenter ? axisColor : lineColor;
      colors.setXYZ(i, col.r, col.g, col.b);
      colors.setXYZ(i + 1, col.r, col.g, col.b);
    }
    colors.needsUpdate = true;
    this.needsRender = true;
  }

  setBackgroundColor(color: number | string): void {
    const c = new Color(color);
    if (this.scene.background instanceof Color) {
      this.scene.background.copy(c);
    } else {
      this.scene.background = c.clone();
    }
    const luminance = 0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
    this.setGridTheme(luminance < 0.5);
    this.needsRender = true;
  }

  setOrbitCentreAt(point: ScreenPoint): boolean {
    const canvas = this.renderer.domElement;
    const { left, top, width, height } = canvas.getBoundingClientRect();

    const picked = pickedPoint({
      camera: this.camera,
      surfaces: [...this.layers.values()].map((layer) => layer.mesh),
      point: { x: point.x - left, y: point.y - top },
      size: { width, height },
    });
    if (picked === null) return false;

    // Silent pivot update (avoids flashing a distracting yellow marker over wax on click-hold)
    this.orbitCentre.copy(picked);
    this.handleCameraSettled();
    this.options.onOrbitCentre?.();
    return true;
  }

  /**
   * Raycasts the current mouse position and fires `onToothHover` when the hovered layer changes.
   * Called at most once per animation frame (throttled by the caller).
   */
  private handleHoverMove(e: MouseEvent): void {
    const canvas = this.renderer.domElement;
    const { left, top, width, height } = canvas.getBoundingClientRect();
    const x = e.clientX - left;
    const y = e.clientY - top;

    const hit = pickedMesh({
      camera: this.camera,
      surfaces: [...this.layers.values()].map((layer) => layer.mesh),
      point: { x, y },
      size: { width, height },
    });

    if (hit === null) {
      if (this.hoveredLayerId !== null) {
        this.hoveredLayerId = null;
        this.options.onToothHover?.(null);
      }
      return;
    }

    // Identify the layer by matching the mesh's name to layer labels.
    let hitLayerId: string | null = null;
    for (const [id, layer] of this.layers) {
      if (layer.mesh === hit.mesh) {
        hitLayerId = id;
        break;
      }
    }
    if (hitLayerId === null) return;

    this.hoveredLayerId = hitLayerId;
    this.options.onToothHover?.({
      layerId: hitLayerId,
      canvasX: x,
      canvasY: y,
      hitPoint: { x: hit.point.x, y: hit.point.y, z: hit.point.z },
    });
  }

  getCamera(): CameraView {
    const { x, y, z } = this.camera.position;
    const { x: tx, y: ty, z: tz } = this.controls.target;
    const { x: cx, y: cy, z: cz } = this.orbitCentre;

    return {
      position: [x, y, z],
      target: [tx, ty, tz],
      orbitCentre: [cx, cy, cz],
    };
  }

  setCamera(view: CameraView): void {
    this.camera.position.set(...view.position);
    this.controls.target.set(...view.target);
    // A view stored before the centre was the user's to move has none to come back to, and what the
    // camera looks at is the best the middle of the model can be recovered from.
    this.orbitCentre.set(...(view.orbitCentre ?? view.target));

    const box = this.contentBounds();
    if (box !== null) this.limitZoom(box);
    this.syncControlsUpAxis();
    this.controls.update();
    this.syncTrackedControlsState();
    this.needsRender = true;
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;

    this.canvas.removeEventListener("wheel", this.handleWheelZoom, {
      capture: true,
    });
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored);

    try {
      this.renderer.setAnimationLoop(null);
    } catch {}
    this.timer.dispose();
    this.resizeObserver.disconnect();
    this.controls.removeEventListener("change", this.handleControlsChanged);
    this.controls.removeEventListener("end", this.handleCameraSettled);
    this.clearLayers();
    this.painter.dispose();
    this.grid.geometry.dispose();
    this.grid.material.dispose();
    try {
      this.roomEnvironment.dispose();
    } catch {}
    try {
      this.environment.dispose();
    } catch {}
    this.controls.dispose();

    for (const geom of this.geometryCache.values()) {
      try {
        geom.dispose();
      } catch {}
    }
    this.geometryCache.clear();

    // Explicitly force context loss to immediately release the WebGL context slot back to browser pool
    try {
      if (typeof (this.renderer as any).forceContextLoss === "function") {
        (this.renderer as any).forceContextLoss();
      }
    } catch {}
    try {
      this.renderer.dispose();
    } catch {}
  }

  setExposure(exposure: number): void {
    this.renderer.toneMappingExposure = Math.max(0.2, Math.min(2.0, exposure));
    this.needsRender = true;
  }

  getExposure(): number {
    return this.renderer.toneMappingExposure;
  }

  private addLights(): void {
    // 1. Soft balanced ambient hemisphere (warm dental studio ceiling, dark neutral base)
    this.scene.add(new HemisphereLight(0xfff8ee, 0x141824, 0.14));

    // 2. Primary Clinical Key Light (Anterior-Superior-Right):
    // Positioned at ~35° elevation and ~28° azimuth from front-right (+X, +Y, +Z).
    // Casts natural anatomical micro-shadows into embrasures, developmental grooves,
    // and attachment borders to give sculpted 3D definition without harsh glare.
    const key = new DirectionalLight(0xfffbf2, 0.40);
    key.position.set(40, 55, 75);
    this.scene.add(key);

    // 3. Bilateral Contralateral Fill Light (Anterior-Superior-Left):
    // Positioned at ~30° elevation from front-left (-X, +Y, +Z).
    // Balances the key light so the patient's right quadrant (Q1/Q4) is fully legible
    // and free of heavy pitch-black shadows.
    const fill = new DirectionalLight(0xeef4ff, 0.22);
    fill.position.set(-45, 45, 65);
    this.scene.add(fill);

    // 4. Overhead Occlusal & Incisal Crest Key Light (Superior-Overhead):
    // Positioned directly above (+Y) slightly anterior (+Z).
    // Illuminates the occlusal tables, masticatory groove patterns, cusp inclines,
    // and incisal edges with crisp definition.
    const overhead = new DirectionalLight(0xffffff, 0.20);
    overhead.position.set(0, 85, 20);
    this.scene.add(overhead);

    // 5. Lingual / Palatal Depth Light (Posterior-Superior):
    // Situated behind the dental arches (-Z) and elevated (+Y).
    // Ensures that when orbiting to inspect lingual surfaces, lingual attachments,
    // or the palatal vault, surfaces remain well-defined and clearly illuminated.
    const lingual = new DirectionalLight(0xf5f3ee, 0.16);
    lingual.position.set(-15, 50, -70);
    this.scene.add(lingual);

    // 6. Subtle Lower Mandibular Bounce:
    // Gentle upward bounce (-Y) preventing the lowest mandibular base from turning pitch black.
    const bounce = new DirectionalLight(0xedf2f7, 0.06);
    bounce.position.set(0, -60, 25);
    this.scene.add(bounce);
  }

  private layerFor(id: string): RenderedLayer {
    const layer = this.layers.get(id);
    if (layer === undefined) {
      for (const [key, l] of this.layers.entries()) {
        if (key === id || key.startsWith(`${id}-`)) {
          return l;
        }
      }
      throw new Error(`No layer with id "${id}" has been added.`);
    }
    return layer;
  }

  /**
   * Recomputes how far each layer travels, because separation depends on the whole set: a
   * layer added later changes what "the middle" means for the ones already there.
   */
  private refreshSeparation(): void {
    const offsets = separationOffsets(
      [...this.layers.values()].map((layer) => ({
        id: layer.id,
        bounds: layer.bounds,
      })),
    );

    for (const layer of this.layers.values()) {
      layer.separationOffset = offsets.get(layer.id) ?? 0;
      this.applyPlacement(layer);
    }
  }

  private applyPlacement(layer: RenderedLayer): void {
    layer.mesh.matrix.copy(
      layerPlacement(
        layer.transform,
        layer.separationOffset * this.separationFactor,
      ),
    );
    layer.mesh.matrixWorldNeedsUpdate = true;
  }

  /** Folds the user's settings and any isolated layer into what the renderer sees. */
  private applyLayerState(layer: RenderedLayer): void {
    const look = appearanceOf(layer, this.isolatedId);
    layer.mesh.visible = look.visible;

    for (const material of [layer.material, layer.measuredMaterial]) {
      material.opacity = layer.opacity;
      material.transparent = look.transparent;
      material.depthWrite = look.depthWrite;
    }
  }

  /**
   * Asks for the layer's corners to be coloured by its surface, or puts its own colour back.
   *
   * The geometry goes to the thread the first time and is kept there, so changing the scalar — and
   * switching back to plain colour — costs no measuring at all. The measurement is deliberately
   * not thrown away when colour is shown again: a jaw is big enough that letting it go would turn
   * every toggle into a wait.
   */
  private refreshSurface(layer: RenderedLayer): void {
    if (layer.surface === "colour") return showOwnColour(layer);

    this.paint(layer, layer.surface);
  }

  private paint(layer: RenderedLayer, surface: CurvatureKind): void {
    const first = !layer.measured;
    layer.measured = true;
    this.painter.paint({
      id: layer.id,
      surface,
      smoothing: layer.smoothing,
      ...this.geometryFor(layer, first),
    });
  }

  /** The geometry, on the one request that hands it over, and nothing on the ones that do not. */
  private geometryFor(
    layer: RenderedLayer,
    first: boolean,
  ): Pick<PaintRequest, "geometry"> {
    if (!first) return {};

    return {
      geometry: {
        positions: cornersOf(layer.geometry),
        tolerance: toleranceOf(layer.bounds),
      },
    };
  }

  /** The box around what is on screen, which is what the camera is framed on. */
  private contentBounds(): Box3 | null {
    return visibleBoundsOf(this.content.children);
  }

  /** Snapshots camera & controls target so pure pan translations can shift `orbitCentre`. */
  private syncTrackedControlsState(): void {
    this.lastControlsTarget.copy(this.controls.target);
    this.lastControlsCamPos.copy(this.camera.position);
  }

  /** Anchors `orbitCentre` onto the zoomed tooth surface under the pointer when zooming in. */
  private readonly handleWheelZoom = (event: WheelEvent): void => {
    if (this.isCameraLocked) return;
    if (event.deltaY < 0) {
      const { left, top, width, height } =
        this.renderer.domElement.getBoundingClientRect();
      const picked = pickedPoint({
        camera: this.camera,
        surfaces: [...this.layers.values()].map((layer) => layer.mesh),
        point: { x: event.clientX - left, y: event.clientY - top },
        size: { width, height },
      });
      if (picked !== null) {
        this.orbitCentre.copy(picked);
        const viewDir = this.viewDirection();
        const depth = Math.max(
          this.controls.minDistance,
          picked.clone().sub(this.camera.position).dot(viewDir),
        );
        this.controls.target
          .copy(this.camera.position)
          .addScaledVector(viewDir, depth);
        this.syncTrackedControlsState();
      }
    } else if (event.deltaY > 0) {
      const box = this.contentBounds();
      if (box !== null) {
        const fitDist = extentOf(box) * 1.4;
        if (
          this.camera.position.distanceTo(this.controls.target) >
          fitDist * 0.75
        ) {
          this.orbitCentre.lerp(box.getCenter(new Vector3()), 0.35);
        }
      }
    }
    this.needsRender = true;
  };

  /** Keeps OrbitControls' internal up-vector quaternion synchronized with free-tumble `camera.up`. */
  private syncControlsUpAxis(): void {
    const ctrl = this.controls as unknown as {
      _quat?: Quaternion;
      _quatInverse?: Quaternion;
    };
    if (ctrl._quat && ctrl._quatInverse) {
      ctrl._quat.setFromUnitVectors(this.camera.up, new Vector3(0, 1, 0));
      ctrl._quatInverse.copy(ctrl._quat).invert();
    }
  }

  /** Turns the camera about the orbit centre, as the pointer drags. */
  private turnCamera(drag: { readonly x: number; readonly y: number }): void {
    // How far in front of the camera the point it looks at sits, which is `OrbitControls`' business
    // and has to survive the turn: the turn is about the orbit centre, not about that point.
    const reach = this.camera.position.distanceTo(this.controls.target);

    turnAbout(
      this.camera,
      this.orbitCentre,
      turnFor(drag, this.renderer.domElement.clientHeight),
    );
    this.syncControlsUpAxis();
    this.controls.target
      .copy(this.camera.position)
      .addScaledVector(this.viewDirection(), reach);
    this.controls.update();
    this.syncTrackedControlsState();
    this.needsRender = true;
  }

  /** Translates camera, target, and orbit pivot flat across the screen without tilting the view. */
  private panCamera(drag: { readonly x: number; readonly y: number }): void {
    const height = Math.max(1, this.renderer.domElement.clientHeight);
    const dist = Math.max(0.5, this.camera.position.distanceTo(this.controls.target));
    const halfFovRad = (this.camera.fov * 0.5 * Math.PI) / 180;
    const spanY = 2 * dist * Math.tan(halfFovRad);

    const camRight = new Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion).normalize();
    const camUp = new Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion).normalize();

    const offset = new Vector3()
      .addScaledVector(camRight, -(drag.x / height) * spanY)
      .addScaledVector(camUp, (drag.y / height) * spanY);

    this.camera.position.add(offset);
    this.controls.target.add(offset);
    this.orbitCentre.add(offset);
    this.controls.update();
    this.syncTrackedControlsState();
    this.needsRender = true;
  }

  /** The way the camera looks, which is the line the point it looks at has to sit on. */
  private viewDirection(): Vector3 {
    return this.camera.getWorldDirection(new Vector3());
  }

  /**
   * Pulls back to keep all of the assembly in view, without moving the grid.
   *
   * Opening it makes the assembly taller, so this is what a separation change ends with.
   */
  private pullBackToFit(): void {
    const box = this.contentBounds();
    if (box === null) return;

    this.frame(box, this.currentDirection());
  }

  /**
   * Frames `box` from `direction`.
   *
   * The camera ends up looking at the middle of the box, which is also what puts the orbit centre
   * back where it started — the whole of what Re-center promises about it.
   */
  private frame(box: Box3, direction: Vector3): void {
    const framing = framingFor({
      bounds: box,
      fov: this.camera.fov,
      aspect: this.camera.aspect,
      direction,
    });

    this.camera.position.copy(framing.position);
    this.camera.near = framing.near;
    this.camera.far = framing.far;
    this.camera.updateProjectionMatrix();

    this.controls.target.copy(framing.target);
    this.controls.minDistance = framing.minDistance;
    this.controls.maxDistance = framing.maxDistance;
    // Framing is what puts the orbit centre back in the middle of the model, which is what Re-center
    // promises: the camera turns about what it was just framed on. That is a change to the view a
    // session remembers like any other.
    this.orbitCentre.copy(framing.target);
    this.controls.update();
    this.syncTrackedControlsState();
    this.handleCameraSettled();
  }

  private limitZoom(box: Box3): void {
    const limits = zoomLimitsFor(box);
    this.controls.minDistance = limits.minDistance;
    this.controls.maxDistance = limits.maxDistance;
  }

  private syncGrid(box: Box3): void {
    const placement = gridPlacementFor(box);
    this.grid.scale.setScalar(placement.scale);
    this.grid.position.copy(placement.position);
  }

  private currentDirection(): Vector3 {
    const direction = this.camera.position.clone().sub(this.controls.target);
    return direction.lengthSq() === 0
      ? DEFAULT_DIRECTION.clone()
      : direction.normalize();
  }

  /** The way the camera looks, which is the line an orbit centre has to sit along. */

  private readonly handleResize = (): void => {
    const size = resizeFor({
      width: this.renderer.domElement.clientWidth,
      height: this.renderer.domElement.clientHeight,
      previous: this.lastSize,
    });
    if (size === null) return;

    this.lastSize = size;
    this.renderer.setSize(size.width, size.height, false);
    this.camera.aspect = size.aspect;
    this.camera.updateProjectionMatrix();
    this.needsRender = true;
  };

  private readonly handleControlsChanged = (): void => {
    this.needsRender = true;
  };

  private readonly handleCameraSettled = (): void => {
    this.needsRender = true;
    this.options.onCameraSettled?.();
  };

  /**
   * Takes the colours the thread measured, or gives up on them.
   *
   * A reply can arrive for a scalar the user has already moved on from; what to do about that is
   * `replyFor`'s decision, and all that is left here is telling the renderer about it.
   */
  private readonly handleSurface = (event: SurfaceEvent): void => {
    const layer = this.layers.get(event.id);
    if (layer === undefined) return;

    applySurfaceReply(layer, replyFor(event, layer), this.tell);
    this.needsRender = true;
  };

  /** Says how a layer's surfacing is going, when there is anyone to say it to. */
  private readonly tell = (progress: SurfaceProgress): void => {
    this.options.onSurface?.(progress);
  };

  private readonly render = (timestamp: number): void => {
    if (this.isDisposed) return;
    try {
      const gl = this.renderer.getContext();
      if (gl && typeof gl.isContextLost === "function" && gl.isContextLost()) {
        return;
      }
    } catch {}
    this.timer.update(timestamp);
    const elapsed = this.timer.getDelta();
    const controlsMoved = this.controls.update();
    if (controlsMoved) {
      this.needsRender = true;
    }
    this.tmpCamDelta.copy(this.camera.position).sub(this.lastControlsCamPos);
    this.tmpTargetDelta.copy(this.controls.target).sub(this.lastControlsTarget);
    if (this.tmpTargetDelta.lengthSq() > 1e-10) {
      // Shift orbitCentre along any lateral screen-plane pan translation even if simultaneous
      // pinch-zoom moves the camera along the view ray.
      const viewDir = this.viewDirection();
      const diff = this.tmpCamDelta.clone().sub(this.tmpTargetDelta);
      const alongView = viewDir.multiplyScalar(diff.dot(viewDir));
      const lateralDiffSq = diff.sub(alongView).lengthSq();
      if (lateralDiffSq < 1e-3) {
        this.orbitCentre.add(this.tmpTargetDelta);
      }
    }
    this.syncTrackedControlsState();
    if (!this.needsRender) {
      return;
    }
    this.needsRender = false;
    this.renderer.render(this.scene, this.camera);
    this.reportStats(elapsed);
  };

  private reportStats(elapsed: number): void {
    const stats = this.stats.add(elapsed, () => this.drawnContent());
    if (stats !== null) this.options.onStats?.(stats);
  }

  /** What a reading says about the work, read only on the frames a reading is due. */
  private drawnContent(): DrawnContent {
    return {
      visibleTriangles: visibleTrianglesOf(this.layers.values()),
      drawCalls: this.renderer.info.render.calls,
    };
  }
}

export function createViewport(
  canvas: HTMLCanvasElement,
  options: ViewportOptions = {},
): Viewport {
  return new ThreeViewport(canvas, options);
}

function triangleCountOf(geometry: BufferGeometry): number {
  const positions = geometry.attributes["position"];
  return positions === undefined ? 0 : Math.floor(positions.count / 3);
}

function boundsOf(geometry: BufferGeometry): Bounds {
  const box = geometry.boundingBox;
  if (box === null) return { min: [0, 0, 0], max: [0, 0, 0] };

  return {
    min: [box.min.x, box.min.y, box.min.z],
    max: [box.max.x, box.max.y, box.max.z],
  };
}

/**
 * The mesh's corners as a flat array, which is what the curvature fit welds into a surface.
 *
 * Read through the attribute rather than off its array, so nothing has to be assumed about how
 * three is holding them — and copied, because the thread takes the buffer away with it.
 */
function cornersOf(geometry: BufferGeometry): Float32Array {
  const attribute = geometry.getAttribute("position");
  const corners = new Float32Array(attribute.count * 3);

  for (let corner = 0; corner < attribute.count; corner += 1) {
    corners[corner * 3] = attribute.getX(corner);
    corners[corner * 3 + 1] = attribute.getY(corner);
    corners[corner * 3 + 2] = attribute.getZ(corner);
  }
  return corners;
}

/** How far apart two corners can be and still have been the same point to the scanner. */
function toleranceOf(bounds: Bounds): number {
  const span = Math.hypot(
    bounds.max[0] - bounds.min[0],
    bounds.max[1] - bounds.min[1],
    bounds.max[2] - bounds.min[2],
  );
  return span * WELD_FRACTION;
}

/**
 * Computes realistic anatomical vertex colors for dental models:
 * Enamel tooth ivory on the crowns and healthy gingival mucosa pink on the gums.
 */
/**
 * Paints each vertex with an anatomically correct colour based on its vertical
 * (occlusal-to-gingival) position in the scan.
 *
 * Axis conventions in this viewer (camera.up = Z, grid lies in XY):
 *   X = left / right across the arch
 *   Y = labial-to-lingual depth (front-to-back)
 * Axis conventions in dental scan space:
 *   X = left / right across the arch
 *   Z = anterior-to-posterior depth (front-to-back)
 *   Y = occlusal-to-gingival HEIGHT — the vertical axis for crown vs gum separation
 *
 * Upper arch in scene space:
 *   Y high → gingival base (attached to maxilla)
 *   Y low  → crown tips (pointing downward toward the mandible)
 *
 * Lower arch in scene space:
 *   Y low  → gingival base (attached to mandibular ridge)
 *   Y high → crown tips (pointing upward toward the maxilla)
 */
export { computeAnatomicalColors } from "./dental-segmentation";
