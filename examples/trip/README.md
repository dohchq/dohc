# Plan a trip

See who's coming, plan each day and split the cost of a group trip.

## What's on the canvas

- **Trip plan** is a page with the first night's plans and a packing list.
- In **Guests**, track who's coming, when they arrive and who's paid a deposit.
- **Itinerary** shows bookings and ideas on a calendar.
- In **Expenses**, record who paid for what and how much.
- **Trip planner** splits costs evenly among guests marked **Going** and shows who owes whom. Check off a deposit in the app and it updates **Guests** too.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **Lisbon trip**.
2. [Download the example](https://dohc.computer/downloads/trip.zip) and unzip it. Put each folder from the ZIP directly inside your dohc home. Keep the names. If a folder already exists, use a fresh home to avoid overwriting work.
3. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt. If you use a Room, use the private Room on this canvas.

   ```text
   Set up the trip example on my dohc canvas named “Lisbon trip”.

   1. In a private Room, use this canvas and omit the canvas argument. Otherwise, find the named canvas with dohc_list_canvases and pass its folder as canvas. Ask me if the name matches more than one.
   2. Read trip/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. Use dohc_read_canvas. If the layout would cover another widget or an occupied area, shift the whole layout together to clear it.
   4. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget on that canvas with the reference it returns and the item's "place", adjusted for any shift.

   Tell me which apps need my approval.
   ```
4. Choose **Allow and open** on **Trip planner**.

## Make it yours

Send this prompt to your agent.

```text
Adapt my “Lisbon trip” canvas for our trip. Ask who's coming, where we're going and when. Ask what we've booked and who paid. Replace the sample guests, plans, expenses and notes with ours. Keep Trip planner working.
```
