import { validateInboxUrl } from "@dohc/workspace-contracts/inbox";
import type { CaptureDraft } from "../server/captureQueue";

const isLink = (text: string) => {
  if (!/^https?:\/\/\S+$/i.test(text)) return false;
  try {
    validateInboxUrl(text);
    return true;
  } catch {
    return false;
  }
};

/** What was typed, as a capture. A note that is only a link is saved as the link. Null when nothing was typed. */
export function captureFields(typed: {
  readonly note: string;
  readonly title: string;
  readonly link: string;
}): Pick<CaptureDraft, "title" | "body" | "url" | "kind"> | null {
  const title = typed.title.trim();
  const note = typed.note.trim();
  const link = typed.link.trim();
  const only = !link && isLink(note);
  const url = only ? note : link;
  if (!title && !note && !url) return null;
  return {
    ...(title ? { title } : {}),
    ...(note && !only ? { body: typed.note } : {}),
    ...(url ? { url } : {}),
    kind: url ? "link" : "note",
  };
}
