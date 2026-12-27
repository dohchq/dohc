import { appWords } from "@dohc/interface-words/apps";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { sharingWords } from "@dohc/interface-words/sharing";
import { Platform, Share } from "react-native";
import { choose, type Choice } from "../confirm";
import { writeCachedBinary } from "../server/binaryFiles";

export interface DocumentActionsInput {
  readonly shareLink?: () => void;
  readonly copyMarkdown: () => void;
  readonly exportMarkdown: () => void;
  readonly versions?: () => void;
  readonly rename?: () => void;
  readonly remove?: () => void;
}

/** Android's document menu, in the platform's sheet. iOS shows the same actions in the bar's menu. */
export async function documentActions(actions: DocumentActionsInput): Promise<void> {
  const items: Array<{ choice: Choice; run: () => void }> = [
    ...(actions.shareLink
      ? [{ choice: { label: sharingWords.shareLink }, run: actions.shareLink }]
      : []),
    { choice: { label: documentWords.copyAsMarkdown }, run: actions.copyMarkdown },
    { choice: { label: documentWords.exportMarkdown }, run: actions.exportMarkdown },
    ...(actions.versions
      ? [{ choice: { label: appWords.earlierVersions }, run: actions.versions }]
      : []),
    ...(actions.rename ? [{ choice: { label: documentWords.rename }, run: actions.rename }] : []),
    ...(actions.remove
      ? [{ choice: { label: confirmWords.delete, destructive: true }, run: actions.remove }]
      : []),
  ];
  const chosen = await choose({
    title: documentWords.documentActions,
    options: items.map((i) => i.choice),
  });
  if (chosen !== null) items[chosen]?.run();
}

/**
 * Writes `markdown` to a named `.md` cache file and hands it to the platform's share sheet or external viewer.
 * Returns a cleanup callback so the caller can remove the file on the next export or unmount.
 */
export async function exportMarkdownFile(
  name: string,
  markdown: string,
): Promise<{ readonly ok: boolean; readonly remove: () => void }> {
  const fileName = /\.(md|markdown)$/i.test(name) ? name : `${name}.md`;
  let cached: Awaited<ReturnType<typeof writeCachedBinary>> = null;
  try {
    cached = await writeCachedBinary(fileName, new TextEncoder().encode(markdown));
    if (!cached) return { ok: false, remove: () => {} };
    if (Platform.OS === "ios") {
      await Share.share({ url: cached.uri, title: fileName });
    } else {
      try {
        await cached.file.preview({ title: fileName, mimeType: "text/markdown" });
      } catch {
        await cached.file.preview({ title: fileName, mimeType: "text/plain" });
      }
    }
    return { ok: true, remove: cached.remove };
  } catch {
    cached?.remove();
    return { ok: false, remove: () => {} };
  }
}
