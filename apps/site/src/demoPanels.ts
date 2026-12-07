import { Files, History, MessageCircle, Network, Search } from "lucide-react";

export const DEMO_PANELS = {
  graph: { label: "Graph", Icon: Network },
  explorer: { label: "Files", Icon: Files },
  chats: { label: "Chats", Icon: MessageCircle },
  search: { label: "Search", Icon: Search },
  history: { label: "History", Icon: History },
} as const;

export type DemoPanelId = keyof typeof DEMO_PANELS;
export const DEMO_PANEL_IDS = Object.keys(DEMO_PANELS) as DemoPanelId[];
