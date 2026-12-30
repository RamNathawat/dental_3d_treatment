import type { CurvatureKind, Range } from "../domain/curvature";
import type { Matrix4Entries } from "../domain/matrix4";
import type { CameraView, LayerSurface } from "../domain/view-settings";

/** Orthographic directions the camera can snap to. Assumes a Z-up scan space. */
export type StandardView =
  "top" | "bottom" | "front" | "back" | "left" | "right";

/** A place on the canvas, in the coordinates a pointer event reports. */
export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
}

export interface LayerSpec {
  readonly id: string;
  readonly label: string;
  readonly colour: string;
  /** Raw STL bytes; the viewport decides how to decode them if geometry is not provided. */
  readonly stl?: ArrayBuffer;
  /** Direct pre-parsed BufferGeometry (e.g. from native GLB loader). */
  readonly geometry?: import("three").BufferGeometry;
}

export type AddLayerOutcome =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

export interface ViewportStats {
  readonly fps: number;
  readonly visibleTriangles: number;
  readonly drawCalls: number;
}

export interface ViewportOptions {
  /** If true, the WebGL canvas has transparent background so DOM elements can show behind it. */
  readonly transparentBackground?: boolean;
  readonly onStats?: (stats: ViewportStats) => void;
  /** Called when the camera settles, so where it ended up can be remembered. */
  readonly onCameraSettled?: () => void;
  /** Called as a layer's surface is measured and coloured. */
  readonly onSurface?: (progress: SurfaceProgress) => void;
  /** Called when the orbit centre has been moved onto a layer. */
  readonly onOrbitCentre?: () => void;
  /**
   * Called on every mousemove that hits or leaves a layer.
   * `layerId` is the id of the hovered layer, or null when the cursor leaves all layers.
   * `canvasX` / `canvasY` are the pixel coords within the canvas element.
   */
  readonly onToothHover?: (
    hit: {
      layerId: string;
      canvasX: number;
      canvasY: number;
      hitPoint: { x: number; y: number; z: number };
    } | null,
  ) => void;
}

/** What a layer's surfacing is doing, apart from which layer it is doing it to. */
export type SurfaceState =
  | { readonly state: "measuring" }
  | {
      readonly state: "painted";
      readonly milliseconds: number;
      /** Which scalar was measured, and over what range of it the colours were spread. */
      readonly scalar: CurvatureKind;
      readonly range: Range;
    }
  | { readonly state: "failed"; readonly reason: string };

/** What a layer's surfacing is doing, for the status line. */
export type SurfaceProgress = SurfaceState & {
  readonly id: string;
  readonly label: string;
};

/**
 * The 3D surface the UI drives.
 *
 * The UI never talks to a renderer directly, so interaction can be tested against a
 * stand-in and the rendering library stays replaceable.
 */
export interface Viewport {
  addLayer(spec: LayerSpec): AddLayerOutcome;
  clearLayers(): void;
  removeLayer(id: string): void;
  getLayerGeometry?(id: string): import("three").BufferGeometry | null;
  setLayerGeometry?(id: string, geometry: import("three").BufferGeometry): void;
  getLayerMesh?(id: string): import("three").Mesh | null;
  getThreeScene?(): import("three").Scene;
  getThreeCamera?(): import("three").PerspectiveCamera;
  getThreeRenderer?(): import("three").WebGLRenderer;
  getControls?(): any;
  setCameraLocked?(locked: boolean): void;
  getCameraLocked?(): boolean;
  /** Aligns camera to the arch's occlusal top-down view pitched strictly along A-P tiltX (0° roll/yaw). */
  setOcclusalPitchView?(isUpper: boolean, pitchDeg: number, preserveZoom?: boolean): void;
  /** Locks horizontal yaw/roll orbit and routes vertical pointer drags to the pitch callback while non-null. */
  setPitchOnlyMode?(onPitchDeltaPx: ((dy: number) => void) | null): void;
  setPanMode?(enabled: boolean): void;
  getPanMode?(): boolean;
  setHoverEnabled?(enabled: boolean): void;
  requestRender?(): void;
  /** Projects a 3D coordinate in scan space to 2D canvas pixel coordinates. */
  projectPoint?(
    point: { x: number; y: number; z: number },
    layerId?: string,
  ): { x: number; y: number; visible: boolean; depth?: number } | null;
  /** Picks a 3D surface point in a layer's local space from browser client coordinates. */
  pickLayerPoint?(
    clientX: number,
    clientY: number,
    targetLayerId?: string,
  ): { layerId: string; point: { x: number; y: number; z: number } } | null;

  setLayerVisible(id: string, visible: boolean): void;
  /** `opacity` is 0 (invisible) to 1 (solid). */
  setLayerOpacity(id: string, opacity: number): void;
  setLayerColour(id: string, colour: string): void;
  /** Places the layer with the export's `.matrix4` transform, or leaves it in scan space. */
  setLayerTransform(id: string, transform: Matrix4Entries | null): void;
  /** Colours the layer by its own colour, or by a scalar measured from its surface. */
  setLayerSurface(id: string, surface: LayerSurface): void;
  /** One-ring passes the curvature estimate is blurred by, 0 to `MAX_SMOOTHING`. */
  setLayerSmoothing(id: string, smoothing: number): void;

  /** Shows `id` on its own, or restores every layer the user left visible when given `null`. */
  isolate(id: string | null): void;

  /**
   * Spreads the layers apart along the occlusal axis: `0` leaves them as scanned, `1` opens
   * the assembly to twice its scanned height.
   */
  setSeparation(factor: number): void;

  fitAll(): void;
  fitLayer(id: string): void;

  /**
   * Makes whatever is under `point` the centre a later orbit or zoom turns about, and says whether
   * the press found a layer at all.
   *
   * The camera is left where it is — see `pivotFor` — so nothing on screen moves. Framing the model
   * puts the centre back where it was.
   */
  setOrbitCentreAt(point: ScreenPoint): boolean;
  setView(view: StandardView): void;
  setGridVisible(visible: boolean): void;
  setGridTheme?(isDark: boolean): void;
  setBackgroundColor?(color: number | string): void;
  setExposure?(exposure: number): void;
  getExposure?(): number;

  /** Where the camera is now, for remembering a session. */
  getCamera(): CameraView;
  /** Puts the camera back where it was left. */
  setCamera(view: CameraView): void;

  dispose(): void;
}
