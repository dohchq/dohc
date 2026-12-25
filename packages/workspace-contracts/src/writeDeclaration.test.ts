import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { STOPPED_RUN_WRITE_DECLARATIONS } from "./stoppedRunWriteDeclarations";

type Declarations = typeof STOPPED_RUN_WRITE_DECLARATIONS;
type Retry = Declarations["retryStoppedRun"];

function changeStoppedRun(change: (declarations: Declarations) => object) {
  vi.resetModules();
  vi.doMock("./stoppedRunWriteDeclarations", async (importOriginal) => {
    const { STOPPED_RUN_WRITE_DECLARATIONS: declarations } = await importOriginal<{
      STOPPED_RUN_WRITE_DECLARATIONS: Declarations;
    }>();
    return { STOPPED_RUN_WRITE_DECLARATIONS: change(declarations) };
  });
}

function changeRetry(change: (declaration: Retry) => object) {
  changeStoppedRun(({ retryStoppedRun }) => ({ retryStoppedRun: change(retryStoppedRun) }));
}

afterEach(() => {
  vi.doUnmock("./stoppedRunWriteDeclarations");
  vi.resetModules();
});

it("refuses a declared write with no rule", async () => {
  for (const rule of ["receivedShare", "readOnlyWorkspace", "run", "paths"] as const) {
    changeRetry((declaration) => {
      const { [rule]: _removed, ...admission } = declaration.socket.admission;
      return { ...declaration, socket: { ...declaration.socket, admission } };
    });
    await expect(import("./capabilities")).rejects.toThrow(
      `retryStoppedRun has no listed ${rule} rule.`,
    );
  }
});

// The run rule alone lets a request name a run.
it("refuses a run id in a declared write's socket or MCP input, and takes one from the window", async () => {
  changeRetry((declaration) => ({
    ...declaration,
    socket: {
      ...declaration.socket,
      admission: { ...declaration.socket.admission, run: "never-a-run" },
      input: declaration.socket.input.extend({ runId: z.string() }) as z.ZodObject,
    },
  }));
  await expect(import("./capabilities")).rejects.toThrow(
    "retryStoppedRun input names runId, which its doors set.",
  );
  changeRetry((declaration) => ({
    ...declaration,
    mcp: {
      ...declaration.mcp,
      input: declaration.mcp.input.extend({ runId: z.string() }) as z.ZodObject,
    },
  }));
  await expect(import("./capabilities")).rejects.toThrow(
    "retryStoppedRun input names runId, which its doors set.",
  );
  vi.doUnmock("./stoppedRunWriteDeclarations");
  vi.resetModules();
  const { WRITE_DECLARATION_FAMILIES } = await import("./allWriteDeclarations");
  expect(
    Object.keys(WRITE_DECLARATION_FAMILIES.stoppedRun.retryStoppedRun.ipc.input.shape),
  ).toContain("runId");
});

it("refuses an envelope field in a declared write's IPC or MCP input", async () => {
  changeRetry((declaration) => ({
    ...declaration,
    ipc: {
      ...declaration.ipc,
      input: declaration.ipc.input.extend({ workspaceId: z.string() }) as z.ZodObject,
    },
  }));
  await expect(import("./capabilities")).rejects.toThrow(
    "retryStoppedRun input names workspaceId, which its doors set.",
  );
  changeRetry((declaration) => ({
    ...declaration,
    mcp: {
      ...declaration.mcp,
      input: declaration.mcp.input.extend({ actor: z.string() }) as z.ZodObject,
    },
  }));
  await expect(import("./capabilities")).rejects.toThrow(
    "retryStoppedRun input names actor, which its doors set.",
  );
});
