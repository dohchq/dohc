import type { z } from "zod";
import type { SocketAdmission } from "./writeDeclaration";

export type McpAccessLevel = "owner" | "view" | "comment" | "edit";

// The reference's MCP tool groups, in their order. Titles and summaries stay in
// the MCP package's reference.ts.
export const MCP_TOOL_GROUP_IDS = [
  "core-building",
  "files-and-links",
  "chat-and-groups",
  "automations-and-buttons",
  "versions-and-history",
  "sharing-and-agents",
  "sync-and-recovery",
  "app-updates",
] as const;
export type McpToolGroup = (typeof MCP_TOOL_GROUP_IDS)[number];

// The fields a door sets around a declared input: the CLI request and its args
// (requestBase and argsBase in packages/cli/src/protocol.ts), and the IPC row's
// workspace. An input that named one could let a caller replace the value the
// server sets.
export const ENVELOPE_FIELDS = [
  "token",
  "protocolVersion",
  "door",
  "runSecret",
  "agentSecret",
  "cwd",
  "actor",
  "agentId",
  "workspaceId",
] as const;
export type EnvelopeField = (typeof ENVELOPE_FIELDS)[number];

// The socket's rules for a read, from the writes' lists: what it does from a
// folder others share with you, and what a read-only shared view or a joined
// workspace answers it. "handler-decides" lets the reader run there.
export type ReadAdmission = Pick<SocketAdmission, "receivedShare" | "readOnlyWorkspace">;

interface ReadCommand {
  readonly verb: string;
  readonly command: readonly [group: string, name: string];
  readonly summary: string;
  readonly operands: string;
  readonly flags?: readonly {
    readonly name: string;
    readonly value?: string;
    readonly text: string;
  }[];
  readonly notes?: readonly string[];
  // Arguments after the command that reach the socket; the CLI inventory parses them.
  readonly example: readonly string[];
}

// One read as each door offers it: the window's IPC row, the public CLI
// command and its socket verb, and the desktop MCP tool. Those entries derive
// from it; the CLI parser, the readers, and the IPC handler stay hand-written.
// The IPC row always runs in the sending window's active workspace, and the
// CLI socket applies the read's admission. mcp.levels decides at which share
// levels the MCP server registers the tool, and a socket request carries no
// share level. Declarations import only contract schemas, so the preload can
// load them.
export type OperationDeclaration = {
  readonly capabilityId: string;
  // Only reads are declared here. The type refuses another access, and
  // allDeclarations.ts refuses one hidden by a cast when it loads.
  readonly access: "read";
  // What every caller sends. The IPC row adds the workspace. The type refuses a
  // shape that names an envelope field, and allDeclarations.ts refuses one at load.
  readonly input: z.ZodObject<
    Readonly<Record<string, z.core.$ZodType>> & { readonly [Field in EnvelopeField]?: never }
  >;
  readonly result: z.ZodType;
  // Each rule is required and comes from its list in writeDeclaration.ts.
  readonly admission: ReadAdmission;
  readonly mcp: {
    readonly tool: string;
    readonly description: string;
    readonly levels: readonly McpAccessLevel[];
    readonly group: McpToolGroup;
    // "read-server" when the read can reach a server, so MCP sets openWorldHint.
    readonly hints?: "read-server";
    // The sentence the reference prints when a shared view does not offer the
    // tool. allDeclarations.ts requires it when levels omit "view".
    readonly notShared?: string;
  };
} & (
  | {
      // The app's reader serves the window and the socket.
      readonly ipc: {
        readonly channel: `desktop:${string}`;
        readonly inactiveMessage: string;
        // What main parses before it replies, when that is not result.
        readonly result?: z.ZodType;
      };
      readonly cli: ReadCommand & {
        // The socket's refusal when the app offers no reader for the verb.
        readonly unavailable: string;
      };
    }
  | {
      // The window does not offer the read, and says why. For now such a read
      // is read in the socket as the caller it admitted, by the socket's own reader.
      // The socket opens the workspace first, so under "handler-decides" that
      // reader refuses a read-only shared view itself.
      readonly ipc: { readonly none: string };
      readonly cli: ReadCommand;
    }
);

export type OperationFamily = Readonly<Record<string, OperationDeclaration>>;

export const EVERY_MCP_LEVEL = ["owner", "view", "comment", "edit"] as const;
export const CANVAS_FLAG = {
  name: "--canvas",
  value: "folder",
  text: "Target this canvas folder (defaults to the Room canvas or the only canvas).",
} as const;
export const CURSOR_FLAG = {
  name: "--cursor",
  value: "cursor",
  text: "Continue the previous page.",
} as const;

// Names each declaration by a name its door must not repeat, such as a socket
// verb or a tool, and fails at load on a repeat.
export function byName<Declaration, Name extends string>(
  declarations: readonly Declaration[],
  name: (declaration: Declaration) => Name,
): Readonly<Record<Name, Declaration>> {
  const named: Partial<Record<Name, Declaration>> = {};
  for (const declaration of declarations) {
    const key = name(declaration);
    if (Object.hasOwn(named, key)) throw new Error(`${key} is declared twice.`);
    named[key] = declaration;
  }
  return named as Record<Name, Declaration>;
}

// Makes each value when it is first read. A CLI command reads few of a table's
// schemas, and building them all took most of its time.
export function mapNamed<Name extends string, Entry, Value>(
  named: Readonly<Record<Name, Entry>>,
  value: (entry: Entry, name: Name) => Value,
): Readonly<Record<Name, Value>> {
  const values: Partial<Record<Name, Value>> = {};
  for (const name of Object.keys(named) as Name[]) {
    let made: { readonly value: Value } | undefined;
    Object.defineProperty(values, name, {
      enumerable: true,
      get: () => (made ??= { value: value(named[name], name) }).value,
    });
  }
  return values as Record<Name, Value>;
}

// Joins two tables that must not share a name. A shared name fails the
// typecheck where both are known, and fails at load where they are not. It
// copies getters without reading them.
export function distinct<A extends object, B extends object>(
  first: A,
  second: B & { readonly [Name in keyof A & keyof B]: never },
): A & B {
  for (const name of Object.keys(second)) {
    if (Object.hasOwn(first, name)) throw new Error(`${name} is declared twice.`);
  }
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(first),
      ...Object.getOwnPropertyDescriptors(second),
    },
  ) as A & B;
}
