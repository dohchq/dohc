import { Files, History, MessageCircle, Search, Users, type LucideIcon } from "lucide-react";
import type { ViewId } from "../../../../desktop/src/renderer/workbench/workbenchState";

// What the rail, panel header and palette call each sidebar panel.
export interface ViewIdentity {
  label: string;
  Icon: LucideIcon;
}

export const VIEW_IDENTITY: Readonly<Record<ViewId, ViewIdentity>> = {
  explorer: { label: "Files", Icon: Files },
  search: { label: "Search", Icon: Search },
  chats: { label: "Chats", Icon: MessageCircle },
  history: { label: "History", Icon: History },
  sharing: { label: "Sharing", Icon: Users },
};
