import { useEffect, useRef, useState, type ReactNode } from "react";
import { MapPin, X } from "dohc/icons";
import {
  asMinutes,
  clock,
  type Day,
  type Point,
  type Stop,
  type Trip,
  type Visit,
} from "./planner";
import { Atlas } from "./atlas";

export function Sheet({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      aria-label={title}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="sheet-top">
        <h2>{title}</h2>
        <button aria-label="Close" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  );
}

const text = (data: FormData, key: string) => String(data.get(key) ?? "").trim();
function Location({ point, set }: { point?: Point; set: (p: Point) => void }) {
  return (
    <div className="pair">
      {(["lat", "lng"] as const).map((axis, i) => (
        <label key={axis}>
          {i ? "Longitude" : "Latitude"}
          <input
            type="number"
            required
            min={i ? -180 : -90}
            max={i ? 180 : 90}
            step="any"
            name={axis}
            placeholder={i ? "135.7588" : "34.9858"}
            key={point?.[axis]}
            defaultValue={point?.[axis]}
            onBlur={(e) => {
              const n = e.target.valueAsNumber;
              if (Number.isFinite(n) && point) set({ ...point, [axis]: n });
            }}
          />
        </label>
      ))}
    </div>
  );
}

export function TripForm({
  trip,
  save,
  blocked,
}: {
  trip?: Trip;
  save: (trip: Trip) => void;
  blocked: boolean;
}) {
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        const name = text(form, "name"),
          date = text(form, "date");
        const origin: Stop = {
          name: text(form, "start"),
          id: crypto.randomUUID(),
          note: "",
          minutes: 0,
          open: 0,
          close: 1440,
          outdoor: false,
          fixed: false,
          lat: +text(form, "lat"),
          lng: +text(form, "lng"),
        };
        save({
          name,
          date,
          days: trip?.days ?? [
            {
              name: text(form, "day"),
              start: asMinutes(text(form, "time")),
              rain: false,
              stops: [origin],
              ideas: [],
            },
          ],
        });
      }}
    >
      <label>
        Trip name
        <input
          name="name"
          required
          pattern=".*\S.*"
          placeholder="Lisbon"
          defaultValue={trip?.name}
        />
      </label>
      <label>
        First day
        <input name="date" type="date" required defaultValue={trip?.date} />
      </label>
      {!trip && (
        <>
          <label>
            Day 1 title
            <input name="day" required placeholder="Old town" />
          </label>
          <div className="pair">
            <label>
              Starting point
              <input name="start" required placeholder="Station" />
            </label>
            <label>
              Departure
              <input name="time" type="time" required defaultValue="09:00" />
            </label>
          </div>
          <p>
            Enter the starting coordinates in decimal degrees. You can drop the next pins on a local
            grid. Times are local to your trip.
          </p>
          <Location set={() => {}} />
        </>
      )}
      {trip && <p>Changing the date shifts every day. Check your bookings independently.</p>}
      <button className="primary" disabled={blocked}>
        {trip ? "Save trip" : "Create trip"}
      </button>
    </form>
  );
}

export function DayForm({
  blocked,
  day,
  save,
  existing,
}: {
  blocked: boolean;
  day: Day;
  save: (day: Day) => void;
  existing: boolean;
}) {
  const origin = day.stops[0];
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const common = { name: text(data, "day"), start: asMinutes(text(data, "start")) };
        save(
          existing
            ? { ...day, ...common }
            : {
                ...common,
                rain: false,
                ideas: [],
                stops: [
                  {
                    ...origin,
                    id: crypto.randomUUID(),
                    name: text(data, "origin"),
                    lat: +text(data, "lat"),
                    lng: +text(data, "lng"),
                    note: "",
                    open: 0,
                    minutes: 0,
                    close: 1440,
                    outdoor: false,
                  },
                ],
              },
        );
      }}
    >
      <label>
        Day title
        <input name="day" required placeholder="Old town" defaultValue={existing ? day.name : ""} />
      </label>
      <label>
        Departure time
        <input type="time" name="start" required defaultValue={clock(day.start)} />
      </label>
      {!existing && (
        <>
          <label>
            Starting point
            <input name="origin" required defaultValue={origin.name} />
          </label>
          <Location point={origin} set={() => {}} />
        </>
      )}
      <button className="primary" disabled={blocked}>
        {existing ? "Save day" : "Add day"}
      </button>
    </form>
  );
}

export type Change = { stop: Stop; dest: number; index: number };
export function revise(trip: Trip, change: Change) {
  const { stop, dest, index } = change;
  const days = trip.days.map((day, i) => {
    const stops = day.stops.filter((s) => s.id !== stop.id);
    const ideas = day.ideas.filter((s) => s.id !== stop.id);
    if (dest === i) {
      if (index === -1) ideas.push(stop);
      else stops.splice(index, 0, stop);
    }
    return { ...day, stops, ideas };
  });
  return { ...trip, days };
}

