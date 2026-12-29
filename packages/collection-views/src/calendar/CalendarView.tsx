import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentType } from "react";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { Calendar, dateFnsLocalizer } from "react-big-calendar";
import type { CalendarProps, DateHeaderProps, EventProps } from "react-big-calendar";
import dragAndDrop from "react-big-calendar/lib/addons/dragAndDrop";
import type { EventInteractionArgs } from "react-big-calendar/lib/addons/dragAndDrop";
import { addDays } from "date-fns/addDays";
import { addMonths } from "date-fns/addMonths";
import { format } from "date-fns/format";
import { getDay } from "date-fns/getDay";
import { getDefaultOptions } from "date-fns/getDefaultOptions";
import { isValid } from "date-fns/isValid";
import { parse } from "date-fns/parse";
import { startOfWeek } from "date-fns/startOfWeek";
import { enUS } from "date-fns/locale/en-US";
import type {
  CollectionRecord,
  CollectionSchema,
  CollectionValue,
} from "@dohc/workspace-contracts";
import { deriveColumns } from "../columns";
import { DATE_VALUE_FORMAT, parseIsoDate, nearestDay } from "./dates";
import { fieldDisplayText } from "../table/cells";
import type { CollectionCellChange, TableCellStatus, TableCellStatuses } from "../table/TableView";
import {
  NO_STATUSES,
  seenValue,
  shownRecordName,
  shownValue,
  StatusMark,
  useStatusesChange,
} from "../table/TableView";
import { refuseDrag } from "../motion";
import { optionColor, TONES } from "../values";
import "react-big-calendar/lib/css/react-big-calendar.css";
import "react-big-calendar/lib/addons/dragAndDrop/styles.css";
import "./calendar.css";

export type CalendarViewMode = "month" | "week";

export interface CalendarViewProps {
  schema: CollectionSchema;
  records: CollectionRecord[];
  /**
   * The date field the calendar is keyed to. Records with a valid value
   * render as events on that day; records with an invalid or missing value
   * do not render. Dropping an event on another day writes this field.
   */
  dateField: string;
  /** A view definition's visible field names; the first titles each event. */
  visibleFields?: readonly string[] | null;
  /**
   * Receives the date write when an event lands on another day. The host
   * applies it through its own write path; the package never writes.
   */
  onCellChange?: (change: CollectionCellChange) => void;
  /** Receives the record on click or keyboard activation. Dragging never opens it. */
  onOpenRecord?: (record: CollectionRecord) => void;
  /** The record the host shows open, as in a panel beside the calendar. Its entry is marked. */
  openRecordId?: string | null;
  /**
   * Adds a record on a day: its date field holds the day, in the engine's
   * date format. Each day then offers New record, on hover and on keyboard
   * focus. Absent, where no record can be created, no day offers it.
   */
  onNewRecord?: (date: string) => void;
  /** Maps a person field's user id to a display name. Falls back to the id. */
  personLabel?: (userId: string) => string | null;
  /** The date whose month opens first. Absent, the calendar opens on today, or on the nearest record when this month has none. */
  defaultDate?: Date;
  /** A querying host controls the visible month and loads its full date range. */
  date?: Date;
  onNavigate?: (date: Date) => void;
  /** Optional host-controlled calendar layout mode so reloads preserve Week selection. */
  viewMode?: CalendarViewMode;
  onViewModeChange?: (mode: CalendarViewMode) => void;
  /**
   * For a host that reads only the visible month: the dates of the nearest
   * records before and after it. An empty month offers to go to the closer one.
   */
  nearbyDates?: readonly string[];
  /** More records are on their way. The calendar picks its opening month once they arrive. */
  recordsPending?: boolean;
  /** Changes the host has not confirmed, shown in place of stored values, so an event stays where it was dropped. */
  cellStatuses?: TableCellStatuses;
}

export interface CalendarRecordEvent {
  record: CollectionRecord;
  title: string;
  start: Date;
  end: Date;
  dotClass?: string;
  status?: TableCellStatus;
  /** The stored date the person sees it at. A drag keeps the event it picked up. */
  seen: CollectionValue;
}

const localizer = dateFnsLocalizer({
  format,
  parse,
  startOfWeek,
  getDay,
  locales: { "en-US": enUS },
});

const textButtonClass =
  "rounded-md border border-line bg-transparent px-3 py-1.5 text-xs text-muted transition-colors duration-75 hover:bg-hover hover:text-ink";
const DAY_FORMATS = { dateFormat: "d", dayFormat: "d eee" };
const CALENDAR_VIEWS: CalendarViewMode[] = ["month", "week"];
const OPEN_EVENT_PROPS = { className: "dohc-calendar-open" };
const EMPTY_EVENT_PROPS = {};
const ALWAYS_TRUE = () => true;
const ALWAYS_FALSE = () => false;
// The library drills into a Day view this calendar does not offer, so +N more did nothing.
// In month view, open that day's week instead.
const drillToWeek = (_date: Date, currentView: string) =>
  currentView === "month" ? ("week" as const) : null;
