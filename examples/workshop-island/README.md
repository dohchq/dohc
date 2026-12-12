# Workshop Island

A small puzzle island inside dohc where what's written comes true. Everything on the island is a record in the **Things** table of this folder's Collection. Add a new record and it washes up on the beach. Change a record's Word and the item transforms. The island plays out its own reactions in the Collection, and History records every edit and who made it.

## How to play

Choose a light, then click **Open Things**. In **Things**, click **New record**, type your choice in **Word**, and press Enter. Follow the gold marker to pick it up and light the lamp. You can also use the buttons on the quest. If you leave after saving the record, the light will still be there when you come back.

- Arrow keys or WASD walk, or click where you want to go.
- E picks up or puts down an item. Drop items in water to see where the current takes them.
- R opens the item you're pointing at in **Things**, ready to edit.
- Click the fallen tree to open its record. Click the title at the top to change its **Word**, then press Enter.
- Enter, or clicking the keeper's caption, advances the story.
- Q shows every item's Line number. H asks the keeper for a hint. M toggles sound. These keys are listed in the bottom-left corner.

On a phone or tablet, tap where you want to go, and tap an item to walk over and pick it up. The action button beside **Rewrite** matches E: **Pick up**, **Put down**, **Board**, **Read**, or **Meet Tock**. **Rewrite** shows every Line number: tap an item to open its record in **Things** over the island, or tap anywhere else for the full table. Back returns to the island. **Hint** matches H.

**All steps** shows the whole quest. Some puzzles have a **Show answer** button. Open **Field guide** to see what's on the island, try another word on the beach, or open a record. The guide follows your current records and the rules you've approved, including new words you add to `world.json`.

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
