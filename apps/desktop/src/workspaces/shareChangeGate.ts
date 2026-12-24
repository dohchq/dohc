import { createWorkspaceOperationScheduler } from "./workspaceAssets";

// The relay's requests that make a share, or change who has one.
const CHANGES_SHARES =
  /\/sync\/(?:[^/]+\/(?:shares|canvas-shares)|shares\/[^/]+\/(?:grants|links|undo|move-path|revoke))(?:\/|$)/;

const changesShares = (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  (init?.method ?? "GET").toUpperCase() !== "GET" &&
  CHANGES_SHARES.test(new URL(input instanceof Request ? input.url : input).pathname);

/**
 * Work that must see every share this computer makes. `hold` starts once the share changes
 * already sent have their answers, and one sent meanwhile waits until it ends. A share made on
 * another computer doesn't wait.
 */
export function createShareChangeGate(send: typeof fetch) {
  const turns = createWorkspaceOperationScheduler();
  return {
    fetch: ((input, init) =>
      changesShares(input, init)
        ? turns.shared("/", () => send(input, init))
        : send(input, init)) as typeof fetch,
    hold: <T>(work: () => Promise<T>): Promise<T> => turns.exclusive("/", work),
  };
}
