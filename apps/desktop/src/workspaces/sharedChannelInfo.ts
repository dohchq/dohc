import { isChatShareAccessValue, type ChatShareAccess } from "@dohc/security-contract/share-grant";
import { ShareUnavailableError, type SyncRelayConnection } from "@dohc/workspace-contracts/relay";
import { relayRequest } from "./relayRequest";

export interface SharedChannelInfo {
  shareId: string;
  granterUserId: string;
  granterEmail: string | null;
  channelWireId: string;
  access: ChatShareAccess;
  // A group grant carries the channel's folder too; joining one mounts it.
  kind: "chat" | "group";
  createdAtMs: number;
}

export async function fetchSharedChannelInfo(input: {
  relay: SyncRelayConnection;
  shareId: string;
}): Promise<SharedChannelInfo> {
  const response = await relayRequest({
    relay: input.relay,
    path: `/sync/shares/${encodeURIComponent(input.shareId)}`,
    errors: { 404: () => new ShareUnavailableError() },
    label: "Share request",
  });
  const body = (await response.json()) as Record<string, unknown>;
  const selector =
    body.selector && typeof body.selector === "object" && !Array.isArray(body.selector)
      ? (body.selector as Record<string, unknown>)
      : {};
  if (
    (selector.kind !== "chat" && selector.kind !== "group") ||
    typeof selector.channelWireId !== "string" ||
    selector.channelWireId.length === 0 ||
    !isChatShareAccessValue(body.access)
  ) {
    throw new ShareUnavailableError();
  }
  return {
    shareId: String(body.shareId ?? input.shareId),
    granterUserId: String(body.granterUserId ?? ""),
    granterEmail: typeof body.granterEmail === "string" ? body.granterEmail : null,
    channelWireId: selector.channelWireId,
    access: body.access,
    kind: selector.kind,
    createdAtMs: Number(body.createdAtMs ?? 0),
  };
}