export function StopForm({
  blocked,
  trip,
  current,
  stop,
  visits,
  save,
  remove,
}: {
  blocked: boolean;
  trip: Trip;
  current: number;
  stop?: Stop;
  visits: Visit[];
  save: (change: Change) => void;
  remove: () => void;
}) {
  const day = trip.days[current];
  const [point, setPoint] = useState<Point | undefined>(stop);
  const [pin, showPin] = useState(!stop);
  const [dest, move] = useState(current);
  const initial = stop ? day.stops.findIndex((s) => s.id === stop.id) : day.stops.length;
  const origin = initial === 0;
  const [index, place] = useState(initial);
  const others = trip.days[dest].stops.filter((s) => s.id !== stop?.id);
  const prev = others[index - 1];
  const manual = prev && stop?.transfer?.from === prev.id ? stop.transfer : undefined;
  const [fixed, lock] = useState(stop?.fixed ?? false);
  const [error, warn] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const duration = +text(data, "minutes");
        const open = origin ? 0 : asMinutes(text(data, "open"));
        const close = text(data, "close");
        const end = fixed || !close ? 1440 : asMinutes(close);
        if (end <= open || open + duration > end) {
          warn("The visit needs to fit between opening and closing, within one day.");
          return;
        }
        const next: Stop = {
          id: stop?.id ?? crypto.randomUUID(),
          name: text(data, "name"),
          note: text(data, "note"),
          lat: +text(data, "lat"),
          lng: +text(data, "lng"),
          minutes: duration,
          open,
          close: end,
          fixed,
          outdoor: data.has("outdoor"),
        };
        if (prev && text(data, "travel"))
          next.transfer = {
            from: prev.id,
            mode: text(data, "mode") || "Transfer",
            minutes: +text(data, "travel"),
          };
        else if (stop?.transfer && !manual) next.transfer = stop.transfer;
        const idea = (e.nativeEvent as SubmitEvent).submitter?.getAttribute("name") === "idea";
        save({ dest, index: idea ? -1 : index, stop: next });
      }}
    >
      <label>
        Place
        <input name="name" required defaultValue={stop?.name} placeholder="Riverside lunch" />
      </label>
      <label>
        Notes & directions
        <textarea
          name="note"
          defaultValue={stop?.note}
          rows={2}
          placeholder="Address, meeting point, what to bring…"
        />
      </label>
      {!origin && (
        <div className="pair">
          <label>
            Day
            <select
              value={dest}
              onChange={(e) => {
                const target = +e.target.value;
                move(target);
                const restore = target === current && !(fixed && initial === -1);
                place(restore ? initial : trip.days[target].stops.length);
              }}
            >
              {trip.days.map((d, i) => (
                <option key={i} value={i}>
                  {i + 1} · {d.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Position
            <select value={index} onChange={(e) => place(+e.target.value)}>
              {others.map((s, i) => (
                <option key={s.id} value={i + 1}>
                  After {s.name}
                </option>
              ))}
              {!fixed && <option value="-1">Rainy day idea</option>}
            </select>
          </label>
        </div>
      )}
      {(fixed || stop?.fixed) && (
        <p className="notice">
          Only your itinerary changes. Confirm any booking changes directly with the venue.
        </p>
      )}
      {!origin && (
        <div className="checks">
          {index !== -1 && (
            <label>
              <input type="checkbox" checked={fixed} onChange={(e) => lock(e.target.checked)} />{" "}
              Fixed booking
            </label>
          )}
          <label>
            <input type="checkbox" name="outdoor" defaultChecked={stop?.outdoor} /> Outdoors
          </label>
        </div>
      )}
      <div className="pair">
        <label>
          {origin ? "Prep" : "Stay"} (min)
          <input
            type="number"
            min="0"
            max="1440"
            name="minutes"
            required
            defaultValue={stop?.minutes ?? 45}
          />
        </label>
        {!origin && (
          <label>
            {fixed ? "Booked for" : "Earliest"}
            <input name="open" type="time" required defaultValue={clock(stop?.open ?? 0)} />
          </label>
        )}
        {!origin && !fixed && (
          <label>
            Leave by
            <input
              name="close"
              type="time"
              defaultValue={stop && stop.close < 1440 ? clock(stop.close) : ""}
            />
          </label>
        )}
      </div>
      {prev && (
        <div key={prev.id}>
          <p>From {prev.name} · leave minutes blank for an estimate.</p>
          <div className="pair">
            <label>
              Travel (min)
              <input
                name="travel"
                min="0"
                max="1440"
                type="number"
                defaultValue={manual?.minutes}
                placeholder="Auto"
              />
            </label>
            <label>
              How
              <input name="mode" defaultValue={manual?.mode} placeholder="Line, taxi, walk…" />
            </label>
          </div>
        </div>
      )}
      <button type="button" className="line" onClick={() => showPin(!pin)}>
        <MapPin />
        {pin ? "Hide map" : "Place on map"}
      </button>
      {pin && (
        <div className="pin-box">
          <p>Tap the sketch to set both coordinates. Check against your own map.</p>
          <Atlas
            draftPoint={point}
            visits={visits}
            choose={() => {}}
            hover={() => {}}
            pin={(p) => setPoint(p)}
          />
        </div>
      )}
      <Location point={point} set={setPoint} />
      {error && <p role="alert">{error}</p>}
      <div className="form-actions">
        {stop && !origin && (
          <button className="remove" type="button" disabled={blocked} onClick={remove}>
            Remove stop
          </button>
        )}
        <button className="primary" disabled={blocked}>
          {stop ? "Save stop" : "Add stop"}
        </button>
        {!stop && !fixed && index !== -1 && (
          <button name="idea" disabled={blocked}>
            Save to ideas
          </button>
        )}
      </div>
    </form>
  );
}
