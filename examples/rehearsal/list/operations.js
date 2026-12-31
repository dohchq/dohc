// Keep each snapshot intact. Two open desks can branch from the same take
// without either overwriting the other. Page through titles, then read one.
function takes(ctx, input) {
  if (input?.latest) {
    const [row] = ctx.db.query("SELECT id, score, note FROM takes ORDER BY id DESC LIMIT 1");
    return row ? { ...JSON.parse(row.score), id: row.id, note: row.note } : null;
  }
  const { id, before } = input ?? {};
  if (id !== undefined) {
    if (!Number.isSafeInteger(id)) ctx.refuse("invalid_take", "Choose a take.");
    const [row] = ctx.db.query("SELECT score, note FROM takes WHERE id = ?", [id]);
    if (!row) ctx.refuse("missing_take", "This take is unavailable.");
    return { ...JSON.parse(row.score), note: row.note };
  }
  if (before !== undefined && !Number.isSafeInteger(before))
    ctx.refuse("invalid_page", "Choose a page.");
  const rows = ctx.db.query(
    "SELECT id, substr(name, 1, 512) AS name, substr(note, 1, 512) AS note FROM takes WHERE id < ? ORDER BY id DESC LIMIT 13",
    [before ?? Number.MAX_SAFE_INTEGER],
  );
  return { rows: rows.slice(0, 12), more: rows.length > 12 };
}

function keep(ctx, input) {
  const { plan, choice, note } = input ?? {};
  const number = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
  const text = (s) => typeof s === "string" && s.trim() && !/[\u0000-\u001f\u007f]/.test(s);
  if (
    !text(note) ||
    !text(plan?.name) ||
    !text(plan.hold) ||
    !number(plan.start, 0, 1439) ||
    !number(plan.limit, plan.start + 1, plan.start + 1440) ||
    !number(plan.at, plan.start, plan.start + 1439) ||
    !number(plan.minutes, 0, 1440) ||
    !Array.isArray(plan.cues) ||
    !plan.cues.length ||
    plan.cues.some(
      (c) =>
        !text(c?.name) ||
        !number(c.minutes, 1, 1440) ||
        typeof c.cover !== "boolean" ||
        (c.note !== "" && !text(c.note)),
    )
  )
    ctx.refuse("invalid_show", "Check the show, times and cues.");
  if (choice !== null) {
    let start = plan.start;
    const index = plan.cues.findIndex((c) => {
      const end = start + c.minutes;
      const hit = !c.cover && start < plan.at + plan.minutes && end > plan.at;
      start = end;
      return hit;
    });
    if (
      !plan.minutes ||
      index < 0 ||
      (choice !== "wait" &&
        choice !== "cut" &&
        !(number(choice, index + 1, plan.cues.length - 1) && plan.cues[choice].cover))
    )
      ctx.refuse("invalid_choice", "Choose a response to this hold.");
  }
  const [{ id }] = ctx.db.query("SELECT COALESCE(MAX(id), 0) + 1 AS id FROM takes");
  ctx.db.execute("INSERT INTO takes(id, name, note, score) VALUES(?, ?, ?, ?)", [
    id,
    plan.name,
    note,
    JSON.stringify({ plan, choice }),
  ]);
  return { id };
}
globalThis.operations = { takes, keep };
