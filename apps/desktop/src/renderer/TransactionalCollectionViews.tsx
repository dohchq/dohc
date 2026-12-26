import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  BoardView,
  CalendarView,
  type CalendarViewMode,
  type CollectionCellChange,
} from "@dohc/collection-views";
import type { TableCellStatuses } from "@dohc/collection-views/table";
import {
  formatIsoDate,
  nearestRecordDay,
  parseIsoDate,
} from "@dohc/collection-views/calendar-dates";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import type { CollectionRecordGroup } from "@dohc/workspace-contracts";
import type { CollectionTableView } from "./collectionTableViews";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { IconButton } from "./ui/controls";
import { PendingState } from "./ui/PendingState";
import {
  display,
  object,
  parsePage,
  type TransactionalCursor,
  type TransactionalField,
  type TransactionalPage,
  type TransactionalRow,
} from "./transactionalCollectionModel";
import {
  BOARD_GROUP_PAGE_SIZE,
  parseCalendarPage,
  parseGroups,
  recordTitle,
  visualRecord,
  visualSchema,
  type GroupCursor,
} from "./transactionalVisualQueries";

type Column = { value: AppBackendJson; page: TransactionalPage };
interface Props {
  view: CollectionTableView;
  fields: TransactionalField[];
  refresh: number;
  /** Rises when records changed elsewhere; the view reads them again in place. */
  changed: number;
  /** The Collection's rules. A change reads again, and a failure then says so, since what shows was read under the old ones. */
  rules: string;
  /** The records a read in place found, so an open record shows its new values. */
  onReadInPlace(rows: readonly TransactionalRow[]): void;
  disabled: boolean;
  read(input: AppBackendJson, signal: AbortSignal): Promise<Answer>;
  /**
   * What the view shows now came from these answers, each cut to the part of it that shows. `look`:
   * the view, page and month they are for.
   */
  onShows(answers: readonly ViewAnswer[], look: string): void;
  onBusy(busy: boolean): void;
  /** A read failed; the page shows it and offers `retry`. */
  onError(message: string, error: unknown, retry: () => void): void;
  /** A read showed records, so the page drops what a failed read left. */
  onLoaded(): void;
  onOpen(row: TransactionalRow): void;
  /** The record the page shows open in its panel, by its key. Its card or entry is marked. */
  openRecord?: string | null;
  recordDay?: AppBackendJson;
  /** Day shown by the calendar, for the host's New record button. */
  calendarDay?: React.RefObject<string | null>;
  /** Shown in a canvas widget, which keeps only what its records need. */
  widget: boolean;
  /** `openedOn`: the stored value the person had last seen when they began, when it may be another now. */
  onMove(
    row: TransactionalRow,
    fieldId: string,
    value: AppBackendJson,
    openedOn?: AppBackendJson,
  ): void;
  canMove(fieldId: string): boolean;
  /** A card let go where the view can no longer move it. */
  onRefused(recordId: string): void;
  cellStatuses: TableCellStatuses;
  /** Starts a new record with a value in one field: a board column's value, or a calendar day. */
  onNew(fieldId: string, value: AppBackendJson): void;
  /** Whether a new record can be made with a value in this field. */
  canNew(fieldId: string): boolean;
  cardEntry?: { value: AppBackendJson; control: ReactNode };
}
type Answer = { result: AppBackendJson; revision?: number; asked?: number };
type ViewAnswer = Answer & { input: AppBackendJson };
type Position<C = TransactionalCursor> = { after: C | null; history: Array<C | null> };
type CalendarCursor = TransactionalCursor | { lastDay: TransactionalCursor | null };
type CalendarPage = { rows: TransactionalRow[]; nextCursor: CalendarCursor | null };
const firstDay = "0001-01-01",
  lastDay = "9999-12-31";

function calendarRange(fieldId: string, month: Date) {
  // Constructing a local Date by year maps 1..99 into the 1900s.
  const first = new Date(month);
  first.setDate(1);
  const end = new Date(first);
  first.setDate(1 - first.getDay());
  end.setMonth(end.getMonth() + 1);
  if (end.getDay()) end.setDate(1 + 7 - end.getDay());
  const includesLastDay = end.getFullYear() > 9999;
  return {
    range: {
      fieldId,
      start: first.getFullYear() < 1 ? firstDay : formatIsoDate(first),
      end: includesLastDay ? lastDay : formatIsoDate(end),
    },
    includesLastDay,
  };
}
type Loaded = {
  columns: Column[];
  calendar: CalendarPage | null;
  nearby: string[];
  /** A widget's list holds records with no date, which no month shows. */
  undated: boolean;
  moreGroups: boolean;
  nextGroup: GroupCursor | null;
  answers: ViewAnswer[];
};
const beginning = (): Position => ({ after: null, history: [] });

