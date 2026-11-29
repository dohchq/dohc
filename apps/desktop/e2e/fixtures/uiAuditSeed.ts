import { planNewApp } from "@dohc/workspace-core/app-source";

const TRIP = `# Trip to Kyoto

Five days in late March, timed for the first cherry blossoms. Budget lives in [[Budget]] and the day plan is in the [itinerary Collection](Itinerary/).

## Who is coming

- Ana, flying from Manila on the 24th
- Ben and Joy, arriving the 25th by Shinkansen from Tokyo
- Me, already in Osaka for work

## Open questions

1. Do we book the ryokan in Arashiyama for two nights or three?
2. Is the Fushimi Inari night walk worth losing a morning?
3. Who holds the shared JR passes?

## Things to book

- [x] Flights for Ana
- [x] Ryokan deposit
- [ ] Kaiseki dinner on the 26th
- [ ] Tea ceremony in Uji
- [ ] Rental bikes for the Philosopher's Path

> Joy: "If it rains on the 27th we swap Nara and the Kyoto National Museum."

See also [[Packing list]] and the [Japan Rail site](https://www.japanrail.com).
`;

export const BUDGET = `# Budget

| Item | Per person | Total |
| --- | --- | --- |
| Ryokan, 3 nights | ¥42,000 | ¥168,000 |
| JR pass, 7 days | ¥50,000 | ¥200,000 |
| Food | ¥25,000 | ¥100,000 |
| Activities | ¥12,000 | ¥48,000 |

We split everything four ways. Ana pays the ryokan; Ben covers rail.
`;

const PACKING = `# Packing list

- Rain jacket
- Comfortable walking shoes
- IC card (Suica or ICOCA)
- Portable charger
- Small towel for onsen
- Cash in small notes, many temples do not take cards
`;

function libraryNotes(): string {
  const lines = [
    "# Field notes: building a neighborhood library",
    "",
    "These notes collect what we learned running the little free library on Calle Real for a year: what people took, what they left, and what broke.",
    "",
  ];
  for (let month = 1; month <= 9; month++) {
    lines.push(
      `## Month ${month}`,
      "",
      `In month ${month} we restocked ${10 + month * 3} books and lost ${month % 3} to rain. The children's shelf emptied first again, so we moved it to eye level for younger readers and added a second bin by the bench.`,
      "",
      "- Most borrowed: picture books, cookbooks, and paperback thrillers",
      "- Least borrowed: textbooks older than ten years",
      `- New volunteers: ${month % 4}`,
      "",
    );
    if (month % 3 === 0) {
      lines.push(
        "```js",
        `const restocked = ${10 + month * 3};`,
        "console.log(`Restocked ${restocked} books`);",
        "```",
        "",
      );
    }
    if (month % 2 === 0) {
      lines.push(
        `> A neighbor wrote in the notebook: "Thank you for the Murakami. I left two Le Guins."`,
        "",
      );
    }
  }
  return lines.join("\n");
}

const WEEKLY_SYNC = `# Weekly sync, 20 November

**Present:** Ana, Ben, Joy

## Decisions

- Move the launch to 3 December
- Joy owns the signup form copy

## Follow-ups

- [ ] Ben: draft the volunteer schedule
- [ ] Ana: confirm the venue deposit
`;

const ITINERARY = `version: 1
name: Itinerary
fields:
  Name:
    type: text
  Day:
    type: date
  Status:
    type: select
    options: [Idea, Booked, Done]
    colors:
      Idea: amber
      Booked: teal
  Area:
    type: select
    options: [Arashiyama, Higashiyama, Gion, Uji, Nara, Fushimi]
  Cost:
    type: number
  Booked by:
    type: text
  Link:
    type: url
views:
  - name: Table
    kind: table
  - name: Board
    kind: board
    groupBy: Status
  - name: Calendar
    kind: calendar
    dateField: Day
`;

const STOPS: Array<[string, string, string, string, number, string]> = [
  ["Bamboo grove at sunrise", "2026-03-25", "Booked", "Arashiyama", 0, "Joy"],
  ["Tenryu-ji garden", "2026-03-25", "Idea", "Arashiyama", 500, "Joy"],
  ["Ryokan check-in", "2026-03-25", "Booked", "Arashiyama", 42000, "Ana"],
  ["Philosopher's Path by bike", "2026-03-26", "Idea", "Higashiyama", 1500, "Ben"],
  ["Kaiseki dinner", "2026-03-26", "Idea", "Gion", 18000, "Ana"],
  ["Kiyomizu-dera", "2026-03-26", "Done", "Higashiyama", 400, "Ben"],
  ["Tea ceremony", "2026-03-27", "Booked", "Uji", 3500, "Joy"],
  ["Byodo-in", "2026-03-27", "Idea", "Uji", 700, "Joy"],
  ["Nara deer park", "2026-03-28", "Idea", "Nara", 0, "Ben"],
  ["Todai-ji", "2026-03-28", "Idea", "Nara", 600, "Ben"],
  ["Fushimi Inari night walk", "2026-03-28", "Done", "Fushimi", 0, "Ana"],
  ["Nishiki market lunch", "2026-03-29", "Idea", "Gion", 3000, "Ana"],
  ["Gion evening stroll", "2026-03-29", "Booked", "Gion", 0, "Joy"],
];

export const ITINERARY_MONTH = "March 2026";

export const APP_ROOT = "trip-planner";

const app = planNewApp({ appRoot: APP_ROOT, folder: "missing" });
if (!app.ok) throw new Error(app.reason);

export const uiAuditSeed = [
  { path: "Trip to Kyoto.md", contents: TRIP },
  { path: "Budget.md", contents: BUDGET },
  { path: "Packing list.md", contents: PACKING },
  { path: "Library field notes.md", contents: libraryNotes() },
  { path: "Meeting notes/2026-11-20 Weekly sync.md", contents: WEEKLY_SYNC },
  { path: "Itinerary/collection.yaml", contents: ITINERARY },
  ...STOPS.map(([name, day, status, area, cost, by]) => ({
    path: `Itinerary/${name.replace(/'/g, "")}.md`,
    contents: `---\nName: "${name}"\nDay: ${day}\nStatus: ${status}\nArea: ${area}\nCost: ${cost}\nBooked by: ${by}\n---\n\nNotes about ${name}.\n`,
  })),
  ...app.files.map((file) => ({ path: file.path, contents: file.content })),
];
