import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeCli } from "./index";

const noSocket = () => {
  throw new Error("a local command reached the socket");
};

describe("collection commands", () => {
  it("creates a record and sets fields with typed JSON values", async () => {
    const request = vi.fn(async (input: { verb: string }) =>
      input.verb === "collectionCreateRecord"
        ? { ok: true, recordId: "rec_1", recordPath: "tasks/launch.md" }
        : { ok: true, recordPath: "tasks/launch.md" },
    );
    const typed = { points: 3, done: true, tags: ["a", "b"], due: null, toString: "x" };
    await executeCli({
      argv: [
        "collection",
        "create-record",
        "tasks",
        "launch",
        "--field",
        "status=Open",
        "--fields-json",
        JSON.stringify(typed),
      ],
      request,
    });
    await executeCli({
      argv: [
        "document",
        "set-fields",
        "tasks/launch.md",
        "--field",
        "note=x",
        "--field",
        "note=y",
        "--fields-json",
        JSON.stringify(typed),
      ],
      request,
    });
    expect(request.mock.calls.map(([call]) => call)).toEqual([
      expect.objectContaining({
        verb: "collectionCreateRecord",
        args: expect.objectContaining({
          actor: "agent",
          collectionPath: "tasks",
          name: "launch",
          fields: { status: "Open", ...typed },
        }),
      }),
      expect.objectContaining({
        verb: "collectionSetFields",
        args: expect.objectContaining({
          recordPath: "tasks/launch.md",
          fields: { note: "y", ...typed },
        }),
      }),
    ]);
  });
});

describe("local commands", () => {
  it("validates collection.yaml and automations.yaml without the app", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dohc-validate-"));
    await writeFile(join(dir, "good.yaml"), "version: 1\nfields:\n  points:\n    type: number\n");
    await writeFile(join(dir, "bad.yaml"), "version: 1\nfields:\n  status:\n    type: nope\n");
    await writeFile(
      join(dir, "automations.yaml"),
      "version: 1\nautomations:\n  - id: stamp\n    name: Stamp\n    when: nope\n    do: []\n",
    );
    const run = (argv: string[]) => executeCli({ argv, cwd: dir, request: noSocket });
    expect(await run(["collection", "validate", "good.yaml"])).toEqual({
      exitCode: 0,
      stdout: "Valid: good.yaml\n",
      stderr: "",
    });
    const bad = await run(["collection", "validate", "bad.yaml", "--json"]);
    expect(bad.exitCode).toBe(1);
    expect(JSON.parse(bad.stdout)).toMatchObject({
      ok: false,
      path: "bad.yaml",
      diagnostics: [{ code: "unknown-field-type", path: "/fields/status/type" }],
    });
    const automations = await run(["automation", "validate", "automations.yaml", "--json"]);
    expect(automations.exitCode).toBe(1);
    expect(JSON.parse(automations.stdout).diagnostics).toEqual([
      { automation: "stamp", code: "missing-kind", path: "/automations/0/when" },
      { automation: "stamp", code: "empty-value", path: "/automations/0/do" },
    ]);
    expect(await run(["collection", "validate", "missing.yaml"])).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("ENOENT"),
    });
  });
});
