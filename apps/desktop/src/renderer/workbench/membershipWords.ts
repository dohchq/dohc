import type { ShareAccess } from "../../ipc/bridgeContract";

// A level change, in the Sharing row's form. View reads "view only", since
// "lets members view" alone could mean more.
export function levelChangedWords(access: ShareAccess, by: string | null | undefined): string {
  const what = access === "view" ? "view only" : access;
  return by ? `${by} now lets members ${what}.` : `Members can now ${what}.`;
}

// What a page says where its Edit toggle would be, when a copy only reads. An
// ended membership leaves one.
export type LevelMark = { label: string; title: string };
export const ENDED_MEMBERSHIP_MARK: LevelMark = {
  label: "Read-only",
  title: "Your membership ended. This copy stays on this computer.",
};

// The level inside a joined workspace, said once, in the workspace menu.
export function youCan(access: ShareAccess): string {
  return `You can ${access}`;
}
