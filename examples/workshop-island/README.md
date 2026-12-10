# Workshop Island

A small night island where what's written is true. Everything the sea brought is a line in the island's ledger, the **Things** table in this folder's Collection. Write a new line and it washes up on the beach. Rewrite a line's Word and the thing changes. The island follows its laws, writes its own changes back to the ledger, and History records who wrote each one.

## Play

- Arrow keys or WASD walk, or click where you want to go.
- E picks a thing up or puts it down. Put things in water to see what the current does.
- R opens the thing you're pointing at in **Things**, ready to rewrite.
- Click the fallen tree to open its record.
- Enter, or a click on the keeper's line, goes to the next line of the story.
- Q shows every thing's line number. H asks the keeper for a hint. M turns the sound off.

On a phone or tablet, tap where you want to go, and tap a thing to walk over and pick it up. The button beside **Rewrite** does what E does: **Pick up**, **Put down**, **Board**, **Read** or **Meet Tock**. **Rewrite** shows every line: tap a thing, and its record opens in **Things** over the island, or tap anywhere else for all of Things. Back comes back to the island. **Hint** is H.

**What to do**, top left, gives each part of the story's goal and steps, with buttons that open **Things**, its **History**, or the record a step is about. A puzzle step's **Hint** shows its answer.

## Crates from your work

The first six crates come one after another. From crate 7, a crate washes up the morning after you finish work in this workspace: a page that grows, or an app you approve. A day brings at most two crates, or three with a first. At most three wait offshore, and a day without finished work brings none. **Bring in a crate** on the Crates table still brings the next crate at once.

For that, turn on **Work summary** in the island's review card. The island's **Turn on Work summary** button opens it. The island then learns that you worked, whether it was a page or an app, and whether you or an agent did it. It never sees the work itself. Work counts in this workspace only.

An app that reads the work summary runs only in its own tab in the dohc window, on your computer. It can't be shared or approved from the CLI or MCP. In any other view, the island waits as if the switch were off.

The phone gets the island without the work summary or its way to message your agent. There it plays the crates your computer brought in, and the next one comes in on the computer. History, world.json and Tock are in dohc on your computer; on the phone, the island says so, and you write a word back in Things where you'd press Undo edit.

## Files

| File | What it holds |
| --- | --- |
| `world.json` | The words the island knows, each with its flags and art. Change a flag or teach a word, then approve the change. |
| `schema.sql`, `dataset.json`, `operations.js` | The ledger: the Things table, a Bottles table that keeps each bottle's count, and the operations the app may use. |
| `index.tsx`, `game/` | The game. Laws are in `game/laws.ts`, the keeper's words in `game/keeper.ts`. |

The app can read things, move them, and rewrite their Word, and it opens and empties the bottles. It can't write new things; only you can.

A Word can be up to 24 characters. Flags are `heavy`, `floats`, `burns`, `hot`, `brief`, `glows`, `shiny`, `tasty`, `flies`, and `carries`. Art is a built-in sprite name or 16 rows of 16 palette letters, `kwsdbtroygecunpv`, with `.` for clear.
