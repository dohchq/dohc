import { afterEach, describe, expect, it, vi } from "vitest";
import { writeAppConfig } from "./appConfig";

const backend = vi.hoisted(() => ({
  readWorkspaceText: vi.fn(),
  writeWorkspaceText: vi.fn(),
  createWorkspaceFile: vi.fn(),
}));
vi.mock("../../../desktop/src/renderer/bridge", () => ({ bridge: () => backend }));

afterEach(() => vi.resetAllMocks());

function stored(text: string) {
  backend.readWorkspaceText.mockResolvedValue({ text, truncated: false, contentHash: "h1" });
  backend.writeWorkspaceText.mockResolvedValue({ status: "written" });
}

describe("writeAppConfig", () => {
  it("creates dohc.json when the listing has none", async () => {
    stored('{\n  "icon": "🌱"\n}\n');
    await writeAppConfig({
      workspaceId: "w",
      root: "trip",
      key: "icon",
      value: "🌱",
      listed: false,
    });
    expect(backend.createWorkspaceFile).toHaveBeenCalledWith({
      workspaceId: "w",
      relativePath: "trip/dohc.json",
      initialText: '{\n  "icon": "🌱"\n}\n',
      exclusive: true,
    });
    expect(backend.writeWorkspaceText).not.toHaveBeenCalled();
  });

  it("passes on a read that failed, writing nothing", async () => {
    backend.readWorkspaceText.mockRejectedValue(new Error("permission denied"));
    await expect(
      writeAppConfig({
        workspaceId: "w",
        root: "trip",
        key: "icon",
        value: undefined,
        listed: true,
      }),
    ).rejects.toThrow("permission denied");
    expect(backend.createWorkspaceFile).not.toHaveBeenCalled();
    expect(backend.writeWorkspaceText).not.toHaveBeenCalled();
  });

  it("keeps the other settings and writes against the hash it read", async () => {
    stored('{"title":"Trip","icon":"🚀"}');
    await writeAppConfig({
      workspaceId: "w",
      root: ".",
      key: "icon",
      value: undefined,
      listed: true,
    });
    expect(backend.writeWorkspaceText).toHaveBeenCalledWith({
      workspaceId: "w",
      relativePath: "dohc.json",
      text: '{\n  "title": "Trip"\n}\n',
      expectedContentHash: "h1",
    });
  });

  it.each([
    ['{"sequence":9007199254740993}', "a number dohc can't rewrite exactly"],
    ["{", "isn't valid JSON"],
    ["[1]", "must hold a JSON object"],
  ])("refuses %s without writing", async (text, refusal) => {
    stored(text);
    await expect(
      writeAppConfig({ workspaceId: "w", root: "trip", key: "icon", value: "🌱", listed: true }),
    ).rejects.toThrow(refusal);
    expect(backend.writeWorkspaceText).not.toHaveBeenCalled();
  });
});
