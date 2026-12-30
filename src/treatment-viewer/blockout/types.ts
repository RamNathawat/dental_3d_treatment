/**
 * Types and interfaces for Milestone 4:
 * Automated Undercut & Blockout Studio, Review & Multi-Model Workflow.
 */

import type { BufferGeometry } from "three";

/** Insertion axis vector defining the draw direction for clear aligners. */
export interface InsertionAxis {
  x: number;
  y: number;
  z: number;
  /** Manual tilt adjustment in degrees along X (mesial-distal) */
  tiltX: number;
  /** Manual tilt adjustment in degrees along Y/Z (buccal-lingual; locked to 0 in Pitch-Only mode) */
  tiltY: number;
  /** When true, auto-adapts pull-off angle per treatment stage; default false (locked single pull-off axis). */
  autoOptimize?: boolean;
  /** When true, the operator has explicitly locked this arch's pull-off pitch for the entire case. */
  locked?: boolean;
}

/** Result of automated surveying and undercut depth analysis. */
export interface SurveyAnalysis {
  /** Depth of undercut in millimeters for each vertex in the mesh. */
  readonly depths: Float32Array;
  /** Color attribute array (RGB) representing the clinical heatmap. */
  readonly heatmapColors: Float32Array;
  /** Maximum undercut depth observed (mm). */
  readonly maxDepthMm: number;
  /** Average undercut depth across affected areas (mm). */
  readonly avgDepthMm: number;
  /** Estimated undercut surface area (mm²). */
  readonly undercutAreaMm2: number;
  /** Indices of vertices located on or below the survey line (maximum contour). */
  readonly undercutIndices: Uint32Array;
}

/** Configuration for Interproximal Wax Blockout (Component 1). */
export interface InterproximalConfig {
  /** Master toggle to apply interproximal wax. */
  enabled: boolean;
  /** Thickness of wax added between adjacent teeth (mm). Default: 0.6 mm. */
  thicknessMm: number;
  /** Whether to bridge wider edentulous spans / missing tooth gaps. */
  bridgeSpaces: boolean;
}

/** Configuration for Gingival Line Blockout (Component 2). */
export interface GingivalConfig {
  /** Master toggle for gingival margin relief. Doctor decides per case. */
  enabled: boolean;
  /** Offset relief along the cervical sulcus margin (mm). Default: 0.3 mm. */
  reliefMm: number;
  /** Exclude flat edentulous ridges where teeth are missing. */
  excludeEdentulous: boolean;
}

/** Configuration for Dentition Undercut Blockout (Component 3). */
export interface UndercutConfig {
  /** Master toggle for undercut fill. */
  enabled: boolean;
  /** Maximum allowable undercut depth before blockout occurs (mm). Default: 0.5 mm. */
  maxDepthMm: number;
  /** Minimum draft angle relative to insertion vector (degrees). Default: 2.0 deg. */
  draftAngleDeg: number;
  /**
   * Per-tooth overrides using ISO/FDI numbering (11–18, 21–28, 31–38, 41–48).
   * True = enabled, False = excluded from blockout.
   */
  perTooth: Record<number, boolean>;
}

/** 3D Sculpt Tool (Digital Wax Carver) state (Component 4). */
export type SculptMode = "off" | "add" | "remove" | "smooth";

/**
 * Brush boundary containment mode:
 * - "smart": Automatically confines Add/Carve/Smooth wax to the detected undercut silhouette
 *   and active interproximal embrasure pocket, preventing circular overspill onto flat labial enamel.
 * - "freeform": Classic unconstrained circular 3D spatula brush.
 */
export type SculptBoundaryMode = "smart" | "freeform";

export interface SculptConfig {
  mode: SculptMode;
  /** Brush sphere radius in millimeters (0.6 mm – 8.0 mm). Default: 3.5 mm. */
  radiusMm: number;
  /** Flow strength / intensity (0.1 – 1.0). Default: 0.5. */
  strength: number;
  /** Undercut boundary containment mode. Default: "smart". */
  boundaryMode?: SculptBoundaryMode;
}

/** Spatial 3D brush sample so Add / Remove / Smooth strokes apply to both interproximal wedges and surface relief. */
export interface SculptBrushStroke {
  readonly center: readonly [number, number, number];
  readonly radiusMm: number;
  readonly mode: "add" | "remove" | "smooth";
  readonly deltaMm: number;
  /** Local-space view direction from hit point toward camera (ensures Carve only indents front-facing walls). */
  readonly normal?: readonly [number, number, number];
  /** When true, stroke is bounded to detected undercuts & active interproximal pocket. */
  readonly smartBounded?: boolean;
  /** Contact key locked during a smart interproximal pocket stroke (e.g. "11-21"). */
  readonly lockedContactKey?: string;
}

/** Clinical arch geometry context supplied to WaxSculptor for Smart Undercut Boundary containment. */
export interface SculptBoundaryContext {
  /** Per-vertex undercut depth in mm from analyzeUndercuts(). */
  readonly undercutDepths: Float32Array;
  /** Optional per-vertex gum classification (1 = gum, 0 = tooth/unsegmented). */
  readonly isGumVertex?: Uint8Array;
  /** Arch orientation (true = upper, false = lower). */
  readonly isUpper: boolean;
  /** Active interproximal contact pockets for embrasure corridor locking. */
  readonly contacts: ReadonlyArray<{
    readonly contactKey: string;
    readonly contactPoint: readonly [number, number, number];
    readonly normal?: readonly [number, number, number];
    readonly apexY: number;
    readonly baseY: number;
    readonly spanMm: number;
    readonly clearanceMm?: number;
  }>;
  /** Contact keys that currently have an active rendered interproximal wax wedge. */
  readonly hasInterproximalWedgeKeys?: ReadonlySet<string>;
  /** Optional arch frame for occlusal/incisal protection. */
  readonly archFrame?: {
    readonly midX: number;
    readonly focalZ: number;
    readonly maxSpanAngle: number;
    readonly isFullArch: boolean;
    readonly smoothPeak: Float32Array;
    readonly minY: number;
    readonly maxY: number;
    readonly modelHeight: number;
  };
}

