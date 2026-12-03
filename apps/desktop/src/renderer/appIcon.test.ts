import { afterEach, describe, expect, it, vi } from "vitest";
import { writeAppIcon } from "./appIcon";

const backend = vi.hoisted(() => ({
  readWorkspaceText: vi.fn(),
  writeWorkspaceText: vi.fn(),
  createWorkspaceFile: vi.fn(),
}));
vi.mock("./bridge", () => ({ bridge: () => backend }));

afterEach(() => vi.resetAllMocks());

function stored(text: string) {
  backend.readWorkspaceText.mockResolvedValue({ text, truncated: false, contentHash: "h1" });
  backend.writeWorkspaceText.mockResolvedValue({ status: "written" });
}

describe("writeAppIcon", () => {
  it("creates dohc.json when the file says it is missing, whatever the listing showed", async () => {
    backend.readWorkspaceText.mockRejectedValue(
      Object.assign(new Error("no such file"), { code: "ENOENT" }),
    );
    await writeAppIcon({ workspaceId: "w", root: "trip", icon: "🌱" });
    expect(backend.createWorkspaceFile).toHaveBeenCalledWith({
      workspaceId: "w",
      relativePath: "trip/dohc.json",
      initialText: '{\n  "icon": "🌱"\n}\n',
      exclusive: true,
    });
  });

  it("passes on a read that failed for another reason, creating nothing", async () => {
    backend.readWorkspaceText.mockRejectedValue(
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    );
    await expect(writeAppIcon({ workspaceId: "w", root: "trip", icon: "🌱" })).rejects.toThrow(
      "permission denied",
    );
    expect(backend.createWorkspaceFile).not.toHaveBeenCalled();
  });

  it("keeps the other settings and writes against the hash it read", async () => {
    stored('{"title":"Trip","icon":"🚀"}');
    await writeAppIcon({ workspaceId: "w", root: ".", icon: undefined });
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
    await expect(writeAppIcon({ workspaceId: "w", root: "trip", icon: "🌱" })).rejects.toThrow(
      refusal,
    );
    expect(backend.writeWorkspaceText).not.toHaveBeenCalled();
  });
});
