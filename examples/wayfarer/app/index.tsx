import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, isAppBackendError, mutationKey, useApp, useDatasetQuery } from "dohc/app";
import {
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Info,
  List,
  Lock,
  MapPin,
  Pencil,
  Plus,
  TriangleAlert,
  Undo2,
  X,
} from "dohc/icons";
import { Atlas, Skyline } from "./atlas";
import { DayForm, revise, Sheet, StopForm, TripForm } from "./editors";
import {
  clock,
  dateAt,
  repair,
  schedule,
  totalTravel,
  type Day,
  type Stop,
  type Trip,
  type Visit,
} from "./planner";
import "./paper.css";

type Draft = { index: number; rain: boolean; delay: number; replan: boolean };
type RecordSet = {
  draft: Draft | null;
  id: string;
  trips: { id: string; name: string }[];
  trip: Trip;
  version: number;
  canUndo: boolean;
};
type Panel =
  | { visit: Visit }
  | "new"
  | "trip"
  | "day"
  | "extend"
  | "info"
  | "ideas"
  | { stop?: Stop };

function Mark() {
  return (
    <svg width="40" height="36" viewBox="0 0 40 36" aria-hidden>
      <circle cx="20" cy="18" r="16" fill="#f56441" />
      <path
        d="M1 13Q20 17 39 13M5 20H35M12 14L10 35M28 14L30 35M20 15V20"
        stroke="currentColor"
        strokeWidth="3"
        fill="none"
      />
    </svg>
  );
}
function Rain() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M4 15a4 4 0 0 1 1-8 7 7 0 0 1 13 1 4 4 0 1 1 2 7M9 13l-2 4m7-4-2 4m5 0-2 4m-5-2-1 2" />
    </svg>
  );
}

function Tape({
  visits,
  active,
  choose,
  hover,
}: {
  visits: Visit[];
  active?: string;
  choose: (visit: Visit) => void;
  hover: (id?: string) => void;
}) {
  const first = Math.floor(visits[0].arrival / 60) * 60;
  const end = Math.max(first + 180, Math.ceil(visits.at(-1)!.leave / 60) * 60);
  const pct = (minutes: number) => (100 * minutes) / (end - first) + "%";
  const ticks = Math.ceil((end - first) / 360) * 60;
  return (
    <div className="tape" aria-label="Visits in local time">
      <div className="hours">
        {Array.from({ length: Math.ceil((end - first) / ticks) }, (_, i) => (
          <span key={i} style={{ left: pct(i * ticks) }}>
            {clock(first + i * ticks)}
          </span>
        ))}
      </div>
      <div className="bands">
        {visits.map(
          (v) =>
            v.stop.minutes > 0 && (
              <button
                key={v.stop.id}
                className={
                  (v.stop.fixed ? "fixed" : v.stop.outdoor ? "outside" : "inside") +
                  (active === v.stop.id ? " hot" : "")
                }
                aria-label={v.stop.name + " at " + clock(v.stop.fixed ? v.stop.open : v.time)}
                title={v.stop.name + " · " + clock(v.time) + " – " + clock(v.leave)}
                onClick={() => choose(v)}
                onMouseEnter={() => hover(v.stop.id)}
                onMouseLeave={() => hover()}
                style={{ left: pct(v.time - first), width: pct(v.stop.minutes) }}
              />
            ),
        )}
      </div>
    </div>
  );
}

