# Manage a photoshoot

Plan the shots, rate your photos and let clients pick their favorites.

## What's on the canvas

- **Client brief** is a page for the shots your clients want and the gallery deadline.
- **Shot list** is a board. Drag a shot from **Planned** to **Shot** to **Edited**.
- **Lightbox studio** is the [photo app](https://dohc.computer/examples/lightbox) where you rate photos and choose which ones clients see.
- **Client gallery** lets clients pick favorites and pin notes to a spot in a photo.

## Set it up

1. In dohc, choose **New canvas**. Right-click its tab, choose **Rename** and call it **Photoshoot**.
2. [Download the example](https://dohc.computer/downloads/photoshoot.zip) and unzip it. Put each folder from the ZIP directly inside your dohc home. Keep the names. If a folder already exists, use a fresh home to avoid overwriting work.
3. [Connect your AI agent](https://dohc.computer/docs/build-with-agents) and send it this prompt. If you use a Room, use the private Room on this canvas.

   ```text
   Set up the photoshoot example on my dohc canvas named “Photoshoot”.

   1. In a private Room, use this canvas and omit the canvas argument. Otherwise, find the named canvas with dohc_list_canvases and pass its folder as canvas. Ask me if the name matches more than one.
   2. Read photoshoot/canvas.json. For each path in "lists", call dohc_dataset with prepare, then approve.
   3. Use dohc_read_canvas. If the layout would cover another widget or an occupied area, shift the whole layout together to clear it.
   4. For each item in "widgets", call dohc_link with its "link". Then call dohc_place_widget on that canvas with the reference it returns and the item's "place", adjusted for any shift.

   Tell me which apps need my approval.
   ```
4. Choose **Allow and open** on **Lightbox studio** and **Client gallery**. Enter `GOLD-HOUR-2026` in **Client gallery** to try it.

## Make it yours

Send this prompt to your agent.

```text
Adapt my “Photoshoot” canvas for my next shoot. Ask me about the client, date, place and must-have photos. Then rewrite the client brief and replace the sample shot list. Help me create a new shoot in Lightbox with its own access code.
```
