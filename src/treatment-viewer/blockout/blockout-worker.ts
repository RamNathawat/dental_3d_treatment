/**
 * Dedicated Off-Main-Thread Web Worker for Blockout Geometry & Survey Computation.
 *
 * Keeps the browser UI thread locked at 60 fps during:
 * - Wax Thickness & Margin Relief / Undercut threshold adjustments
 * - Interproximal / Gingival / Undercut toggles & background pre-warming
 * - Contact marker drags and transitional stage playback pre-computation
 *
 * Caches registered base stage geometries inside the worker so 180k+ triangle
 * arch meshes are only uploaded once per stage.
 */

import { BufferAttribute, BufferGeometry } from "three";
import { generateBlockout } from "./blockout-generator";
import type { DetectedContact } from "./mesh-contact-detector";
import { optimizePullOffAxis, segmentDentalArch } from "./odc-raycast-blockout";
import type {
  BlockoutProtocol,
  ModelFittingSummary,
  SculptBrushStroke,
  StageBlockoutResult,
} from "./types";

export interface WorkerRegisterMeshMsg {
  readonly type: "register-mesh";
  readonly meshKey: string;
  readonly positions: Float32Array;
  readonly normals?: Float32Array;
  readonly colors?: Float32Array;
  readonly index?: Uint32Array | Uint16Array;
}

export interface WorkerComputeMsg {
  readonly type: "compute";
  readonly jobId: number;
  readonly meshKey: string;
  readonly isUpper: boolean;
  readonly protocol: BlockoutProtocol;
  readonly stageNum: number;
  readonly stageId: string;
  readonly sculptStrokes?: SculptBrushStroke[];
  /** Include survey heatmap & depths buffers (only needed on first stage compute or axis change). */
  readonly includeSurvey?: boolean;
  /** Canonical Stage-1 or previous-stage tracked contacts for smooth temporal continuity. */
  readonly referenceContacts?: DetectedContact[];
}

export interface WorkerOptimizeAxisMsg {
  readonly type: "optimize-axis";
  readonly jobId: number;
  readonly meshKey: string;
  readonly isUpper: boolean;
  /** Lock lateral roll (tiltY = 0) and optimize pure A-P pitch only. */
  readonly lockLateralRoll?: boolean;
}

export interface WorkerClearCacheMsg {
  readonly type: "clear";
}

export type BlockoutWorkerRequest =
  | WorkerRegisterMeshMsg
  | WorkerComputeMsg
  | WorkerOptimizeAxisMsg
  | WorkerClearCacheMsg;

export interface SerializedLayerBuffers {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly colors: Float32Array;
}

export interface BlockoutWorkerResponse {
  readonly type: "result" | "axis-optimized" | "error";
  readonly jobId: number;
  readonly meshKey: string;
  readonly stageId: string;
  readonly stageNum: number;
  readonly error?: string;
  readonly axisOptimization?: {
    readonly tiltXDeg: number;
    readonly tiltYDeg: number;
    readonly reductionPercent: number;
  };
  readonly wax?: SerializedLayerBuffers | null;
  readonly interproximal?: SerializedLayerBuffers | null;
  readonly gingival?: SerializedLayerBuffers | null;
  readonly undercut?: SerializedLayerBuffers | null;
  readonly sculpt?: SerializedLayerBuffers | null;
  readonly fittingSummary?: ModelFittingSummary;
  readonly surveyAvgDepthMm?: number;
  readonly surveyUndercutAreaMm2?: number;
  readonly adaptedAxis?: StageBlockoutResult["adaptedAxis"];
  readonly survey?: {
    readonly depths: Float32Array;
    readonly heatmapColors: Float32Array;
    readonly maxDepthMm: number;
    readonly avgDepthMm: number;
    readonly undercutAreaMm2: number;
    readonly undercutIndices: Uint32Array;
  };
}

const meshCache = new Map<string, BufferGeometry>();
const MAX_WORKER_MESHES = 120;

function serializeLayer(
  geom: BufferGeometry | null | undefined,
  transfer: Transferable[],
): SerializedLayerBuffers | null {
  if (!geom) return null;
  const p = geom.getAttribute("position");
  const n = geom.getAttribute("normal");
  const c = geom.getAttribute("color");
  if (!p || !n || !c || p.count === 0) return null;
  // Clone views before transferring so worker-internal precompute caches stay intact!
  const positions = new Float32Array(p.array as Float32Array);
  const normals = new Float32Array(n.array as Float32Array);
  const colors = new Float32Array(c.array as Float32Array);
  transfer.push(positions.buffer, normals.buffer, colors.buffer);
  return { positions, normals, colors };
}

const referenceContactsByArch = new Map<boolean, DetectedContact[]>();

