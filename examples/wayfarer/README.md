# Wayfarer

A local trip planner for the moment a train is late or rain rolls in. Try a different route, check it against your tickets, and keep or discard it. The sample is a three-day Kyoto trip, 14–16 May 2027. The places are real. The arrangements, visit windows, notes and travel allowances are examples. Nothing here checks live conditions or changes a reservation.

## Open it in dohc

Copy `wayfarer/app/` and `wayfarer/list/` into a local home, keeping both paths from the home root. Add **Wayfarer** (`wayfarer/app`) to a private canvas. Review **Travel plans** (`wayfarer/list/dataset.json`) and the **Read travel plans** and **Save or undo an itinerary** actions in App access. Approve and open if those match your intent.

The app works alone. For a travel canvas, put your own confirmations or a page with arrival instructions beside it. Compare the date, address, arrival cutoff and time with each locked stop. There is no automated connection. Keep the underlying Collection in the Library. Its rows hold versioned itineraries, not a second view to add to the canvas. Removing the widget or settling the canvas leaves the Collection and separate files intact.

## Try the first day

1. Open **Higashiyama**. The plan starts at Kyoto Station at 09:00. Pick Camellia Flower on the sketch, time strip or itinerary. Its sample tea appointment starts at 12:00 and needs a ten-minute check-in. Close the editor.
2. Choose **+60 min**. The original order now gets you to tea 15 minutes late. **Replan** proposes Kennin-ji at 10:35 and Kiyomizu-dera at 14:15. Both tea and the 18:00 Pontocho dinner stay fixed. The dashed rust line shows the old route. Pick a visit in the preview to check its notes and arrival. **Before** returns to the disrupted order.
3. Choose **Save draft** when interrupted. Reopening the trip restores the selected day, conditions and comparison without applying them. **Apply plan** replaces the itinerary. **Undo** restores the previous save for that trip, even after reopening. **Discard** clears a saved draft. Each trip has one draft and one undo step. Save edits before closing an editor. A new stop can go straight to **Ideas**.
4. From the original route, try **Morning rain** alone, then combine it with **+60 min**. The slower walk now leaves too little time to check in. The proposed plan puts Kiyomizu-dera in Ideas. Applying it keeps the visit available. Open **Ideas** and choose a different day and position to bring it back.
5. On a narrow canvas, use **Map** and the list icon to switch views. Drag the sketch to pan, use + or − to zoom and the crosshair to fit. Scroll the date strip to the next day. During a trip, the app starts on today’s date by the device calendar unless there’s a saved draft.

## Take your own trip

Choose **New trip** (the + next to the trip name on a narrow screen). Enter a date, your starting point and its latitude and longitude in decimal degrees. Use **+ Stop** to enter coordinates or tap the local sketch. Add a stay length, hours, outdoor status, notes, or a fixed time from a confirmation. Leave the closing time blank for midnight. Choose **Position** to reorder a stop. To move it to another day, change **Day** first. **+ Day** appends a date and lets you set a new departure point. The pencils edit the trip and the day. **Edit start** is also at the end of the itinerary.

All times are trip-local, within one day. The app does no time-zone conversion. Verify travel times and opening hours yourself. For a known connection, set minutes and a description on the destination. It only applies after that specific previous stop. Adjust it after changing locations.

## How to read the estimates

The north-up sketch plots coordinates, with approximate Kyoto river, rail and hill outlines. The block pattern is decorative. Elsewhere it uses a plain grid. Lines join stops in visit order and do not follow streets. The sketch is meant for city-scale planning, not navigation.

For ≈ legs the planner multiplies straight-line distance by 1.3. Up to 1.8 km it assumes walking at 4.4 km/h, or 3.4 km/h when leaving in morning rain. For longer legs it allows 20 minutes plus a ride at 15 km/h. Estimates round up to five minutes. These assumptions cannot account for service schedules, queues, accessibility or terrain. Replace them with real transfer times where they matter.

Morning rain flags outdoor visits starting before noon. Replan preserves departure and booked stops in their existing order, reserves ten minutes before each booking, and tries inserting flexible stops and ideas at different points. It keeps up to 32 candidates at each step. It prefers keeping existing visits, then fitting alternatives, then reducing travel and schedule changes. It can miss a better order. If the fixed route fails, check the start and transfer assumptions. No booking is automatically cancelled, shortened or changed.

Every approved app reader can read every trip and its notes. Keep sensitive files and codes separate. Changes include the version you read. If another copy saves first, check your unsaved text before reloading. A saved draft remembers the conditions and recalculates the proposal from that version. The data is local to the Collection and independent of any weather, mapping or reservation service.

## Focused checks

From a dohc checkout with dependencies installed, run

```sh
pnpm --filter @dohc/app-backend-runtime build
pnpm exec vitest run examples/wayfarer/wayfarer.test.mts
WAYFARER_RENDER=1 pnpm exec vitest run examples/wayfarer/browser.test.mts
```

The second command that runs Vitest uses Playwright Chromium. It checks the compiled planner with an open form during a failed refresh and when moving a fixed booking between days.

The tests run the planner against the actual SQL sample and exercise the app binding in a temporary Collection host, including stale saves, replay, draft recovery and undo. To try the compiled app with temporary records and a separately installed dohc-dev, run `dohc-dev examples/wayfarer/app --root examples`. Reopening the browser preserves the temporary records while that process is running. Stopping it discards them.
