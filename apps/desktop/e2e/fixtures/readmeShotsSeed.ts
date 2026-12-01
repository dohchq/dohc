import type { WorkspaceFileWrite } from "../helpers/workspace";

// Every name in this workspace is made up.

const note = (path: string, title: string, body: string): WorkspaceFileWrite => ({
  path,
  contents: `# ${title}\n\n${body.trim()}\n`,
});

const HUBS = [
  note(
    "Charity Open.md",
    "Charity Open",
    `
Our autumn pickleball open raises money for the [[Riverside Food Bank]].
Sixteen players, double elimination, two courts. The bracket runs in the tournament app.

- [[Schedule]] and [[Venue]]
- [[Budget]] and [[Sponsors]]
- [[Volunteers]] and [[Food and drinks]]
- [[Signage]] and [[Weather plan]]
- [[Prizes]]
`,
  ),
  note(
    "planning/Schedule.md",
    "Schedule",
    `
Check-in opens at 8:00. First serve at 9:00 on both courts.
Volunteer shifts follow [[Volunteers]]. Lunch from [[Food and drinks]] at 12:30.
If it rains, switch to the [[Weather plan]]. Finals start at 15:00, then [[Prizes]].
`,
  ),
  note(
    "planning/Venue.md",
    "Venue",
    `
Riverside Park courts 3 and 4, booked through the parks office.
Parking and the check-in table are on [[Court layout]]. Rain backup is in [[Weather plan]].
`,
  ),
  note(
    "planning/Budget.md",
    "Budget",
    `
Entry fees cover court hire and balls. [[Sponsors]] cover food, prizes, and printing.
Everything left over goes to the [[Riverside Food Bank]].
Costs: [[Venue]], [[Food and drinks]], [[Signage]], [[Prizes]].
`,
  ),
  note(
    "planning/Volunteers.md",
    "Volunteers",
    `
We need two scorekeepers per court, one person at check-in, and one runner.
Scorekeepers read [[Scorekeeping guide]]. Shifts are in [[Schedule]].
`,
  ),
  note(
    "planning/Food and drinks.md",
    "Food and drinks",
    `
Sandwiches and fruit from the bakery on Elm Street. Water at both courts.
Paid from [[Budget]]. Sponsored by [[Corner Bakery]].
`,
  ),
  note(
    "planning/Signage.md",
    "Signage",
    `
Court numbers, a bracket board, and sponsor banners. Print by Thursday.
Banner sizes follow [[Court layout]]. Sponsor logos from [[Sponsors]].
`,
  ),
  note(
    "planning/Weather plan.md",
    "Weather plan",
    `
If rain is forecast above 60%, move to the school gym. Tell players by 7:00.
Update [[Schedule]] and [[Venue]] notes the night before.
`,
  ),
  note(
    "planning/Prizes.md",
    "Prizes",
    `
Paddles for the winner and runner-up, a gift card for the best rally.
Donated by [[Sponsors]]. Handed out after the finals in [[Schedule]].
`,
  ),
  note(
    "planning/Court layout.md",
    "Court layout",
    `
Court 3 by the gate, court 4 by the trees. Check-in under the shelter.
Banners from [[Signage]] go on the south fence.
`,
  ),
  note(
    "Riverside Food Bank.md",
    "Riverside Food Bank",
    `
Our charity partner this year. They will bring a stall to the [[Charity Open]].
`,
  ),
];

const CLUB = [
  note(
    "club/Scorekeeping guide.md",
    "Scorekeeping guide",
    `
Rally scoring to 11, win by 2, best of three. Call the score before each serve.
Used by [[Volunteers]] at the [[Charity Open]]. See also [[Court etiquette]].
`,
  ),
  note(
    "club/Court etiquette.md",
    "Court etiquette",
    `
Wait for a rally to end before crossing a court. Call your own lines.
From the [[Members handbook]].
`,
  ),
  note(
    "club/Members handbook.md",
    "Members handbook",
    `
Weekly play, [[Court etiquette]], the [[Coaching clinic]], and [[Equipment]].
`,
  ),
  note(
    "club/Coaching clinic.md",
    "Coaching clinic",
    `
Saturday mornings for new players. Paddles from [[Equipment]].
`,
  ),
  note(
    "club/Equipment.md",
    "Equipment",
    `
Twelve loaner paddles, two ball buckets, and the portable nets for the [[Charity Open]].
`,
  ),
];

const MEETINGS = [
  ["2026-09-03", "Kickoff", ["Charity Open", "Budget", "Venue", "Riverside Food Bank"]],
  ["2026-09-17", "Sponsors call", ["Sponsors", "Budget", "Prizes", "Signage"]],
  ["2026-10-01", "Volunteer briefing", ["Volunteers", "Scorekeeping guide", "Schedule"]],
  ["2026-10-08", "Venue walk", ["Venue", "Court layout", "Weather plan", "Signage"]],
  ["2026-10-15", "Final check", ["Schedule", "Food and drinks", "Prizes", "Volunteers"]],
] as const;

const MEETING_NOTES = MEETINGS.map(([date, title, links]) =>
  note(
    `meetings/${date} ${title}.md`,
    `${title}, ${date}`,
    `
Notes from the ${title.toLowerCase()}.

${links.map((link) => `- Follow up on [[${link}]]`).join("\n")}
`,
  ),
);

