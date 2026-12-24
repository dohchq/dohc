/** A page on a screen, which may be under another or opened again since a change to it began. */
export interface OpenPage {
  readonly workspaceId: string;
  readonly path: string;
  /** Says so, and returns true, when it holds edits the server hasn't confirmed. */
  guardUnsent(): boolean;
  /** Ends its live session until `reopen`: the server changes no page someone has open. */
  close(): Promise<void>;
  reopen(): void;
}

const pages = new Set<OpenPage>();

export function addOpenPage(page: OpenPage): () => void {
  pages.add(page);
  return () => void pages.delete(page);
}

/** Runs `change` with every screen on this page closed for editing, or returns "unsent" and changes nothing. */
export async function withPageClosed<T>(
  page: Pick<OpenPage, "workspaceId" | "path">,
  change: () => Promise<T>,
): Promise<T | "unsent"> {
  const open = [...pages].filter(
    (one) => one.workspaceId === page.workspaceId && one.path === page.path,
  );
  if (open.some((one) => one.guardUnsent())) return "unsent";
  try {
    await Promise.all(open.map((one) => one.close()));
    return await change();
  } finally {
    for (const one of open) one.reopen();
  }
}
