import { vi } from "vitest";
import type { ChatWakeSession } from "../chatWakes/chatWakeLifetime";

export function chatWakeSession(scope: string, userId: string) {
  let current = true;
  const value = {
    account: { scope, userId, installId: "mac" },
    relay: { baseUrl: "https://relay.test", token: `token-${scope}` },
    isCurrent: () => current,
    unauthorized: vi.fn(() => {
      current = false;
    }),
    end: () => {
      current = false;
    },
  } satisfies ChatWakeSession & { end(): void };
  return value;
}
