export type Point = { lat: number; lng: number };
export type Stop = Point & {
  id: string;
  name: string;
  note: string;
  minutes: number;
  open: number;
  close: number;
  fixed: boolean;
  outdoor: boolean;
  transfer?: { from: string; mode: string; minutes: number };
};
export type Day = {
  name: string;
  start: number;
  rain: boolean;
  stops: Stop[];
  ideas: Stop[];
};
export type Trip = { name: string; date: string; days: Day[] };
export type Travel = { minutes: number; mode: string; estimated: boolean };
export type Visit = {
  stop: Stop;
  leg?: Travel;
  arrival: number;
  time: number;
  leave: number;
  issues: string[];
};

const radians = Math.PI / 180;
export function distance(a: Point, b: Point) {
  const h =
    Math.sin(((b.lat - a.lat) * radians) / 2) ** 2 +
    Math.cos(a.lat * radians) *
      Math.cos(b.lat * radians) *
      Math.sin(((b.lng - a.lng) * radians) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function travel(a: Stop, b: Stop, wet: boolean): Travel {
  if (b.transfer?.from === a.id) {
    return { ...b.transfer, estimated: false };
  }
  const km = distance(a, b) * 1.3;
  const walk = km <= 1.8;
  const minutes = walk ? (km * 60) / (wet ? 3.4 : 4.4) : 20 + (km * 60) / 15;
  return {
    mode: walk ? "Walk" : "Transit",
    minutes: Math.max(5, Math.ceil(minutes / 5) * 5),
    estimated: true,
  };
}

export function clock(minutes: number) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    pad(Math.floor(minutes / 60) % 24) +
    ":" +
    pad(minutes % 60) +
    (minutes >= 1440 ? " +" + Math.floor(minutes / 1440) : "")
  );
}
export function asMinutes(value: string) {
  const [h, m] = value.split(":").map(Number);
  return h * 60 + m;
}
export function dateAt(trip: Trip, index: number) {
  return new Date(Date.parse(trip.date) + index * 86400000);
}

export function schedule(day: Day) {
  let cursor = day.start;
  return day.stops.map((stop, i): Visit => {
    const leg = i ? travel(day.stops[i - 1], stop, day.rain && cursor < 720) : undefined;
    const arrival = cursor + (leg?.minutes ?? 0);
    const time = Math.max(arrival, stop.open);
    const leave = time + stop.minutes;
    const issues: string[] = [];
    if (stop.fixed && arrival > stop.open) issues.push(arrival - stop.open + " min late");
    else if (stop.fixed && arrival > stop.open - 10) issues.push("Under 10 min to check in");
    if (stop.outdoor && day.rain && time < 720) issues.push("In the rain");
    if (leave > stop.close)
      issues.push("Past " + (stop.close === 1440 ? "midnight" : clock(stop.close)));
    cursor = leave;
    return { stop, leg, arrival, time, leave, issues };
  });
}

export function totalTravel(visits: Visit[]) {
  return visits.reduce((sum, v) => sum + (v.leg?.minutes ?? 0), 0);
}

// Build from the departure and booked appointments. For each flexible visit,
// compare every insertion point. Keep the best few routes including a version
// without this visit, so an early detour needn't cost several later visits.
export function repair(day: Day): Day | null {
  const anchors = day.stops.filter((s, i) => i === 0 || s.fixed);
  const flexible = day.stops.filter((s, i) => i && !s.fixed);
  const baseline = schedule(day);
  const original = new Map(baseline.map((v) => [v.stop.id, v.time]));
  const candidates = [...flexible, ...day.ideas.filter((s) => !s.fixed)];
  function evaluate(stops: Stop[]) {
    const visits = schedule({ ...day, stops });
    if (visits.some((v) => v.issues.length)) return null;
    let kept = 0,
      shift = 0;
    for (const v of visits) {
      const before = original.get(v.stop.id);
      if (before !== undefined) {
        kept++;
        shift += Math.abs(v.time - before);
      }
    }
    return { stops, kept, cost: totalTravel(visits) + shift / 12 };
  }
  const base = evaluate(anchors);
  if (!base) return null;
  let options = [base];
  for (const next of candidates) {
    const pool = [...options];
    for (const option of options) {
      for (let at = 1; at <= option.stops.length; at++) {
        const trial = [...option.stops];
        trial.splice(at, 0, next);
        const scored = evaluate(trial);
        if (scored) pool.push(scored);
      }
    }
    options = pool
      .sort((a, b) => b.kept - a.kept || b.stops.length - a.stops.length || a.cost - b.cost)
      .slice(0, 32);
  }
  const { stops } = options[0];
  return { ...day, stops, ideas: candidates.filter((s) => !stops.includes(s)) };
}
