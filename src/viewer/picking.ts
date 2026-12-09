import { Raycaster, Vector2, Vector3, type Camera, type Intersection, type Mesh, type Object3D } from "three";
import { raycastMeshAccelerated } from "./mesh-bvh";
import type { ScreenPoint } from "./viewport";

/** The size the canvas is drawn at, which is what a press is measured against. */
export interface CanvasSize {
  readonly width: number;
  readonly height: number;
}

export interface SurfacePickRequest {
  readonly camera: Camera;
  /** Every layer, whether or not it is on screen: what is hidden is not what anyone points at. */
  readonly surfaces: readonly Mesh[];
  /** The press, in pixels from the top left corner of the canvas. */
  readonly point: ScreenPoint;
  readonly size: CanvasSize;
}

const _sharedRaycaster = new Raycaster();
const _sharedPointer = new Vector2();

function intersectSurfacesFast(
  camera: Camera,
  surfaces: readonly Mesh[],
  point: ScreenPoint,
  size: CanvasSize,
): Intersection<Object3D> | undefined {
  _sharedPointer.set(
    (point.x / size.width) * 2 - 1,
    -(point.y / size.height) * 2 + 1,
  );
  _sharedRaycaster.setFromCamera(_sharedPointer, camera);

  const hits: Intersection<Object3D>[] = [];
  for (let i = 0; i < surfaces.length; i++) {
    const surface = surfaces[i]!;
    if (!surface.visible) continue;
    raycastMeshAccelerated(surface, _sharedRaycaster, hits);
  }
  if (hits.length > 1) {
    hits.sort((a, b) => a.distance - b.distance);
  }
  return hits[0];
}

/** The point on the model a press lands on, or nothing when it lands past every layer. */
export function pickedPoint(request: SurfacePickRequest): Vector3 | null {
  const { camera, surfaces, point, size } = request;
  if (size.width === 0 || size.height === 0) return null;

  const nearest = intersectSurfacesFast(camera, surfaces, point, size);
  return nearest === undefined ? null : nearest.point;
}

export interface MeshPickResult {
  readonly point: Vector3;
  readonly mesh: Mesh;
}

/**
 * Like `pickedPoint` but also returns the specific mesh that was hit.
 * Used for hover-based identification of which arch layer the cursor is over.
 */
export function pickedMesh(request: SurfacePickRequest): MeshPickResult | null {
  const { camera, surfaces, point, size } = request;
  if (size.width === 0 || size.height === 0) return null;

  const nearest = intersectSurfacesFast(camera, surfaces, point, size);
  if (nearest === undefined) return null;
  return { point: nearest.point, mesh: nearest.object as Mesh };
}
