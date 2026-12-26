# Workshop Island

A small puzzle island inside dohc where what's written comes true. Everything on the island is a record in the **Things** table of this folder's Collection. Add a new record and it washes up on the beach. Change a record's Word and the item transforms. The island plays out its own reactions in the Collection, and History records every edit and who made it.

## How to play

Choose a light on the title screen to open **Things**. If you started with a key, pick a light and click **Open Things**. In **Things**, click **New record**, type your choice in **Word**, and press Enter. Follow the gold marker to pick it up and light the lamp. You can also use the buttons on the quest. If you leave after saving the record, the light will still be there when you come back.

- Arrow keys or WASD walk, or click where you want to go.
- E picks up or puts down an item. Drop items in water to see where the current takes them.
- R opens the item you're pointing at in **Things**, ready to edit.
- Click the fallen tree to open its record. Click the title at the top to change its **Word**, then press Enter.
- Enter, or clicking the keeper's caption, advances the story.
- Q shows every item's Line number. H asks the keeper for a hint. M toggles sound. These keys are listed in the bottom-left corner.

On a phone or tablet, tap where you want to go, and tap an item to walk over and pick it up. The action button beside **Rewrite** matches E: **Pick up**, **Put down**, **Board**, **Read**, or **Meet Tock**. **Rewrite** shows every Line number: tap an item to open its record in **Things** over the island, or tap anywhere else for the full table. Back returns to the island. **Hint** matches H.

**All steps** shows the whole quest. Some puzzles have a **Show answer** button. Open **Field guide** to see what's on the island, try another word on the beach, or open a record. The guide follows your current records and the rules you've approved, including new words you add to `world.json`.

## Your list

Light the lamp to unlock **Your list** beside **Field guide**. Open the line for your light in **Things**. Change its Word to another light and watch the lamp change.

On your computer, open a canvas. Select **+** at the bottom of the canvas, then **Table** and **New table**. Name the table and press Enter. Open its menu and choose **Create form**. Try making a signup list for a club. Each answer adds a row.

To get help, write what you keep track of under **Or ask your agent**. You can copy the request or choose **Ask Tock** and read it before sending. **Send request** uses the first agent ready in dohc. If you need to set one up, come back to the island afterward to send the request.

When you come back, the keeper names the words you taught the island in `world.json`.

## Starwake

Light the lamp to unlock **Starwake** beside **Field guide**. Use the arrow keys, WASD, or the arrows beside your boat. Glide to the next reef or edge, collect every star, then land on the glowing dock. Par is the fewest turns possible. **Hint** shows one turn from your current position.

Choose cargo from **Things**. Each Word helps draw the sea. A heavy item, like a stone, stops the boat at each star you catch. Try a Word you added yourself. Each bottle you read and crate you clear changes the tide. Jump to passage 3 or 6 for a harder crossing.

Go back to the island after a win to see those stars in the sky. Your passage and stars last while the island stays open. The records that shape the sea stay in your workspace.

## Crates from your work

The first six crates arrive back to back. Starting at crate 7, a new crate washes up the morning after you finish work in this workspace: expanding a page or approving an app. A day brings at most two crates (or three on a first-time milestone), up to three can wait offshore, and days without finished work bring none. On your computer, you can also click **Bring in a crate** on the island while you wait. This works with Work summary off.

To enable work crates, turn on **Work summary** in the island's review card (the island's **Turn on Work summary** button opens it). The island only sees that you worked in this workspace, whether it was a page or an app, and whether you or an agent did it. It never sees your content.

Apps that read the work summary run only in their own tab in the dohc desktop window, and can't be shared or approved from the CLI or MCP. Anywhere else, the island behaves as if the switch were off.

On a phone, the island runs without the work summary or Tock's agent chat. You can play any crates your computer brought in, and new ones arrive on your computer. History, `world.json`, and Tock live in dohc on your computer; on a phone, the island notes that and lets you change a Word back in Things instead of using Undo edit.

## Files

| File | What it holds |
| --- | --- |
| `world.json` | The words the island knows, each with its flags and art. Edit a flag or teach a new word, then approve the change. |
| `schema.sql`, `dataset.json`, `operations.js` | The island's Collection: the Things, Bottles, and Crates tables, plus the operations the app can call. |
| `index.tsx`, `game/` | The game itself. World rules live in `game/laws.ts` and the keeper's dialog in `game/keeper.ts`. |

The app can read things, move them, edit their Word, and manage bottles and crates. It cannot create new things; only you can.

A Word can be up to 24 characters. Flags are `heavy`, `floats`, `burns`, `hot`, `brief`, `glows`, `shiny`, `tasty`, `flies`, and `carries`. Art is a built-in sprite name or 16 rows of 16 palette letters, `kwsdbtroygecunpv`, with `.` for transparent.
