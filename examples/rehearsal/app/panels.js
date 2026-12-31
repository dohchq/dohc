import { clock, decision, margin, parseCues, run, sheet } from "./score.js";

export function el(tag, style, ...children) {
  const node = document.createElement(tag);
  if (style) node.className = style;
  node.append(...children.filter((child) => child != null));
  return node;
}

export function button(label, action, style, name) {
  const node = el("button", style, label);
  node.type = "button";
  node.onclick = action;
  if (name) {
    node.setAttribute("aria-label", name);
    node.title = name;
  }
  return node;
}

function panel(title) {
  const dialog = el("dialog");
  dialog.setAttribute("aria-labelledby", "panel-title");
  const heading = el("h2", null, title);
  heading.id = "panel-title";
  const body = el("div", "fields");
  const close = () => {
    dialog.close();
    dialog.remove();
  };
  const error = el("div", "error");
  error.setAttribute("role", "alert");
  body.onkeydown = (event) => {
    if (event.key === "Enter" && !event.isComposing && event.target.type === "text") {
      event.preventDefault();
      body.querySelector(".primary")?.click();
    }
  };
  dialog.append(el("div", "row", heading, button("×", close, "icon", "Close")), body, error);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  // Allow callers to finish adding the controls before native focus placement.
  queueMicrotask(() => {
    dialog.showModal();
    (body.querySelector("[autofocus]") ?? body.querySelector("input,textarea,button"))?.focus();
  });
  return { dialog, body, error, close };
}

function input(type, value, min, max) {
  const node = el("input");
  node.type = type;
  node.value = value;
  if (min != null) node.min = min;
  if (max != null) node.max = max;
  node.required = true;
  return node;
}

function field(label, node) {
  return el("label", "field", label, node);
}

function accept(label, controls, save) {
  return button(
    label,
    () => {
      for (const control of controls) {
        if (control.type === "text") control.value = control.value.trim();
        if (!control.reportValidity()) return;
      }
      save();
    },
    "primary",
  );
}

function minutes(node) {
  const [h, m] = node.value.split(":").map(Number);
  return 60 * h + m;
}

export function showEditor(plan, apply, focusRule = false) {
  const box = panel(plan ? "Show & hold" : "New show");
  const name = input("text", plan?.name ?? "");
  name.placeholder = "A reading, a pitch, opening night…";
  const start = input("time", plan ? clock(plan.start) : "18:00");
  const limit = input("time", plan ? clock(plan.limit % 1440) : "19:00");
  const hold = input("text", plan?.hold ?? "Sound cuts out");
  hold.autofocus = focusRule;
  const at = input("time", plan ? clock(plan.at % 1440) : "18:15");
  const duration = input("number", plan?.minutes ?? 10, 0, 1440);
  const order = el("textarea");
  order.rows = 4;
  order.placeholder = "Welcome 5m\nDemo 15m\nQuestions 10m";
  const fields = [name, start, limit, hold, at, duration];
  const preview = el("p", "preview");
  const draft = () => {
    const first = minutes(start);
    const deadline = minutes(limit);
    const when = minutes(at);
    return {
      name: name.value.trim(),
      start: first,
      limit: deadline + (deadline <= first ? 1440 : 0),
      hold: hold.value.trim(),
      at: when + (when < first ? 1440 : 0),
      minutes: Number(duration.value),
      cues: plan?.cues ?? parseCues(order.value),
    };
  };
  const update = () => {
    const next = draft();
    const bad = next.cues.find((c) => c.minutes < 1 || c.minutes > 1440);
    order.setCustomValidity(
      bad ? `Each cue takes 1–1440 minutes. ${bad.name} has ${bad.minutes}.` : "",
    );
    preview.textContent = "";
    if (
      !next.cues.length ||
      !order.validity.valid ||
      fields.slice(1).some((n) => !n.validity.valid)
    )
      return;
    const result = run({ plan: next });
    preview.textContent = `${result.pending ? "If you wait" : "Finish"} · ${clock(result.finish)} · ${margin(next.limit - result.finish)}`;
  };
  box.body.append(
    field("Show title", name),
    el("div", "pair", field("Start", start), field("Finish by", limit)),
  );
  if (!plan) {
    // Follow a new start until the user sets a specific end or hold.
    let followLimit = true;
    let followHold = true;
    limit.oninput = () => {
      followLimit = false;
    };
    at.oninput = () => {
      followHold = false;
    };
    start.oninput = () => {
      if (!start.value) return;
      if (followLimit) limit.value = clock((minutes(start) + 60) % 1440);
      if (followHold) at.value = clock((minutes(start) + 15) % 1440);
    };
    order.required = true;
    fields.push(order);
    box.body.append(
      field("Paste or type one cue per line", order),
      el(
        "small",
        null,
        "Add minutes like 5m, or leave them off for 10 minutes. You can edit each cue later.",
      ),
    );
  }
  box.body.append(
    field("What might interrupt you?", hold),
    el("div", "pair", field("Hold starts", at), field("Minutes on hold", duration)),
    el(
      "small",
      null,
      "Only cover cues can run during a hold. Use 0 to turn it off. Earlier clock times roll into the next day.",
    ),
    preview,
    accept(plan ? "Apply changes" : "Start rehearsing", fields, () => {
      if (!draft().cues.length) {
        box.error.textContent = "Give your first cue a name.";
        order.focus();
        return;
      }
      box.close();
      apply(draft());
    }),
  );
  box.body.oninput = update;
  update();
}

