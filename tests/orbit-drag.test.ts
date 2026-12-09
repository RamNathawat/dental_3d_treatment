// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { installOrbitDrag } from "../src/viewer/orbit-drag";

/** A pointer event carrying only what the handler reads. */
function pressed(
  type: string,
  spec: {
    readonly x: number;
    readonly y: number;
    readonly pointerId?: number;
    readonly isPrimary?: boolean;
    readonly button?: number;
    readonly shiftKey?: boolean;
    readonly pointerType?: string;
  },
): Event {
  const event = new Event(type);
  Object.defineProperty(event, "clientX", { value: spec.x });
  Object.defineProperty(event, "clientY", { value: spec.y });
  Object.defineProperty(event, "pointerId", { value: spec.pointerId ?? 1 });
  Object.defineProperty(event, "isPrimary", { value: spec.isPrimary ?? true });
  Object.defineProperty(event, "button", { value: spec.button ?? 0 });
  Object.defineProperty(event, "shiftKey", { value: spec.shiftKey ?? false });
  Object.defineProperty(event, "pointerType", { value: spec.pointerType ?? "mouse" });
  return event;
}

function setup() {
  const canvas = document.createElement("canvas");
  const onTurn = vi.fn();
  const onEnd = vi.fn();

  installOrbitDrag(canvas, { onTurn, onEnd });
  return { canvas, onTurn, onEnd };
}

/** A drag of `dx` across and `dy` down, reported the way a pointer reports it. */
function drag(
  canvas: HTMLCanvasElement,
  from: { x: number; y: number },
  to: { x: number; y: number },
): void {
  canvas.dispatchEvent(pressed("pointerdown", from));
  canvas.dispatchEvent(pressed("pointermove", to));
  canvas.dispatchEvent(pressed("pointerup", to));
}

