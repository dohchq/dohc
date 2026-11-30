export const DEMO_WORKSPACE_NAME = "Lisbon trip";

export type DemoPage = { path: string; markdown: string };

export const DEMO_PAGES: readonly DemoPage[] = [
  {
    path: "Trip plan.md",
    markdown: `---
title: Trip plan
icon: 🧳
---
Five of us, four days in Portugal, May 14 to 17. Who is coming is in Guests, what we've booked is in Bookings, and shared costs are in Expenses. Sam's agent made the Trip planner and Settle up apps from them.

## Days

Old town on [[Day 1 - Lisbon]], palaces on [[Day 2 - Sintra]], and the river on [[Day 3 - Belém]].

## Still to do

- [x] Book the Alfama flat
- [ ] Book the Sintra cottage for the 15th
- [ ] Ask Mei which day she lands
- [ ] Settle the deposits in [[Budget]]
`,
  },
  {
    path: "Days/Day 1 - Lisbon.md",
    markdown: `---
title: Day 1 - Lisbon
icon: 🚋
---
Everyone who lands on the 14th meets at the Alfama flat.

## Plan

- Tram 28 from Martim Moniz, before the queue builds
- Miradouro de Santa Luzia at sunset
- Dinner at a tasca near the flat. Sam is booking for six.

> [!note] Getting in
> The key box code is in the chat with the host. Ask Sam.
`,
  },
  {
    path: "Days/Day 2 - Sintra.md",
    markdown: `---
title: Day 2 - Sintra
icon: 🏰
---
Train from Rossio, 40 minutes. Priya and Jonas stay over at the cottage.

## Plan

- Pena Palace, timed entry at 10:00
- Lunch in the old town
- Quinta da Regaleira in the afternoon

| Ticket | Price | Booked |
| --- | --- | --- |
| Pena Palace | €20 | Yes |
| Regaleira | €15 | No |
`,
  },
  {
    path: "Days/Day 3 - Belém.md",
    markdown: `---
title: Day 3 - Belém
icon: 🥐
---
A slow day by the river before Mei arrives.

- Pastéis de Belém before 9:00
- Jerónimos Monastery
- MAAT, then the walk back along the water
`,
  },
  {
    path: "Budget.md",
    markdown: `---
title: Budget
icon: 💶
---
Add each shared cost to Expenses as you pay it. Settle up works out who owes whom, so nobody keeps a spreadsheet.

- Rooms and tickets are split between everyone who uses them.
- Groceries are split between whoever is in the flat that night.
- We settle up on the last evening. The [[Trip plan]] has the bookings.
`,
  },
  {
    path: "Packing list.md",
    markdown: `---
title: Packing list
icon: 🎒
---
- [x] Passport
- [ ] Walking shoes for the hills
- [ ] A light jacket for Sintra
- [ ] Plug adapter
`,
  },
];

export const DEMO_PINNED_PAGES = ["Trip plan.md"];

/** Each Collection's automations.yaml, as Explorer lists it. */
export const DEMO_AUTOMATION_FILES: ReadonlyArray<{ path: string; text: string }> = [
  {
    path: "guests/automations.yaml",
    text: `version: 1
automations:
  - id: deposit-paid
    name: Tell bookings about a deposit
    when:
      field-changed: Paid
      to: true
    do:
      - post: "{record.Name} paid the deposit."
        group: bookings
`,
  },
  {
    path: "bookings/automations.yaml",
    text: `version: 1
automations:
  - id: booked
    name: Tell the trip about a booking
    when:
      field-changed: Status
      to: Booked
    do:
      - post: "{record.What} is booked."
        group: lisbon-trip
`,
  },
];

/**
 * What DEMO_AUTOMATION_FILES say, for the demo to run. A test reads each file
 * with dohc's parser and checks it says the same.
 */
export const DEMO_AUTOMATIONS = [
  {
    datasetPath: "guests/dataset.json",
    path: "guests/automations.yaml",
    id: "deposit-paid",
    name: "Tell bookings about a deposit",
    field: "Paid",
    to: true,
    post: "{record.Name} paid the deposit.",
    group: "bookings",
  },
  {
    datasetPath: "bookings/dataset.json",
    path: "bookings/automations.yaml",
    id: "booked",
    name: "Tell the trip about a booking",
    field: "Status",
    to: "Booked",
    post: "{record.What} is booked.",
    group: "lisbon-trip",
  },
] as const;
