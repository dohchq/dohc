// One transaction per operation. A plan's edition changes only when the terms change.
// Its record version also changes for every offer, so the host confirms exactly what they saw.
function current(ctx) {
  return ctx.db.query("SELECT * FROM plans ORDER BY id DESC LIMIT 1")[0];
}

function check(ctx, ok, message) {
  if (!ok) ctx.refuse("invalid_input", message);
}

function shape(ctx, input, keys) {
  check(
    ctx,
    input &&
      Object.keys(input).length === keys.length &&
      keys.every((k) => Object.hasOwn(input, k)),
    "Send only the fields on the form.",
  );
}

function text(ctx, value, max) {
  check(ctx, typeof value === "string" && value.trim(), "Fill in each line.");
  check(ctx, !/[\u0000-\u001f\u007f]/.test(value), "Use one line of plain text.");
  check(ctx, value.length <= max, "Limit " + max + " characters. Received " + value.length + ".");
  return value.trim();
}

function terms(ctx, input) {
  const { jobs } = input;
  check(ctx, Array.isArray(jobs) && jobs.length >= 2, "Choose at least two jobs.");
  check(ctx, jobs.length <= 12, "Limit 12 jobs. Received " + jobs.length + ".");
  const labels = jobs.map((job) => text(ctx, job, 80));
  check(
    ctx,
    new Set(labels.map((job) => job.toLowerCase())).size === jobs.length,
    "Give each job its own name.",
  );
  return JSON.stringify({
    title: text(ctx, input.title, 80),
    details: text(ctx, input.details, 240),
    jobs: labels,
  });
}

// Only invitation fields leave the desk, including when comparing with an earlier edition.
function publicTerms(saved) {
  const { title, details, jobs } = JSON.parse(saved);
  return { title, details, jobs };
}

function hostPlan(ctx, input, editing = false) {
  shape(ctx, input, editing ? ["version", "title", "details", "jobs"] : ["version"]);
  const plan = current(ctx);
  if (plan._record_version !== input.version)
    ctx.refuse("stale", "The plan or offers changed. Review the latest before continuing.");
  return plan;
}

function offers(ctx, plan) {
  return ctx.db
    .query(
      "SELECT id, nickname, choices FROM offers WHERE plan=? AND edition=? AND choices IS NOT NULL ORDER BY id",
      [plan.id, plan.edition],
    )
    .map(({ id, nickname, choices }) => ({ id, nickname, choices: JSON.parse(choices) }));
}

// Each new hand tries a free job first. Otherwise follow a chain of willing swaps
// to a free job. No one moves unless that puts one more job within reach.
function match(count, hands) {
  const slots = Array(count).fill(null);
  function place(hand, seen) {
    for (const job of hand.choices) {
      if (slots[job] === null) {
        slots[job] = hand;
        return true;
      }
    }
    for (const job of hand.choices) {
      if (seen.has(job)) continue;
      seen.add(job);
      if (place(slots[job], seen)) {
        slots[job] = hand;
        return true;
      }
    }
    return false;
  }
  for (const hand of hands) place(hand, new Set());

  // Work backwards from every gap. An already covered job may be just as
  // useful to offer if its current volunteer can reach a gap through swaps.
  const paths = slots.map((hand, i) => (hand === null ? [i] : null));
  const queue = paths.flatMap((path) => path ?? []);
  for (const job of queue) {
    slots.forEach((hand, i) => {
      if (!paths[i] && hand.choices.includes(job)) {
        paths[i] = [i, ...paths[job]];
        queue.push(i);
      }
    });
  }
  return { slots, paths, covered: slots.filter(Boolean).length };
}

function arrange(ctx, plan) {
  const hands = offers(ctx, plan);
  const info = publicTerms(plan.terms);
  return { info, hands, ...match(info.jobs.length, hands) };
}

