import { expect, it, vi } from "vitest";
import { roomUse } from "./CanvasShell";

vi.mock("../bridge", () => ({ bridge: () => ({ platform: "win32" }) }));

const local = { drawHere: true, sync: false };
const channel = (more: { roomShared?: true; fileLinks?: { kind: "any" } | { kind: "shared" } }) =>
  ({ id: "room", ...more }) as Parameters<typeof roomUse>[1];

it("asks the owner's agent and pastes at once only in a Room known to be private", () => {
  expect(roomUse(local, channel({ fileLinks: { kind: "any" } }))).toEqual({
    canAsk: true,
    confirmPaste: false,
    answersInRoom: false,
  });
  // Shared by a link or a grant on the canvas, or dohc can't tell.
  for (const room of [
    channel({ fileLinks: { kind: "shared" } }),
    channel({ fileLinks: { kind: "any" }, roomShared: true }),
    undefined,
  ])
    expect(roomUse(local, room)).toEqual({
      canAsk: false,
      confirmPaste: true,
      answersInRoom: true,
    });
  // A synced home asks before a paste, and nothing there asks its agent.
  expect(roomUse({ drawHere: true, sync: true }, channel({ fileLinks: { kind: "any" } }))).toEqual({
    canAsk: false,
    confirmPaste: true,
    answersInRoom: false,
  });
  expect(roomUse({ drawHere: false, sync: false }, channel({})).canAsk).toBe(false);
});