const SPONSORS_YAML = `version: 1
name: Sponsors
fields:
  Status:
    type: select
    options:
      - Asked
      - Confirmed
      - Paid
  Amount:
    type: number
  Covers:
    type: text
`;

const SPONSORS = [
  ["Corner Bakery", "Paid", 300, "Lunch"],
  ["Northside Sports", "Confirmed", 500, "Prizes"],
  ["Riverside Print Shop", "Paid", 150, "Signage"],
  ["Green Valley Dental", "Confirmed", 250, "Balls"],
  ["Elm Street Cafe", "Asked", 100, "Coffee"],
  ["Harbor Credit Union", "Confirmed", 400, "Court hire"],
] as const;

const SPONSOR_RECORDS = SPONSORS.map(([name, status, amount, covers]) => ({
  path: `Sponsors/${name}.md`,
  contents: `---
Status: ${status}
Amount: ${amount}
Covers: ${covers}
---

# ${name}

Covers ${covers.toLowerCase()} for the [[Charity Open]]. Tracked in [[Budget]].
`,
}));

const ROSTER_YAML = `version: 1
name: Roster
fields:
  Role:
    type: select
    options:
      - Scorekeeper
      - Check-in
      - Runner
      - Setup
  Shift:
    type: select
    options:
      - Morning
      - Afternoon
`;

const ROSTER = [
  ["Ana Reyes", "Scorekeeper", "Morning"],
  ["Ben Okafor", "Scorekeeper", "Morning"],
  ["Chen Wei", "Scorekeeper", "Afternoon"],
  ["Dana Brooks", "Scorekeeper", "Afternoon"],
  ["Eli Navarro", "Check-in", "Morning"],
  ["Fatima Khan", "Check-in", "Afternoon"],
  ["Gus Larsen", "Runner", "Morning"],
  ["Hana Ito", "Runner", "Afternoon"],
  ["Ivan Petrov", "Setup", "Morning"],
  ["Jo Mendes", "Setup", "Morning"],
] as const;

const GUIDE: Record<string, string> = {
  Scorekeeper: "Scorekeeping guide",
  "Check-in": "Schedule",
  Runner: "Food and drinks",
  Setup: "Court layout",
};

const ROSTER_RECORDS = ROSTER.map(([name, role, shift]) => ({
  path: `Roster/${name}.md`,
  contents: `---
Role: ${role}
Shift: ${shift}
---

# ${name}

${role}, ${shift.toLowerCase()} shift. Reads [[${GUIDE[role]}]] before the day. On the [[Volunteers]] list.
`,
}));

const EVENTS = [
  note(
    "events/Spring Social 2026.md",
    "Spring Social 2026",
    `
Round robin and a potluck. Lessons we kept for the [[Charity Open]]: more water, earlier check-in.
Used the [[Equipment]] nets and the [[Court etiquette]] sheet.
`,
  ),
  note(
    "events/Summer Ladder 2026.md",
    "Summer Ladder 2026",
    `
Eight weeks of ladder matches. Scored with the [[Scorekeeping guide]].
Top players were invited to the [[Charity Open]].
`,
  ),
  note(
    "events/Junior Clinic.md",
    "Junior Clinic",
    `
A free morning for kids, run with the [[Coaching clinic]] coaches. Paddles from [[Equipment]].
`,
  ),
];

const WEEKLY = Array.from({ length: 8 }, (_, index) => {
  const week = 40 + index;
  const topic = ["Court etiquette", "Equipment", "Coaching clinic", "Members handbook"][index % 4]!;
  return note(
    `weekly/2026-W${week}.md`,
    `Week ${week} play`,
    `
Open play on Tuesday and Thursday. This week: [[${topic}]].
${index >= 4 ? "Reminder about the [[Charity Open]] sign-ups." : ""}
`,
  );
});

export const readmeShotsSeed: WorkspaceFileWrite[] = [
  ...HUBS,
  ...CLUB,
  ...MEETING_NOTES,
  ...EVENTS,
  ...WEEKLY,
  { path: "Roster/collection.yaml", contents: ROSTER_YAML },
  ...ROSTER_RECORDS,
  { path: "Sponsors/collection.yaml", contents: SPONSORS_YAML },
  ...SPONSOR_RECORDS,
  note(
    "planning/Sponsors.md",
    "Sponsors",
    `
The Sponsors Collection tracks who has confirmed and paid. Totals feed the [[Budget]].
`,
  ),
];

export const readmeShotsChats = [
  {
    title: "Rain on Saturday?",
    body: "Forecast says 40%. Keeping the plan.",
    attach: ["planning/Weather plan.md", "planning/Schedule.md"],
  },
  {
    title: "Banner proofs",
    body: "Proofs are in. Logos look right.",
    attach: ["planning/Signage.md", "planning/Court layout.md"],
  },
  {
    title: "Scorekeeper shifts",
    body: "Two more people for court 4, please.",
    attach: ["planning/Volunteers.md", "club/Scorekeeping guide.md"],
  },
  {
    title: "Lunch order",
    body: "Final count is 40.",
    attach: ["planning/Food and drinks.md", "planning/Budget.md"],
  },
];
