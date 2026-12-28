// A PR that adds a hand-written channel or command edits the main inventory directly. Do not add
// a delta file. A declared read or write (packages/workspace-contracts/src/*Declarations.ts) gets
// its entries from `pnpm write:operation-pins`.
import {
  CLI_CAPABILITIES,
  cliRequestSchema,
} from "@dohc/cli/protocol";
import { CLI_COMMANDS, parseCliArguments } from "@dohc/cli/args";
import { renderCliHelp } from "@dohc/cli/help";
import { advertisedCapabilityTools as advertisedTools } from "@dohc/mcp/capability-exposure-fixture";
import { MCP_TOOL_CAPABILITIES } from "@dohc/mcp/tools";
import { CAPABILITIES } from "@dohc/workspace-contracts/capabilities";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CHANNELS } from "./channels";
import { SetAppPinnedPayload, windowEvents } from "./bridgeContract";
import type { OperationDefinition } from "./operationTable";
import { OPERATION_TABLES } from "./operationTables";
import mainIpc from "./ipcExposure.main.json";
import mainCli from "./cliExposure.main.json";
import pinnedCliCapabilities from "./cliCapabilities.pinned.json";
import { CLI_DISPATCH_ARGUMENTS } from "./cliDispatchInputs.fixture";
import admission from "./operationAdmission.json";

const rows: OperationDefinition[] = OPERATION_TABLES.flatMap((table) => Object.values(table));
const publicVerbs = Object.entries(CLI_COMMANDS).flatMap(([group, command]) =>
  Object.keys(command.verbs).map((verb) => `${group} ${verb}`),
);
const socketVerbs = cliRequestSchema.options.map((option) => option.shape.verb.value).sort();

function carriesWorkspaceId(payload: z.core.$ZodType): boolean {
  if (payload instanceof z.ZodVoid) return false;
  if (payload instanceof z.ZodObject) return "workspaceId" in payload.shape;
  if (payload instanceof z.ZodUnion) return payload.options.map(carriesWorkspaceId).some(Boolean);
  if (payload instanceof z.ZodPipe) return carriesWorkspaceId(payload.in);
  if (payload instanceof z.ZodIntersection)
    return [payload.def.left, payload.def.right].map(carriesWorkspaceId).some(Boolean);
  throw new Error(
    `Unhandled operation payload schema "${payload._zod.def.type}". Handle it explicitly in carriesWorkspaceId.`,
  );
}

function assertAdmission(
  row: Pick<OperationDefinition, "channel" | "guard" | "scope" | "payload"> & {
    readonly handlerCheck?: { readonly check: string; readonly reason: string };
  },
) {
  // The selector chooses a pin in the device's user settings, not workspace access.
  if (row.channel === "desktop:set-app-pinned") {
    expect(row.payload).toBe(SetAppPinnedPayload);
    expect(row.scope).toBe("device");
    expect(row.guard).toBe("trusted-sender");
    return;
  }
  // Set-aside drafts are this device's storage, like their writes. The workspace picks which
  // drafts a rename moves. The move must start as it arrives, so it queues behind earlier writes.
  if (row.channel === "desktop:move-set-aside-drafts") {
    expect(row.scope).toBe("device");
    expect(row.guard).toBe("trusted-sender");
    return;
  }
  const workspacePayload = carriesWorkspaceId(row.payload);
  expect(["device", "workspace"]).toContain(row.scope);
  if (row.guard === "active-workspace" || workspacePayload)
    expect(row.scope, row.channel).toBe("workspace");
  if (row.guard === "trusted-sender" && (row.scope === "workspace" || workspacePayload)) {
    expect(row.handlerCheck?.check, row.channel).toBeTruthy();
    expect(row.handlerCheck?.reason, row.channel).toBeTruthy();
  }
}

