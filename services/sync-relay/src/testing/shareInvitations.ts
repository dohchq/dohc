import type { EmailMessage } from "@dohc/workspace-auth/smtp";
import type { SyncRelayStorage } from "../storage";
import type { StorageContext } from "../storage/context";
import { SHARE_INVITATION_EMAILS } from "../storage/shareInvitationEmails";
import {
  claimWorkspace,
  json,
  jsonBody,
  request,
  testHandler,
  testStorage,
  RELAY_EXCHANGE_KEY,
  type HandlerOverrides,
} from "./index";

export const RELAY_ORIGIN = "https://relay.example.test";
const browserSessions = {
  maxSessions: 8,
  retentionMs: 30000,
  maxPendingRequests: 4,
  maxRequestBytes: 16384,
  maxResponseBytes: 16384,
  timeoutMs: 1000,
};

export function ownerAttempts(storage: SyncRelayStorage): number {
  return Number(
    (storage as StorageContext).db
      .prepare(`SELECT count(*) AS n FROM ${SHARE_INVITATION_EMAILS} WHERE inviter_user_id = ?`)
      .get("owner")!.n,
  );
}

export async function invitationFixture(overrides: HandlerOverrides = {}) {
  const storage = await testStorage();
  const sent: EmailMessage[] = [];
  const clock = { nowMs: 1_000_000 };
  const handler = testHandler(storage, {
    nowMs: () => clock.nowMs,
    sendShareInvitationEmail: async (message) => {
      sent.push(message);
    },
    relayPublicOrigin: RELAY_ORIGIN,
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    namedBrowserSessionLimits: browserSessions,
    ...overrides,
  });
  await claimWorkspace(handler, "owner", "workspace");
  const invite = async (
    body: Record<string, unknown>,
    inviter = "owner",
    workspace = "workspace",
  ) =>
    json(
      await handler(
        request(
          inviter,
          `/sync/${workspace}/shares`,
          jsonBody({ paths: ["docs"], access: "edit", subjectName: "Trip plan", ...body }),
        ),
      ),
    );
  return { storage, handler, sent, clock, invite };
}
