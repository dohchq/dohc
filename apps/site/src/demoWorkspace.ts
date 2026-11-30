export const DEMO_WORKSPACE_NAME = "Lisbon trip";

export type DemoPage = { path: string; markdown: string };

export const DEMO_PAGES: readonly DemoPage[] = [
  {
    path: "Trip plan.md",
    markdown: `---
title: Trip plan
icon: 🧳
---
Five of us, four days in Portugal, May 14 to 17. Who is coming and where they sleep is in Guests. Sam's agent made the Trip planner app from it.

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
Shared costs, split evenly. The [[Trip plan]] has the bookings.

| Item | Cost | Paid by |
| --- | --- | --- |
| Alfama flat, 3 nights | €540 | You |
| Sintra cottage, 1 night | €180 | Priya |
| Pena Palace tickets | €100 | Jonas |

Each person's share is €164.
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

export const GUESTS_AUTOMATIONS_PATH = "guests/automations.yaml";
export const GUESTS_AUTOMATIONS = `version: 1
automations:
  - id: deposit-paid
    name: Tell bookings about a deposit
    when:
      field-changed: Paid
      to: true
    do:
      - post: "{record.Name} paid the deposit."
        group: bookings
`;

/**
 * What GUESTS_AUTOMATIONS says, for the demo to run. A test reads the file
 * with dohc's parser and checks it says the same.
 */
export const DEMO_AUTOMATIONS = [
  {
    datasetPath: "guests/dataset.json",
    path: GUESTS_AUTOMATIONS_PATH,
    id: "deposit-paid",
    name: "Tell bookings about a deposit",
    field: "Paid",
    to: true,
    post: "{record.Name} paid the deposit.",
    group: "bookings",
  },
] as const;
