import { shareCoversLinkPath } from "@dohc/security-contract/share-selector";
import { extractChatFileReferences } from "@dohc/workspace-contracts/chat-mentions";
import type { ListedGrant, RosterListing } from "./rosterListing";

/** Which files a message in one place may link: any, none (a DM), or those inside every share's folders. */
export type ChatFileLinkScope =
  | { kind: "any" }
  | { kind: "none" }
  | { kind: "shared"; shares: string[][] };

const ANY: ChatFileLinkScope = { kind: "any" };
const NONE: ChatFileLinkScope = { kind: "none" };

export function chatFileLinkCovers(scope: ChatFileLinkScope, path: string): boolean {
  if (scope.kind !== "shared") return scope.kind === "any";
  return scope.shares.every((paths) => shareCoversLinkPath({ paths, versionId: null }, path));
}

function grantFolders(grant: ListedGrant): string[] {
  return "fileScope" in grant && grant.fileScope === "served" ? grant.selector.paths : [];
}

/**
 * The scope of an owned chat, from the workspace's share roster: an agent's chat or a Group no one shares links any
 * file, a DM none, and a shared Group only what every active share and link of it covers. An unknown roster links any,
 * since readers' own projections still withhold what their share doesn't cover.
 */
export function ownedChatFileLinkScope(
  roster: RosterListing | null | undefined,
  channel: { kind: string } | null,
  channelWireId: string | null,
): ChatFileLinkScope {
  if (!channel || channel.kind === "agent") return ANY;
  if (channel.kind === "dm") return NONE;
  if (!roster || roster.grants === null || channelWireId === null) return ANY;
  const onChannel = (grant: ListedGrant) =>
    (grant.selector.kind === "group" || grant.selector.kind === "chat") &&
    grant.selector.channelWireId === channelWireId;
  const shares = [
    ...roster.grants.filter((grant) => grant.status === "active" && onChannel(grant)),
    ...roster.links
      .filter((link) => !link.ended && onChannel(link.grant))
      .map((link) => link.grant),
  ];
  if (shares.length === 0) return ANY;
  const folders = new Map(
    shares.map((grant) => [JSON.stringify(grantFolders(grant)), grantFolders(grant)]),
  );
  return { kind: "shared", shares: [...folders.values()] };
}

/** The folder an owned chat saves the files added to a message in, or null when it takes none. */
export function chatFileFolder(scope: ChatFileLinkScope, folderPath: string | null): string | null {
  if (scope.kind === "none") return null;
  const folder = folderPath ?? "";
  if (!chatFileLinkCovers(scope, folder === "" ? "file" : `${folder}/file`)) return null;
  return folder;
}

/** Throws on the first file link the scope does not take, across a message's texts. */
export function refuseChatFileLinks(scope: ChatFileLinkScope, texts: readonly string[]): void {
  if (scope.kind === "any") return;
  for (const text of texts) {
    for (const { path } of extractChatFileReferences(text)) {
      if (scope.kind === "none") throw new Error("Files can't be linked in a direct message.");
      if (!chatFileLinkCovers(scope, path)) {
        throw new Error(
          `This Group's share doesn't include ${path}. Remove the link or share the file first.`,
        );
      }
    }
  }
}

export function hasChatFileLink(texts: readonly string[]): boolean {
  return texts.some((text) => extractChatFileReferences(text).length > 0);
}