describe("main inventories", () => {
  it("preserves every IPC wire name", () => {
    const eventChannels = Object.values(windowEvents).map((row) => row.channel);
    expect(
      [...Object.values(CHANNELS), ...eventChannels, ...rows.map((row) => row.channel)].sort(),
    ).toEqual([...mainIpc.names].sort());
  });
  it("preserves socket verbs, public verbs, and all public help", () => {
    expect(socketVerbs).toEqual(mainCli.socketVerbs);
    expect(Object.keys(CLI_COMMANDS)).toEqual(mainCli.publicGroups);
    expect(publicVerbs).toEqual(mainCli.publicVerbs);
    const help: Record<string, string> = { top: renderCliHelp({ help: [] }) };
    for (const [group, command] of Object.entries(CLI_COMMANDS)) {
      help[group] = renderCliHelp({ help: [group] });
      for (const verb of Object.keys(command.verbs))
        help[`${group} ${verb}`] = renderCliHelp({ help: [group, verb] });
    }
    const top = mainCli.help.top;
    expect(top.commands.map((command) => command.group)).toEqual(Object.keys(CLI_COMMANDS));
    const expectedHelp = {
      ...mainCli.help,
      top: `${top.prefix}${top.commands.map((command) => command.block).join("")}${top.suffix}`,
    };
    expect(help).toEqual(expectedHelp);
  });
  it("pins each row's guard, scope, handler check, and capability to the hand-edited admission record", () => {
    expect(
      Object.fromEntries(
        rows.map((row) => [
          row.channel,
          {
            guard: row.guard,
            scope: row.scope,
            handlerCheck: "handlerCheck" in row ? { check: row.handlerCheck.check } : null,
            capability: row.capabilityId ?? row.capabilityIdsByAction,
          },
        ]),
      ),
    ).toEqual(admission);
    for (const row of rows) assertAdmission(row);
  });
});

describe("capability identities and exposure", () => {
  it("pins every socket verb's capability ids", () => {
    expect(Object.keys(CLI_CAPABILITIES).sort()).toEqual(socketVerbs);
    expect(CLI_CAPABILITIES).toEqual(pinnedCliCapabilities.socket);
    for (const [verb, ids] of Object.entries(CLI_CAPABILITIES))
      expect(ids.length, verb).toBeGreaterThan(0);
  });

  it("pins every public verb's capability id", () => {
    const ids = Object.fromEntries(
      Object.entries(CLI_COMMANDS).flatMap(([group, command]) =>
        Object.entries(command.verbs).map(([name, verb]) => [
          `${group} ${name}`,
          verb.capabilityId,
        ]),
      ),
    );
    expect(ids).toEqual(pinnedCliCapabilities.public);
  });

  it("uses a public verb's capability among its parser's socket capabilities", () => {
    expect(Object.keys(CLI_DISPATCH_ARGUMENTS).sort()).toEqual([...publicVerbs].sort());
    for (const [group, command] of Object.entries(CLI_COMMANDS)) {
      for (const [name, verb] of Object.entries(command.verbs)) {
        const label = `${group} ${name}`;
        const parsed = parseCliArguments([group, name, ...CLI_DISPATCH_ARGUMENTS[label]!], {});
        if ("help" in parsed) throw new Error(`Expected socket dispatch for ${label}.`);
        expect(parsed.verb, label).toBe(verb.verb);
        if (verb.capabilityId === null) expect(socketVerbs, label).not.toContain(parsed.verb);
        else
          expect(CLI_CAPABILITIES[parsed.verb as keyof typeof CLI_CAPABILITIES], label).toContain(
            verb.capabilityId,
          );
      }
    }
  });

  it("parses document chats as a file chat request for the supplied path", () => {
    expect(parseCliArguments(["document", "chats", "Notes/a.md"], {})).toMatchObject({
      verb: "fileChats",
      path: "Notes/a.md",
    });
  });

  it("pins every internal-only socket verb in the main CLI inventory", () => {
    const publicSocketVerbs = new Set(mainCli.publicSocketVerbs);
    const internalVerbs = socketVerbs.filter((verb) => !publicSocketVerbs.has(verb));
    expect(internalVerbs).toEqual(mainCli.internalVerbs);
    expect(
      mainCli.publicSocketVerbs.filter((verb) => !new Set<string>(socketVerbs).has(verb)),
    ).toEqual([]);
  });

  it("matches MCP exposure to the advertised tools", async () => {
    const entries = Object.entries(CAPABILITIES);
    const sorted = (values: readonly (readonly string[])[]) =>
      values.map((value) => value.join(":")).sort();
    const offeredTools = new Set<string>();
    for (const level of ["owner", "view", "comment", "edit"] as const) {
      const tools = await advertisedTools(level === "owner" ? undefined : level);
      const tagged = tools.flatMap((tool) => {
        offeredTools.add(tool.name);
        const ids = (MCP_TOOL_CAPABILITIES as Readonly<Record<string, readonly string[]>>)[
          tool.name
        ];
        expect(ids, tool.name).toBeDefined();
        return ids.map((id) => [tool.name, id]);
      });
      expect(sorted(tagged)).toEqual(
        sorted(entries.flatMap(([id, meta]) => meta.mcp[level].map((tool) => [tool, id]))),
      );
    }
    expect(Object.keys(MCP_TOOL_CAPABILITIES).sort()).toEqual([...offeredTools].sort());
    for (const [, meta] of entries) expect(meta.description).toBeTruthy();
  });
});
