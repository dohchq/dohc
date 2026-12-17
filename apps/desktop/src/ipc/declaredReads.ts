import type { DECLARED_VERBS, WindowReadVerb } from "@dohc/cli/protocol";
import { DECLARATION_FAMILIES } from "@dohc/workspace-contracts/all-declarations";
import type { OperationFamily } from "@dohc/workspace-contracts/operation-declaration";
import type { z } from "zod";
import type { DeclaredRows, OperationHandlers } from "./operationTable";

// Who asks, built by the door and never from a payload.
type ReadDoor<Sender> = { door: "window"; sender: Sender } | { door: "agent" };

// One reader per declared verb the window offers, for both doors, each run in
// the operation its door holds: the window's active workspace, or the socket's
// one lease.
export type DeclaredReadHandlers<Operation, Sender> = {
  [Verb in WindowReadVerb]: (
    operation: Operation,
    input: z.output<(typeof DECLARED_VERBS)[Verb]["input"]>,
    door: ReadDoor<Sender>,
  ) => Promise<z.output<(typeof DECLARED_VERBS)[Verb]["result"]>>;
};

type Families = typeof DECLARATION_FAMILIES;

// The window's handlers for one listed family's rows, from the table the socket reads.
export function windowReads<Key extends keyof Families, Operation, Sender>(
  key: Key,
  readers: DeclaredReadHandlers<Operation, Sender>,
): OperationHandlers<DeclaredRows<Families[Key]>, { readonly sender: Sender }, Operation> {
  const family: OperationFamily = DECLARATION_FAMILIES[key];
  const read = readers as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const handlers: Record<string, unknown> = {};
  for (const [name, { cli, ipc }] of Object.entries(family)) {
    if ("none" in ipc) continue;
    handlers[name] = (
      { workspaceId: _, ...input }: { workspaceId: string },
      context: { event: { sender: Sender }; operation: Operation },
    ) =>
      read[cli.verb]!(context.operation, input, { door: "window", sender: context.event.sender });
  }
  return handlers as never;
}