// A published visitor never chooses their identity. Only the local owner's app
// can pass the device around. There each ticket belongs to a different hand.
function participant(ctx, plan, ticket) {
  const caller = ctx.caller;
  if (caller.kind === "owner") {
    if (ticket === null) return null;
    check(ctx, typeof ticket === "string" && /^[a-f0-9]{16}$/.test(ticket), "Check your ticket.");
    return ctx.sha256(JSON.stringify([plan.id, "local", ticket]));
  }
  check(ctx, ticket === null, "Open your invitation in the original browser.");
  if (caller.kind === "link")
    return ctx.sha256(
      JSON.stringify([
        plan.id,
        "link",
        caller.grantId,
        caller.principalId,
        caller.appUserId ?? null,
      ]),
    );
  if (caller.kind === "named") return ctx.sha256(JSON.stringify([plan.id, "named", caller.userId]));
  ctx.refuse("unavailable", "Open the invitation yourself.");
}

function personal(ctx, plan, ticket) {
  const key = participant(ctx, plan, ticket);
  const row = key
    ? ctx.db.query("SELECT * FROM offers WHERE plan=? AND participant=?", [plan.id, key])[0]
    : null;
  if (ticket !== null && !row)
    ctx.refuse("ticket", "That ticket doesn't belong to this invitation.");
  return { key, row, version: row?._record_version ?? 0 };
}

function change(ctx, input, withdrawing) {
  const fields = ["id", "edition", "version", "ticket"];
  shape(ctx, input, withdrawing ? fields : [...fields, "nickname", "choices"]);
  const plan = current(ctx);
  if (plan.stage === "draft" || plan.id !== input.id || plan.edition !== input.edition)
    ctx.refuse("stale", "This invitation changed. Read the latest terms first.");
  const { key, row, version } = personal(ctx, plan, input.ticket);
  if (input.version !== version)
    ctx.refuse("stale", "Your offer changed in another window. Check it before continuing.");

  let ticket = input.ticket;
  let stage = plan.stage;
  if (withdrawing) {
    check(ctx, row?.edition === plan.edition && row.choices, "There is no current offer.");
    if (stage === "confirmed" && arrange(ctx, plan).slots.some((hand) => hand?.id === row.id))
      stage = "reopened";
    ctx.db.execute(
      "UPDATE offers SET nickname=NULL, choices=NULL, agreed=NULL, _record_version=_record_version+1 WHERE id=?",
      [row.id],
    );
  } else {
    if (stage === "confirmed") ctx.refuse("stale", "The host has already confirmed the plan.");
    const nickname = text(ctx, input.nickname, 40);
    const count = JSON.parse(plan.terms).jobs.length;
    const choices = input.choices;
    check(
      ctx,
      Array.isArray(choices) &&
        choices.length > 0 &&
        choices.length <= count &&
        choices.every((i) => Number.isInteger(i) && i >= 0 && i < count) &&
        new Set(choices).size === choices.length,
      "Choose one or more different jobs from this invitation.",
    );
    if (row?.edition !== plan.edition || !row.choices) {
      const used = ctx.db.query(
        "SELECT count(*) AS n FROM offers WHERE plan=? AND edition=? AND choices IS NOT NULL",
        [plan.id, plan.edition],
      )[0].n;
      if (used >= 200)
        ctx.refuse("full", "Limit 200 active offers. Already received " + used + ".");
    }
    const values = [
      plan.edition,
      nickname,
      JSON.stringify([...choices].sort((a, b) => a - b)),
      plan.terms,
    ];
    if (row) {
      ctx.db.execute(
        "UPDATE offers SET edition=?, nickname=?, choices=?, agreed=?, _record_version=_record_version+1 WHERE id=?",
        [...values, row.id],
      );
    } else {
      if (key === null) ticket = ctx.sha256(ctx.secret + ctx.requestId).slice(0, 16);
      ctx.db.execute(
        "INSERT INTO offers(edition,nickname,choices,agreed,plan,participant) VALUES(?,?,?,?,?,?)",
        [...values, plan.id, key ?? participant(ctx, plan, ticket)],
      );
    }
  }
  ctx.db.execute("UPDATE plans SET stage=?, _record_version=_record_version+1 WHERE id=?", [
    stage,
    plan.id,
  ]);
  return { ticket };
}

