import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { LINKS_DECLARATIONS } from "@dohc/workspace-contracts/links-declarations";
import type { OperationDefinition, OperationTable } from "./operationTable";

afterEach(() => {
  vi.doUnmock("@dohc/workspace-contracts/links-declarations");
  vi.doUnmock("@dohc/workspace-contracts/all-declarations");
  vi.doUnmock("@dohc/workspace-contracts/all-write-declarations");
  vi.resetModules();
});

it("refuses a declared channel that repeats a CHANNELS entry", async () => {
  vi.resetModules();
  vi.doMock("@dohc/workspace-contracts/links-declarations", async (importOriginal) => {
    const { LINKS_DECLARATIONS: declarations } = await importOriginal<{
      LINKS_DECLARATIONS: typeof LINKS_DECLARATIONS;
    }>();
    const { linksEdges } = declarations;
    return {
      LINKS_DECLARATIONS: {
        ...declarations,
        linksEdges: {
          ...linksEdges,
          ipc: { ...linksEdges.ipc, channel: "desktop:reload-renderer" },
        },
      },
    };
  });
  await expect(import("./operationTables")).rejects.toThrow(
    "desktop:reload-renderer is declared twice.",
  );
});

it("loads every table with distinct channels", async () => {
  const { OPERATION_TABLES } = await import("./operationTables");
  expect(OPERATION_TABLES.length).toBeGreaterThan(0);
});

type WriteFamilies = typeof import("@dohc/workspace-contracts/all-write-declarations");

it("makes IPC rows only for a listed write family, and none for a write the app does not offer", async () => {
  vi.resetModules();
  vi.doMock("@dohc/workspace-contracts/all-write-declarations", async (importOriginal) => {
    const { WRITE_DECLARATION_FAMILIES: families } = await importOriginal<WriteFamilies>();
    const { retryStoppedRun } = families.stoppedRun;
    return {
      WRITE_DECLARATION_FAMILIES: {
        ...families,
        stoppedRun: {
          retryStoppedRun,
          agentOnly: { ...retryStoppedRun, ipc: { none: "The app has no command for it." } },
        },
      },
    };
  });
  const { declaredWriteRows } = await import("./operationTable");
  expect(Object.keys(declaredWriteRows("stoppedRun", z.string()))).toEqual(["retryStoppedRun"]);
  // @ts-expect-error notes is not a key of WRITE_DECLARATION_FAMILIES.
  expect(() => declaredWriteRows("notes", z.string())).toThrow("notes is not a listed family.");
});

// The channels main would handle after registering each given table, as main
// does through its one boundary.
async function handledAfterRegistering(tables: readonly OperationTable[]): Promise<Set<string>> {
  const { registerOperations } = await import("./operationTable");
  const handled = new Set<string>();
  const handlers = new Proxy({}, { get: () => () => undefined });
  for (const table of tables)
    registerOperations(
      {
        handle: (channel) => void handled.add(channel),
        assertTrustedSender: () => undefined,
        withActiveWorkspace: (_event, _workspaceId, _message, work) => work(undefined),
      },
      table,
      handlers,
    );
  return handled;
}

it("refuses to start when main registers no handler for a listed table", async () => {
  const { OPERATION_TABLES, assertRegistrationComplete } = await import("./operationTables");
  const { linksOperations } = await import("./linksOperations");
  const handled = await handledAfterRegistering(
    OPERATION_TABLES.filter((table) => table !== linksOperations),
  );
  expect(() => assertRegistrationComplete(handled)).toThrow(
    `${Object.keys(linksOperations)[0]} has no handler in main.`,
  );
});

it("gives the bridge one member per listed row, each invoking its own channel", async () => {
  const { OPERATION_TABLES, operationTablesBridge } = await import("./operationTables");
  const invoked: string[] = [];
  const bridge: Record<string, unknown> = operationTablesBridge(
    async (channel) => void invoked.push(channel),
  );
  const rows = OPERATION_TABLES.flatMap((table) => Object.entries<OperationDefinition>(table));
  expect(Object.keys(bridge).sort()).toEqual(rows.map(([name]) => name).sort());
  for (const [name] of rows) await (bridge[name] as (payload: unknown) => Promise<unknown>)({});
  expect(invoked).toEqual(rows.map(([, row]) => row.channel));
});
