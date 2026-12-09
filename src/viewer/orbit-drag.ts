/**
 * One pointer dragging the canvas turns the camera, which is the one gesture `OrbitControls` is not
 * left to do here: it turns about what it looks at, and this viewer turns about the point the user
 * set — see `orbit.ts`.
 */
export interface OrbitDragHandlers {
  /** How far the pointer has dragged since the last report, in pixels. */
  onTurn(drag: { readonly x: number; readonly y: number }): void;
  /** Optional flat screen-space pan handler (used when Shift is held or Pan mode is active). */
  onPan?(drag: { readonly x: number; readonly y: number }): void;
  /** The drag is over — call it a turn, and whatever it changed is worth remembering. */
  onEnd(): void;
  /** If returns true, camera rotation is locked. */
  isLocked?(): boolean;
  /** If returns true, primary drag pans flat across the screen instead of turning. */
  isPanMode?(): boolean;
}

/**
 * Reports a pointer dragged across the canvas.
 *
 * One pointer, and its primary button: a second finger is the page's gesture, and the other mouse
 * buttons are how the model is panned and the browser's menu is opened. A drag that loses its
 * pointer — to a second finger, say — is over rather than resumed, and a drag that has turned
 * nothing says so rather than announcing a turn nobody made.
 */
export function installOrbitDrag(
  canvas: HTMLCanvasElement,
  handlers: OrbitDragHandlers,
): void {
  let dragging: {
    readonly pointerId: number;
    readonly panning: boolean;
    x: number;
    y: number;
  } | null = null;
  let turned = false;
  const activeTouchPointers = new Set<number>();

  canvas.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "touch") {
      activeTouchPointers.add(event.pointerId);
    }
    if (event.defaultPrevented || handlers.isLocked?.()) {
      dragging = null;
      return;
    }
    // A second finger is the multi-touch pan/pinch gesture, so cancel any 1-finger drag immediately.
    if (!event.isPrimary || event.button !== 0 || activeTouchPointers.size >= 2) {
      if (dragging !== null && turned) handlers.onEnd();
      dragging = null;
      turned = false;
      return;
    }
    if (dragging !== null) return;

    dragging = {
      pointerId: event.pointerId,
      panning: Boolean((event as PointerEvent).shiftKey || handlers.isPanMode?.()),
      x: event.clientX,
      y: event.clientY,
    };
  });

  canvas.addEventListener("pointermove", (event) => {
    if (handlers.isLocked?.() || activeTouchPointers.size >= 2) {
      dragging = null;
      return;
    }
    if (dragging === null || event.pointerId !== dragging.pointerId) return;

    const drag = {
      x: event.clientX - dragging.x,
      y: event.clientY - dragging.y,
    };
    const isPanning = Boolean(
      (event as PointerEvent).shiftKey || dragging.panning || handlers.isPanMode?.(),
    );
    dragging = { ...dragging, x: event.clientX, y: event.clientY };

    if (drag.x === 0 && drag.y === 0) return;
    turned = true;
    if (isPanning && handlers.onPan) {
      handlers.onPan(drag);
    } else {
      handlers.onTurn(drag);
    }
  });

  const release = (event: PointerEvent): void => {
    if (event.pointerType === "touch") {
      activeTouchPointers.delete(event.pointerId);
    }
    if (dragging === null || event.pointerId !== dragging.pointerId) return;

    dragging = null;
    if (turned) handlers.onEnd();
    turned = false;
  };

  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
}
