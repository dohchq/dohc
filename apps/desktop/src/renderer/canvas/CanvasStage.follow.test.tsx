// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { createRef, useLayoutEffect, useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasStage, type CanvasStageHandle } from "./CanvasStage";
import type { Camera, CameraLink } from "./types";

// The drawing editor, reduced to what this test needs: it moves the camera
// from inside a commit, as Excalidraw's componentDidUpdate does on a pan.
vi.mock("./CanvasInkLayer", () => ({
  CanvasInk(props: { camera: CameraLink; pan?: Camera }) {
    useLayoutEffect(() => {
      if (props.pan) props.camera.follow(props.pan);
    }, [props.camera, props.pan]);
    return null;
  },
  InkFailed: () => null,
}));

afterEach(cleanup);

it("keeps a pan the drawing editor makes while the shell renders the camera from before it", () => {
  const ref = createRef<CanvasStageHandle>();
  let panTo: (c: Camera) => void = () => {};
  function Shell() {
    // Like CanvasShell: the stage's cameras are kept in a ref, read on render.
    const saved = useRef<Camera>({ x: 0, y: 0, zoom: 1 });
    const [pan, setPan] = useState<Camera>();
    panTo = setPan;
    return (
      <CanvasStage
        ref={ref}
        placements={[]}
        camera={saved.current}
        activeId={null}
        expandedId={null}
        onCamera={(next) => void (saved.current = next)}
        onFocus={() => {}}
        onExpand={() => {}}
        renderTitle={(p) => p.id}
        renderBody={() => null}
        ink={{ ctx: { versionEpoch: 0 }, active: true, pan } as never}
      />
    );
  }
  render(<Shell />);
  const stage = screen.getByRole("region", { name: "Canvas" });
  stage.getBoundingClientRect = () => new DOMRect(0, 0, 900, 700);
  const plane = stage.querySelector<HTMLElement>(".cv-plane")!;
  act(() => ref.current!.restore({ center: { x: 0, y: 0 }, zoom: 1 }));
  // One render both reads the saved camera and lets the editor pan past it.
  act(() => panTo({ x: 400, y: 300, zoom: 1 }));
  expect(plane.style.transform).toBe("translate(400px, 300px) scale(1)");
});
