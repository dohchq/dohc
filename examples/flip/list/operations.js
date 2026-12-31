// Load only the selected drawing. The other cards need just a name in the picker.
function readCards(ctx, input) {
  const deck = ctx.db.query("SELECT id, title FROM cards ORDER BY updated DESC, id");
  const id = input?.id ?? deck[0]?.id;
  if (!deck.length) return { deck, card: null };
  if (typeof id !== "string") ctx.refuse("invalid_card", "Choose a card.");
  const [row] = ctx.db.query(
    "SELECT id, title, front, back, side, marked, morning, expires, art, prior IS NOT NULL AS undoable, _record_version AS version FROM cards WHERE id = ?",
    [id],
  );
  if (!row) ctx.refuse("missing_card", "That card is no longer here.");
  const { art, morning, undoable, side, ...rest } = row;
  return {
    deck,
    card: {
      ...rest,
      art: JSON.parse(art),
      morning: !!morning,
      undoable: !!undoable,
      side: side === "Back" ? 1 : 0,
    },
  };
}

function validLine(line) {
  // Palette index, nib width, then pairs of points in the paper's viewBox.
  return (
    Array.isArray(line) &&
    line.length >= 4 &&
    line.length % 2 === 0 &&
    Number.isInteger(line[0]) &&
    line[0] >= 0 &&
    line[0] < 6 &&
    [3, 7, 15].includes(line[1]) &&
    line.every((n, i) => Number.isInteger(n) && n >= 0 && n <= (i % 2 ? 300 : 400))
  );
}

function validFace(face) {
  return (
    [null, 0, 1].includes(face?.cat) &&
    Array.isArray(face.lines) &&
    face.lines.every(validLine) &&
    Object.keys(face).length === 2
  );
}

function checkText(ctx, value, max) {
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f\u007f]/.test(value))
    ctx.refuse("invalid_text", "Give the card and each side a name.");
  if (value.length > max)
    ctx.refuse("long_text", `Use up to ${max} characters. This has ${value.length}.`);
}

function saveCard(ctx, input) {
  const { action, version } = input ?? {};
  const id = version === 0 ? ctx.requestId : input?.id;
  if (typeof id !== "string" || !Number.isSafeInteger(version) || version < 0)
    ctx.refuse("invalid_card", "Choose a card.");
  // The device supplies its next local 8 am. Only the host timestamps a mark.
  const next = input.nextMorning;
  if (action !== "undo" && (!Number.isSafeInteger(next) || next < 0 || next > 8640000000000000))
    ctx.refuse("invalid_morning", "Check the time on this device.");
  let result;
  if (action === "draw") {
    const { title, front, back, morning, art } = input;
    checkText(ctx, title, 60);
    checkText(ctx, front, 32);
    checkText(ctx, back, 32);
    if (
      typeof morning !== "boolean" ||
      !Array.isArray(art) ||
      art.length !== 2 ||
      !art.every(validFace)
    )
      ctx.refuse("invalid_drawing", "Check the two sides and the morning setting.");
    const values = [title, front, back, +morning, JSON.stringify(art), ctx.nowMs, id];
    result =
      version === 0
        ? ctx.db.execute(
            "INSERT OR IGNORE INTO cards (title, front, back, morning, art, updated, id) VALUES (?, ?, ?, ?, ?, ?, ?)",
            values,
          )
        : ctx.db.execute(
            `UPDATE cards SET title = ?, front = ?, back = ?, morning = ?, art = ?, updated = ?,
              expires = CASE WHEN morning = ? OR expires <= ? THEN expires
                             WHEN ? AND marked IS NOT NULL THEN ? ELSE NULL END,
              prior = CASE WHEN morning = ? THEN prior ELSE NULL END,
              _record_version = _record_version + 1 WHERE id = ? AND _record_version = ?`,
            [...values.slice(0, -1), +morning, ctx.nowMs, +morning, next, +morning, id, version],
          );
  } else if (action === "mark" && [0, 1].includes(input.side)) {
    result = ctx.db.execute(
      `UPDATE cards SET prior = json_array(side, marked, expires), side = ?, marked = ?,
        updated = ?, expires = CASE WHEN morning THEN ? ELSE NULL END,
        _record_version = _record_version + 1 WHERE id = ? AND _record_version = ?`,
      [input.side ? "Back" : "Front", ctx.nowMs, ctx.nowMs, next, id, version],
    );
  } else if (action === "undo") {
    result = ctx.db.execute(
      `UPDATE cards SET side = json_extract(prior, '$[0]'), marked = json_extract(prior, '$[1]'),
        expires = json_extract(prior, '$[2]'), prior = NULL, updated = ?,
        _record_version = _record_version + 1 WHERE id = ? AND _record_version = ? AND prior IS NOT NULL`,
      [ctx.nowMs, id, version],
    );
  } else ctx.refuse("invalid_action", "Choose a side or draw a card.");
  if (result.changes !== 1)
    ctx.refuse("stale_card", "This card changed elsewhere. Check the latest version.");
  return readCards(ctx, { id });
}

globalThis.operations = { readCards, saveCard };
