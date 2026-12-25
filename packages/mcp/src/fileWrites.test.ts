import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DohcCliError } from "@dohc/cli/errors";
import { createApp, writeWorkspaceFile, type ToolContext } from "./tools";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function context(): Promise<ToolContext> {
  const base = await mkdtemp(join(tmpdir(), "dohc-mcp-file-write-"));
  roots.push(base);
  const root = join(base, "workspace"),
    home = join(base, "home");
  await mkdir(root);
  await mkdir(home);
  return { root, home };
}

describe("MCP authored file writes", () => {
  it("passes through the desktop refusal and current hash without a disk fallback", async () => {
    const ctx = await context();
    await writeFile(join(ctx.root, "note.txt"), "original");
    const refusal = {
      ok: false,
      reason: "The file changed. Read it again.",
      currentSha256: "a".repeat(64),
      written: [],
    };
    ctx.request = async () => refusal;
    expect(
      await writeWorkspaceFile(ctx, {
        path: "note.txt",
        content: "new",
        expectedSha256: "0".repeat(64),
      }),
    ).toEqual(refusal);
    expect(await readFile(join(ctx.root, "note.txt"), "utf8")).toBe("original");
    ctx.request = async () => {
      throw new DohcCliError("dohc could not start the engine for this workspace");
    };
    expect(await writeWorkspaceFile(ctx, { path: "note.txt", content: "new" })).toMatchObject({
      ok: false,
      reason: "dohc could not start the engine for this workspace",
    });
  });

  it("sends the app as one create-only batch and preserves partial failure details", async () => {
    const ctx = await context();
    const refusal = {
      ok: false,
      reason: "Disk full. Free space and retry.",
      path: "app/src/App.tsx",
      written: ["app/app.publish.json"],
    };
    const request = vi.fn<NonNullable<ToolContext["request"]>>(async () => refusal);
    ctx.request = request;
    expect(await createApp(ctx, { appRoot: "app" }, "Client")).toEqual(refusal);
    expect(request).toHaveBeenCalledOnce();
    const sent = request.mock.calls[0]?.[0];
    expect(sent?.verb).toBe("fileWrite");
    if (sent?.verb !== "fileWrite") throw new Error("Expected fileWrite");
    expect(sent.args.agent).toBe("Client");
    expect(sent.args.files.map((file) => file.path)).toEqual([
      "app/app.publish.json",
      "app/src/App.tsx",
      "app/src/styles.css",
    ]);
    expect(sent.args.files.every((file) => file.createOnly)).toBe(true);
    expect(await readdir(ctx.root)).toEqual([]);
  });
});