/** Suction or resin drainage hole placed on model base. */
export interface DrainHole {
  id: string;
  position: [number, number, number];
  normal: [number, number, number];
  diameterMm: number;
}

/** 3D Print Preparation and Slicing settings. */
export interface PrintPrepConfig {
  /** Scale factor to compensate for photopolymer resin post-curing shrinkage (e.g. 100.5%). */
  shrinkageScalePercent: number;
  /** Base drainage and vacuum thermoforming suction holes. */
  drainHoles: DrainHole[];
}

/** Full blockout protocol that can be configured on Stage 1 and propagated to all stages. */
export interface BlockoutProtocol {
  insertionAxis: InsertionAxis;
  interproximal: InterproximalConfig;
  gingival: GingivalConfig;
  undercut: UndercutConfig;
  printPrep: PrintPrepConfig;
  /**
   * User-calibrated / dragged contact point overrides by contactKey (e.g. "16-15": [x, y, z]).
   * Propagates from reference stage across transitional stages.
   */
  contactOverrides?: Record<string, [number, number, number]>;
  /**
   * User-adjusted contact plane rotation in degrees (-45..+45) around the pull-off axis,
   * keyed by contactKey (e.g. "34-35": 15).
   */
  contactRotations?: Record<string, number>;
  /**
   * User-added custom contact points.
   */
  customContacts?: Array<{
    key: string;
    position: [number, number, number];
    label?: string;
    arch?: "upper" | "lower";
  }>;
  /**
   * Contacts disabled or deleted by the user.
   */
  disabledContacts?: Record<string, boolean>;
  /**
   * Milestone 4.3 single gap wax focus (e.g. "11-21", "41-31", or "all").
   */
  singleGapFocusKey?: string | null;
  /**
   * Currently active or selected contact key for golden highlight in full-arch mode.
   */
  selectedContactKey?: string | null;
  /**
   * High-contrast overlay color toggle for inspecting wax against pink gingiva.
   */
  colorMode?: "clinical" | "contrast";
}

export const DEFAULT_BLOCKOUT_PROTOCOL: BlockoutProtocol = {
  insertionAxis: { x: 0, y: -1, z: 0, tiltX: 0, tiltY: 0, autoOptimize: false },
  interproximal: { enabled: true, thicknessMm: 0.6, bridgeSpaces: false },
  singleGapFocusKey: "all",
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

/** Diagnostic fitting details for a single interdental contact. */
export interface ContactFittingDiagnostic {
  readonly contactKey: string;
  readonly label: string;
  readonly toothA: number;
  readonly toothB: number;
  readonly spanMm: number;
  readonly contactPoint: [number, number, number];
  readonly normal?: [number, number, number];
  readonly apexY: number;
  readonly baseY: number;
  readonly buccalWidthMm: number;
  readonly lingualWidthMm: number;
  readonly isSealed: boolean;
  readonly clearanceMm?: number;
}

/** Comprehensive 3D fitting summary comparing model geometry to wax blockout. */
export interface ModelFittingSummary {
  readonly modelBounds: { min: [number, number, number]; max: [number, number, number] };
  readonly waxBounds: { min: [number, number, number]; max: [number, number, number] } | null;
  readonly totalContacts: number;
  readonly sealedContacts: number;
  readonly totalWaxVolumeMm3: number;
  readonly contacts: ContactFittingDiagnostic[];
}

/** Active state of a specific transitional stage within the Blockout Studio. */
export interface StageBlockoutResult {
  readonly stageId: string;
  readonly stageNumber: number;
  /** Original base model geometry. */
  readonly baseGeometry: BufferGeometry;
  /** Discrete digital wax overlay geometry (combined fallback for tests & export). */
  waxGeometry: BufferGeometry | null;
  /** Independent GPU layer: Step 1 Interproximal wax wedges (with vertex colors). */
  interproximalOverlayGeometry?: BufferGeometry | null;
  /** Independent GPU layer: Component 2 Gingival Margin Relief (green CEJ collar). */
  gingivalGeometry?: BufferGeometry | null;
  /** Independent GPU layer: Component 3 Dentition Undercuts (blue survey fill). */
  undercutGeometry?: BufferGeometry | null;
  /** Independent GPU layer: Step 2 Volumetric manual sculpt wax solids. */
  sculptOverlayGeometry?: BufferGeometry | null;
  /** Conformal interproximal wax wedges + volumetric sculpt solids baked into STL export. */
  interproximalGeometry?: BufferGeometry | null;
  /** Final merged, watertight base + surface-relief geometry ready for STL slicing. */
  mergedGeometry: BufferGeometry | null;
  /** Survey analysis metrics. */
  survey?: SurveyAnalysis;
  /** Sculpt vertex displacement offsets recorded for this stage. */
  sculptDeltas?: Map<number, [number, number, number]>;
  /** Timestamp when blockout was generated or modified. */
  lastUpdated: number;
  /** Real-time 3D model vs wax fitting verification summary. */
  fittingSummary?: ModelFittingSummary;
  /** Auto-adapted pull-off axis computed for transitional stages (stage > 1). */
  readonly adaptedAxis?: {
    readonly tiltXDeg: number;
    readonly tiltYDeg: number;
    readonly reductionPercent: number;
  };
}
