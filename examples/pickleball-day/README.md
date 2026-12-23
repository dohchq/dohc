# Organize a fundraiser

Register players and spectators, check payments and organize volunteers.

## What's on the canvas

- **Fundraiser** is the [signup app](https://dohc.computer/examples/fundraiser). People choose one or both sessions and upload a receipt. You check payments under **Organizer**.
- **Schedule** lists start times and who's in charge.
- **Volunteers** is a board showing who's been asked, who's confirmed and what they'll do.
- **Event plan** is a page with the date, fees and what to bring.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **Pickleball fundraiser**.
2. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt.

   ```text
   Set up the pickleball-day example on my dohc canvas named “Pickleball fundraiser”.

   1. Download https://dohc.computer/downloads/pickleball-day.zip and unzip it into my dohc folder. Don't replace files that are already there.
   2. Read pickleball-day/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget on that canvas with the reference it returns and the item's "place".

   Tell me which apps need my approval.
   ```
3. Choose **Allow and open** on **Fundraiser**. Use made-up details and a sample receipt. Don't send money.

## Make it yours

Send this prompt to your agent.

```text
Adapt my “Pickleball fundraiser” canvas for my event. Ask me about the date, place, sessions, prices and how people pay. Then update the Fundraiser app, schedule, volunteers and plan. Don't publish anything until I say so.
```
