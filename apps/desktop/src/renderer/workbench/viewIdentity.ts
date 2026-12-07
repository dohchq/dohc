import { Files, Search, type LucideIcon } from "lucide-react";
import type { ViewId } from "./workbenchState";

// What the rail, Settings and the palette call each of the sidebar's views.
export interface ViewIdentity {
  label: string;
  Icon: LucideIcon;
}

export const VIEW_IDENTITY: Readonly<Record<ViewId, ViewIdentity>> = {
  explorer: { label: "Files", Icon: Files },
  search: { label: "Search", Icon: Search },
};
