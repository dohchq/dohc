import type { ReactNode } from "react";
import { VIEW_IDENTITY } from "../../desktop/src/renderer/workbench/viewIdentity";
import type { DemoPanelId } from "./demoPanels";

// The Graph comes first: on a phone it is what most visitors came to see.
const PHONE_VIEWS = ["graph", "explorer", "chats", "search", "history"] as const;

// On a phone the demo trades the left rail for a bar along the bottom, with
// the same views and the Notices button.
export function DemoPhoneBar(props: {
  active: DemoPanelId | null;
  onSelect: (view: DemoPanelId) => void;
  notices: ReactNode;
}) {
  return (
    <nav
      aria-label="Views"
      className="demo-phone-bar flex h-12 shrink-0 items-stretch border-t border-line bg-panel"
    >
      {PHONE_VIEWS.map((view) => {
        const { label, Icon } = VIEW_IDENTITY[view];
        const active = props.active === view;
        return (
          <button
            key={view}
            type="button"
            aria-current={active ? "page" : undefined}
            onClick={() => props.onSelect(view)}
            className={`flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] ${
              active ? "text-ink font-medium" : "text-subtle"
            }`}
          >
            <Icon size={18} strokeWidth={1.9} aria-hidden />
            <span className="max-w-full truncate">{label}</span>
          </button>
        );
      })}
      <div className="grid flex-1 place-items-center">{props.notices}</div>
    </nav>
  );
}
