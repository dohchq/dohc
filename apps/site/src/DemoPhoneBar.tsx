import type { ReactNode } from "react";
import { DEMO_PANEL_IDS, DEMO_PANELS, type DemoPanelId } from "./demoPanels";
export function DemoPhoneBar(props: {
  active: DemoPanelId | null;
  onSelect: (view: DemoPanelId) => void;
  notices: ReactNode;
}) {
  return (
    <nav
      aria-label="Views"
      data-demo-phone-bar=""
      className="flex h-12 shrink-0 items-stretch border-t border-line bg-panel"
    >
      {DEMO_PANEL_IDS.map((view) => {
        const { label, Icon } = DEMO_PANELS[view];
        const active = props.active === view;
        return (
          <button
            key={view}
            type="button"
            data-demo-phone-view={view}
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