self.addEventListener("message", (ev: MessageEvent<BlockoutWorkerRequest>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === "clear") {
    for (const g of meshCache.values()) g.dispose();
    meshCache.clear();
    referenceContactsByArch.clear();
    return;
  }

  if (msg.type === "register-mesh") {
    if (meshCache.has(msg.meshKey)) return;
    if (meshCache.size >= MAX_WORKER_MESHES) {
      const oldest = meshCache.keys().next().value;
      if (oldest !== undefined) {
        meshCache.get(oldest)?.dispose();
        meshCache.delete(oldest);
      }
    }
    const geom = new BufferGeometry();
    geom.setAttribute("position", new BufferAttribute(msg.positions, 3));
    if (msg.normals && msg.normals.length === msg.positions.length) {
      geom.setAttribute("normal", new BufferAttribute(msg.normals, 3));
    } else {
      geom.computeVertexNormals();
    }
    if (msg.colors && msg.colors.length === msg.positions.length) {
      const colAttr = new BufferAttribute(msg.colors, 3);
      geom.setAttribute("color", colAttr);
      geom.userData.baseColors = colAttr;
    }
    if (msg.index && msg.index.length > 0) {
      geom.setIndex(new BufferAttribute(msg.index, 1));
    }
    meshCache.set(msg.meshKey, geom);
    return;
  }

  if (msg.type === "optimize-axis") {
    const geom = meshCache.get(msg.meshKey);
    if (!geom) {
      self.postMessage({
        type: "error",
        jobId: msg.jobId,
        meshKey: msg.meshKey,
        stageId: "",
        stageNum: 0,
        error: `Mesh ${msg.meshKey} not registered in blockout worker`,
      } satisfies BlockoutWorkerResponse);
      return;
    }
    const seg = segmentDentalArch(geom, undefined, undefined, msg.isUpper);
    const opt = optimizePullOffAxis(geom, seg, msg.isUpper, {
      lockLateralRoll: msg.lockLateralRoll ?? true,
    });
    self.postMessage({
      type: "axis-optimized",
      jobId: msg.jobId,
      meshKey: msg.meshKey,
      stageId: "",
      stageNum: 0,
      axisOptimization: {
        tiltXDeg: opt.tiltXDeg,
        tiltYDeg: opt.tiltYDeg,
        reductionPercent: opt.reductionPercent,
      },
    } satisfies BlockoutWorkerResponse);
    return;
  }

  if (msg.type === "compute") {
    const geom = meshCache.get(msg.meshKey);
    if (!geom) {
      const errResp: BlockoutWorkerResponse = {
        type: "error",
        jobId: msg.jobId,
        meshKey: msg.meshKey,
        stageId: msg.stageId,
        stageNum: msg.stageNum,
        error: `Mesh ${msg.meshKey} not registered in blockout worker`,
      };
      self.postMessage(errResp);
      return;
    }

    try {
      // Prefer explicitly passed Stage-1 / previous-stage tracked contacts (shared across
      // main worker AND background prewarm workers!) so every stage stays temporally locked.
      const refContacts =
        msg.stageNum > 1
          ? msg.referenceContacts && msg.referenceContacts.length >= 2
            ? msg.referenceContacts
            : referenceContactsByArch.get(msg.isUpper)
          : undefined;
      const result = generateBlockout(
        geom,
        msg.isUpper,
        msg.protocol,
        msg.stageNum,
        msg.stageId,
        undefined,
        {
          skipMergedGeometry: true,
          sculptStrokes: msg.sculptStrokes,
          referenceContacts: refContacts,
        },
      );

      // Record ONLY Stage 1 contacts as the temporal continuity anchor for this arch
      const diagContacts = result.fittingSummary?.contacts;
      if (msg.stageNum === 1 && diagContacts && diagContacts.length > 0) {
        referenceContactsByArch.set(
          msg.isUpper,
          diagContacts.map((c, idx) => ({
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
          })),
        );
      }

      const transfer: Transferable[] = [];
      const wax = serializeLayer(result.waxGeometry, transfer);
      const interproximal = serializeLayer(result.interproximalOverlayGeometry, transfer);
      const gingival = serializeLayer(result.gingivalGeometry, transfer);
      const undercut = serializeLayer(result.undercutGeometry, transfer);
      const sculpt = serializeLayer(result.sculptOverlayGeometry, transfer);

      let surveyPayload: BlockoutWorkerResponse["survey"];
      if (msg.includeSurvey && result.survey) {
        const depths = new Float32Array(result.survey.depths);
        const heatmapColors = new Float32Array(result.survey.heatmapColors);
        const undercutIndices = new Uint32Array(result.survey.undercutIndices);
        transfer.push(depths.buffer, heatmapColors.buffer, undercutIndices.buffer);
        surveyPayload = {
          depths,
          heatmapColors,
          maxDepthMm: result.survey.maxDepthMm,
          avgDepthMm: result.survey.avgDepthMm,
          undercutAreaMm2: result.survey.undercutAreaMm2,
          undercutIndices,
        };
      }

      // Dispose temporary BufferGeometry wrappers inside worker
      result.waxGeometry?.dispose();
      result.interproximalOverlayGeometry?.dispose();
      result.gingivalGeometry?.dispose();
      result.undercutGeometry?.dispose();
      result.sculptOverlayGeometry?.dispose();

      const resp: BlockoutWorkerResponse = {
        type: "result",
        jobId: msg.jobId,
        meshKey: msg.meshKey,
        stageId: msg.stageId,
        stageNum: msg.stageNum,
        wax,
        interproximal,
        gingival,
        undercut,
        sculpt,
        fittingSummary: result.fittingSummary,
        surveyAvgDepthMm: result.survey?.avgDepthMm,
        surveyUndercutAreaMm2: result.survey?.undercutAreaMm2,
        adaptedAxis: result.adaptedAxis,
        survey: surveyPayload,
      };
      self.postMessage(resp, { transfer });
    } catch (err) {
      const errResp: BlockoutWorkerResponse = {
        type: "error",
        jobId: msg.jobId,
        meshKey: msg.meshKey,
        stageId: msg.stageId,
        stageNum: msg.stageNum,
        error: err instanceof Error ? err.message : String(err),
      };
      self.postMessage(errResp);
    }
  }
});
