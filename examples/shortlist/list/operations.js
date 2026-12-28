// Each action runs in one Collection transaction. Only the latest plan can be live.
function latest(ctx) {
  return ctx.db.query("SELECT * FROM plans ORDER BY id DESC LIMIT 1")[0];
}

function ownerPlan(ctx, input, ...stages) {
  const row = latest(ctx);
  if (row.id !== input?.id || row._record_version !== input.version || !stages.includes(row.stage))
    ctx.refuse("stale", "The plan or replies changed. Check the latest version first.");
  return row;
}

function check(ctx, condition, message) {
  if (!condition) ctx.refuse("invalid_input", message);
}

function field(ctx, value, limit, required = false) {
  check(
    ctx,
    typeof value === "string" && !/[\u0000-\u001f\u007f]/.test(value),
    "Use plain text on one line.",
  );
  check(
    ctx,
    value.length <= limit,
    "Limit " + limit + " characters. Received " + value.length + ".",
  );
  check(ctx, !required || value.trim(), "Fill in the missing text.");
  return value.trim();
}

function visible(row) {
  return JSON.parse(row.options)
    .filter((o) => o.included)
    .map(({ title, detail }) => ({ title, detail }));
}

function replies(ctx, row) {
  return ctx.db
    .query("SELECT name, ratings, note FROM replies WHERE plan_id=? ORDER BY name, receipt_hash", [
      row.id,
    ])
    .map((r) => ({ ...r, ratings: JSON.parse(r.ratings) }));
}

function save(ctx, input, open) {
  const row = ownerPlan(ctx, input, "Draft");
  const title = field(ctx, input.title, 72, true);
  const intro = field(ctx, input.intro, 150);
  const options = input.options;
  check(
    ctx,
    Array.isArray(options) && options.length <= 10,
    "Limit 10 options. Received " + options?.length + ".",
  );
  const clean = options.map((o) => ({
    title: field(ctx, o?.title, 72, true),
    detail: field(ctx, o.detail, 120),
    included: o.included === true,
  }));
  const included = clean.filter((o) => o.included);
  if (open) {
    check(ctx, included.length >= 2, "Include at least two choices.");
    check(
      ctx,
      new Set(included.map((o) => o.title.toLowerCase())).size === included.length,
      "Give each choice a distinct name.",
    );
  }
  ctx.db.execute(
    "UPDATE plans SET title=?,intro=?,options=?,stage=?,ballot_key=?,follow_up=?,_record_version=_record_version+1 WHERE id=?",
    [
      title,
      intro,
      JSON.stringify(clean),
      open ? "Open" : "Draft",
      open ? ctx.sha256(ctx.requestId) : null,
      input.followUp === row.follow_up ? row.follow_up : field(ctx, input.followUp ?? "", 240),
      row.id,
    ],
  );
  return { id: row.id };
}

function ratings(ctx, row, values) {
  check(
    ctx,
    Array.isArray(values) &&
      values.length === visible(row).length &&
      values.every((v) => ["love", "yes", "no"].includes(v)),
    "Rate every option once.",
  );
  return JSON.stringify(values);
}

globalThis.operations = {
  plan(ctx) {
    const row = latest(ctx);
    return {
      id: row.id,
      version: row._record_version,
      stage: row.stage,
      title: row.title,
      intro: row.intro,
      options: JSON.parse(row.options),
      followUp: row.follow_up,
      choice: row.choice,
      message: row.message,
      myVote: JSON.parse(row.host_vote),
      replies: replies(ctx, row),
    };
  },
  saveDraft(ctx, input) {
    return save(ctx, input, false);
  },
  openBallot(ctx, input) {
    return save(ctx, input, true);
  },
  myVote(ctx, input) {
    const row = ownerPlan(ctx, input, "Open");
    ctx.db.execute("UPDATE plans SET host_vote=?,_record_version=_record_version+1 WHERE id=?", [
      ratings(ctx, row, input.ratings),
      row.id,
    ]);
    return { id: row.id };
  },
  closeBallot(ctx, input) {
    const row = ownerPlan(ctx, input, "Open");
    ctx.db.execute("UPDATE plans SET stage='Closed',_record_version=_record_version+1 WHERE id=?", [
      row.id,
    ]);
    return { id: row.id };
  },
  choose(ctx, input) {
    const row = ownerPlan(ctx, input, "Closed");
    const index = visible(row).findIndex((o) => o.title === input.choice);
    check(ctx, index >= 0, "Choose a ballot option.");
    check(
      ctx,
      JSON.parse(row.host_vote)?.[index] !== "no" &&
        !replies(ctx, row).some((r) => r.ratings[index] === "no"),
      "That option rules someone out.",
    );
    ctx.db.execute(
      "UPDATE plans SET choice=?,message=?,stage='Decided',_record_version=_record_version+1 WHERE id=?",
      [input.choice, field(ctx, input.message, 180), row.id],
    );
    return { id: row.id };
  },
  newDraft(ctx, input) {
    const row = ownerPlan(ctx, input, "Closed", "Decided");
    ctx.db.execute(
      "INSERT INTO plans(title,intro,options,stage) VALUES (?,?,?,'Draft')",
      input.copy === true ? [row.title, row.intro, row.options] : ["", "", "[]"],
    );
    return { id: latest(ctx).id };
  },

  // Guest projections are allowlists. Don't send the plan, even to a local owner in the guest app.
  ballot(ctx) {
    const row = latest(ctx);
    if (row.stage === "Open")
      return {
        stage: "Open",
        key: row.ballot_key,
        title: row.title,
        intro: row.intro,
        options: visible(row),
      };
    if (row.stage === "Decided")
      return { stage: "Decided", title: row.title, choice: row.choice, message: row.message };
    return { stage: row.stage === "Closed" ? "Closed" : "Waiting" };
  },
  respond(ctx, input) {
    const row = latest(ctx);
    if (row.stage !== "Open" || input?.key !== row.ballot_key)
      ctx.refuse("not_open", "Voting has ended for this ballot.");
    check(
      ctx,
      Object.keys(input).length === 5 && Object.hasOwn(input, "receipt"),
      "Send only your reply.",
    );
    const name = field(ctx, input.name, 32, true);
    const note = field(ctx, input.note, 180);
    const votes = ratings(ctx, row, input.ratings);
    const editing = input.receipt !== null;
    const receipt = editing
      ? input.receipt
      : ctx.sha256("reply:" + ctx.secret + ":" + ctx.requestId);
    check(
      ctx,
      typeof receipt === "string" && /^[a-f0-9]{64}$/.test(receipt),
      "Invalid reply receipt.",
    );
    const values = [name, note, votes, row.id, ctx.sha256(receipt)];
    if (editing) {
      const result = ctx.db.execute(
        "UPDATE replies SET name=?,note=?,ratings=? WHERE plan_id=? AND receipt_hash=?",
        values,
      );
      check(ctx, result.changes === 1, "Can't update that reply. Check with the host.");
    } else {
      // Keep the complete private summary under the runtime's 256 KiB response limit.
      const count = ctx.db.query("SELECT count(*) AS n FROM replies WHERE plan_id=?", [row.id])[0]
        .n;
      if (count >= 100) ctx.refuse("full", "This ballot has 100 of 100 replies. Contact the host.");
      ctx.db.execute(
        "INSERT INTO replies(name,note,ratings,plan_id,receipt_hash) VALUES(?,?,?,?,?)",
        values,
      );
    }
    ctx.db.execute("UPDATE plans SET _record_version=_record_version+1 WHERE id=?", [row.id]);
    return { receipt };
  },
};