globalThis.operations = {
  desk(ctx, input) {
    // Try the real matcher without opening the draft or writing any offers.
    if (input?.practice === true) {
      const hands = [
        { id: 1, nickname: "Bo", choices: [0, 1] },
        { id: 2, nickname: "Kai", choices: [1, 2] },
      ];
      const { slots, paths } = match(3, hands);
      return {
        title: "Rooftop cinema",
        details:
          "Bo can bring a projector or hang the sheet. Kai can hang the sheet or make popcorn. What could Jo do?",
        jobs: ["Bring a projector", "Hang a sheet", "Make popcorn"],
        hands,
        paths,
        slots: slots.map((hand) => hand?.id ?? null),
      };
    }
    const plan = current(ctx);
    const { info, hands, slots, paths } = arrange(ctx, plan);
    return {
      ...info,
      id: plan.id,
      edition: plan.edition,
      stage: plan.stage,
      version: plan._record_version,
      hands,
      slots: slots.map((hand) => hand?.id ?? null),
      paths,
    };
  },
  saveDraft(ctx, input) {
    const plan = hostPlan(ctx, input, true);
    check(ctx, plan.stage === "draft", "This invitation is already open.");
    ctx.db.execute("UPDATE plans SET terms=?, _record_version=_record_version+1 WHERE id=?", [
      terms(ctx, input),
      plan.id,
    ]);
    return { saved: true };
  },
  openPlan(ctx, input) {
    const plan = hostPlan(ctx, input, true);
    const next = terms(ctx, input);
    check(ctx, plan.stage === "draft" || next !== plan.terms, "These terms are already open.");
    ctx.db.execute(
      "UPDATE plans SET terms=?, stage='open', edition=edition+1, _record_version=_record_version+1 WHERE id=?",
      [next, plan.id],
    );
    return { edition: plan.edition + 1 };
  },
  confirmPlan(ctx, input) {
    const plan = hostPlan(ctx, input);
    check(ctx, ["open", "reopened"].includes(plan.stage), "Open the invitation first.");
    const { slots } = arrange(ctx, plan);
    check(ctx, slots.every(Boolean), "Each job needs a different offer.");
    ctx.db.execute(
      "UPDATE plans SET stage='confirmed', _record_version=_record_version+1 WHERE id=?",
      [plan.id],
    );
    return { confirmed: true };
  },
  retirePlan(ctx, input) {
    const plan = hostPlan(ctx, input);
    check(ctx, plan.stage !== "draft", "This invitation isn't open.");
    ctx.db.execute("UPDATE plans SET stage='ended' WHERE id=?", [plan.id]);
    ctx.db.execute("INSERT INTO plans(terms,_record_version) VALUES(?,?)", [
      plan.terms,
      plan._record_version + 1,
    ]);
    return { ended: true };
  },
  invitation(ctx, input) {
    shape(ctx, input, ["ticket"]);
    const plan = current(ctx);
    if (plan.stage === "draft") return { stage: "waiting" };
    const { row, version } = personal(ctx, plan, input.ticket);
    const { info, slots, paths, covered } = arrange(ctx, plan);
    const mine = row?.edition === plan.edition && row.choices;
    return {
      ...info,
      id: plan.id,
      edition: plan.edition,
      stage: plan.stage,
      local: ctx.caller.kind === "owner",
      helps: paths.map(Boolean),
      covered,
      version,
      mine: mine
        ? {
            nickname: row.nickname,
            choices: JSON.parse(row.choices),
            assignment:
              plan.stage === "confirmed" ? slots.findIndex((h) => h?.id === row.id) : null,
          }
        : null,
      previous: !mine && row?.agreed ? { ...publicTerms(row.agreed), edition: row.edition } : null,
    };
  },
  offer(ctx, input) {
    return change(ctx, input, false);
  },
  withdraw(ctx, input) {
    return change(ctx, input, true);
  },
};
