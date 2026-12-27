/** A page on a screen, which may be under another or opened again since a change to it began. */
export interface OpenPage {
  readonly workspaceId: string;
  readonly path: string;
  /** Says so, and returns true, when it holds edits the server hasn't confirmed. */
  guardUnsent(): boolean;
  /** Ends its live session until `reopen`: the server changes no page someone has open. */
  close(): Promise<boolean>;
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
  change: (hasOpenPage: boolean) => Promise<T>,
): Promise<T | "unsent"> {
  const matches = (one: OpenPage) => one.workspaceId === page.workspaceId && one.path === page.path;
  const open = [...pages].filter(matches);
  if (open.some((one) => one.guardUnsent())) return "unsent";
  try {
    const closed = await Promise.allSettled(open.map((one) => one.close()));
    if (closed.some((one) => one.status === "rejected" || !one.value)) return "unsent";
    if (
      open.some((one) => !pages.has(one)) ||
      [...pages].some((one) => matches(one) && !open.includes(one))
    )
      return "unsent";
    return await change(open.length > 0);
  } finally {
    for (const one of open) one.reopen();
  }
}
