import type { OperationBoundary } from "./operationTable";
import { WorkspaceIdPayload } from "./contracts/fields";

type RendererBoundary<Sender, Event, Operation> = {
  assertTrustedSender(event: Event): void;
  withRendererWorkspaceOperation<Result>(
    sender: Sender,
    workspaceId: string,
    inactiveMessage: string,
    work: (operation: Operation) => Promise<Result>,
  ): Promise<Result>;
};

export function rendererOperationBoundary<Sender, Event extends { sender: Sender }, Operation>({
  registerHandler,
  assertTrustedSender,
  withRendererWorkspaceOperation,
}: RendererBoundary<Sender, Event, Operation> & {
  registerHandler: OperationBoundary<Event, Operation>["handle"];
}): OperationBoundary<Event, Operation> {
  return {
    handle: registerHandler,
    assertTrustedSender,
    withActiveWorkspace: (event, workspaceId, message, work) =>
      withRendererWorkspaceOperation(event.sender, workspaceId, message, work),
  };
}

export function createWorkspaceHandler<Sender, Event extends { sender: Sender }, Operation>(
  boundary: RendererBoundary<Sender, Event, Operation>,
) {
  return (handler: (event: Event, payload: unknown, operation: Operation) => unknown) =>
    async (event: Event, payload: unknown) => {
      boundary.assertTrustedSender(event);
      const { workspaceId } = WorkspaceIdPayload.parse(payload);
      return boundary.withRendererWorkspaceOperation(
        event.sender,
        workspaceId,
        "This workspace is no longer active.",
        async (operation) => handler(event, payload, operation),
      );
    };
}
