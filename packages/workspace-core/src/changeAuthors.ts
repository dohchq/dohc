import type { ChangeAuthor, NonEmptyLocalAuthorLabel } from "@dohc/workspace-contracts/engine";

export function createLocalChangeAuthor(label: string): Extract<ChangeAuthor, { kind: "local" }> {
  const normalized = label.trim();
  if (!normalized) throw new Error("Local change author label must be non-empty.");
  return { kind: "local", label: normalized as NonEmptyLocalAuthorLabel };
}
