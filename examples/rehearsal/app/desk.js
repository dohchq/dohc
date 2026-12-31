import { call, clock, decision, holdMap, margin, pier, run } from "./score.js";
import { button, cueEditor, el, handoff, keepTake, shelf, showEditor } from "./panels.js";
import { light, pierScene } from "./pier.js";

function initial(take, id) {
  return { take, id, ghost: null, now: take.plan.start };
}

function color(index) {
  return index == null ? "wait" : "ink-" + (index % 5);
}

function track(score, scale, ghost = false) {
  const bar = el("div", ghost ? "track shadow" : "track");
  bar.setAttribute("aria-hidden", "true");
  for (const part of score.parts) {
    const duration = part.end - part.start;
    const segment = el(
      "span",
      color(part.index),
      part.index == null ? "Ⅱ" : String(part.index + 1),
    );
    segment.style.width = scale(duration);
    bar.append(segment);
  }
  return bar;
}

function difference(score, ghost) {
  const minutes = score.finish - score.plan.start - (ghost.finish - ghost.plan.start);
  if (!minutes) return "Same length";
  return Math.abs(minutes) + (minutes < 0 ? " min shorter" : " min longer");
}

export async function mount(root, store) {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let state = initial({ plan: pier, choice: null });
  root.textContent = "Opening rehearsal…";
  const warning = el("div", "error");
  warning.setAttribute("role", "alert");
  try {
    const saved = await store.read({ latest: true });
    if (saved) {
      run(saved);
      state = initial(saved, saved.id);
    }
  } catch {
    warning.textContent =
      "Couldn’t open your latest take. Showing the pier example. Try Kept takes.";
  }
  let score;
  let ghost;
  let timer;
  let scale;
  const past = [];
  const future = [];
  const status = el("span", "status");
  status.setAttribute("role", "status");

  const undo = button("↶", () => travel(past, future), "icon", "Undo");
  const redo = button("↷", () => travel(future, past), "icon", "Redo");
  const nav = el(
    "header",
    null,
    el("strong", "brand", el("span", "mark", "✳"), "Rehearsal"),
    el("span", "tag", "Simulation only"),
    undo,
    redo,
    button(
      "+ New",
      () => {
        pause();
        showEditor(null, (plan) => change(initial({ plan, choice: null })));
      },
      "quiet",
      "New show",
    ),
    button(
      "Kept takes",
      () => {
        pause();
        shelf(
          store,
          (take, compare, id) => {
            if (compare) change({ ...state, ghost: take });
            else change(initial(take, id));
          },
          () => change(initial({ plan: pier, choice: null })),
        );
      },
      "secondary",
    ),
  );
  const scene = pierScene();
  const title = el("h1");
  const time = el("strong", "time");
  const cue = el("span", "current");
  const echo = el("span", "echo");
  const edit = () => {
    pause();
    showEditor(score.plan, revise);
  };
  const editHold = () => {
    pause();
    showEditor(score.plan, revise, true);
  };
  const stage = el(
    "section",
    "stage",
    scene,
    el(
      "div",
      "poster",
      el("div", "eyebrow", "RUN OF SHOW", button("Edit show", edit, "edit")),
      title,
      el("div", "now", time, cue),
      echo,
    ),
  );
  const strip = el("div", "strip");
  const summary = el("div", "summary");
  const comparison = el("div", "comparison");
  const playhead = el("div", "needle");
  const seek = el("input", "scrub");
  seek.type = "range";
  seek.min = "0";
  seek.setAttribute("aria-label", "Show time");
  seek.oninput = () => {
    stop();
    move(score.plan.start + Number(seek.value));
  };
  const play = button("Play tomorrow", toggle, "primary play");
  const back = button(
    "↤",
    () => {
      stop();
      move(score.parts.findLast((part) => part.start < state.now)?.start ?? score.plan.start);
      if (back.disabled) play.focus();
    },
    "icon",
    "Previous cue",
  );
  const next = button(
    "Next cue",
    () => {
      stop();
      move(score.parts.find((part) => part.end > state.now)?.end ?? score.stop);
      if (next.disabled) play.focus();
    },
    "quiet",
  );
  const keep = button(
    "Keep take",
    () => {
      pause();
      keepTake(store, score, (id, note) => {
        state.id = id;
        state.take = { ...state.take, note };
        status.textContent = "Kept take #" + id;
        paint();
      });
    },
    "secondary",
  );
  const controls = el(
    "div",
    "controls",
    play,
    el("div", "steps", back, next),
    el("span", "space"),
    button(
      "Cue sheet",
      () => {
        pause();
        handoff(store, score, ghost, state.take.note);
      },
      "quiet",
    ),
    keep,
  );
  const transport = el("section", "transport", summary, strip, comparison, controls);
  const direction = el("div", "direction");
  const slider = el("input");
  slider.type = "range";
  slider.setAttribute("aria-label", "Move hold start");
  const bands = el("div", "bands");
  const impact = el("span");
  const sweep = el(
    "div",
    "sweep",
    el("div", "row", el("strong", null, "Move hold"), impact),
    el("div", "ruler", bands, slider),
    el("small", null, "Striped starts run late if you wait."),
  );
  slider.oninput = () => {
    pause();
    showImpact(Number(slider.value));
  };
  slider.onchange = () => {
    const at = Number(slider.value);
    if (at === score.plan.at) return;
    revise({ ...score.plan, at });
    slider.focus({ preventScroll: true });
  };
  const order = el("div", "order");
  const desk = el(
    "main",
    null,
    stage,
    transport,
    el("div", "columns", el("div", "pressure", direction, sweep), order),
  );
  root.replaceChildren(nav, warning, desk, status);

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  function pause() {
    stop();
    paint();
  }

  function change(nextState) {
    warning.textContent = "";
    past.push(state);
    future.length = 0;
    state = nextState;
    draw();
    play.focus({ preventScroll: true });
  }

  function travel(from, to) {
    if (!from.length) return;
    to.push(state);
    state = from.pop();
    draw();
    if (document.activeElement === document.body) play.focus();
    status.textContent = (from === past ? "Undid" : "Redid") + " change. " + score.plan.name;
  }

  document.addEventListener("keydown", (event) => {
    if (
      document.querySelector("dialog[open]") ||
      event.altKey ||
      !(event.metaKey || event.ctrlKey) ||
      event.key.toLowerCase() !== "z"
    )
      return;
    event.preventDefault();
    if (event.shiftKey) travel(future, past);
    else travel(past, future);
  });

  function revise(plan) {
    const previous =
      score.choice != null ? state.take : (state.ghost ?? (score.pending ? null : state.take));
    change({ ...initial({ plan, choice: null }), ghost: previous });
  }

  function showImpact(at) {
    const { finish } = run({ plan: { ...score.plan, at } });
    impact.textContent = clock(at) + " · Wait → " + margin(score.plan.limit - finish);
    slider.setAttribute(
      "aria-valuetext",
      `Start ${clock(at)}. Waiting finishes at ${clock(finish)}. ${margin(score.plan.limit - finish)}.`,
    );
  }

  function drawSweep() {
    const { plan } = score;
    sweep.hidden = !plan.minutes;
    if (sweep.hidden) return;
    const { last, late } = holdMap(plan);
    slider.min = plan.start;
    slider.max = last;
    slider.value = plan.at;
    showImpact(plan.at);
    const pct = (time) => (time * 100) / (last - plan.start + 1) + "%";
    bands.replaceChildren();
    for (const [from, until] of late) {
      const band = el("span");
      band.style.left = pct(from - plan.start);
      band.style.width = pct(until - from);
      bands.append(band);
    }
  }

  function editCue(index) {
    pause();
    cueEditor(score.plan, index, revise);
  }

  function atFork() {
    return score.pending && state.now === score.stop;
  }

  function move(target) {
    const wasChoosing = atFork();
    state.now = Math.min(target, score.stop);
    if (state.now === score.stop) stop();
    if (atFork() !== wasChoosing) instructions();
    paint();
  }

  function toggle() {
    if (timer) return pause();
    if (atFork()) {
      direction.querySelector(".option").focus();
      return;
    }
    if (state.now === score.stop) move(score.plan.start);
    // Always land precisely on the decision even for long shows.
    const stride = Math.max(1, Math.ceil((score.finish - score.plan.start) / 100));
    timer = setInterval(() => move(state.now + stride), 180);
    paint();
  }

  function paint() {
    const { now, id } = state;
    const elapsed = now - score.plan.start;
    const finished = now === score.stop && !score.pending;
    const active = score.parts.findIndex((part) => part.end > now);
    const label = atFork() ? score.plan.hold : call(score, score.parts[active]);
    if (cue.textContent !== label) {
      cue.textContent = label;
      status.textContent = atFork() ? label + ". Choose a response." : label;
    }
    time.textContent = clock(now);
    if (ghost) {
      const old = ghost.parts.find((part) => part.end > ghost.plan.start + elapsed);
      echo.textContent = "Ghost · " + call(ghost, old);
    } else if (atFork()) {
      echo.textContent = "Time stops here until you choose.";
    } else if (finished) {
      echo.textContent =
        state.take.note ?? margin(score.plan.limit - now) + " · " + decision(score);
    } else {
      echo.textContent = score.plan.cues[score.parts[active]?.index]?.note || "";
    }
    if (!timer || !reduced.matches) light(scene, score, now);
    seek.value = String(elapsed);
    seek.setAttribute("aria-valuetext", clock(now) + " · " + label);
    playhead.style.left = scale(elapsed);
    play.textContent = timer
      ? "Pause"
      : atFork()
        ? "Choose a response ↓"
        : finished
          ? "Replay"
          : now === score.plan.start
            ? score.choice != null
              ? "Replay"
              : "Play tomorrow"
            : "Play on";
    play.classList.toggle("pause", !!timer);
    back.disabled = now === score.plan.start;
    next.disabled = now === score.stop;
    keep.textContent = id ? "Kept #" + id : score.pending ? "Save plan" : "Keep take";
    keep.disabled = !!id;
    for (const [i, row] of order.querySelectorAll(".cue").entries()) {
      row.classList.toggle("live", i === active && !atFork());
    }
  }

  function tape() {
    const { plan, finish } = score;
    const span = Math.max(
      plan.limit - plan.start,
      finish - plan.start,
      ghost ? ghost.finish - ghost.plan.start : 0,
    );
    scale = (n) => (n * 100) / span + "%";
    seek.max = String(span);
    const cutoff = el("div", "cutoff");
    cutoff.style.left = scale(plan.limit - plan.start);
    summary.replaceChildren(
      el("span", null, clock(plan.start), el("span", "limit", "By " + clock(plan.limit))),
      el(
        "strong",
        finish > plan.limit ? "danger" : "good",
        (score.pending ? "Wait → " : "Finish ") +
          clock(finish) +
          " · " +
          margin(plan.limit - finish),
      ),
    );
    strip.replaceChildren(track(score, scale), cutoff, playhead, seek);
    comparison.replaceChildren();
    if (ghost) {
      strip.insertBefore(track(ghost, scale, true), cutoff);
      const source = ghost.plan.name === plan.name ? "Ghost" : "Ghost · " + ghost.plan.name;
      comparison.append(
        el("span", null, source + " · " + decision(ghost) + " · " + clock(ghost.finish)),
        el("strong", null, difference(score, ghost)),
        button("×", () => change({ ...state, ghost: null }), "icon", "Remove ghost"),
      );
    }
  }

  function choose(choice) {
    change({ ...state, take: { plan: score.plan, choice }, id: null });
    if (score.finish > state.now) toggle();
  }

  function option(choice) {
    const path = run({ plan: score.plan, choice });
    const label = decision(path);
    const detail = margin(path.plan.limit - path.finish);
    const node = button(
      el(
        "span",
        "option-text",
        el(
          "span",
          null,
          el("strong", null, label),
          el("small", null, `${path.waited} min waiting · ${clock(path.finish)} finish`),
        ),
        el("strong", path.finish > path.plan.limit ? "danger" : "good", detail),
      ),
      () => choose(choice),
      "option",
      label,
    );
    node.setAttribute(
      "aria-description",
      `${path.waited} minutes waiting. Finish at ${clock(path.finish)}. ${detail}.`,
    );
    return node;
  }

  function instructions() {
    const { fork, plan, waited, pending } = score;
    const { hold, at, minutes } = plan;
    const until = clock(at + minutes);
    const span = minutes ? `${clock(at)}–${until} · ${minutes} min` : "Off";
    const head = el(
      "div",
      "row",
      el("span", "kicker", atFork() ? "ON HOLD" : "WHAT IF"),
      button("Edit rule", editHold, "text"),
    );
    direction.replaceChildren(head, el("h2", null, hold), el("strong", "window", span));
    if (atFork()) {
      const name = plan.cues[fork.index].name;
      direction.append(
        el(
          "p",
          null,
          `${name} needs ${fork.left} more min. Only cover cues can run until ${until}.`,
        ),
        option("wait"),
        ...fork.covers.map(option),
        option("cut"),
      );
    } else if (pending) {
      const name = plan.cues[fork.index].name;
      const advice = fork.covers.length
        ? "Wait, cut or bring a cover cue forward."
        : "Wait, cut or edit a later cue to cover the hold.";
      direction.append(
        el("p", null, `At ${clock(fork.time)}, ${name} has to stop. ${advice}`),
        button(
          "Jump to decision →",
          () => {
            stop();
            move(fork.time);
            direction.querySelector(".option").focus();
          },
          "text jump",
        ),
      );
    } else {
      const text = fork
        ? decision(score) + ` · ${waited} min waiting.`
        : minutes
          ? "All affected cues can run, or the hold misses the show."
          : "Every cue can run as planned.";
      direction.append(el("p", null, text));
      if (fork)
        direction.append(
          button(
            "Try another choice",
            () => {
              change({ take: { plan, choice: null }, ghost: state.take, now: fork.time });
              direction.querySelector(".option").focus();
            },
            "secondary",
          ),
        );
    }
    if (!atFork()) {
      const shorter = button(
        "−5",
        () => revise({ ...plan, minutes: Math.max(0, minutes - 5) }),
        "quiet",
        "Shorten hold by five minutes",
      );
      const longer = button(
        "+5",
        () => revise({ ...plan, minutes: Math.min(1440, minutes + 5) }),
        "quiet",
        "Lengthen hold by five minutes",
      );
      shorter.disabled = !minutes;
      longer.disabled = minutes === 1440;
      direction.append(el("div", "adjust", el("small", null, "Hold minutes"), shorter, longer));
    }
  }

  function cues() {
    const { plan, parts } = score;
    const heading = el(
      "div",
      "row",
      el("h2", null, "Cue list"),
      el("small", null, score.pending ? "If you wait" : "This take"),
      button("+ Cue", () => editCue(plan.cues.length), "text", "Add cue"),
    );
    order.replaceChildren(heading);
    for (const part of parts) {
      const i = part.index;
      const item = plan.cues[i];
      const description = el(
        "span",
        "cue-name",
        call(score, part),
        item?.cover ? el("small", "cover", "Cover") : null,
      );
      const row = button(
        description,
        () => (item ? editCue(i) : editHold()),
        "cue",
        item ? `Edit ${item.name} at ${clock(part.start)}` : "Edit hold",
      );
      row.prepend(
        el("time", null, clock(part.start)),
        el("span", "number " + color(i), i == null ? "Ⅱ" : String(i + 1)),
      );
      row.setAttribute(
        "aria-description",
        `${call(score, part)} for ${part.end - part.start} minutes. ${item?.cover ? "Can cover a hold." : ""}`,
      );
      row.append(el("small", null, `${part.end - part.start}m`));
      order.append(row);
    }
    if (score.choice === "cut") {
      order.append(button(decision(score), () => editCue(score.fork.index), "quiet cut"));
    }
  }

  function draw() {
    stop();
    score = run(state.take);
    ghost = state.ghost && run(state.ghost);
    undo.disabled = !past.length;
    redo.disabled = !future.length;
    title.textContent = score.plan.name;
    tape();
    instructions();
    drawSweep();
    cues();
    paint();
  }

  draw();
}
