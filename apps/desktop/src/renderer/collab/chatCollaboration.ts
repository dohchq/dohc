import type { PresenceScopeInput } from "../../ipc/bridgeContract";
import { createIpcPresenceTransport } from "./ipcPresenceTransport";
import type { PresenceTransport } from "./presenceChannel";

// Multi-user chat presence is opt-in: only under collaboration
// (signedIn && relayConnected) is a transport supplied, so a solo/offline user
// constructs no presence at all. Absent => today's exact single-user Chats.
//
// The collaboration hands back a transport PER SCOPE rather than a single baked
// one: a participant viewing a channel shared TO them must publish into a SHARE
// scope (which the relay maps to the granter's workspace) so they land in the
// same relay presence scope as the owner (who publishes into their WORKSPACE
// scope). See the scope/topic derivation in the site demo's ChatsView
// (apps/site/src/renderer/workbench/ChatsView.tsx). Still null when
// solo/offline — the transport factory is simply never called.
export interface ChatPresenceCollaboration {
  transportForScope: (scope: PresenceScopeInput) => PresenceTransport;
  clientId: string;
  displayName: string;
}

interface ChatCollaborationInput {
  // From cloudStatus: a signed-in relay session is required for any presence.
  connected: boolean;
  relayUrl?: string;
  email?: string;
  // The active workspace — the caller's per-workspace rebuild key. The scope a
  // conversation actually publishes into is resolved later, per conversation,
  // through transportForScope (workspace for owner/plain, share for a joined
  // channel), so this no longer bakes the transport's scope.
  workspaceId: string;
  // Stable per-device/session id so this client's own entry is identifiable and
  // filtered out of the "others" set. Must be stable across renders (the caller
  // owns its lifetime) or usePresence would churn its channel.
  clientId: string;
}

export function buildChatCollaboration(
  input: ChatCollaborationInput,
): ChatPresenceCollaboration | null {
  if (!input.connected || !input.relayUrl) return null;
  const displayName = input.email && input.email.trim() ? input.email.trim() : "You";
  return {
    transportForScope: (scope: PresenceScopeInput) => createIpcPresenceTransport(scope),
    clientId: input.clientId,
    displayName,
  };
}