describe("dragging the model round", () => {
  it("reports the drag as it goes, in the pixels it has covered", () => {
    const { canvas, onTurn } = setup();

    canvas.dispatchEvent(pressed("pointerdown", { x: 100, y: 100 }));
    canvas.dispatchEvent(pressed("pointermove", { x: 130, y: 90 }));

    expect(onTurn).toHaveBeenCalledWith({ x: 30, y: -10 });
  });

  it("reports each step of a drag on from the last, not from where it started", () => {
    const { canvas, onTurn } = setup();

    canvas.dispatchEvent(pressed("pointerdown", { x: 100, y: 100 }));
    canvas.dispatchEvent(pressed("pointermove", { x: 120, y: 100 }));
    canvas.dispatchEvent(pressed("pointermove", { x: 150, y: 100 }));

    expect(onTurn.mock.calls).toEqual([[{ x: 20, y: 0 }], [{ x: 30, y: 0 }]]);
  });

  it("says the drag is over once it is over", () => {
    const { canvas, onEnd } = setup();

    drag(canvas, { x: 100, y: 100 }, { x: 140, y: 100 });

    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("says nothing about a press that never moved", () => {
    const { canvas, onTurn, onEnd } = setup();

    canvas.dispatchEvent(pressed("pointerdown", { x: 100, y: 100 }));
    canvas.dispatchEvent(pressed("pointerup", { x: 100, y: 100 }));

    // A click is not a turn, and there is nothing about it worth remembering.
    expect(onTurn).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("leaves the other buttons to the pan and the browser's menu", () => {
    const { canvas, onTurn } = setup();

    canvas.dispatchEvent(pressed("pointerdown", { x: 100, y: 100, button: 2 }));
    canvas.dispatchEvent(pressed("pointermove", { x: 140, y: 100 }));

    expect(onTurn).not.toHaveBeenCalled();
  });

  it("stands down once a second finger lands, which is the page's gesture", () => {
    const { canvas, onTurn } = setup();

    canvas.dispatchEvent(pressed("pointerdown", { x: 100, y: 100 }));
    canvas.dispatchEvent(
      pressed("pointerdown", {
        x: 200,
        y: 100,
        pointerId: 2,
        isPrimary: false,
      }),
    );
    canvas.dispatchEvent(pressed("pointermove", { x: 160, y: 100 }));

    expect(onTurn).not.toHaveBeenCalled();
  });

  it("does not pick the drag up again when the second finger leaves", () => {
    const { canvas, onTurn } = setup();

    canvas.dispatchEvent(pressed("pointerdown", { x: 100, y: 100 }));
    canvas.dispatchEvent(
      pressed("pointerdown", {
        x: 200,
        y: 100,
        pointerId: 2,
        isPrimary: false,
      }),
    );
    canvas.dispatchEvent(
      pressed("pointerup", { x: 200, y: 100, pointerId: 2, isPrimary: false }),
    );
    canvas.dispatchEvent(pressed("pointermove", { x: 150, y: 100 }));

    expect(onTurn).not.toHaveBeenCalled();
  });

  it("pans instead of orbiting when Shift is held during left-drag", () => {
    const canvas = document.createElement("canvas");
    const onTurn = vi.fn();
    const onPan = vi.fn();
    const onEnd = vi.fn();
    installOrbitDrag(canvas, { onTurn, onPan, onEnd });

    canvas.dispatchEvent(pressed("pointerdown", { x: 100, y: 100, shiftKey: true }));
    canvas.dispatchEvent(pressed("pointermove", { x: 125, y: 80, shiftKey: true }));
    canvas.dispatchEvent(pressed("pointerup", { x: 125, y: 80 }));

    expect(onTurn).not.toHaveBeenCalled();
    expect(onPan).toHaveBeenCalledWith({ x: 25, y: -20 });
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("pans on regular left-drag when Pan mode toggle is active", () => {
    const canvas = document.createElement("canvas");
    const onTurn = vi.fn();
    const onPan = vi.fn();
    const onEnd = vi.fn();
    installOrbitDrag(canvas, { onTurn, onPan, onEnd, isPanMode: () => true });

    canvas.dispatchEvent(pressed("pointerdown", { x: 50, y: 60 }));
    canvas.dispatchEvent(pressed("pointermove", { x: 70, y: 90 }));
    canvas.dispatchEvent(pressed("pointerup", { x: 70, y: 90 }));

    expect(onTurn).not.toHaveBeenCalled();
    expect(onPan).toHaveBeenCalledWith({ x: 20, y: 30 });
  });

  it("rotates on 1-finger touch drag and yields immediately when a 2nd finger lands for 2-finger pan", () => {
    const canvas = document.createElement("canvas");
    const onTurn = vi.fn();
    const onPan = vi.fn();
    const onEnd = vi.fn();
    installOrbitDrag(canvas, { onTurn, onPan, onEnd });

    // Single finger drag rotates
    canvas.dispatchEvent(pressed("pointerdown", { x: 100, y: 100, pointerId: 10, pointerType: "touch" }));
    canvas.dispatchEvent(pressed("pointermove", { x: 120, y: 105, pointerId: 10, pointerType: "touch" }));
    expect(onTurn).toHaveBeenCalledWith({ x: 20, y: 5 });

    // Second finger lands -> stops 1-finger rotate immediately so 2-finger pan/zoom takes over
    canvas.dispatchEvent(
      pressed("pointerdown", { x: 180, y: 100, pointerId: 11, isPrimary: false, pointerType: "touch" }),
    );
    expect(onEnd).toHaveBeenCalledTimes(1);

    onTurn.mockClear();
    canvas.dispatchEvent(pressed("pointermove", { x: 140, y: 120, pointerId: 10, pointerType: "touch" }));
    expect(onTurn).not.toHaveBeenCalled();
    expect(onPan).not.toHaveBeenCalled();

    // Lift both fingers cleanly -> next 1-finger drag rotates again
    canvas.dispatchEvent(pressed("pointerup", { x: 140, y: 120, pointerId: 10, pointerType: "touch" }));
    canvas.dispatchEvent(pressed("pointerup", { x: 180, y: 100, pointerId: 11, isPrimary: false, pointerType: "touch" }));

    canvas.dispatchEvent(pressed("pointerdown", { x: 200, y: 200, pointerId: 12, pointerType: "touch" }));
    canvas.dispatchEvent(pressed("pointermove", { x: 215, y: 200, pointerId: 12, pointerType: "touch" }));
    expect(onTurn).toHaveBeenCalledWith({ x: 15, y: 0 });
  });
});