function Timeline({
  visits,
  previous,
  active,
  hover,
  editable,
  open,
  add,
  ideas,
  begin,
}: {
  visits: Visit[];
  previous?: Visit[];
  active?: string;
  hover: (id?: string) => void;
  editable: boolean;
  open: (stop: Stop) => void;
  add: () => void;
  ideas: () => void;
  begin: () => void;
}) {
  return (
    <div className="timeline">
      {visits.map(({ stop, issues, leg, time, arrival }, i) => {
        const prior = previous?.find((v) => v.stop.id === stop.id);
        const gap = time - arrival;
        return (
          <div
            key={stop.id}
            className={
              "visit" + (issues.length ? " trouble" : "") + (active === stop.id ? " hot" : "")
            }
          >
            {leg && (
              <div className="transfer">
                <span>
                  {leg.mode} · {leg.estimated ? "≈" : ""}
                  {leg.minutes} min
                </span>
                {gap > 0 && (
                  <span className="gap">
                    {gap} min {stop.fixed ? "early" : "wait"}
                  </span>
                )}
              </div>
            )}
            <button
              className="stop"
              onMouseEnter={() => hover(stop.id)}
              onMouseLeave={() => hover()}
              onFocus={() => hover(stop.id)}
              onBlur={() => hover()}
              onClick={() => open(stop)}
            >
              <time>
                {prior && !stop.fixed && prior.time !== time && <del>{clock(prior.time)}</del>}
                {clock(stop.fixed ? stop.open : time)}
              </time>
              <b className={"number" + (stop.fixed ? " booked" : "")}>{i + 1}</b>
              <div className="place">
                <div className="stop-name">{stop.name}</div>
                <div className="fine">
                  {i === 0 ? (
                    <span>Start</span>
                  ) : stop.fixed ? (
                    <strong>
                      <Lock />
                      Booked
                    </strong>
                  ) : (
                    <span>{stop.outdoor ? "Outside" : "Inside"}</span>
                  )}
                  {!!stop.minutes && <span>{stop.minutes} min</span>}
                  {previous && !prior && <strong>Added</strong>}
                </div>
                {issues.length > 0 && (
                  <div className="issues">
                    <TriangleAlert />
                    {issues.join(" · ")}
                  </div>
                )}
              </div>
              <ChevronRight className="chev" />
            </button>
          </div>
        );
      })}
      {editable && (
        <div className="bottom-actions">
          <button onClick={add}>
            <Plus />
            Add stop
          </button>
          <button onClick={ideas}>
            <Bookmark />
            Ideas
          </button>
          <button onClick={begin}>
            <Clock />
            Edit start
          </button>
        </div>
      )}
    </div>
  );
}

function initialDay(trip: Trip) {
  const now = new Date();
  const date = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const i = (date - Date.parse(trip.date)) / 86400000;
  return i >= 0 && i < trip.days.length ? i : 0;
}

