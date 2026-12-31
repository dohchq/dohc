// Use show-local minutes, including after midnight. Playback never reads the wall clock.
export function clock(minute) {
  const digits = (n) => String(n).padStart(2, "0");
  const days = Math.floor(minute / 1440);
  return `${digits(Math.floor(minute / 60) % 24)}:${digits(minute % 60)}${days ? " +" + days : ""}`;
}

export function margin(minutes) {
  if (!minutes) return "On time";
  return minutes > 0 ? `${minutes} min spare` : `${-minutes} min over`;
}

export const pier = {
  name: "Lanterns on the pier",
  start: 18 * 60 + 45,
  limit: 19 * 60 + 45,
  hold: "Ferry crossing",
  at: 18 * 60 + 57,
  minutes: 14,
  cues: [
    {
      name: "Light the pier",
      minutes: 6,
      cover: true,
      note: "Ushers lead the audience down the jetty.",
    },
    {
      name: "Keeper’s tale",
      minutes: 14,
      cover: false,
      note: "Mara marks her page if the engines drown her out.",
    },
    {
      name: "Shadow ballet",
      minutes: 10,
      cover: true,
      note: "Backlight the paper boats. Dancers follow the lamp.",
    },
    {
      name: "Harbour choir",
      minutes: 17,
      cover: false,
      note: "Two taps from Mara, then voices from the balcony.",
    },
    {
      name: "Lantern parade",
      minutes: 9,
      cover: true,
      note: "House lights up. Lead everyone back to shore.",
    },
  ],
};

// Blank shows accept a pasted running order. Only a trailing duration with a
// unit counts, so titles like "Act 2" survive.
export function parseCues(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = line.match(/^(.+?)\s+(\d+)\s*(?:m|min|minutes?)$/i);
      return {
        name: match ? match[1].trim() : line,
        minutes: match ? Number(match[2]) : 10,
        cover: false,
        note: "",
      };
    });
}

// Shade every possible minute when simply waiting would miss the deadline.
// For a blocked cue [start, end), a hold must begin before end and stretch
// past start plus all the spare time. Merge overlaps for one compact strip.
export function holdMap(plan) {
  const finish = plan.cues.reduce((time, c) => time + c.minutes, plan.start);
  const last = Math.max(plan.at, Math.min(finish, plan.start + 1439));
  const spare = plan.limit - finish;
  const late = [];
  if (spare < 0) return { last, late: [[plan.start, last + 1]] };
  if (plan.minutes <= spare) return { last, late };
  let time = plan.start;
  for (const cue of plan.cues) {
    const start = time;
    time += cue.minutes;
    if (cue.cover) continue;
    const from = Math.max(plan.start, start + spare - plan.minutes + 1);
    if (from > last) break;
    const until = Math.min(time, last + 1);
    const previous = late.at(-1);
    if (previous && previous[1] >= from) previous[1] = until;
    else late.push([from, until]);
  }
  return { last, late };
}

// One fixed interval can stop a cue part way through. A cover moves once
// (it isn't copied). After the decision, any remaining conflict means waiting.
export function run({ plan, choice }) {
  const end = plan.at + plan.minutes;
  const parts = [];
  let time = plan.start;
  let fork = null;
  function play(index, duration, kind) {
    if (duration <= 0) return;
    parts.push({ index, kind, start: time, end: time + duration });
    time += duration;
  }
  for (const [index, cue] of plan.cues.entries()) {
    if (fork && choice === index) continue;
    let left = cue.minutes;
    if (!cue.cover && plan.minutes && time < end && time + left > plan.at) {
      const before = Math.max(0, plan.at - time);
      play(index, before, "play");
      left -= before;
      if (!fork) {
        const covers = plan.cues.flatMap((item, i) => (i > index && item.cover ? [i] : []));
        fork = { time, index, left, covers };
        if (choice === "cut") continue;
        if (covers.includes(choice)) play(choice, plan.cues[choice].minutes, "cover");
      }
      play(null, end - time, "wait");
    }
    play(index, left, left === cue.minutes ? "play" : "resume");
  }
  if (
    choice != null &&
    (!fork || (choice !== "wait" && choice !== "cut" && !fork.covers.includes(choice)))
  ) {
    throw new Error("This response is unavailable.");
  }
  const waited = parts.reduce(
    (n, part) => n + (part.kind === "wait" ? part.end - part.start : 0),
    0,
  );
  const pending = !!fork && choice == null;
  return {
    plan,
    parts,
    choice,
    fork,
    waited,
    pending,
    finish: time,
    stop: pending ? fork.time : time,
  };
}

export function call(score, part) {
  if (!part) return "Finished";
  if (part.kind === "wait") return "Hold · " + score.plan.hold;
  const lead =
    part.kind === "cover" ? "Bring forward · " : part.kind === "resume" ? "Resume · " : "";
  return lead + score.plan.cues[part.index].name;
}

export function decision(score) {
  if (!score.fork) return "No interruption";
  if (score.pending) return "Decision open";
  if (score.choice === "wait") return "Wait it out";
  if (score.choice === "cut") {
    const { index, left } = score.fork;
    const cue = score.plan.cues[index];
    return (left === cue.minutes ? "Skip " : "End ") + cue.name + ` · cut ${left} min`;
  }
  return "Bring forward " + score.plan.cues[score.choice].name;
}

export function sheet(score, ghost, note) {
  const { plan, parts, finish, fork } = score;
  const lines = [
    `${plan.name} — rehearsal only`,
    `Start ${clock(plan.start)} · Finish by ${clock(plan.limit)}`,
    plan.minutes
      ? `Possible hold · ${plan.hold} (${clock(plan.at)}–${clock(plan.at + plan.minutes)}). Only cover cues can run.`
      : "No hold scheduled.",
    "",
  ];
  if (note) lines.push("Take note · " + note, "");
  if (fork) lines.push(`${clock(fork.time)} decision — ${decision(score)}`, "");
  if (score.pending) lines.push("Provisional times below assume we wait.", "");
  for (const part of parts) {
    const cueNote = plan.cues[part.index]?.note;
    lines.push(`${clock(part.start)}–${clock(part.end)}  ${call(score, part)}`);
    if (cueNote) lines.push("  " + cueNote);
  }
  lines.push(`${clock(finish)}  Finish · ${margin(plan.limit - finish)}`);
  if (ghost) {
    lines.push(
      "",
      `Compared with ${ghost.plan.name} · ${decision(ghost)}`,
      `Finish ${clock(ghost.finish)} · ${margin(ghost.plan.limit - ghost.finish)}`,
    );
  }
  return lines.join("\n");
}
