import { basename, dirname, join } from "node:path";
import { CLI_CAPABILITIES } from "@dohc/cli/protocol";
import { CLI_COMMANDS } from "@dohc/cli/args";
import { MCP_TOOL_CAPABILITIES } from "@dohc/mcp/tools";
import { CAPABILITIES } from "@dohc/workspace-contracts/capabilities";
import { USAGE_ACTION_IDS } from "@dohc/workspace-contracts/usage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usageRecordOperations } from "../ipc/bridgeContract";
import { registerOperations } from "../ipc/operationTable";
import { DESKTOP_USAGE_COVERAGE } from "./cliUsage";
import { createRendererUsage } from "./rendererUsage";
import { usageRecordHandlers } from "./usageRecord";
import { createUsageStore, USAGE_SNAPSHOT_NAME, type UsageFileSystem } from "./usageStore";

type Event = { trusted: boolean };
const FILE = join("state", USAGE_SNAPSHOT_NAME);
const stores: ReturnType<typeof createUsageStore>[] = [];

function setup(options: { readError?: NodeJS.ErrnoException } = {}) {
  const disk = new Map<string, string>();
  const io = {
    readFile: vi.fn(async (path: string) => {
      if (options.readError) throw options.readError;
      const text = disk.get(path);
      if (text === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return text;
    }),
    readdir: vi.fn(async (directory: string) =>
      [...disk.keys()].filter((file) => dirname(file) === directory).map((file) => basename(file)),
    ),
    mkdir: vi.fn(async () => {}),
    copyFile: vi.fn(async (from: string, to: string) => {
      disk.set(to, disk.get(from)!);
    }),
    writeFile: vi.fn(async (path: string, data: string) => {
      disk.set(path, data);
    }),
    rename: vi.fn(async (from: string, to: string) => {
      if (!disk.has(from)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      disk.set(to, disk.get(from)!);
      disk.delete(from);
    }),
    link: vi.fn(async (from: string, to: string) => {
      if (disk.has(to)) throw Object.assign(new Error("exists"), { code: "EEXIST" });
      disk.set(to, disk.get(from)!);
    }),
    unlink: vi.fn(async (path: string) => {
      disk.delete(path);
    }),
    rm: vi.fn(async (path: string) => {
      disk.delete(path);
    }),
    sync: vi.fn(async () => {}),
    syncDirectory: vi.fn(async () => {}),
  } satisfies UsageFileSystem;
  const store = createUsageStore({
    stateDir: () => "state",
    appVersion: "0.1.0",
    coverage: DESKTOP_USAGE_COVERAGE,
    io,
  });
  stores.push(store);
  const record = vi.spyOn(store, "recordSuccess");
  // Main's own observers, so a count of Privacy's calls would land here.
  const counted = createRendererUsage<Event>((invocation) => store.recordSuccess(invocation));
  const listeners = new Map<string, (event: Event, payload: unknown) => Promise<unknown>>();
  registerOperations<typeof usageRecordOperations, Event, never>(
    {
      handle: (channel, listener) => {
        listeners.set(channel, listener);
      },
      assertTrustedSender: (event) => {
        if (!event.trusted) throw new Error("Untrusted IPC sender");
      },
      withActiveWorkspace: () => {
        throw new Error("device scope");
      },
    },
    usageRecordOperations,
    usageRecordHandlers({ store: () => store, file: () => FILE, coverage: DESKTOP_USAGE_COVERAGE }),
  );
  const call = (name: keyof typeof usageRecordOperations, payload: unknown, trusted = true) =>
    listeners.get(usageRecordOperations[name].channel)!({ trusted }, payload);
  return { store, io, disk, record, counted, call };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 7, 12));
});
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  vi.useRealTimers();
});

describe("usage record bridge", () => {
  it("says a record it cannot read is unreadable, and changes nothing on disk", async () => {
    const { io, call } = setup({
      readError: Object.assign(new Error("denied"), { code: "EACCES" }),
    });
    await expect(call("readUsageRecord", {})).resolves.toEqual({
      status: "unreadable",
      file: FILE,
      code: "EACCES",
      setAside: null,
    });
    await expect(call("clearUsageRecord", {})).rejects.toThrow("denied");
    await expect(call("setUsageRecordEnabled", { enabled: false })).rejects.toThrow("denied");
    await expect(call("startUsageRecord", {})).rejects.toThrow("denied");
    await expect(call("restoreUsageRecord", {})).rejects.toThrow("denied");
    expect(io.rename).not.toHaveBeenCalled();
    expect(io.writeFile).not.toHaveBeenCalled();
    expect(io.rm).not.toHaveBeenCalled();
  });

  it("refuses bad input and untrusted senders before the store sees them", async () => {
    const { store, io, call } = setup();
    await store.load();
    io.writeFile.mockClear();
    const setEnabled = vi.spyOn(store, "setEnabled");
    const clear = vi.spyOn(store, "clear");
    for (const payload of [
      { enabled: "false" },
      { enabled: 0 },
      {},
      { enabled: false, file: "../x" },
      null,
    ]) {
      await expect(call("setUsageRecordEnabled", payload)).rejects.toThrow();
    }
    for (const payload of [{ all: true }, null, "clear"])
      await expect(call("clearUsageRecord", payload)).rejects.toThrow();
    await expect(call("readUsageRecord", { path: "/etc/passwd" })).rejects.toThrow();
    await expect(call("clearUsageRecord", {}, false)).rejects.toThrow("Untrusted");
    await expect(call("setUsageRecordEnabled", { enabled: false }, false)).rejects.toThrow(
      "Untrusted",
    );
    expect(setEnabled).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(io.writeFile).not.toHaveBeenCalled();
  });

  it("offers no CLI verb, MCP tool or other door for the record", () => {
    const ids = [
      "usage.read",
      "usage.clear",
      "usage.switch",
      "usage.start",
      "usage.restore",
    ] as const;
    for (const id of ids) {
      const meta = CAPABILITIES[id];
      for (const level of ["owner", "view", "comment", "edit"] as const)
        expect(meta.mcp[level]).toEqual([]);
      expect(USAGE_ACTION_IDS).not.toContain(id);
    }
    const publicCapabilityIds = Object.values(CLI_COMMANDS).flatMap((command) =>
      Object.values(command.verbs).map((verb) => verb.capabilityId),
    );
    const doors = JSON.stringify([CLI_CAPABILITIES, publicCapabilityIds, MCP_TOOL_CAPABILITIES]);
    for (const id of ids) expect(doors).not.toContain(`"${id}"`);
    expect(
      Object.values(usageRecordOperations).map((row) => [row.capabilityId, row.scope, row.guard]),
    ).toEqual(ids.map((id) => [id, "device", "trusted-sender"]));
  });
});