/** A board requests each visible group; a calendar requests its visible date range. Neither reuses a table page. */
export function TransactionalCollectionViews(props: Props) {
  const { search, filters, sort } = props.view;
  const navigation = useCalendarNavigation(props.recordDay);
  const { calendarDay, view } = props;
  useLayoutEffect(() => {
    if (!calendarDay || view.kind !== "calendar") return;
    calendarDay.current = formatIsoDate(navigation.month);
    return () => {
      calendarDay.current = null;
    };
  }, [calendarDay, view.kind, navigation.month]);
  // A different result set starts at its first page, in the same week or month.
  return (
    <PagedView key={JSON.stringify([search, filters, sort])} {...props} navigation={navigation} />
  );
}
function useCalendarNavigation(recordDay: Props["recordDay"]) {
  const [month, setMonth] = useState(
    () => (typeof recordDay === "string" && parseIsoDate(recordDay)) || new Date(),
  );
  const placed = useRef(false);
  const [calendarMode, setCalendarMode] = useState<CalendarViewMode>("month");
  return { month, setMonth, placed, calendarMode, setCalendarMode };
}
function PagedView(props: Props & { navigation: ReturnType<typeof useCalendarNavigation> }) {
  const { month, setMonth, placed, calendarMode, setCalendarMode } = props.navigation;
  const [offset, setOffset] = useState(0),
    [groupAfter, setGroupAfter] = useState<GroupCursor | null>(null);
  const [groupHistory, setGroupHistory] = useState<Array<GroupCursor | null>>([]);
  const [positions, setPositions] = useState<Record<string, Position>>({});
  const [calendarPosition, setCalendarPosition] = useState<Position<CalendarCursor>>(beginning);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [busy, setBusy] = useState(false),
    [attempt, setAttempt] = useState(0);
  const latest = useRef(props);
  latest.current = props;
  const current = useRef(0);
  // Whether a read that shows "Loading view…" is in flight. A ref, so a read in place started in the same
  // commit sees it, and never supersedes it, which would leave the view loading.
  const reading = useRef(false);
  const fieldKey = JSON.stringify(props.fields);
  const schema = useMemo(() => visualSchema(props.fields), [fieldKey]);
  // The schema keys fields by id, so the board asks here for the names people read.
  const fieldLabel = useMemo(() => {
    const names = new Map(props.fields.map((field) => [field.fieldId, field.name]));
    return (fieldId: string) => names.get(fieldId) ?? fieldId;
  }, [fieldKey]);
  const look = JSON.stringify([
    props.view,
    offset,
    groupAfter,
    positions,
    calendarPosition,
    month.getFullYear(),
    month.getMonth(),
  ]);
  const queryKey = JSON.stringify([look, props.refresh, attempt]);
  useLayoutEffect(
    () => () => {
      current.current++;
    },
    [],
  );
  /** Reads what the view shows now, at this render's months, groups, and pages. */
  async function readView(signal: AbortSignal): Promise<Loaded> {
    const { view, fields, read, widget } = latest.current;
    const base: Record<string, AppBackendJson> = {};
    if (view.search) base.search = view.search;
    if (view.filters.length) base.filters = view.filters;
    const answers: ViewAnswer[] = [];
    // `shows` is the part of an answer that shows, for one that does not show whole.
    const readPage = async (
      input: Record<string, AppBackendJson>,
      shows = (result: AppBackendJson) => result,
      into = answers,
    ) => {
      signal.throwIfAborted();
      const { result, revision, asked } = await read(input, signal);
      signal.throwIfAborted();
      into.push({
        input,
        result: shows(result),
        ...(revision === undefined ? {} : { revision }),
        ...(asked === undefined ? {} : { asked }),
      });
      return result;
    };
    const fieldIds = fields.map((field) => field.fieldId);
    let columns: Column[] = [],
      calendar: CalendarPage | null = null,
      nearby: string[] = [],
      undated = false,
      moreGroups = false,
      nextGroup: GroupCursor | null = null;
    if (view.kind === "calendar") {
      const { range, includesLastDay } = calendarRange(view.dateField!, month);
      const hasUndated = async () =>
        parsePage(
          await readPage(
            {
              ...base,
              limit: 1,
              // Not one more filter, because a view may already hold as many as a read takes.
              group: { fieldId: range.fieldId, value: null },
            },
            (result) => ({ undated: parsePage(result, fieldIds, 1).rows.length > 0 }),
          ),
          fieldIds,
          1,
        ).rows.length > 0;
      const canBeUndated = !fields.find((field) => field.fieldId === range.fieldId)?.required;
      const undatedRead = widget && canBeUndated ? hasUndated().catch(() => false) : false;
      const group = { fieldId: range.fieldId, value: lastDay };
      const parseFinalDay = (result: AppBackendJson, limit: number) => {
        const reply = object(result).group,
          ack = reply && object(reply);
        const page = parsePage(result, fieldIds, limit);
        if (
          !ack ||
          ack.fieldId !== group.fieldId ||
          ack.value !== lastDay ||
          page.rows.some((row) => row.values[range.fieldId] !== lastDay)
        )
          throw Error("This Collection's read action did not return the requested calendar day.");
        return page;
      };
      const after = calendarPosition.after;
      const sort: Record<string, AppBackendJson> = view.sort ? { sort: view.sort } : {};
      if (after && "lastDay" in after) calendar = { rows: [], nextCursor: null };
      else {
        const result = await readPage({
          ...base,
          limit: 50,
          range,
          ...sort,
          ...(after ? { after: { ...after } } : {}),
        });
        calendar = parseCalendarPage(result, fieldIds, range);
      }
      // The host needs an exclusive end within four digits. Read Dec 31
      // separately when the last range page has room, or probe for a next page.
      if (includesLastDay && !calendar.nextCursor) {
        const cursor = after && "lastDay" in after ? after.lastDay : null;
        const room = 50 - calendar.rows.length,
          limit = Math.max(1, room);
        const result = await readPage(
          { ...base, ...sort, limit, group, ...(cursor ? { after: { ...cursor } } : {}) },
          room ? undefined : (raw) => ({ more: parsePage(raw, fieldIds, 1).rows.length > 0 }),
        );
        const page = parseFinalDay(result, limit);
        const shown = calendar.rows;
        if (page.rows.some((row) => shown.some((prior) => prior.id === row.id)))
          throw Error("Records changed while loading this calendar. Refresh to reload.");
        if (room) {
          calendar.rows.push(...page.rows);
          if (page.nextCursor) calendar.nextCursor = { lastDay: page.nextCursor };
        } else if (page.rows.length) calendar.nextCursor = { lastDay: null };
      }
      // An empty month reads the nearest record on each side, so the calendar can offer to go there.
      // If either read fails, the offer is left out, because that side might hold the closer record.
      const sides: ViewAnswer[] = [];
      const nearest = async (start: string, end: string, direction: "asc" | "desc") => {
        if (start >= end) return [];
        const outside = { fieldId: range.fieldId, start, end };
        const dayOf = (result: AppBackendJson) =>
          parseCalendarPage(result, fieldIds, outside, 1).rows[0]?.values[range.fieldId];
        const value = dayOf(
          await readPage(
            {
              ...base,
              limit: 1,
              range: outside,
              sort: { fieldId: range.fieldId, direction },
            },
            (result) => ({ nearest: dayOf(result) ?? null }),
            sides,
          ),
        );
        return typeof value === "string" ? [value] : [];
      };
      if (!calendar.rows.length && !calendarPosition.after) {
        try {
          const [before, after] = await Promise.all([
            nearest(firstDay, range.start, "desc"),
            nearest(range.end, lastDay, "asc"),
          ]);
          // Only a final day that could win needs a group read. Older hosts
          // with range reads alone can still offer a closer earlier date.
          const candidate =
            includesLastDay || after.length ? null : nearestRecordDay(month, [...before, lastDay]);
          if (candidate && formatIsoDate(candidate) === lastDay) {
            const final = await readPage(
              { ...base, limit: 1, group },
              (raw) => ({ nearest: parseFinalDay(raw, 1).rows.length ? lastDay : null }),
              sides,
            );
            if (parseFinalDay(final, 1).rows.length) after.push(lastDay);
          }
          nearby = [...before, ...after];
          answers.push(...sides);
        } catch {
          signal.throwIfAborted();
        }
      }
      undated = await undatedRead;
    } else {
      const field = fields.find((field) => field.fieldId === view.groupBy);
      if (!field) throw Error("Choose a readable field for this board.");
      let values: AppBackendJson[];
      if (field.type === "select" || field.type === "checkbox") {
        const all: AppBackendJson[] = [
          ...(field.required ? [] : [null]),
          ...(field.type === "select" ? (field.options ?? []) : [false, true]),
        ];
        values = all.slice(offset, offset + BOARD_GROUP_PAGE_SIZE);
        moreGroups = offset + values.length < all.length;
      } else {
        const result = parseGroups(
          await readPage({
            ...base,
            limit: BOARD_GROUP_PAGE_SIZE,
            groupBy: field.fieldId,
            ...(groupAfter ? { groupAfter } : {}),
          }),
          field.fieldId,
        );
        values = result.values;
        nextGroup = result.next;
        moreGroups = nextGroup !== null;
      }
      const ids = new Set<string>();
      // Sequential reads bound both host admission and renderer memory: at most 8 columns × 50 records.
      for (const value of values) {
        const position = positions[JSON.stringify(value)] ?? beginning();
        const group = { fieldId: field.fieldId, value };
        const result = await readPage({
          ...base,
          limit: 50,
          group,
          ...(view.sort ? { sort: view.sort } : {}),
          ...(position.after ? { after: { ...position.after } } : {}),
        });
        const rawGroup = object(result).group,
          acknowledged = rawGroup && object(rawGroup);
        if (
          !acknowledged ||
          acknowledged.fieldId !== field.fieldId ||
          JSON.stringify(acknowledged.value) !== JSON.stringify(value)
        )
          throw Error("This Collection's read action does not support boards. Update its rules.");
        const page = parsePage(result, fieldIds);
        for (const row of page.rows) {
          const id = JSON.stringify(row.id);
          if (JSON.stringify(row.values[field.fieldId] ?? null) !== JSON.stringify(value))
            throw Error(
              "This Collection's read action did not filter the board. Update its rules.",
            );
          if (ids.has(id))
            throw Error("Records changed while loading this board. Refresh to reload.");
          ids.add(id);
        }
        columns.push({ value, page });
      }
    }
    return { columns, calendar, nearby, undated, moreGroups, nextGroup, answers };
  }
  const readLatest = useRef(readView);
  readLatest.current = readView;
  useEffect(() => {
    const request = ++current.current,
      abort = new AbortController();
    const { onError, onBusy } = latest.current;
    setLoaded(null);
    setBusy(true);
    onBusy(true);
    reading.current = true;
    void readView(abort.signal)
      .then((next) => {
        // A record open in the panel, beside a view that opens afresh after a change to its fields, takes its new values.
        if (request === current.current && !abort.signal.aborted) {
          const opening =
            next.calendar && !placed.current ? nearestRecordDay(month, next.nearby) : null;
          if (next.calendar) placed.current = true;
          if (opening) {
            setMonth(opening);
            return;
          }
          setLoaded(next);
          latest.current.onShows(next.answers, look);
          latest.current.onLoaded();
          latest.current.onReadInPlace(
            next.calendar?.rows ?? next.columns.flatMap((column) => column.page.rows),
          );
        }
      })
      .catch((error) => {
        if (request === current.current && !abort.signal.aborted)
          onError("dohc could not open this view.", error, () => {
            if (request === current.current) setAttempt((value) => value + 1);
          });
      })
      .finally(() => {
        if (request === current.current && !abort.signal.aborted) {
          reading.current = false;
          setBusy(false);
          onBusy(false);
        }
      });
    return () => {
      abort.abort();
      current.current++;
      onBusy(false);
    };
  }, [queryKey]);
  // A change elsewhere waits for a read in flight, then replaces what shows without a loading state.
  // One that fails keeps what the view shows, which Refresh reads again.
  const changedSeen = useRef(props.changed),
    rulesSeen = useRef(props.rules);
  useEffect(() => {
    if (changedSeen.current === props.changed) return;
    const rules = props.rules,
      newRules = rulesSeen.current !== rules;
    // A read that shows "Loading view…" and started under the old rules starts again under the new ones.
    if (newRules && reading.current) {
      changedSeen.current = props.changed;
      rulesSeen.current = rules;
      setAttempt((value) => value + 1);
      return;
    }
    if (busy || reading.current) return;
    changedSeen.current = props.changed;
    const request = ++current.current,
      abort = new AbortController();
    void readLatest.current(abort.signal).then(
      (next) => {
        if (request !== current.current || abort.signal.aborted) return;
        rulesSeen.current = rules;
        setLoaded(next);
        latest.current.onShows(next.answers, look);
        latest.current.onLoaded();
        latest.current.onReadInPlace(
          next.calendar?.rows ?? next.columns.flatMap((column) => column.page.rows),
        );
      },
      (error) => {
        // Until a read under the new rules succeeds, each failed one says so, with its own Try again.
        if (!newRules || request !== current.current || abort.signal.aborted) return;
        setLoaded(null);
        latest.current.onError("dohc could not open this view.", error, () => {
          if (request === current.current) setAttempt((value) => value + 1);
        });
      },
    );
    return () => abort.abort();
  }, [props.changed, busy]);

  const disabled = props.disabled || busy;
  const rows =
    loaded?.calendar?.rows ?? loaded?.columns.flatMap((column) => column.page.rows) ?? [];
  const indexed = new Map(rows.map((row) => [JSON.stringify(row.id), row]));
  const move = (change: CollectionCellChange) => {
    if (disabled || !props.canMove(change.field)) return props.onRefused(change.recordId);
    const row = indexed.get(change.recordId);
    if (row)
      props.onMove(
        row,
        change.field,
        change.value as AppBackendJson,
        change.openedOn as AppBackendJson | undefined,
      );
  };
  const groups: CollectionRecordGroup[] =
    loaded?.columns.map((column) => ({
      value: column.value,
      records: column.page.rows.map((row) => visualRecord(row, props.fields)),
    })) ?? [];
  function pageControls<C>(
    position: Position<C>,
    page: { rows: TransactionalRow[]; nextCursor: C | null },
    onChange: (next: Position<C>) => void,
    label: string,
    showCount = true,
  ) {
    const count = `${page.rows.length} on this page${page.nextCursor ? " · More records" : ""}`;
    return (
      <div className="flex items-center justify-end gap-1 pt-2 text-[12px] text-muted">
        <span className={showCount ? "mr-auto text-[12px]" : "sr-only"}>{count}</span>
        <IconButton
          aria-label={`Previous records in ${label}`}
          title={`Previous records in ${label}`}
          disabled={disabled || !position.history.length}
          onClick={() =>
            onChange({
              after: position.history.at(-1) ?? null,
              history: position.history.slice(0, -1),
            })
          }
        >
          <ChevronLeft size={14} strokeWidth={1.9} aria-hidden />
        </IconButton>
        <IconButton
          aria-label={`Next records in ${label}`}
          title={`Next records in ${label}`}
          disabled={disabled || !page.nextCursor}
          onClick={() =>
            onChange({ after: page.nextCursor, history: [...position.history, position.after] })
          }
        >
          <ChevronRight size={14} strokeWidth={1.9} aria-hidden />
        </IconButton>
      </div>
    );
  }
  // A view that could not open shows nothing; the page says why and offers Try again.
  if (!loaded) return busy ? <PendingState label="Loading view…" /> : null;
  const visibleFields = [
    ...props.fields.filter((field) => field.type === "text"),
    ...props.fields.filter((field) => field.type !== "text"),
  ].map((field) => field.fieldId);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" aria-busy={busy}>
      {props.view.kind === "board" ? (
        <>
          <div className="min-h-0 flex-1">
            <BoardView
              schema={schema}
              cellStatuses={props.cellStatuses}
              groups={groups}
              hideEmptyNoValue={props.widget}
              groupBy={props.view.groupBy!}
              fieldLabel={fieldLabel}
              visibleFields={visibleFields}
              recordName={(record) => {
                const row = indexed.get(record.id);
                return (row && recordTitle(row, props.fields)) ?? "Untitled";
              }}
              onCellChange={!disabled && props.canMove(props.view.groupBy!) ? move : undefined}
              onOpenRecord={(record) => {
                const row = indexed.get(record.id);
                if (row && !disabled) props.onOpen(row);
              }}
              openRecordId={props.openRecord}
              onNewRecord={
                !disabled && props.canNew(props.view.groupBy!)
                  ? (value) => props.onNew(props.view.groupBy!, value as AppBackendJson)
                  : undefined
              }
              groupCount={(group, index) =>
                `${group.records.length}${loaded.columns[index]!.page.nextCursor ? "+" : ""}`
              }
              groupFooter={(_group, index) => {
                const column = loaded.columns[index]!,
                  key = JSON.stringify(column.value),
                  position = positions[key] ?? beginning();
                const entry =
                  props.cardEntry?.value === column.value ? props.cardEntry.control : null;
                if (!position.history.length && !column.page.nextCursor) return entry;
                return (
                  <>
                    {entry}
                    {pageControls(
                      position,
                      column.page,
                      (next) => setPositions({ ...positions, [key]: next }),
                      display(column.value) || "No value",
                      false,
                    )}
                  </>
                );
              }}
            />
          </div>
          {groups.length === 0 && (
            <p className="m-0 px-5 text-sm text-muted">No matching records.</p>
          )}
          {groupHistory.length > 0 || loaded.moreGroups ? (
            <footer className="flex items-center gap-2 px-5 pb-2 text-[12px] text-muted">
              <span className="mr-auto">
                {!props.widget && (
                  <>
                    {groups.length} {groups.length === 1 ? "group" : "groups"} · Card counts are for
                    this page
                    {loaded.moreGroups ? " · More groups" : ""}
                  </>
                )}
              </span>
              <IconButton
                aria-label="Previous groups"
                title="Previous groups"
                disabled={disabled || !groupHistory.length}
                onClick={() => {
                  setOffset(Math.max(0, offset - BOARD_GROUP_PAGE_SIZE));
                  setGroupAfter(groupHistory.at(-1) ?? null);
                  setGroupHistory(groupHistory.slice(0, -1));
                  setPositions({});
                }}
              >
                <ChevronLeft size={16} strokeWidth={1.9} aria-hidden />
              </IconButton>
              <IconButton
                aria-label="Next groups"
                title="Next groups"
                disabled={disabled || !loaded.moreGroups}
                onClick={() => {
                  setOffset(offset + BOARD_GROUP_PAGE_SIZE);
                  setGroupAfter(loaded.nextGroup);
                  setGroupHistory([...groupHistory, groupAfter]);
                  setPositions({});
                }}
              >
                <ChevronRight size={16} strokeWidth={1.9} aria-hidden />
              </IconButton>
            </footer>
          ) : null}
        </>
      ) : (
        <>
          <div className="min-h-80 flex-1">
            <CalendarView
              schema={schema}
              cellStatuses={props.cellStatuses}
              records={rows.map((row) => visualRecord(row, props.fields))}
              dateField={props.view.dateField!}
              visibleFields={visibleFields}
              date={month}
              viewMode={calendarMode}
              onViewModeChange={setCalendarMode}
              nearbyDates={loaded.nearby}
              onNavigate={(date) => {
                if (!disabled) {
                  setMonth(date);
                  setCalendarPosition(beginning());
                }
              }}
              onCellChange={!disabled && props.canMove(props.view.dateField!) ? move : undefined}
              onOpenRecord={(record) => {
                const row = indexed.get(record.id);
                if (row && !disabled) props.onOpen(row);
              }}
              openRecordId={props.openRecord}
              onNewRecord={
                !disabled && props.canNew(props.view.dateField!)
                  ? (day) => props.onNew(props.view.dateField!, day)
                  : undefined
              }
            />
          </div>
          <div className="px-5 pb-3 empty:hidden">
            {!props.widget || loaded.undated ? (
              <span className="text-[12px] text-muted">See undated records in Table.</span>
            ) : null}
            {calendarPosition.history.length > 0 || loaded.calendar!.nextCursor
              ? pageControls(
                  calendarPosition,
                  loaded.calendar!,
                  setCalendarPosition,
                  "this calendar",
                )
              : null}
          </div>
        </>
      )}
    </div>
  );
}
