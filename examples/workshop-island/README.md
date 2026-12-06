# Workshop Island

A small night island where what's written is true. Everything the sea brought is a line in the island's ledger, the **Things** table in this folder's Collection. Write a new line and it washes up on the beach. Rewrite a line's Word and the thing changes. The island follows its laws, writes its own changes back to the ledger, and History records who wrote each one.

## Play

- Arrow keys or WASD walk, or click where you want to go.
- E picks a thing up or puts it down. Put things in water to see what the current does.
- R opens the thing you're pointing at in **Things**, ready to rewrite.
- Q shows every thing's line number. H asks the keeper for a hint. M turns the sound off.

The keeper points at the dohc controls you need: **Things** in the sidebar, then its **History** panel, then this folder's `world.json`.

## Files

| File | What it holds |
| --- | --- |
| `world.json` | The words the island knows, each with its flags and art. Change a flag or teach a word, then approve the change. |
| `schema.sql`, `dataset.json`, `operations.js` | The ledger: the Things table, a Bottles table that keeps each bottle's count, and the operations the app may use. |
| `index.tsx`, `game/` | The game. Laws are in `game/laws.ts`, the keeper's words in `game/keeper.ts`. |

The app can read things, move them, and rewrite their Word, and it opens and empties the bottles. It can't write new things; only you can.

A Word can be up to 24 characters. Flags are `heavy`, `floats`, `burns`, `hot`, `brief`, `glows`, `shiny`, `tasty`, `flies`, and `carries`. Art is a built-in sprite name or 16 rows of 16 palette letters, `kwsdbtroygecunpv`, with `.` for clear.
