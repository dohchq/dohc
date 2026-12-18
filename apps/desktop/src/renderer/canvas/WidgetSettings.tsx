import { Ellipsis, Minimize2 } from "lucide-react";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Menu, type MenuEntry, type MenuItem } from "../ui/Menu";
import type { CollectionTableView } from "../collectionTableViews";

type ViewKind = CollectionTableView["kind"];
type Views = {
  kinds: readonly ViewKind[];
  current: ViewKind;
  disabled: boolean;
  fields?: MenuItem;
  select: (kind: ViewKind) => void;
};

const layouts = { table: "Table", board: "Board", calendar: "Calendar" };
const ViewContext = createContext<((views: Views | null) => void) | null>(null);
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

// The mounted table owns the eligible layouts and knows when an edit blocks switching.
export function WidgetViews(props: Views) {
  const publish = useContext(ViewContext);
  const latest = useRef(props);
  latest.current = props;
  const { kinds, current, disabled, fields } = props;
  const kindsKey = kinds.join(",");
  // Publish only when what the menu shows changes; actions always reach the latest props.
  useLayoutEffect(() => {
    if (!publish) return;
    const { fields } = latest.current;
    publish({
      ...latest.current,
      select: (kind) => latest.current.select(kind),
      ...(fields && { fields: { ...fields, onSelect: () => latest.current.fields?.onSelect() } }),
    });
  }, [
    publish,
    kindsKey,
    current,
    disabled,
    fields?.id,
    fields?.label,
    fields?.disabled,
    fields?.description,
    fields?.title,
  ]);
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
  const [views, setViews] = useState<Views | null>(null);
  const [extraMenu, setExtraMenu] = useState<readonly MenuEntry[]>([]);
  const [own, setOwn] = useState<MenuItem[]>([]);
  const [open, setOpen] = useState(false);
  const items: MenuEntry[] = own.length ? [...own, "separator"] : [];
  if (views && (views.kinds.length > 1 || !views.kinds.includes(views.current))) {
    items.push({ section: "View as" });
    for (const kind of views.kinds) {
      items.push({
        id: kind,
        label: layouts[kind],
        checked: kind === views.current,
        disabled: views.disabled,
        onSelect: () => views.select(kind),
      });
    }
    items.push("separator");
  }
  if (views?.fields) items.push(views.fields, "separator");
  if (extraMenu.length > 0) items.push(...extraMenu, "separator");
  // A widget with nothing to change, like one in a received canvas, shows no menu.
  const entries = actions.length ? [...items, ...actions] : items.slice(0, -1);
  return (
    <>
      <div className="cv-head">
        {title}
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
          <ViewContext.Provider value={setViews}>
            <ExtraMenuContext.Provider value={setExtraMenu}>{children}</ExtraMenuContext.Provider>
          </ViewContext.Provider>
        </ActionContext.Provider>
      </div>
    </>
  );
}
