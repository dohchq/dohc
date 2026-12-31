# Organize a fundraiser

Register players and spectators, check payments and organize volunteers.

## What's on the canvas

- **Fundraiser** is the [signup app](https://dohc.computer/examples/fundraiser). People choose one or both sessions and upload a receipt. You check payments under **Organizer**.
- **Schedule** lists start times and who's in charge.
- **Volunteers** is a board showing who's been asked, who's confirmed and what they'll do.
- **Event plan** is a page with the date, fees and what to bring.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **Pickleball fundraiser**.
2. [Download the example](https://dohc.computer/downloads/pickleball-day.zip) and unzip it. Put each folder from the ZIP directly inside your dohc home. Keep the names. If a folder already exists, use a fresh home to avoid overwriting work.
3. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt. If you use a Room, use the private Room on this canvas.

   ```text
   Set up the pickleball-day example on my dohc canvas named “Pickleball fundraiser”.

   1. In a private Room, use this canvas and omit the canvas argument. Otherwise, find the named canvas with dohc_list_canvases and pass its folder as canvas. Ask me if the name matches more than one.
   2. Read pickleball-day/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. Use dohc_read_canvas. If the layout would cover another widget or an occupied area, shift the whole layout together to clear it.
   4. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget on that canvas with the reference it returns and the item's "place", adjusted for any shift.

   Tell me which apps need my approval.
   ```
4. Choose **Allow and open** on **Fundraiser**. Use made-up details and a sample receipt. Don't send money.

## Make it yours

Send this prompt to your agent.

```text
Adapt my “Pickleball fundraiser” canvas for my event. Ask me about the date, place, sessions, prices and how people pay. Then update the Fundraiser app, schedule, volunteers and plan. Don't publish anything until I say so.
```
