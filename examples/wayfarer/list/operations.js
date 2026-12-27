// One version check covers the entire move, even when it changes two days.
// Only return the requested itinerary. Prior plans stay in SQLite until Undo.
const named = (value) => typeof value === "string" && value.trim().length > 0;
const minute = (value) => Number.isInteger(value) && value >= 0 && value <= 1440;
const key = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]+$/.test(value);
function valid(trip) {
  if (
    !named(trip?.name) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(trip.date) ||
    !Number.isFinite(Date.parse(trip.date)) ||
    new Date(trip.date).toISOString().slice(0, 10) !== trip.date ||
    !Array.isArray(trip.days) ||
    !trip.days.length
  )
    return false;
  const ids = new Set();
  for (const day of trip.days) {
    if (
      !named(day?.name) ||
      !minute(day.start) ||
      day.start >= 1440 ||
      typeof day.rain !== "boolean" ||
      !Array.isArray(day.stops) ||
      !day.stops.length ||
      !Array.isArray(day.ideas)
    )
      return false;
    for (const s of [...day.stops, ...day.ideas]) {
      if (
        !key(s?.id) ||
        ids.has(s.id) ||
        !named(s.name) ||
        typeof s.note !== "string" ||
        !Number.isFinite(s.lat) ||
        Math.abs(s.lat) > 90 ||
        !Number.isFinite(s.lng) ||
        Math.abs(s.lng) > 180 ||
        typeof s.outdoor !== "boolean" ||
        typeof s.fixed !== "boolean" ||
        (s.fixed && (s === day.stops[0] || day.ideas.includes(s))) ||
        !minute(s.open) ||
        !minute(s.close) ||
        !minute(s.minutes) ||
        s.open >= s.close ||
        s.minutes > s.close - s.open ||
        (s.transfer !== undefined &&
          (!key(s.transfer?.from) || !named(s.transfer.mode) || !minute(s.transfer.minutes)))
      )
        return false;
      ids.add(s.id);
    }
  }
  return true;
}

function readTrips(ctx, input) {
  const trips = ctx.db.query("SELECT id, name FROM trips ORDER BY modified DESC, id");
  const id = input?.id ?? trips[0].id;
  if (!key(id)) ctx.refuse("invalid_trip", "Choose a trip.");
  const [row] = ctx.db.query(
    "SELECT plan, draft, prior IS NOT NULL AS history, _record_version AS version FROM trips WHERE id = ?",
    [id],
  );
  if (!row) ctx.refuse("missing_trip", "This trip is no longer available.");
  return {
    id,
    trips,
    draft: row.draft && JSON.parse(row.draft),
    trip: JSON.parse(row.plan),
    version: row.version,
    canUndo: !!row.history,
  };
}

function saveTrip(ctx, input) {
  const { id, version, trip, undo } = input ?? {};
  if (!key(id) || !Number.isSafeInteger(version) || version < 0)
    ctx.refuse("invalid_trip", "Choose a trip.");
  let result;
  if (input.draft !== undefined) {
    const draft = input.draft;
    if (
      draft !== null &&
      (!Number.isInteger(draft?.index) ||
        draft.index < 0 ||
        typeof draft.rain !== "boolean" ||
        ![0, 60].includes(draft.delay) ||
        typeof draft.replan !== "boolean")
    )
      ctx.refuse("invalid_draft", "Check the day and conditions.");
    result = ctx.db.execute(
      "UPDATE trips SET draft = ?, modified = ?, _record_version = _record_version + 1 WHERE id = ? AND _record_version = ? AND json_extract(plan, '$.days[' || CAST(? AS INTEGER) || '].start') + ? < 1440",
      [
        draft ? JSON.stringify(draft) : null,
        ctx.nowMs,
        id,
        version,
        draft?.index ?? 0,
        draft?.delay ?? 0,
      ],
    );
  } else if (undo === true) {
    result = ctx.db.execute(
      "UPDATE trips SET name = json_extract(prior, '$.name'), plan = prior, prior = NULL, draft = NULL, modified = ?, _record_version = _record_version + 1 WHERE id = ? AND _record_version = ? AND prior IS NOT NULL",
      [ctx.nowMs, id, version],
    );
  } else {
    if (!valid(trip))
      ctx.refuse("invalid_plan", "Check names, coordinates, visit lengths and time windows.");
    const plan = JSON.stringify(trip);
    result =
      version === 0
        ? ctx.db.execute("INSERT OR IGNORE INTO trips (name,plan,modified,id) VALUES (?,?,?,?)", [
            trip.name,
            plan,
            ctx.nowMs,
            id,
          ])
        : ctx.db.execute(
            "UPDATE trips SET name = ?, prior = plan, plan = ?, draft = NULL, modified = ?, _record_version = _record_version + 1 WHERE id = ? AND _record_version = ?",
            [trip.name, plan, ctx.nowMs, id, version],
          );
  }
  if (result.changes !== 1)
    ctx.refuse("stale_trip", "This itinerary changed elsewhere. Reload before editing again.");
  return { id, version: version + 1 };
}
globalThis.operations = { readTrips, saveTrip };
