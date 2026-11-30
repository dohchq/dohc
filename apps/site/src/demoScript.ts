import type { TransactionalInvoke } from "../../desktop/src/renderer/TransactionalCollectionPage";
import { postDemoMessage, type DemoPerson } from "./demoChat";
import {
  BOOKINGS,
  EXPENSES,
  GUESTS,
  demoFieldId,
  demoOperationId,
  type DemoCollection,
  type DemoRecord,
} from "./demoCollection";
import {
  getDemoState,
  playDemoMoment,
  withCollectionWrite,
  withFileMoment,
  type DemoState,
} from "./demoStore";

type Json = TransactionalInvoke["input"];

const TRIP_GROUP = "channel-trip";
const TRAIN_EXPENSE = "Train to Sintra";
const SAM_ASKS = "Asked my agent to find us a morning train to Sintra.";
const DAY_2 = "Days/Day 2 - Sintra.md";
const DAY_2_TRAIN = "Train from Rossio, 40 minutes.";
const TRAIN_PAGE = "Days/Sintra train.md";
const TRAIN_MARKDOWN = `---
title: Sintra train
icon: 🚆
---
From Rossio to Sintra on Saturday 15 May. Tickets are €2.40 each way, bought at the station.

| Leaves Rossio | Arrives Sintra |
| --- | --- |
| 08:11 | 08:50 |
| 08:41 | 09:20 |
| 09:11 | 09:50 |

The 08:41 leaves time to walk up for the 10:00 Pena entry.
`;

function recordWhere(
  state: DemoState,
  collection: DemoCollection,
  field: string,
  value: Json,
): DemoRecord | undefined {
  const fieldId = demoFieldId(collection, field);
  return state.records[collection.path]?.find((record) => record.values[fieldId] === value);
}

function valuesByName(collection: DemoCollection, values: Record<string, Json>) {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [demoFieldId(collection, name), value]),
  );
}

function edit(
  state: DemoState,
  collection: DemoCollection,
  record: DemoRecord,
  values: Record<string, Json>,
  author: DemoPerson,
): DemoState {
  return withCollectionWrite(
    state,
    collection.path,
    demoOperationId(collection, "edit"),
    { id: record.id, expectedVersion: record.version, values: valuesByName(collection, values) },
    { author },
  ).state;
}

function threadOpening(state: DemoState, body: string): string | undefined {
  const opening = state.chat.messages.find(
    (message) =>
      message.body === body &&
      state.chat.messages.find((each) => each.threadId === message.threadId) === message,
  );
  return opening?.threadId;
}

function say(
  state: DemoState,
  to: { threadId: string } | { channelId: string },
  author: DemoPerson,
  body: string,
): DemoState {
  return { ...state, chat: postDemoMessage(state.chat, to, author, body, Date.now()).chat };
}

/**
 * What the sample teammates do while a visitor watches, in order. Each moment
 * is an ordinary change by a named person, so it reaches History, Chats, the
 * Collections, any open app, and the Graph. One whose target the visitor
 * already changed returns null and is skipped.
 */
export const DEMO_MOMENTS: ReadonlyArray<(state: DemoState) => DemoState | null> = [
  // Mei books her train and takes the last bed in the flat.
  (state) => {
    const mei = recordWhere(state, GUESTS, "Name", "Mei");
    const thread = threadOpening(state, "Landing 9:40 on Saturday. Anyone else on that flight?");
    // Skipped once the visitor has changed Mei's room or note.
    if (
      !mei ||
      mei.values[demoFieldId(GUESTS, "Room")] !== "Not booked" ||
      mei.values[demoFieldId(GUESTS, "Note")] !== "Joins for the weekend" ||
      !thread
    )
      return null;
    const moved = edit(
      state,
      GUESTS,
      mei,
      { Room: "Alfama flat", Note: "Train in Sunday 8:15" },
      "mei",
    );
    return say(
      moved,
      { threadId: thread },
      "mei",
      "Booked! Sunday train, in at 8:15. I've put myself in the flat.",
    );
  },
  // Priya books the cottage, and the Bookings automation tells the trip.
  (state) => {
    const cottage = recordWhere(state, BOOKINGS, "What", "Sintra cottage, 1 night");
    if (!cottage || cottage.values[demoFieldId(BOOKINGS, "Status")] !== "Idea") return null;
    return edit(state, BOOKINGS, cottage, { Status: "Booked" }, "priya");
  },
  // Jonas adds the train tickets in Settle up.
  (state) => {
    if (recordWhere(state, EXPENSES, "What", TRAIN_EXPENSE)) return null;
    return withCollectionWrite(
      state,
      EXPENSES.path,
      demoOperationId(EXPENSES, "create"),
      {
        values: valuesByName(EXPENSES, {
          What: TRAIN_EXPENSE,
          Amount: 24,
          "Paid by": "Jonas",
          "Split between": ["You", "Sam", "Priya", "Jonas", "Mei"],
        }),
      },
      { author: "jonas", app: "Settle up" },
    ).state;
  },
  (state) => say(state, { channelId: TRIP_GROUP }, "sam", SAM_ASKS),
  // Sam's agent answers, writes the times down, and links them from Day 2.
  (state) => {
    const thread = threadOpening(state, SAM_ASKS);
    if (!thread || state.pages[TRAIN_PAGE] !== undefined) return null;
    let next = withFileMoment(
      { ...state, pages: { ...state.pages, [TRAIN_PAGE]: TRAIN_MARKDOWN } },
      TRAIN_PAGE,
      "write",
      "sam-agent",
      "Wrote down the Sintra trains",
    );
    // Day 2 gains the link only while it still plans the train.
    const day2 = next.pages[DAY_2];
    const linked = day2?.includes(DAY_2_TRAIN) === true;
    if (linked) {
      next = withFileMoment(
        {
          ...next,
          pages: {
            ...next.pages,
            [DAY_2]: day2!.replace(DAY_2_TRAIN, `${DAY_2_TRAIN} Times are in [[Sintra train]].`),
          },
        },
        DAY_2,
        "write",
        "sam-agent",
        "Linked the Sintra trains",
      );
    }
    return say(
      next,
      { threadId: thread },
      "sam-agent",
      `The 08:41 from Rossio gets in at 09:20, in time for the 10:00 Pena entry. The times are in @[${TRAIN_PAGE}]${linked ? ", linked from Day 2" : ""}.`,
    );
  },
];

const FIRST_MS = 6_000;
const GAP_MS = 9_000;
const RETRY_MS = 1_500;

/**
 * Plays the moments this browser has not seen, a few seconds apart, whenever
 * `ready` says the visitor is watching and not in the middle of a change.
 */
export function startDemoMoments(ready: () => boolean): () => void {
  let timer = 0;
  const next = (delay: number) => {
    timer = window.setTimeout(tick, delay);
  };
  const tick = () => {
    const index = getDemoState().played;
    if (index >= DEMO_MOMENTS.length) return;
    if (!ready()) return next(RETRY_MS);
    playDemoMoment(index, DEMO_MOMENTS[index]!);
    next(GAP_MS);
  };
  next(FIRST_MS);
  return () => window.clearTimeout(timer);
}