const iconButtonClass =
  "grid size-6 place-items-center rounded-md text-subtle transition-colors duration-75 hover:bg-hover hover:text-ink";

// A leading or trailing week can include days outside the stored four-digit years.
const storableDay = (day: Date) => day.getFullYear() >= 1 && day.getFullYear() <= 9999;

function CalendarEventPill({ event, canOpen }: { event: CalendarRecordEvent; canOpen: boolean }) {
  // The calendar's all-day wrapper handles clicks and dragging, but has no keyboard stop.
  const Pill = canOpen ? "button" : "span";
  return (
    <Pill
      type={canOpen ? "button" : undefined}
      data-record-id={event.record.id}
      className="flex w-full min-w-0 cursor-inherit items-center gap-1.5 rounded-md border-0 bg-transparent px-1.5 py-0.5 text-left text-[12px] text-ink transition-colors duration-75 hover:bg-hover"
    >
      {event.dotClass ? (
        <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${event.dotClass}`} />
      ) : null}
      <span className="truncate">{event.title}</span>
      {event.status ? <StatusMark status={event.status} still /> : null}
    </Pill>
  );
}

// The add-on is CommonJS. Vite 7 hands over its default export; Vite 8, which
// builds the website's demo, follows Node and hands over the whole module.
const withDragAndDrop: typeof dragAndDrop =
  "default" in dragAndDrop ? (dragAndDrop as { default: typeof dragAndDrop }).default : dragAndDrop;

const DnDCalendar = memo(
  withDragAndDrop<CalendarRecordEvent, object>(
    Calendar as ComponentType<CalendarProps<CalendarRecordEvent, object>>,
  ),
);

export function CalendarView({
  schema,
  records,
  dateField,
  visibleFields,
  onCellChange,
  onOpenRecord,
  openRecordId,
  onNewRecord,
  personLabel,
  defaultDate,
  date,
  onNavigate,
  viewMode,
  onViewModeChange,
  nearbyDates,
  recordsPending = false,
  cellStatuses: statuses = NO_STATUSES,
}: CalendarViewProps) {
  const changes = useStatusesChange(statuses);
  // The day's number, and before it the control that adds a record on that day. One component for the
  // calendar's life, so a host that builds its handler again draws no day again.
  const addRecord = useRef(onNewRecord);
  addRecord.current = onNewRecord;
  const offersNew = onNewRecord !== undefined;
  const canOpen = onOpenRecord !== undefined;
  const components = useMemo(
    () => ({
      event: ({ event }: EventProps<CalendarRecordEvent>) => (
        <CalendarEventPill event={event} canOpen={canOpen} />
      ),
      month: {
        dateHeader: ({ date: day, label }: DateHeaderProps) =>
          offersNew && storableDay(day) ? (
            <span className="flex items-center justify-between gap-1">
              <button
                type="button"
                aria-label={`New record on ${format(day, "MMMM d, yyyy")}`}
                title="New record"
                className="dohc-calendar-new grid size-5 shrink-0 place-items-center rounded text-subtle transition-opacity duration-75 hover:bg-hover hover:text-ink"
                onClick={() => addRecord.current?.(format(day, DATE_VALUE_FORMAT))}
              >
                <Plus size={12} strokeWidth={1.9} aria-hidden />
              </button>
              <span className="dohc-calendar-day-num">{label}</span>
            </span>
          ) : (
            <span className="dohc-calendar-day-num">{label}</span>
          ),
      },
    }),
    [offersNew, canOpen],
  );
  const [ownView, setOwnView] = useState<CalendarViewMode>("month");
  const view = viewMode ?? ownView;
  // The grid reads the clock and date-fns defaults during render. Refresh its
  // highlights when those change, and keep its own week timer reading live time.
  const clock = view === "month" ? new Date().toDateString() : Math.floor(Date.now() / 60_000);
  const { locale, weekStartsOn } = getDefaultOptions();
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  const getNow = useCallback(() => new Date(), [clock, timeZone, locale, weekStartsOn]);
  const setView = useCallback(
    (next: CalendarViewMode) => {
      if (viewMode === undefined) setOwnView(next);
      onViewModeChange?.(next);
    },
    [viewMode, onViewModeChange],
  );
  const [undatedOpen, setUndatedOpen] = useState(false);
  const undatedRef = useRef<HTMLDivElement>(null);
  const undatedTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!undatedOpen) return;
    // The website demo's shadow root retargets document events to its host.
    const inside = (event: Event) =>
      undatedRef.current !== null && event.composedPath().includes(undatedRef.current);
    const onPointerDown = (event: PointerEvent) => {
      if (!inside(event)) setUndatedOpen(false);
    };
    // Capture, so this Escape closes only the list and no ancestor, such as an expanded canvas card, sees it.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (inside(event)) undatedTrigger.current?.focus();
      setUndatedOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [undatedOpen]);
  const [ownDate, setOwnDate] = useState(() => defaultDate ?? new Date());
  const placed = useRef(date !== undefined || defaultDate !== undefined);
  const shown = date ?? ownDate;
  const navigate = useCallback(
    (next: Date) => {
      if (!storableDay(next)) return;
      placed.current = true;
      if (date === undefined) setOwnDate(next);
      onNavigate?.(next);
    },
    [date, onNavigate],
  );
  const fields = useMemo(() => deriveColumns(schema, visibleFields), [schema, visibleFields]);
  const titleField = fields[0] ?? null;
  const selectField = useMemo(
    () => schema.fields.find((field) => field.type === "select") ?? null,
    [schema],
  );

  const { events, undated } = useMemo(() => {
    const dated: CalendarRecordEvent[] = [];
    const missing: Array<{ record: CollectionRecord; title: string }> = [];
    for (const record of records) {
      const dateEntry = record.values.find((entry) => entry.field === dateField);
      const titleEntry = record.values.find((entry) => entry.field === titleField?.name);
      const title = titleField
        ? fieldDisplayText(
            titleField,
            shownValue(titleField.name, titleEntry, statuses.get(record.id, titleField.name)),
            personLabel,
          ) || shownRecordName(record, statuses)
        : record.id;
      const dateStatus = statuses.get(record.id, dateField);
      const indexed = shownValue(dateField, dateEntry, dateStatus);
      const start =
        indexed && indexed.validation.status === "valid" && typeof indexed.value === "string"
          ? parseIsoDate(indexed.value)
          : null;
      if (!start) {
        missing.push({ record, title });
        continue;
      }
      let dotClass: string | undefined;
      if (selectField) {
        const selectIndexed = shownValue(
          selectField.name,
          record.values.find((entry) => entry.field === selectField.name),
          statuses.get(record.id, selectField.name),
        );
        if (
          selectIndexed &&
          selectIndexed.validation.status !== "flagged" &&
          typeof selectIndexed.value === "string" &&
          selectIndexed.value !== ""
        ) {
          dotClass = TONES[optionColor(selectField, selectIndexed.value)].dot;
        }
      }
      dated.push({
        record,
        title,
        start,
        end: start,
        dotClass,
        status: dateStatus,
        seen: seenValue(dateField, dateEntry, dateStatus),
      });
    }
    return { events: dated, undated: missing };
  }, [records, dateField, titleField, selectField, personLabel, statuses, changes]);

  const handleViewChange = useCallback(
    (next: string) => {
      if (next === "month" || next === "week") setView(next);
    },
    [setView],
  );

  // A drag that was refused ends in a click, which opens nothing.
  const dragged = useRef(false);
  const handleSelectEvent = useMemo(
    () =>
      onOpenRecord
        ? (event: CalendarRecordEvent) => {
            if (!dragged.current) onOpenRecord(event.record);
          }
        : undefined,
    [onOpenRecord],
  );

  const eventPropGetter = useCallback(
    (event: CalendarRecordEvent) =>
      event.record.id === openRecordId ? OPEN_EVENT_PROPS : EMPTY_EVENT_PROPS,
    [openRecordId],
  );

  const draggableAccessor = onCellChange ? ALWAYS_TRUE : ALWAYS_FALSE;

  const handleEventDrop = useCallback(
    (args: EventInteractionArgs<CalendarRecordEvent>) => {
      if (!onCellChange) return;
      const day = args.start instanceof Date ? args.start : new Date(args.start);
      if (!isValid(day) || !storableDay(day)) return;
      const value = format(day, DATE_VALUE_FORMAT);
      const { record, start, seen } = args.event;
      if (value === format(start, DATE_VALUE_FORMAT)) return;
      onCellChange({
        recordId: record.id,
        recordPath: record.path,
        field: dateField,
        value,
        openedOn: seen,
      });
    },
    [dateField, onCellChange],
  );

  const nearest = useMemo(
    () =>
      nearestDay(shown, [
        ...events.map((event) => event.start),
        ...(nearbyDates ?? []).flatMap((value) => parseIsoDate(value) ?? []),
      ]),
    [shown, events, nearbyDates],
  );

  useLayoutEffect(() => {
    if (placed.current || recordsPending || events.length === 0) return;
    placed.current = true;
    if (nearest) navigate(nearest);
  }, [events, nearest, navigate, recordsPending]);

  if (records.length === 0 && !onNavigate && !onNewRecord) {
    return <div className="px-5 py-6 text-sm text-muted">No records in this Collection yet.</div>;
  }

  const stepPeriod = (delta: number) =>
    navigate(view === "week" ? addDays(shown, delta * 7) : addMonths(shown, delta));
  const prevLabel = view === "week" ? "Previous week" : "Previous month";
  const nextLabel = view === "week" ? "Next week" : "Next month";

  return (
    <div className="dohc-collection-calendar flex h-full flex-col gap-2 px-5 pb-4 pt-3">
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <button type="button" className={textButtonClass} onClick={() => navigate(new Date())}>
          Today
        </button>
        <button
          type="button"
          aria-label={prevLabel}
          title={prevLabel}
          className={iconButtonClass}
          onClick={() => stepPeriod(-1)}
        >
          <ChevronLeft size={16} strokeWidth={1.9} aria-hidden />
        </button>
        <button
          type="button"
          aria-label={nextLabel}
          title={nextLabel}
          className={iconButtonClass}
          onClick={() => stepPeriod(1)}
        >
          <ChevronRight size={16} strokeWidth={1.9} aria-hidden />
        </button>
        <span className="text-sm font-medium text-ink">{format(shown, "MMMM yyyy")}</span>
        {nearest ? (
          <button type="button" className={textButtonClass} onClick={() => navigate(nearest)}>
            {`Go to ${format(nearest, "MMMM yyyy")}`}
          </button>
        ) : null}
        <span className="flex-1" />
        {undated.length > 0 ? (
          <div ref={undatedRef} className="relative">
            <button
              ref={undatedTrigger}
              type="button"
              aria-expanded={undatedOpen}
              aria-haspopup="dialog"
              className={textButtonClass}
              onClick={() => setUndatedOpen((open) => !open)}
            >
              {`${undated.length} without a date`}
            </button>
            {undatedOpen ? (
              <div
                role="dialog"
                aria-label="Records without a date"
                className="dohc-popover dohc-pop-in absolute right-0 top-9 z-30 flex max-h-64 w-60 flex-col overflow-y-auto rounded-xl border border-line bg-panel p-1"
              >
                {undated.map(({ record, title }) => (
                  <button
                    key={record.id}
                    type="button"
                    disabled={!onOpenRecord}
                    onClick={() => {
                      setUndatedOpen(false);
                      onOpenRecord?.(record);
                    }}
                    className="flex h-8 w-full items-center rounded-md px-2 text-left text-[13px] text-ink transition-colors duration-75 enabled:hover:bg-hover disabled:text-muted"
                  >
                    <span className="truncate">{title}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <div
          role="radiogroup"
          aria-label="Calendar view"
          className="flex rounded-lg border border-line bg-panel-2 p-0.5 dark:bg-bg"
        >
          {CALENDAR_VIEWS.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={view === mode}
              tabIndex={view === mode ? 0 : -1}
              onKeyDown={(event) => {
                if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey)
                  return;
                if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key))
                  return;
                event.preventDefault();
                // With two choices both directions wrap to the other view.
                const button = event.currentTarget;
                const next = button.nextElementSibling ?? button.previousElementSibling;
                if (next instanceof HTMLButtonElement) {
                  next.focus();
                  setView(mode === "month" ? "week" : "month");
                }
              }}
              onClick={() => setView(mode)}
              className={`rounded-md px-2.5 py-1 text-xs transition-colors duration-75 ${
                view === mode
                  ? "bg-bg text-ink shadow-sm dark:bg-panel-2"
                  : "text-muted hover:text-ink"
              }`}
            >
              {mode === "month" ? "Month" : "Week"}
            </button>
          ))}
        </div>
      </div>
      <div
        className="min-h-0 flex-1"
        onKeyDown={(event) => {
          // A refused drag only suppresses its trailing pointer click.
          if (event.key === "Enter" || event.key === " ") dragged.current = false;
        }}
        onPointerDown={(event) => {
          dragged.current = false;
          if (onCellChange) return;
          refuseDrag(event, (event.target as Element).closest(".rbc-event"), () => {
            dragged.current = true;
          });
        }}
      >
        <DnDCalendar
          localizer={localizer}
          getNow={getNow}
          events={events}
          date={shown}
          view={view}
          onView={handleViewChange}
          onNavigate={navigate}
          toolbar={false}
          formats={DAY_FORMATS}
          views={CALENDAR_VIEWS}
          getDrilldownView={drillToWeek}
          resizable={false}
          components={components}
          draggableAccessor={draggableAccessor}
          onEventDrop={handleEventDrop}
          onSelectEvent={handleSelectEvent}
          eventPropGetter={eventPropGetter}
        />
      </div>
    </div>
  );
}