function Journey({
  data,
  switchTrip,
  reload,
  refreshError,
  loading,
  selected,
  select,
  pause,
  map,
  viewMap,
}: {
  map: boolean;
  viewMap: (show: boolean) => void;
  pause: (value: boolean) => void;
  data: RecordSet;
  switchTrip: (id: string) => void;
  reload: () => void;
  refreshError: string;
  loading: boolean;
  selected?: number;
  select: (index: number) => void;
}) {
  const { trip, version, id, trips, canUndo } = data;
  const app = useApp();
  const current = Math.min(selected ?? initialDay(trip), trip.days.length - 1);
  const day = trip.days[current];
  const [panel, show] = useState<Panel>();

  const [active, hover] = useState<string>();
  const kept = data.draft;
  const [rain, weather] = useState(kept?.rain ?? day.rain);
  const [delay, wait] = useState(kept?.delay ?? 0);
  const [option, preview] = useState<Day | null | undefined>(() =>
    kept?.replan ? repair({ ...day, rain, start: day.start + delay }) : undefined,
  );
  const saved = kept && kept.rain === rain && kept.delay === delay && kept.replan === !!option;
  const [saving, busy] = useState<"saving" | "saved">();
  const [error, warn] = useState<{ message: string; mustReload: boolean }>();
  const [reloading, setReloading] = useState<RecordSet>();
  // A successful reload returns a fresh result even when the trip version is unchanged.
  // A failed read keeps the previous object and the reason the save was refused.
  useEffect(() => {
    if (reloading && reloading !== data) {
      warn(undefined);
      setReloading(undefined);
    }
  }, [data, reloading]);
  const blocked = !!saving || loading || !!refreshError || !!error?.mustReload;
  const scenario = { ...day, start: day.start + delay, rain };
  const changed = delay > 0 || day.rain !== rain;
  const draft = changed || option !== undefined || !!kept;
  const dayTab = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    dayTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current]);
  useEffect(() => {
    pause(!!panel || draft);
  }, [draft, panel, pause]);
  const route = option ?? scenario;
  const visits = schedule(route);
  const baseline = schedule(scenario);
  const conflicts = baseline.filter((v) => v.issues.length);
  const dropped = day.stops.filter((s) => !route.stops.some((r) => r.id === s.id));
  const added = route.stops.filter((s) => !day.stops.some((r) => r.id === s.id));
  const open = (stop: Stop) => show({ stop });
  const replace = (next: Day) => ({
    ...trip,
    days: trip.days.map((d, i) => (i === current ? next : d)),
  });
  async function save(next?: Trip, index = current, create = false, hold?: Draft | null) {
    if (blocked) return;
    busy("saving");
    warn(undefined);
    try {
      const target = create ? crypto.randomUUID() : id;
      await app.invoke(
        "saveTrip",
        {
          id: target,
          version: create ? 0 : version,
          ...(hold !== undefined ? { draft: hold } : next ? { trip: next } : { undo: true }),
        },
        mutationKey("journey"),
      );
      busy("saved");
      select(index);
      switchTrip(target);
      reload();
    } catch (err) {
      busy(undefined);
      const known = isAppBackendError(err) && !err.uncertain;
      warn({
        message: known
          ? (err.refusal?.message ?? err.message)
          : "Save unconfirmed. Reload before retrying.",
        mustReload: !known || err.refusal?.code === "stale_trip",
      });
    }
  }
  const failure = (error || refreshError || reloading) && (
    <div role="alert" className="error">
      <div>
        {error && <strong>{error.message}</strong>}
        {refreshError && <div>{refreshError}</div>}
        {panel && <p>Copy any edits you need before loading a newer version.</p>}
      </div>
      <button
        disabled={loading}
        onClick={() => {
          setReloading(data);
          reload();
        }}
      >
        {loading ? "Refreshing…" : refreshError ? "Retry" : "Reload"}
      </button>
    </div>
  );
  if (saving === "saved")
    return refreshError ? (
      <div className="error" role="alert">
        Saved. {refreshError} <button onClick={reload}>Retry</button>
      </div>
    ) : (
      <div role="status">Saved. Refreshing the itinerary…</div>
    );
  function discard() {
    if (kept) {
      void save(undefined, current, false, null);
      return;
    }
    weather(day.rain);
    wait(0);
    preview(undefined);
  }
  function changeIndex(index: number) {
    select(index);
    hover(undefined);
  }
  const firstProblem = conflicts[0];
  const changedTimes = visits.filter(
    (v) => !v.stop.fixed && baseline.some((b) => b.stop.id === v.stop.id && b.time !== v.time),
  );
  const keyChange =
    option &&
    (changedTimes.find((v) => v.stop.id === firstProblem?.stop.id) ??
      changedTimes.find((v) => v.stop.id === day.stops[1]?.id) ??
      changedTimes[0]);
  const unchanged =
    !changed &&
    !!option &&
    route.stops.length === day.stops.length &&
    route.stops.every((s, i) => s.id === day.stops[i].id);
  const bookings = route.stops.filter((s) => s.fixed).length;
  return (
    <main className={map ? "map-view" : "list-view"} inert={!!saving}>
      <header>
        <div className="brand">
          <Mark />
          Wayfarer
        </div>
        <div className="trip-chooser">
          <button onClick={() => show("trip")} disabled={draft} aria-label="Edit trip">
            <Pencil />
          </button>
          <div className="select-trip">
            <select
              aria-label="Choose trip"
              value={id}
              onChange={(e) => {
                switchTrip(e.target.value);
              }}
              disabled={draft && !saved}
            >
              {trips.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
            <ChevronDown />
          </div>
          <button aria-label="New trip" disabled={draft} onClick={() => show("new")}>
            <Plus />
            <span>New trip</span>
          </button>
        </div>
        <button
          onClick={() => void save()}
          disabled={blocked || !canUndo || draft}
          className="undo"
        >
          <Undo2 />
          Undo
        </button>
      </header>
      {!panel && failure}
      <nav aria-label="Trip days">
        {trip.days.map((d, i) => (
          <button
            key={i}
            ref={current === i ? dayTab : undefined}
            aria-current={current === i ? "date" : undefined}
            disabled={draft}
            onClick={() => changeIndex(i)}
          >
            <span>
              {dateAt(trip, i).toLocaleDateString("en-GB", {
                timeZone: "UTC",
                weekday: "short",
                day: "numeric",
                month: "short",
              })}
            </span>
            <b>{d.name}</b>
          </button>
        ))}
        <button className="extend" disabled={draft} onClick={() => show("extend")}>
          <Plus />
          Day
        </button>
      </nav>
      <section className="tools">
        <button
          className="rain"
          aria-pressed={rain}
          onClick={() => {
            weather(!rain);
            preview(undefined);
          }}
        >
          <Rain />
          Morning rain
        </button>
        <button
          aria-pressed={delay > 0}
          onClick={() => {
            wait(delay ? 0 : 60);
            preview(undefined);
          }}
          disabled={day.start >= 1380}
        >
          <Clock />
          +60 min
        </button>
        <button
          className="primary replan"
          onClick={() => preview(repair(scenario))}
          disabled={!!option}
        >
          Replan
          <ChevronRight />
        </button>
        <Tape
          visits={visits}
          active={active}
          hover={hover}
          choose={(visit) => (draft ? show({ visit }) : open(visit.stop))}
        />
        <div className="switch">
          <button aria-label="Itinerary" aria-pressed={!map} onClick={() => viewMap(false)}>
            <List />
          </button>
          <button aria-label="Map" aria-pressed={map} onClick={() => viewMap(true)}>
            <MapPin />
            Map
          </button>
        </div>
      </section>
      {!draft && firstProblem && (
        <section className="comparison" role="status">
          <b>
            {firstProblem.stop.name} · {firstProblem.issues.join(" · ")}
          </b>
          <button onClick={() => open(firstProblem.stop)}>Review stop</button>
        </section>
      )}
      {draft && (
        <section role="status" className={"comparison" + (option ? " better" : "")}>
          <div>
            {unchanged ? (
              <b>This order already works.</b>
            ) : option === null ? (
              <>
                <b>Even the bookings alone don’t fit.</b> Check the start and transfer times.
              </>
            ) : option ? (
              <>
                <b>{bookings ? bookings + " booked times kept" : "No conflicts"}.</b>{" "}
                {keyChange ? keyChange.stop.name + " moves to " + clock(keyChange.time) + ". " : ""}
                {dropped.length > 0 &&
                  "Move " + dropped.map((s) => s.name).join(", ") + " to Ideas. "}
                {added.length > 0 && "Add " + added.map((s) => s.name).join(", ") + ". "}
                {!keyChange && !added.length && !dropped.length && "Check the proposed order."}
              </>
            ) : firstProblem ? (
              <>
                <b>{firstProblem.stop.name}</b> · {firstProblem.issues.join(" · ")}
                {conflicts.length > 1 ? " + " + (conflicts.length - 1) + " more" : ""}. Try Replan.
              </>
            ) : (
              <b>The route still fits.</b>
            )}
          </div>
          <div className="compare-actions">
            {option && <button onClick={() => preview(undefined)}>Before</button>}
            {!saved && !unchanged && (
              <button
                disabled={blocked}
                onClick={() =>
                  void save(undefined, current, false, {
                    index: current,
                    rain,
                    delay,
                    replan: !!option,
                  })
                }
              >
                Save draft
              </button>
            )}
            <button
              disabled={!!kept && blocked}
              onClick={discard}
              aria-label={kept ? "Discard saved draft" : "Discard preview"}
            >
              {kept ? "Discard" : <X />}
            </button>
            {!unchanged && (!!option || (!conflicts.length && changed)) && (
              <button
                className="primary"
                disabled={blocked}
                onClick={() => void save(replace(route))}
              >
                <Check />
                Apply plan
              </button>
            )}
          </div>
        </section>
      )}
      <div className="spread">
        <section className="map-pane">
          <div className="map-head">
            <div>
              <span className="folio">
                DAY {String(current + 1).padStart(2, "0")} / {trip.name}
              </span>
              <h1>{route.name}</h1>
            </div>
            <button aria-label="Edit day" disabled={draft} onClick={() => show("day")}>
              <Pencil />
            </button>
            {route.stops[0].lat > 34.88 &&
              route.stops[0].lat < 35.06 &&
              route.stops[0].lng > 135.62 &&
              route.stops[0].lng < 135.84 && <Skyline />}
            <div className="duration">
              <b>
                {clock(route.start)} – {clock(visits.at(-1)!.leave)}
              </b>
              {totalTravel(visits)} min in transit
            </div>
          </div>
          <Atlas
            key={current}
            visits={visits}
            active={active}
            before={option ? baseline : undefined}
            hover={hover}
            choose={(i) => {
              if (draft) show({ visit: visits[i] });
              else open(visits[i].stop);
            }}
          />
          <div className="map-foot">
            <span>
              <i />
              Walk
            </span>
            <span>
              <i />
              Ride
            </span>
            {option && (
              <span>
                <i />
                Before
              </span>
            )}
            <button onClick={() => show("info")}>
              <Info />
              Route sketch
            </button>
          </div>
        </section>
        <section className="paper">
          <div className="paper-head">
            <b>{option ? "Proposed route" : draft ? "What changes" : "Itinerary"}</b>
            {!draft && (
              <>
                <button onClick={() => show("ideas")}>
                  <Bookmark />
                  Ideas · {day.ideas.length}
                </button>
                <button onClick={() => show({})}>
                  <Plus />
                  Stop
                </button>
              </>
            )}
            {draft && <small>{saved ? "Saved draft" : "Preview · unsaved"}</small>}
          </div>
          <Timeline
            editable={!draft}
            key={current}
            visits={visits}
            previous={option ? baseline : undefined}
            open={draft ? (s) => show({ visit: visits.find((v) => v.stop.id === s.id)! }) : open}
            active={active}
            hover={hover}
            add={() => show({})}
            ideas={() => show("ideas")}
            begin={() => show("day")}
          />
          <button className="estimates" onClick={() => show("info")}>
            <Info />
            Local time · ≈ estimated transfers
          </button>
        </section>
      </div>
      {panel && (
        <Sheet
          close={() => {
            show(undefined);
            warn(undefined);
          }}
          title={
            typeof panel === "object"
              ? "visit" in panel
                ? "Visit details"
                : panel.stop
                  ? "Edit stop"
                  : "Add a stop"
              : {
                  new: "New trip",
                  trip: "Edit trip",
                  day: "Edit day",
                  extend: "Add a day",
                  info: "Reading the route",
                  ideas: "Rainy day ideas",
                }[panel]
          }
        >
          {failure}
          {panel === "info" && (
            <div className="prose">
              <p>
                This sketch connects coordinates in visit order. Kyoto’s river, rail and hill
                outlines are approximate. The grid is decorative. Drag to pan, zoom with + and −,
                and use the crosshair to fit the day. Check directions on your own map.
              </p>
              <p>
                The time strip shows outdoor stops in green, indoor visits in blue, bookings in red
                and gaps for travel or waiting. Pick a block to see the visit.
              </p>
              <p>
                ≈ means a rough allowance. Multiply straight-line distance by 1.3. Up to 1.8 km,
                walk at 4.4 km/h or 3.4 in morning rain. Otherwise budget 20 minutes plus a ride at
                15 km/h. Round up to five minutes.
              </p>
              <p>
                Select a stop to enter your own leg time. It applies only from that previous stop.
                Check actual services, opening hours and reservations. The Kyoto bookings are
                examples.
              </p>
              <p>
                Morning rain flags outdoor visits before noon. Replan keeps the start and bookings,
                leaves ten minutes to check in and tries to keep as many visits as possible. Check
                the proposed order before applying it.
              </p>
              <p>
                Save draft keeps the day and scenario for next time. Only one draft fits per trip.
                Compare it with your confirmations before applying. This planner never changes
                reservations.
              </p>
              <p>
                Undo restores the previous saved version of this trip, including changes on other
                days.
              </p>
            </div>
          )}
          {panel === "ideas" && (
            <div className="prose">
              <p>
                Replan can fit these alternatives around your bookings. Open a place to choose its
                position yourself.
              </p>
              {day.ideas.map((s) => (
                <button className="idea" key={s.id} onClick={() => open(s)}>
                  {s.name} · {s.minutes} min
                  <ChevronRight />
                </button>
              ))}
              {!day.ideas.length && (
                <p>Choose “Rainy day idea” under Position when editing a flexible stop.</p>
              )}
            </div>
          )}
          {(panel === "new" || panel === "trip") && (
            <TripForm
              blocked={blocked}
              trip={panel === "trip" ? trip : undefined}
              save={(t) => void save(t, panel === "new" ? 0 : current, panel === "new")}
            />
          )}
          {(panel === "day" || panel === "extend") && (
            <DayForm
              blocked={blocked}
              existing={panel === "day"}
              day={day}
              save={(d) =>
                void (panel === "day"
                  ? save(replace(d))
                  : save({ ...trip, days: [...trip.days, d] }, trip.days.length))
              }
            />
          )}
          {typeof panel === "object" && "visit" in panel && (
            <div className="prose">
              <h2>{panel.visit.stop.name}</h2>
              <p>
                Arrive {clock(panel.visit.arrival)} · {panel.visit.stop.fixed ? "Booked" : "Start"}{" "}
                {clock(panel.visit.stop.fixed ? panel.visit.stop.open : panel.visit.time)} ·{" "}
                {panel.visit.stop.minutes} min
              </p>
              <p>{panel.visit.stop.note}</p>
              {panel.visit.stop.fixed && (
                <p>
                  Check the booking confirmation. Applying this plan only changes your itinerary.
                </p>
              )}
            </div>
          )}
          {typeof panel === "object" && !("visit" in panel) && (
            <StopForm
              blocked={blocked}
              trip={trip}
              current={current}
              stop={panel.stop}
              visits={visits}
              save={(change) => void save(revise(trip, change), change.dest)}
              remove={() =>
                void save(
                  replace({
                    ...day,
                    stops: day.stops.filter((s) => s.id !== panel.stop?.id),
                    ideas: day.ideas.filter((s) => s.id !== panel.stop?.id),
                  }),
                )
              }
            />
          )}
        </Sheet>
      )}
    </main>
  );
}

function App() {
  const [id, choose] = useState<string>();
  const [index, select] = useState<number>();
  const [paused, pause] = useState(false);
  const [map, viewMap] = useState(false);
  const { data, error, reload, loading } = useDatasetQuery<RecordSet>(
    "readTrips",
    { id },
    { live: !paused },
  );
  if (!data && error)
    return (
      <div className="error" role="alert">
        {error.refusal?.message ?? "Couldn’t load this itinerary."}{" "}
        <button onClick={reload}>Retry</button>
      </div>
    );
  if (!data) return <div role="status">Opening the itinerary…</div>;
  return (
    <Journey
      map={map}
      viewMap={viewMap}
      pause={pause}
      key={
        data.id + ":" + data.version + ":" + (data.draft?.index ?? index ?? initialDay(data.trip))
      }
      data={data}
      reload={reload}
      loading={loading}
      refreshError={error ? (error.refusal?.message ?? "Couldn’t refresh this itinerary.") : ""}
      switchTrip={(target) => {
        choose(target);
        if (target !== data.id) select(undefined);
      }}
      selected={data.draft?.index ?? index}
      select={select}
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <App />
  </AppProvider>,
);