export function cueEditor(plan, index, apply) {
  const { cues } = plan;
  const cue = cues[index];
  const box = panel(cue ? "Edit cue" : "Add cue");
  const name = input("text", cue?.name ?? "");
  const duration = input("number", cue?.minutes ?? 10, 1, 1440);
  const position = el("select");
  const others = cues.filter((_, i) => i !== index);
  for (let i = 0; i <= others.length; i++) {
    position.add(new Option(i ? `${i + 1} · After ${others[i - 1].name}` : "1 · First", i));
  }
  position.value = String(index);
  const cover = input("checkbox", "");
  cover.required = false;
  cover.checked = cue?.cover ?? false;
  const note = input("text", cue?.note ?? "");
  note.required = false;
  const save = (updated) => {
    box.close();
    apply({ ...plan, cues: updated });
  };
  box.body.append(
    field("Cue name", name),
    el("div", "pair", field("Minutes", duration), field("Position", position)),
    el("label", "check", cover, "Can cover a hold"),
    field("Call for the crew (optional)", note),
    el(
      "div",
      "row",
      cue && others.length ? button("Remove cue", () => save(others), "quiet danger") : null,
      accept(cue ? "Apply cue" : "Add cue", [name, duration], () => {
        others.splice(Number(position.value), 0, {
          name: name.value,
          minutes: Number(duration.value),
          cover: cover.checked,
          note: note.value.trim(),
        });
        save(others);
      }),
    ),
  );
}

export function handoff(store, score, ghost, note) {
  const { body, error } = panel("Cue sheet");
  const text = el("textarea");
  text.readOnly = true;
  text.rows = 14;
  text.value = sheet(score, ghost, note);
  text.setAttribute("aria-label", "Cue sheet");
  const copy = button(
    "Copy cue sheet",
    async () => {
      try {
        await store.copy(text.value);
        copy.textContent = "Copied";
        error.textContent = "";
      } catch {
        text.focus();
        text.select();
        error.textContent = "Copy is unavailable here. Copy the selected text manually.";
      }
    },
    "primary",
  );
  body.append(text, copy);
}

export function keepTake(store, score, onSaved) {
  const box = panel(score.pending ? "Save plan" : "Keep take");
  const summary = `${clock(score.finish)} · ${decision(score)}`;
  const note = input("text", summary);
  let key = store.key();
  note.oninput = () => {
    key = store.key();
  };
  const save = accept("Save to kept takes", [note], async () => {
    save.disabled = note.disabled = true;
    box.error.textContent = "";
    try {
      const { id } = await store.keep(
        { plan: score.plan, choice: score.choice ?? null, note: note.value },
        key,
      );
      if (!box.dialog.open) return;
      box.close();
      onSaved(id, note.value);
    } catch (e) {
      box.error.textContent =
        e.uncertain === false
          ? e.message
          : "Save unconfirmed. Retry here or check Kept takes before saving again.";
      save.disabled = note.disabled = false;
    }
  });
  box.body.append(
    field("Take note", note),
    el(
      "small",
      null,
      "This note goes on the cue sheet. The new take keeps your plan and decision without the ghost.",
    ),
    save,
  );
}

export function shelf(store, open, demo) {
  const box = panel("Kept takes");
  const list = el("div", "shelf");
  const more = button("Load more", () => load(), "quiet");
  box.body.append(
    list,
    more,
    button(
      "Open pier example",
      () => {
        box.close();
        demo();
      },
      "secondary",
    ),
  );
  let before;
  async function read(input, done) {
    box.error.textContent = "";
    box.body.inert = true;
    more.textContent = "Opening…";
    try {
      const result = await store.read(input);
      if (box.dialog.open) done(result);
    } catch (e) {
      box.error.textContent = e.refusal?.message ?? "Couldn’t read kept takes. Try again.";
    } finally {
      box.body.inert = false;
      more.textContent = before ? "Load more" : "Retry";
    }
  }
  function pick(id, ghost) {
    return read({ id }, (take) => {
      run(take);
      box.close();
      open(take, ghost, id);
    });
  }
  function load() {
    return read(before ? { before } : {}, ({ rows, more: hasMore }) => {
      if (!before && !rows.length)
        list.append(el("p", null, "Your first saved plan or take will appear here."));
      for (const row of rows) {
        before = row.id;
        list.append(
          el(
            "div",
            "saved",
            el(
              "div",
              null,
              el("strong", null, `#${row.id} · ${row.name}`),
              el("small", null, row.note),
            ),
            button("Open", () => pick(row.id, false), "secondary", `Open take ${row.id}`),
            button("Ghost", () => pick(row.id, true), "quiet", `Compare with take ${row.id}`),
          ),
        );
      }
      more.hidden = !hasMore;
    });
  }
  void load();
}
