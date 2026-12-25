// A PR that adds a hand-written channel or command edits the main inventory directly. Do not add
// a delta file. A declared read or write (packages/workspace-contracts/src/*Declarations.ts) gets
// its entries from `pnpm write:operation-pins`.
import {
  APP_PUBLICATION_CAPABILITIES,
  CLI_CAPABILITIES,
  cliRequestSchema,
} from "@dohc/cli/protocol";
import { CLI_COMMANDS, parseCliArguments } from "@dohc/cli/args";
import {
  DATASET_CAPABILITIES,
  DESKTOP_DATASET_CAPABILITIES,
  DesktopDatasetRequest,
  DesktopDatasetResult,
} from "@dohc/cli/dataset";
import { OwnerAppPublicationRequest } from "@dohc/cli/app-publication";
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
  // Admission and the wire names hold the rest of these rows' facts.
  it("words each workspace-switch refusal", () => {
    const stopped = (what: string) => `${what} stopped because this window changed workspaces.`;
    const refusals: Record<string, readonly string[]> = {
      [stopped("Chats")]: [
        "list-chat-channels",
        "chat-file-mentions-page",
        "chat-links",
        "list-chat-messages",
        "list-personal-chat-feed",
        "list-channel-threads",
      ],
      "This workspace is no longer active.": [
        "list-file-chats",
        "list-chat-bookmarks",
        "save-chat-bookmark",
        "archive-chat-bookmark",
        "create-file-chat",
        "get-chat-thread-revision",
        "list-chat-thread-decisions",
        "list-open-questions",
        "list-chat-thread-attachments",
        "list-chat-follows",
        "set-chat-follow",
        "mark-personal-chat-feed-seen",
        "create-chat-channel",
        "mark-chat-thread-read",
        "list-chat-reactions",
        "set-chat-reaction",
      ],
      [stopped("Share update")]: ["mount-share", "refresh-share-mounts", "unmount-share"],
      [stopped("Share changes")]: [
        "list-share-proposals",
        "read-share-proposal-changes",
        "read-share-proposal-file-content",
        "settle-share-proposal",
        "submit-share-changes",
        "push-share-direct-writes",
        "list-my-share-changes",
        "withdraw-share-changes",
      ],
      [stopped("Sharing")]: [
        "share-chat-channel",
        "list-joined-shared-channels",
        "list-chat-channel-shares",
        "list-owner-live-documents",
        "list-owner-live-refusals",
        "retry-owner-live-share",
        "create-relay-share",
        "create-relay-share-link",
        "add-relay-share-link",
        "list-relay-share-links",
        "retune-relay-share-link",
        "rotate-relay-share-link",
        "revoke-relay-share-link",
        "list-relay-share-link-agents",
        "disconnect-relay-share-link-agent",
        "list-relay-share-discussion",
        "append-relay-share-discussion",
        "delete-relay-share-discussion-message",
        "block-relay-share-discussion-principal",
        "unblock-relay-share-discussion-principal",
        "pause-relay-share-discussion",
        "resume-relay-share-discussion",
        "promote-relay-share-grant",
        "retune-relay-share-grant",
        "resend-relay-share-invitation",
        "revoke-relay-share-grant",
        "poll-relay-share-discussion-activity",
        "undo-relay-share",
      ],
      [stopped("Joining")]: ["join-shared-channel"],
      [stopped("Leaving")]: ["leave-shared-channel"],
      [stopped("Share warning update")]: ["dismiss-share-skips"],
      [stopped("Live editing")]: ["stop-owner-live-document", "resume-owner-live-document"],
    };
    const words = new Map(
      rows.map((row) => [row.channel, "inactiveMessage" in row ? row.inactiveMessage : null]),
    );
    for (const [message, names] of Object.entries(refusals))
      for (const name of names) expect(words.get(`desktop:${name}`), name).toBe(message);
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
  it("sends no one to the retired Live documents screen in CLI help", () => {
    for (const [group, command] of Object.entries(CLI_COMMANDS))
      for (const verb of Object.keys(command.verbs))
        expect(renderCliHelp({ help: [group, verb] }), `${group} ${verb}`).not.toMatch(
          /Live\s+documents/,
        );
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
  const workspacePayload = z.object({ workspaceId: z.string() });
  const devicePayload = z.object({});
  it.each([
    ["void", z.void(), false],
    ["pipe input", workspacePayload.pipe(workspacePayload), true],
    ["transform input", workspacePayload.transform(() => ({})), true],
    [
      "transform output only",
      devicePayload.transform(() => ({ workspaceId: "output-only" })),
      false,
    ],
    ["intersection left", z.intersection(workspacePayload, devicePayload), true],
    ["intersection right", z.intersection(devicePayload, workspacePayload), true],
    ["device intersection", z.intersection(devicePayload, devicePayload), false],
    ["union", z.union([devicePayload, workspacePayload]), true],
  ] as const)("inspects the %s for a workspace selector", (_name, payload, expected) => {
    expect(carriesWorkspaceId(payload)).toBe(expected);
    if (expected)
      expect(() =>
        assertAdmission({
          channel: "desktop:wrapped-repro",
          guard: "trusted-sender",
          scope: "device",
          payload,
        }),
      ).toThrow("workspace");
  });

  it.each([
    ["lazy", z.lazy(() => workspacePayload)],
    ["array", z.array(workspacePayload)],
    ["optional", workspacePayload.optional()],
    ["transform before parsing", z.preprocess((value) => value, workspacePayload)],
    ["union with an unknown sibling", z.union([workspacePayload, z.lazy(() => devicePayload)])],
    [
      "intersection with an unknown sibling",
      z.intersection(
        workspacePayload,
        z.lazy(() => devicePayload),
      ),
    ],
  ] as const)("rejects the unhandled %s payload instead of skipping the pin", (_name, payload) => {
    expect(() => carriesWorkspaceId(payload)).toThrow("Unhandled operation payload schema");
    expect(() =>
      assertAdmission({
        channel: "desktop:unknown-repro",
        guard: "active-workspace",
        scope: "workspace",
        payload,
      }),
    ).toThrow("Unhandled operation payload schema");
  });

  it("rejects a trusted-sender row that disguises its workspace payload as device scope", () => {
    const repro = {
      capabilityId: "file.read",
      channel: "desktop:repro",
      guard: "trusted-sender",
      scope: "device",
      payload: z.object({ workspaceId: z.string() }),
    } as const satisfies OperationDefinition;
    expect(() => assertAdmission(repro)).toThrow();
    expect(() => assertAdmission({ ...repro, scope: "workspace" })).toThrow();
    expect(() =>
      assertAdmission({
        ...repro,
        scope: "workspace",
        handlerCheck: { check: "existingHandler.check", reason: "Existing lifetime check." },
      }),
    ).not.toThrow();
  });

  it("records the multiplexed dataset operation with its existing admission", () => {
    const datasetRows = rows.filter((row) => row.channel === "desktop:dataset");
    expect(datasetRows).toHaveLength(1);
    const row = datasetRows[0]!;
    expect(row).toMatchObject({
      capabilityIdsByAction: DESKTOP_DATASET_CAPABILITIES,
      payload: DesktopDatasetRequest,
      guard: "trusted-sender",
      scope: "workspace",
      handlerCheck: { check: "datasetHandler.withRendererWorkspaceOperation" },
    });
    expect(row).not.toHaveProperty("capabilityId");
    expect(row).not.toHaveProperty("inactiveMessage");
    expect(row.capabilityIdsByAction).toBe(DESKTOP_DATASET_CAPABILITIES);
    expect(row.payload).toBe(DesktopDatasetRequest);
    expect(row.result).toBe(DesktopDatasetResult);
    expect(Object.keys(row.capabilityIdsByAction!).sort()).toEqual(
      [...DesktopDatasetRequest.options[0].options, DesktopDatasetRequest.options[1]]
        .map((option) => option.shape.action.value)
        .sort(),
    );
    expect(Object.values(row.capabilityIdsByAction!)).toHaveLength(43);
    assertAdmission(row);
  });

  it("tags every publication action offered by #1659 without replacing approval ids", () => {
    expect(Object.keys(APP_PUBLICATION_CAPABILITIES).sort()).toEqual(
      OwnerAppPublicationRequest.options.map((option) => option.shape.action.value).sort(),
    );
    expect(MCP_TOOL_CAPABILITIES.dohc_publish_app).toEqual(
      Object.values(APP_PUBLICATION_CAPABILITIES),
    );
    expect(APP_PUBLICATION_CAPABILITIES.createLink).toBe("app.link.create");
    expect(APP_PUBLICATION_CAPABILITIES.approve).toBe("app.publication.approve");
    expect(DATASET_CAPABILITIES.approve).toBe("dataset.approve");
    expect(DATASET_CAPABILITIES.approveMigration).toBe("dataset.migration.approve");
  });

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

  it("exposes document chats as the existing file-chat list capability", () => {
    expect(CLI_COMMANDS.document!.verbs.chats?.capabilityId).toBe("file.chats.list");
    expect(parseCliArguments(["document", "chats", "Notes/a.md"], {})).toMatchObject({
      verb: "fileChats",
      path: "Notes/a.md",
    });
    expect(CLI_CAPABILITIES.fileChats).toEqual(["file.chats.list"]);
    expect(pinnedCliCapabilities.public).toHaveProperty("document chats", "file.chats.list");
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
