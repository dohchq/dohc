import {
  registerOperations,
  type OperationHandlers,
  type OperationTable,
} from "../ipc/operationTable";
import { rendererOperationBoundary } from "../ipc/rendererWorkspaceHandler";

export function registeredOperations<
  Table extends OperationTable,
  Event extends { sender: unknown },
  Operation,
>(
  table: Table,
  handlers: OperationHandlers<Table, Event, Operation>,
  event: Event,
  withRendererWorkspaceOperation: Parameters<
    typeof rendererOperationBoundary<Event["sender"], Event, Operation>
  >[0]["withRendererWorkspaceOperation"],
) {
  const listeners = new Map<string, (event: Event, payload: unknown) => Promise<unknown>>();
  registerOperations(
    rendererOperationBoundary<Event["sender"], Event, Operation>({
      registerHandler(channel, handler) {
        if (listeners.has(channel)) throw new Error(`Duplicate handler: ${channel}`);
        listeners.set(channel, handler);
      },
      assertTrustedSender: () => undefined,
      withRendererWorkspaceOperation,
    }),
    table,
    handlers,
  );
  return async (channel: string, payload?: unknown) => {
    const handler = listeners.get(channel);
    if (!handler) throw new Error(`Missing handler: ${channel}`);
    return handler(event, payload);
  };
}
