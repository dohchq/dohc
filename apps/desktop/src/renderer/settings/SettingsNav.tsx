import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { Search, X } from "lucide-react";
import { desktopPins, settingsNavPin } from "../../testPins";
import { workspaceName } from "../Titlebar";
import { SectionLabel } from "../ui/controls";
import { isSettingsSectionId, SETTINGS_SECTIONS, type SettingsSectionId } from "./settingsRegistry";

type Section = (typeof SETTINGS_SECTIONS)[number];

/**
 * Settings' aside: the title, search, and the sections grouped by where they
 * apply. Yours first, then this workspace's under its folder, then Advanced.
 * Below 720px the nav gives way to a section picker under search.
 */
export function SettingsNav(props: {
  workspacePath: string;
  workspaceName?: string;
  // The sections search left, in registry order.
  sections: readonly Section[];
  activeSection: SettingsSectionId;
  onSelect: (section: SettingsSectionId) => void;
  query: string;
  onQuery: (query: string) => void;
  // Beside the title, such as whether the last change saved.
  status?: ReactNode;
}) {
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const group = (name: Section["group"]) =>
    props.sections.filter((section) => section.group === name);
  const yours = group("you");
  const workspace = group("workspace");
  const advanced = group("advanced");

  const onNavKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    )
      return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
    if (buttons.length === 0) return;
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    event.preventDefault();
    const nextIndex =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : event.key === "ArrowDown"
            ? (current + 1) % buttons.length
            : (current <= 0 ? buttons.length : current) - 1;
    buttons[nextIndex]?.focus();
  };

  const item = (section: Section) => (
    <button
      key={section.id}
      type="button"
      data-testid={settingsNavPin(section.id)}
      aria-current={props.activeSection === section.id ? "page" : undefined}
      onClick={() => props.onSelect(section.id)}
      className={`flex h-9 w-full shrink-0 items-center gap-3 rounded-lg px-3 text-left text-[13px] transition-colors dohc-focus-row ${
        props.activeSection === section.id
          ? "bg-bg text-ink font-medium shadow-sm ring-1 ring-inset ring-line dark:bg-panel-2"
          : "text-muted hover:bg-hover hover:text-ink"
      }`}
    >
      <section.Icon size={16} strokeWidth={1.8} aria-hidden />
      <span className="min-w-0 flex-1 truncate">{section.label}</span>
    </button>
  );

  return (
    <aside
      data-testid="settings-sidebar"
      className="flex w-56 shrink-0 flex-col border-r border-line bg-panel px-3 py-5 max-[720px]:py-3 max-[720px]:w-full max-[720px]:border-b max-[720px]:border-r-0"
    >
      <div className="flex h-6 items-center gap-2 px-2 max-[720px]:pr-10">
        <h2 id="settings-title" className="m-0 text-base font-semibold tracking-tight text-ink">
          Settings
        </h2>
        {props.status}
      </div>
      <div className="relative my-4 max-[720px]:my-2">
        <Search
          size={14}
          aria-hidden
          className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-subtle"
        />
        <input
          ref={searchInputRef}
          spellCheck={false}
          data-testid={desktopPins.settingsSearch}
          aria-label="Search settings"
          value={props.query}
          onChange={(event) => props.onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && props.query.length > 0) {
              event.preventDefault();
              event.stopPropagation();
              props.onQuery("");
            }
          }}
          placeholder="Search settings"
          className="h-9 w-full rounded-lg border border-line bg-bg pl-8 pr-7 text-[13px] text-ink placeholder:text-subtle focus:border-ink"
        />
        {props.query.length > 0 ? (
          <button
            type="button"
            aria-label="Clear search"
            title="Clear search"
            onClick={() => {
              props.onQuery("");
              searchInputRef.current?.focus();
            }}
            className="absolute right-1.5 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded text-subtle transition-colors hover:bg-hover hover:text-ink"
          >
            <X size={12} aria-hidden />
          </button>
        ) : null}
      </div>
      <select
        aria-label="Settings section"
        value={props.activeSection}
        onChange={(event) => {
          if (isSettingsSectionId(event.target.value)) props.onSelect(event.target.value);
        }}
        className="h-8 w-full rounded-md border border-line bg-bg px-2 text-[13px] text-ink min-[721px]:hidden"
      >
        {props.sections.map((section) => (
          <option key={section.id} value={section.id}>
            {section.label}
          </option>
        ))}
      </select>
      <nav
        onKeyDown={onNavKeyDown}
        className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto max-[720px]:hidden"
      >
        {yours.map(item)}
        {workspace.length > 0 ? (
          <SectionLabel
            as="div"
            data-testid="settings-row-current-workspace"
            title={props.workspacePath}
            className="mt-5 mb-1 shrink-0 truncate px-3 first:mt-0"
          >
            {props.workspaceName ?? workspaceName({ rootPath: props.workspacePath })}
          </SectionLabel>
        ) : null}
        {workspace.map(item)}
        {advanced.length > 0 && advanced.length < props.sections.length ? (
          <div aria-hidden className="mx-3 my-3 h-px shrink-0 bg-line" />
        ) : null}
        {advanced.map(item)}
      </nav>
    </aside>
  );
}
