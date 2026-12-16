import { describe, expect, it, vi } from "vitest";
import { addChatFiles, chatFilesProblems, createChatFileAdder } from "./chatAttachments";

function fakeBridge(paths: Map<File, string>) {
  return {
    getDroppedFilePaths: vi.fn((files: File[]) =>
      files.flatMap((file) => (paths.has(file) ? [paths.get(file)!] : [])),
    ),
    importWorkspaceFiles: vi.fn(async (input: { droppedPaths?: string[]; targetDir?: string }) => ({
      imported: (input.droppedPaths ?? ["C:/picked/report.pdf"]).map(
        (path) => `${input.targetDir ? `${input.targetDir}/` : ""}${path.split("/").pop()}`,
      ),
      skipped: 0,
    })),
    writeWorkspaceAsset: vi.fn(async () => {}),
  };
}

const bytes = (size: number) => new Uint8Array(size).fill(7);

describe("addChatFiles", () => {
  it("imports files from disk and saves a pasted picture into the chat's folder", async () => {
    const video = new File([bytes(4)], "clip.mp4", { type: "video/mp4" });
    const pasted = new File([bytes(4)], "image.png", { type: "image/png" });
    const api = fakeBridge(new Map([[video, "C:/Users/me/clip.mp4"]]));

    const added = await addChatFiles(api, "ws", "team", [video, pasted]);

    expect(api.importWorkspaceFiles).toHaveBeenCalledWith({
      workspaceId: "ws",
      droppedPaths: ["C:/Users/me/clip.mp4"],
      targetDir: "team",
    });
    const [written] = api.writeWorkspaceAsset.mock.calls[0] as unknown as [
      { relativePath: string; bytes: Uint8Array },
    ];
    expect(written.relativePath).toMatch(/^team\/image-[0-9a-z]{14}\.png$/u);
    expect(written.bytes).toEqual(bytes(4));
    expect(added).toEqual({ paths: ["team/clip.mp4", written.relativePath], left: 0, refused: [] });
  });

  it("keeps the saved files when a later picture fails, and fails when none saved", async () => {
    const first = new File([bytes(4)], "a.png", { type: "image/png" });
    const second = new File([bytes(5)], "b.png", { type: "image/png" });
    const api = fakeBridge(new Map());
    api.writeWorkspaceAsset
      .mockImplementationOnce(async () => {})
      .mockRejectedValueOnce(new Error("disk full"));

    const added = await addChatFiles(api, "ws", "team", [first, second]);
    expect(added.paths).toHaveLength(1);
    expect(added.left).toBe(1);

    api.writeWorkspaceAsset.mockRejectedValueOnce(new Error("disk full"));
    await expect(addChatFiles(api, "ws", "team", [first])).rejects.toThrow("disk full");
  });

  it("refuses a pasted video and an oversize pasted picture, and says how to bring each in", async () => {
    const clip = new File([bytes(4)], "clip.mp4", { type: "video/mp4" });
    const huge = new File([bytes(1)], "huge.png", { type: "image/png" });
    Object.defineProperty(huge, "size", { value: 21 * 1024 * 1024 });
    const api = fakeBridge(new Map());

    const added = await addChatFiles(api, "ws", "team", [clip, huge]);

    expect(api.importWorkspaceFiles).not.toHaveBeenCalled();
    expect(api.writeWorkspaceAsset).not.toHaveBeenCalled();
    expect(added).toEqual({
      paths: [],
      left: 0,
      refused: [
        { name: "clip.mp4", reason: "not-on-disk" },
        { name: "huge.png", reason: "picture-too-large" },
      ],
    });
    expect(chatFilesProblems({ ...added, refused: [added.refused[0]!] }, 0, "team")).toEqual([
      "dohc can only save a pasted picture, not clip.mp4. Drag the file in from a folder or select it from your computer.",
    ]);
    expect(chatFilesProblems({ ...added, refused: [added.refused[1]!] }, 0, "team")).toEqual([
      "huge.png is over 20 MB, the most dohc saves from a paste. Drag the file in from a folder or select it from your computer.",
    ]);
    expect(chatFilesProblems(added, 0, "team")[0]).toMatch(/^dohc couldn't save 2 pasted files\./u);
  });
});

describe("createChatFileAdder", () => {
  function adder() {
    const video = new File([bytes(4)], "clip.mp4", { type: "video/mp4" });
    const api = {
      ...fakeBridge(new Map([[video, "C:/Users/me/clip.mp4"]])),
    };
    const report = vi.fn();
    const add = createChatFileAdder({ api: () => api, workspaceId: "ws", folder: "team", report });
    return { add, api, report, video };
  }

  it("says where copies go, links an MP4 from disk, and reports what it left unlinked", async () => {
    const { add, report, video } = adder();
    expect(add.into).toBe("team");

    const link = vi.fn(() => 1);
    await add(link, [video]);

    expect(link).toHaveBeenCalledWith(["team/clip.mp4"]);
    expect(report).toHaveBeenCalledWith(
      "A message links at most 20 files. dohc saved 1 more in team/ without linking them.",
    );
  });
});
