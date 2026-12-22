import { Ellipsis, Minimize2, Plus, Undo2 } from "lucide-react";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { Menu, type MenuEntry, type MenuItem } from "../ui/Menu";

type ListControls = {
  /** The list's rows in the … menu. */
  entries: readonly MenuEntry[];
  /** Absent when this person can't add a record. */
  newRecord?: { disabled: boolean; onClick: (opener: HTMLElement) => void };
  /** Absent when there is nothing to undo. */
  undo?: { disabled: boolean; onClick: () => void };
};

const ListContext = createContext<((list: ListControls | null) => void) | null>(null);
const ExtraMenuContext = createContext<((entries: readonly MenuEntry[]) => void) | null>(null);

// Allows a mounted widget body (such as an app) to publish mode controls into its own … menu.
export function WidgetMenuItems({ entries }: { entries: readonly MenuEntry[] }) {
  const publish = useContext(ExtraMenuContext);
  useLayoutEffect(() => {
    publish?.(entries);
  }, [publish, entries]);
  useLayoutEffect(() => () => publish?.([]), [publish]);
  return null;
}

/** Whether a widget's head and … menu hold this list's controls. */
export const useInWidget = () => useContext(ListContext) !== null;

const isItem = (entry: MenuEntry): entry is MenuItem => typeof entry !== "string" && "id" in entry;
const rowsOf = (entries: readonly MenuEntry[]): MenuItem[] =>
  entries.filter(isItem).flatMap((entry) => [entry, ...rowsOf(entry.items ?? [])]);
// Rows that find their action by id when picked, so a menu holds no stale props.
const relay = (entries: readonly MenuEntry[], latest: () => readonly MenuEntry[]): MenuEntry[] =>
  entries.map((entry) =>
    isItem(entry)
      ? {
          ...entry,
          ...(entry.items ? { items: relay(entry.items, latest) } : {}),
          onSelect: () =>
            rowsOf(latest())
              .find((next) => next.id === entry.id)
              ?.onSelect(),
        }
      : entry,
  );

// A mounted list owns its controls and knows when an edit holds them. Its labels are plain text.
export function WidgetList(props: ListControls) {
  const publish = useContext(ListContext);
  const latest = useRef(props);
  latest.current = props;
  // Publish only when what the frame shows changes; actions always reach the latest props.
  const shown = JSON.stringify(props, (key, value: unknown) =>
    key === "icon" ? undefined : value,
  );
  useLayoutEffect(() => {
    const { entries, newRecord, undo } = latest.current;
    publish?.({
      entries: relay(entries, () => latest.current.entries),
      newRecord: newRecord && {
        ...newRecord,
        onClick: (opener) => latest.current.newRecord?.onClick(opener),
      },
      undo: undo && { ...undo, onClick: () => latest.current.undo?.onClick() },
    });
  }, [publish, shown]);
  useLayoutEffect(() => () => publish?.(null), [publish]);
  return null;
}

const ActionContext = createContext<((items: MenuItem[]) => void) | null>(null);

// A widget's own actions in its frame's one … menu. Ids name actions, so a row always runs the latest props.
export function WidgetActions({ items }: { items: MenuItem[] }) {
  const publish = useContext(ActionContext);
  const latest = useRef(items);
  latest.current = items;
  const shown = items.map((item) => item.id + (item.disabled ? "!" : "")).join(",");
  useLayoutEffect(() => {
    publish?.(
      latest.current.map((item) => ({
        ...item,
        onSelect: () => latest.current.find((next) => next.id === item.id)?.onSelect(),
      })),
    );
  }, [publish, shown]);
  useLayoutEffect(() => () => publish?.([]), [publish]);
  return null;
}

// aria-disabled keeps focus on a button that waits for a read, and lets a closing panel return it here.
function HeadButton({
  label,
  disabled,
  onClick,
  ...rest
}: {
  label: string;
  disabled: boolean;
  onClick: (opener: HTMLElement) => void;
} & Omit<ComponentPropsWithoutRef<"button">, "disabled" | "onClick">) {
  return (
    <button
      {...rest}
      type="button"
      title={label}
      aria-label={label}
      aria-disabled={disabled || undefined}
      className="aria-disabled:opacity-50"
      onClick={(event) => {
        if (!disabled) onClick(event.currentTarget);
      }}
    />
  );
}

export function WidgetFrame({
  title,
  onRestore,
  actions,
  children,
}: {
  title: ReactNode;
  onRestore?: () => void;
  actions: MenuEntry[];
  children: ReactNode;
}) {
  const [list, setList] = useState<ListControls | null>(null);
  const [extraMenu, setExtraMenu] = useState<readonly MenuEntry[]>([]);
  const [own, setOwn] = useState<MenuItem[]>([]);
  const [open, setOpen] = useState(false);
  const items: MenuEntry[] = own.length ? [...own, "separator"] : [];
  if (list) items.push(...list.entries, "separator");
  if (extraMenu.length > 0) items.push(...extraMenu, "separator");
  // A widget with nothing to change, like one in a received canvas, shows no menu.
  const entries = actions.length ? [...items, ...actions] : items.slice(0, -1);
  // Otherwise a menu that lost its last row while open would open itself when a row came back.
  if (open && entries.length === 0) setOpen(false);
  return (
    <>
      <div className="cv-head">
        {title}
        {list?.undo && (
          <HeadButton label="Undo last edit" data-cv-undo="" {...list.undo}>
            <Undo2 size={16} aria-hidden />
          </HeadButton>
        )}
        {list?.newRecord && (
          <HeadButton
            label="New record"
            data-testid="collection-new-record"
            // A table with a new row open keeps the row through this press, and moves the cursor to it.
            data-starts-new-record=""
            {...list.newRecord}
          >
            <Plus size={17} aria-hidden />
          </HeadButton>
        )}
        {onRestore && (
          <button type="button" title="Restore" aria-label="Restore" onClick={onRestore}>
            <Minimize2 size={16} />
          </button>
        )}
        {entries.length > 0 && (
          <Menu
            label="Widget settings"
            topLayer
            width={220}
            open={open}
            onOpenChange={setOpen}
            items={entries}
            trigger={(trigger) => (
              <button
                {...trigger}
                type="button"
                className="cv-settings"
                aria-label="Widget settings"
                title="Widget settings"
              >
                <Ellipsis size={17} />
              </button>
            )}
          />
        )}
      </div>
      <div className="cv-body">
        <ActionContext.Provider value={setOwn}>
          <ListContext.Provider value={setList}>
            <ExtraMenuContext.Provider value={setExtraMenu}>{children}</ExtraMenuContext.Provider>
          </ListContext.Provider>
        </ActionContext.Provider>
      </div>
    </>
  );
}
