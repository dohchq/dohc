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

it("refuses a declared channel that repeats a hand-written row's channel", async () => {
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
          ipc: { ...linksEdges.ipc, channel: "desktop:list-chat-messages" },
        },
      },
    };
  });
  await expect(import("./operationTables")).rejects.toThrow(
    "desktop:list-chat-messages is declared twice.",
  );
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

it("refuses a declared channel that repeats a window event's channel", async () => {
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
          ipc: { ...linksEdges.ipc, channel: "desktop:notices-changed" },
        },
      },
    };
  });
  await expect(import("./operationTables")).rejects.toThrow(
    "desktop:notices-changed is declared twice.",
  );
});

function renameLinksEdges(name: string) {
  vi.resetModules();
  vi.doMock("@dohc/workspace-contracts/links-declarations", async (importOriginal) => {
    const {
      LINKS_DECLARATIONS: { linksEdges, ...rest },
    } = await importOriginal<{ LINKS_DECLARATIONS: typeof LINKS_DECLARATIONS }>();
    return { LINKS_DECLARATIONS: { ...rest, [name]: linksEdges } };
  });
}

it("refuses a declared operation named like a hand-written row", async () => {
  renameLinksEdges("listChatMessages");
  await expect(import("./operationTables")).rejects.toThrow("listChatMessages is declared twice.");
});

it("refuses a declared operation named like one in another family", async () => {
  renameLinksEdges("chatLinks");
  await expect(import("./operationTables")).rejects.toThrow("chatLinks is declared twice.");
});

it("refuses a listed family with no IPC table", async () => {
  vi.resetModules();
  vi.doMock("@dohc/workspace-contracts/all-declarations", async (importOriginal) => {
    const { DECLARATION_FAMILIES: families } = await importOriginal<{
      DECLARATION_FAMILIES: { links: typeof LINKS_DECLARATIONS };
    }>();
    const { linksEdges } = families.links;
    return {
      DECLARATION_FAMILIES: {
        ...families,
        notes: {
          notesEdges: { ...linksEdges, ipc: { ...linksEdges.ipc, channel: "desktop:notes-edges" } },
        },
      },
    };
  });
  await expect(import("./operationTables")).rejects.toThrow("notesEdges has no IPC row.");
});

it("refuses an IPC table whose family the list does not name", async () => {
  vi.resetModules();
  vi.doMock("@dohc/workspace-contracts/all-declarations", async (importOriginal) => {
    const {
      DECLARATION_FAMILIES: { capture, chat },
    } = await importOriginal<{ DECLARATION_FAMILIES: { capture: object; chat: object } }>();
    return { DECLARATION_FAMILIES: { capture, chat } };
  });
  // linksOperations.ts also fails the typecheck: the list has no links family.
  await expect(import("./operationTables")).rejects.toThrow("links is not a listed family.");
});

it("makes IPC rows only for a listed family", async () => {
  const { declaredRows } = await import("./operationTable");
  // @ts-expect-error notes is not a key of DECLARATION_FAMILIES.
  expect(() => declaredRows("notes", z.string())).toThrow("notes is not a listed family.");
});

it("loads every table with distinct channels", async () => {
  const { OPERATION_TABLES } = await import("./operationTables");
  expect(OPERATION_TABLES.length).toBeGreaterThan(0);
});

type WriteFamilies = typeof import("@dohc/workspace-contracts/all-write-declarations");

it("refuses a listed write family with no IPC table", async () => {
  vi.resetModules();
  vi.doMock("@dohc/workspace-contracts/all-write-declarations", async (importOriginal) => {
    const { WRITE_DECLARATION_FAMILIES: families } = await importOriginal<WriteFamilies>();
    const { retryStoppedRun } = families.stoppedRun;
    return {
      WRITE_DECLARATION_FAMILIES: {
        ...families,
        notes: {
          forgetRun: {
            ...retryStoppedRun,
            ipc: { ...retryStoppedRun.ipc, channel: "desktop:forget-run" },
          },
        },
      },
    };
  });
  await expect(import("./operationTables")).rejects.toThrow("forgetRun has no IPC row.");
});

it("refuses a declared write's channel that repeats a hand-written row's channel", async () => {
  vi.resetModules();
  vi.doMock("@dohc/workspace-contracts/all-write-declarations", async (importOriginal) => {
    const { WRITE_DECLARATION_FAMILIES: families } = await importOriginal<WriteFamilies>();
    const { retryStoppedRun } = families.stoppedRun;
    return {
      WRITE_DECLARATION_FAMILIES: {
        ...families,
        stoppedRun: {
          retryStoppedRun: {
            ...retryStoppedRun,
            ipc: { ...retryStoppedRun.ipc, channel: "desktop:list-chat-messages" },
          },
        },
      },
    };
  });
  await expect(import("./operationTables")).rejects.toThrow(
    "desktop:list-chat-messages is declared twice.",
  );
});

it("refuses a declared write named like a hand-written row", async () => {
  vi.resetModules();
  vi.doMock("@dohc/workspace-contracts/all-write-declarations", async (importOriginal) => {
    const { WRITE_DECLARATION_FAMILIES: families } = await importOriginal<WriteFamilies>();
    const { retryStoppedRun } = families.stoppedRun;
    return {
      WRITE_DECLARATION_FAMILIES: {
        ...families,
        stoppedRun: { listChatMessages: retryStoppedRun },
      },
    };
  });
  await expect(import("./operationTables")).rejects.toThrow("listChatMessages is declared twice.");
});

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

it("starts once every listed row has a handler", async () => {
  const { OPERATION_TABLES, assertRegistrationComplete } = await import("./operationTables");
  const { CHANNELS } = await import("./channels");
  const handled = await handledAfterRegistering(OPERATION_TABLES);
  for (const channel of Object.values(CHANNELS)) handled.add(channel);
  expect(() => assertRegistrationComplete(handled)).not.toThrow();
});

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

it("refuses to start when main handles a table that is not listed", async () => {
  const { OPERATION_TABLES, assertRegistrationComplete } = await import("./operationTables");
  const unlisted = {
    forgetRun: {
      capabilityId: "notice.mark",
      scope: "device",
      channel: "desktop:forget-run",
      payload: z.object({}),
      guard: "trusted-sender",
    },
  } satisfies OperationTable;
  const handled = await handledAfterRegistering([...OPERATION_TABLES, unlisted]);
  expect(() => assertRegistrationComplete(handled)).toThrow(
    "desktop:forget-run has a handler but is on no table in OPERATION_TABLES.",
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
