import { afterEach, describe, expect, it, vi } from "vitest";
import { isAllowedSketchPath, SAVE_SKETCH_MAX_BODY_BYTES } from "./phoneSketches";
import type { ServerCopies } from "./serverCopies";
import {
  closeTestStorages,
  json,
  resolveTestAccountSession,
  testHandler,
  testStorage,
} from "./testing";
import { phoneOperation } from "./testing/phoneOperation";

afterEach(closeTestStorages);

const op = (operation: string, args: unknown) => phoneOperation("trip", operation, "ana", args);

async function setup() {
  const storage = await testStorage();
  storage.workspaces.claim({ workspaceId: "trip", ownerUserId: "ana", createdAtMs: 1 });
  storage.claimWorkspaceIdentity({
    workspaceId: "trip",
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  const withServerCopy = vi.fn(async () => {
    throw new Error("Sketch validation should finish before opening a server copy.");
  });
  const copies: Pick<ServerCopies, "withServerCopy" | "endHold"> = {
    withServerCopy,
    endHold() {},
  };
  const h = testHandler(storage, {
    resolveAccountSession: resolveTestAccountSession,
    resolvePhoneCapableAccountSession: resolveTestAccountSession,
    serverCopies: () => copies as ServerCopies,
  });
  return { h, withServerCopy };
}

describe("isAllowedSketchPath", () => {
  it("allows normalized visible .excalidraw paths and refuses everything else", () => {
    expect(isAllowedSketchPath("Untitled.excalidraw")).toBe(true);
    expect(isAllowedSketchPath("notes/diagram.excalidraw")).toBe(true);
    for (const bad of [
      "",
      "notes/plan.md",
      "collection.yaml",
      "dataset.json",
      ".env",
      ".git/internal.excalidraw",
      ".dohc/internal.excalidraw",
      "node_modules/pkg/a.excalidraw",
      "a/../b.excalidraw",
      "/abs.excalidraw",
      "notes/.excalidraw",
      `${"a".repeat(2049)}.excalidraw`,
    ]) {
      expect(isAllowedSketchPath(bad), bad).toBe(false);
    }
  });
});

describe("owner-only sketch ops inside /ops/*", () => {
  it("keeps the 256 KiB global /ops/* limit while allowing up to 4 MiB strictly on saveSketch", async () => {
    const { h, withServerCopy } = await setup();
    const mediumPayload = "x".repeat(300 * 1024);

    for (const [operation, args] of [
      ["documentRead", { path: mediumPayload }],
      ["readSketch", { path: mediumPayload }],
      ["createSketch", { path: `${mediumPayload}.excalidraw`, requestId: "req-1" }],
    ] as const) {
      const response = await h(op(operation, args));
      expect(response.status, operation).toBe(413);
    }

    const mediumSave = await h(
      op("saveSketch", {
        path: "plan.md",
        objectId: "obj-1",
        requestId: "req-medium",
        elements: [{ id: "el-1", type: "text", text: mediumPayload }],
      }),
    );
    expect(mediumSave.status).toBe(200);
    expect(await json(mediumSave)).toMatchObject({
      ok: true,
      result: { ok: false, refusal: "missing" },
    });

    // As much as a phone could send before it named the scene it holds, and that name.
    const full = { path: "plan.md", objectId: "obj-1", requestId: "req-full", elements: [""] };
    full.elements[0] = "x".repeat(SAVE_SKETCH_MAX_BODY_BYTES - JSON.stringify(full).length);
    const revision = "r".repeat(43);
    expect((await h(op("saveSketch", { ...full, revision }))).status).toBe(200);
    full.elements[0] += "x";
    expect((await h(op("saveSketch", { ...full, revision }))).status).toBe(413);

    const oversizedSave = await h(
      op("saveSketch", {
        path: "map.excalidraw",
        objectId: "obj-1",
        requestId: "req-huge",
        elements: [
          { id: "el-1", type: "text", text: "y".repeat(SAVE_SKETCH_MAX_BODY_BYTES + 1024) },
        ],
      }),
    );
    expect(oversizedSave.status).toBe(413);
    expect(withServerCopy).not.toHaveBeenCalled();
  });

  it("validates operation arguments strictly and hides disallowed paths on read/save", async () => {
    const { h, withServerCopy } = await setup();
    for (const [operation, args] of [
      ["readSketch", { path: "a.excalidraw", extra: 1 }],
      ["readSketch", { path: "a.excalidraw", revision: "x".repeat(300) }],
      ["createSketch", { path: "a.md", requestId: "req-1" }],
      ["createSketch", { path: ".env", requestId: "req-1" }],
      ["createSketch", { path: "a.excalidraw", requestId: "" }],
      ["saveSketch", { path: "a.excalidraw", objectId: "", requestId: "req-1", elements: [] }],
      [
        "saveSketch",
        {
          path: "a.excalidraw",
          objectId: "obj-1",
          requestId: "req-1",
          elements: [],
          appState: { viewBackgroundColor: "#336600" },
        },
      ],
    ] as const) {
      const response = await h(op(operation, args));
      expect(response.status, `${operation}:${JSON.stringify(args)}`).toBe(400);
      expect((await json(response)).code).toBe("bad_request");
    }

    for (const [operation, args] of [
      ["readSketch", { path: ".env" }],
      ["readSketch", { path: "notes/plan.md" }],
      [
        "saveSketch",
        { path: ".dohc/secret.excalidraw", objectId: "obj-1", requestId: "req-1", elements: [] },
      ],
    ] as const) {
      const response = await h(op(operation, args));
      expect(response.status, operation).toBe(200);
      expect(await json(response)).toMatchObject({
        ok: true,
        result: { ok: false, refusal: "missing" },
      });
    }
    expect(withServerCopy).not.toHaveBeenCalled();
  });
});
