import {
  AppWindow,
  ArrowDownUp,
  Bot,
  ClipboardPaste,
  ContactRound,
  History,
  House,
  Link,
  ListChecks,
  ListFilter,
  MessagesSquare,
  Network,
  Paperclip,
  RectangleEllipsis,
  Sailboat,
  Undo2,
  Users,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

export interface WhatsNewItem {
  icon: LucideIcon;
  title: string;
  body: string;
}

export interface WhatsNewRelease {
  // The version that first shipped these notes. Never reused: a new one
  // opens the tab once after an update.
  version: string;
  // When it shipped, as YYYY-MM-DD.
  date: string;
  items: readonly WhatsNewItem[];
  // One sentence per fix: what is true now that it shipped.
  fixes: readonly string[];
}

// Newest first. Add a release here when an update brings something people
// should know about; updates without a new entry open nothing.
export const WHATS_NEW: readonly WhatsNewRelease[] = [
  {
    version: "0.4.0",
    date: "2026-12-14",
    items: [
      {
        icon: RectangleEllipsis,
        title: "Turn a list into a form",
        body: "Choose New app, then New list and form, or choose Create form in an existing Data Collection. Use View records to see the answers.",
      },
      {
        icon: ClipboardPaste,
        title: "Paste rows from a spreadsheet",
        body: "Check the columns and mark a heading row before adding records to a Data Collection. You can also select a range and copy its values.",
      },
      {
        icon: ListFilter,
        title: "Find a record",
        body: "Search a Data Collection by name, then filter by another field to narrow the results. Drag columns to rearrange them. This device remembers the layout for each view.",
      },
      {
        icon: Link,
        title: "Share the exact record in chat",
        body: "Open a chat beside a Data Collection record and add the record to your message. A teammate or agent with access can follow the link to the same entry.",
      },
      {
        icon: MessagesSquare,
        title: "Keep Files in sight",
        body: "Switch between Posts, Groups, people, and agents in one Chats tab. Your files and pinned apps stay in the sidebar.",
      },
    ],
    fixes: [
      "You can edit a note in a Document Collection while the other notes are still importing.",
      "The “Not versioned” warning disappears once History records the file.",
    ],
  },
  {
    version: "0.3.0",
    date: "2026-12-13",
    items: [
      {
        icon: House,
        title: "Home in a new tab",
        body: "Choose New tab to open Home without closing your current page. Start a page, find a file, or return to recent work.",
      },
      {
        icon: Network,
        title: "Focus on an item in Graph",
        body: "Focus on a page, file, or Collection to see its connections. Adjust Depth in Graph settings to follow links farther.",
      },
      {
        icon: Bot,
        title: "Set up a T3 Code agent",
        body: "See the name of a new thread before you connect. If saving the agent fails, retry without creating a second thread.",
      },
      {
        icon: ArrowDownUp,
        title: "Rearrange a page",
        body: "Move a block or list item up or down with Alt+↑ or Alt+↓. On Mac, use Control+Command+↑ or Control+Command+↓.",
      },
      {
        icon: ListChecks,
        title: "Finish a to-do",
        body: "Press Ctrl+Shift+Enter to complete or reopen a to-do. On Mac, press Command+Shift+Enter.",
      },
      {
        icon: Sailboat,
        title: "Workshop Island",
        body: 'Turn on Workshop Island when you create a workspace, then choose "Create and play". Add and edit records in Things to light the lighthouse and build a crossing.',
      },
    ],
    fixes: [
      "You can edit Markdown lists with blank lines between items and keep the spacing.",
      "Undo restores Inbox attachments even when other links stay the same.",
      "If records change during a Collection CSV export, dohc stops the export so you can try again.",
    ],
  },
  {
    version: "0.2.0",
    date: "2026-12-12",
    items: [
      {
        icon: Bot,
        title: "Your coding agents in chat",
        body: "Connect a Claude Code, Codex, OpenCode, or T3 Code conversation as an agent. Claude Code, Codex, and OpenCode agents remember earlier chats in each workspace.",
      },
      {
        icon: Undo2,
        title: "Undo an agent's run",
        body: "History groups an agent's edits by run. Undo a run's file edits in one step, and see its changes marked in pages and Collection tables. Collection records keep their own History.",
      },
      {
        icon: Paperclip,
        title: "Files in chat",
        body: "Paste, drop, or attach files in a chat. Links that agents add to any chat, message, file, or Collection open it in dohc.",
      },
      {
        icon: Users,
        title: "Workspace members",
        body: "With a dohc server, invite people into a whole workspace with a role or an invite link, and choose who can see each folder.",
      },
      {
        icon: AppWindow,
        title: "Share apps",
        body: "Publish an app to workspace members or on a link, where visitors can sign in with an emailed code. Go back to an earlier approved version in one step.",
      },
    ],
    fixes: [
      "Renaming a page updates relative Markdown links to it.",
      "Closing a tab whose last save failed asks first.",
      "An edit to a large page is kept if you quit before its save finishes.",
      "A workspace whose folder disappears stops and says how to get it back.",
      "Timestamps and folder names have more contrast and are easier to read.",
      "Linux has an .rpm package for Fedora.",
    ],
  },
  {
    version: "0.1.1",
    date: "2026-11-10",
    items: [
      {
        icon: Link,
        title: "Links to messages",
        body: "Copy a link to any chat message. Opening the link in dohc goes straight to that message.",
      },
      {
        icon: History,
        title: "Agent edits in History",
        body: "History names the connected agent that made each edit and marks it with a plug.",
      },
      {
        icon: Bot,
        title: "Agents on your share links",
        body: "See which agents joined through a share link, and disconnect any of them.",
      },
      {
        icon: ContactRound,
        title: "Group members",
        body: "Add and manage a Group's members in one dialog.",
      },
    ],
    fixes: [
      "Unread chats now look the same on every row.",
      "A name inside a file link no longer counts as a mention.",
      "Go to says when no files match instead of no matching commands.",
      "An app that sets no colors now reads correctly in the dark theme.",
      "The default accent color updates when the system theme changes.",
      "Shared-file notices now say why they appeared.",
    ],
  },
];

const SEEN_KEY = "dohc.whatsNew.seen";

// True once per new release. A first launch records the newest release
// without opening it, so a new install starts on the person's work.
export function takeUnseenWhatsNew(
  storage: Pick<Storage, "getItem" | "setItem"> = localStorage,
): boolean {
  const newest = WHATS_NEW[0]?.version;
  if (newest === undefined) return false;
  try {
    const seen = storage.getItem(SEEN_KEY);
    if (seen === newest) return false;
    storage.setItem(SEEN_KEY, newest);
    return seen !== null;
  } catch {
    // Refused storage: never open on every launch.
    return false;
  }
}

// Windows open together after a restart; the lock lets only one of them
// take the new release, and it opens the tab before the lock lets go. A
// window that cannot open the tab leaves the release unseen.
export async function openUnseenWhatsNewOnce(
  canOpen: () => boolean,
  open: () => void,
): Promise<boolean> {
  try {
    return await navigator.locks.request(SEEN_KEY, () => {
      if (!canOpen() || !takeUnseenWhatsNew()) return false;
      open();
      return true;
    });
  } catch {
    return false;
  }
}
