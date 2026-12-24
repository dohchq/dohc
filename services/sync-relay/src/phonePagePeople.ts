import { isFolderMarkerPath } from "@dohc/security-contract/access-rules";
import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract/live-update-admission";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import { PHONE_PAGE_PEOPLE_MAX, phoneWire } from "@dohc/workspace-contracts/phone-reads";
import type { LookupUserDisplayName } from "./accountDisplayName";
import { pathShown } from "./accountFeed";
import { badRequest, notFound } from "./errors";
import { presenceName } from "./presenceDisclosure";
import type { SyncRelayStorage } from "./storage";

export const PHONE_PAGE_PEOPLE = "pagePeople";

/** The accounts with a page open to edit now, each once, from the relay's own live connections. */
export type PeopleOnPage = (page: {
  readonly workspaceId: string;
  readonly objectId: string;
}) => readonly string[];

function parsePage(args: unknown): string {
  try {
    if (args === null || typeof args !== "object" || Object.keys(args).join() !== "objectId")
      throw new TypeError();
    return parseLiveUpdateIdentifier((args as { objectId: unknown }).objectId);
  } catch {
    throw badRequest("A page people read takes only the page's `objectId`.");
  }
}

/**
 * The phone's `pagePeople` read: who else has a page open to edit, for the workspace's owner. It names each person as
 * presence does, and counts the owner on none of their devices. A page the phone doesn't show answers as a missing one.
 */
export async function runPhonePagePeople(input: {
  storage: Pick<SyncRelayStorage, "currentObjectPath">;
  workspaceId: string;
  ownerId: string;
  args: unknown;
  peopleOnPage: PeopleOnPage;
  /** Looks a name up without recording it. */
  lookupName?: LookupUserDisplayName;
  authorize(): Promise<void>;
}) {
  const page = { workspaceId: input.workspaceId, objectId: parsePage(input.args) };
  const others = () => {
    const path = input.storage.currentObjectPath({ ...page, versionId: "main" });
    if (
      path === null ||
      !pathShown(path) ||
      isFolderMarkerPath(path) ||
      liveDocumentKindForPath(path) !== "richdoc"
    )
      throw notFound();
    return input.peopleOnPage(page).filter((userId) => userId !== input.ownerId);
  };
  const named = new Map<string, string | null>(
    await Promise.all(
      others()
        .slice(0, PHONE_PAGE_PEOPLE_MAX)
        .map(async (userId) => [userId, await presenceName(input.lookupName, userId)] as const),
    ),
  );
  await input.authorize();
  // Read again, since someone may have left, or the page been hidden, while the names were looked up.
  const now = others();
  const people = now.flatMap((userId) => {
    const name = named.get(userId);
    return name === undefined ? [] : [{ name }];
  });
  return phoneWire("pagePeople", { ok: true, people, more: now.length - people.length });
}
