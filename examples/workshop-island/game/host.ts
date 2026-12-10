import type { AppClient } from "dohc/app";

// The Things table's ID, which dohc derives from dataset.json. dohc opens a table only by its ID.
const THINGS = "6f11c623-23f3-56f0-a2fa-9ec7f9c83a1c";

// What the island asks dohc's window to show: the Things table beside it, its History, or one record.
export function openThings(
  client: AppClient,
  input: { readonly history?: boolean; readonly record?: number },
): Promise<boolean> {
  return client.openCollection({ table: THINGS, ...input }).catch(() => false);
}
