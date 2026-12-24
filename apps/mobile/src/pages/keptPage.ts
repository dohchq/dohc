import type { SignIn } from "../server/account";
import { readKeep, type OfferedEdits } from "./liveBridge";
import type { KeptPage, PageDrafts } from "./pageDrafts";

/**
 * One web view's side of its page's kept edits: it saves what the page says is unconfirmed, and gives the page what an
 * earlier web view left. `ask` shows the person edits that can't go back by themselves, and answers whether to discard
 * them.
 */
export function createKeptPage(options: {
  readonly drafts: PageDrafts;
  readonly signIn: SignIn;
  readonly workspaceId: string;
  readonly objectId: string;
  readonly path: string;
  readonly offer: (edits: readonly OfferedEdits[]) => void;
  readonly ask: (page: KeptPage) => Promise<boolean>;
}) {
  const { drafts, signIn, workspaceId, objectId, path, offer, ask } = options;
  const session = drafts.open(signIn, workspaceId, objectId);
  const taken = new Map<string, KeptPage>();
  let last = 0;
  let open = true;
  const show = async (page: KeptPage) => {
    if (await ask(page)) session.drop(page.id);
  };
  // Ones that can't be read stay kept for the next opening.
  void session.take().then(
    (pages) => {
      if (!open) return;
      const good = pages.filter((page) => !page.draft.refused);
      for (const page of good) taken.set(page.id, page);
      if (good.length > 0)
        offer(
          good.map(({ id, draft: { lineage, updates, seen } }) => ({ id, lineage, updates, seen })),
        );
      for (const page of pages) if (page.draft.refused) void show(page);
    },
    () => undefined,
  );
  return {
    /** A message the web view posted. */
    receive(raw: unknown) {
      const message = readKeep(raw);
      if (!message || !open || message.n <= last) return;
      last = message.n;
      session.keep(message.draft && { ...message.draft, path }, message.restored);
      for (const id of message.setAside) {
        const page = taken.get(id);
        if (!page) continue;
        session.setAside(page);
        void show(page);
      }
    },
    /** The person discarded the page's unconfirmed edits. */
    discard: () => session.discard(),
    end() {
      open = false;
      session.end();
    },
  };
}
export type KeptPageEdits = ReturnType<typeof createKeptPage>;
