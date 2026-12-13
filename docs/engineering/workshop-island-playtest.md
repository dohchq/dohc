# Playtest Workshop Island

Use this check when changing the island's opening, its puzzles, or the way a player returns. Test the packaged desktop build in a new local workspace. Leave Work summary off, and give each player their own empty folder. Keep the same folder for their return.

## Does a newcomer want to keep playing?

Watch five people who haven't used dohc. Tell them "Find your way home. Stop whenever you like." Don't demonstrate the controls. Count the keeper's hints as part of play. Mark a task as coached if you step in.

Start the clock at the first playable frame. Record the wait from **Create and play** separately. Pause for any time the moderator takes.

| Observation | Target for at least 4 of 5 players |
| --- | --- |
| First choice | Within 10 seconds, choose a light or start making one in Things. |
| First win | Within 2 minutes, save a record and light the lamp without coaching. Ask what made the object appear. The player connects it to their record. |
| Transfer | Within 5 minutes, use the tree's existing record to make a crossing. Ask the player to find their edit in History, without pointing out the control. |
| Return | Relaunch dohc. Within 30 seconds of seeing the island, explain what was saved and start the next action without help. |

After the lamp lights, offer to stop. Count how many choose another puzzle or experiment on their own. Aim for at least 3 of 5. Ask "What would you try next?" and "Where did you get stuck or want to quit?" Note the exact action and what the player expected. A player who finishes out of obligation is a useful counterexample. Keep timings and comments anonymous. Report missed targets separately, without averaging them into a score.

## Can the player make it their own?

After the timed run, ask each player to bring something of their choice to the island, find its record in the field guide, and change it back. On a desktop, try a new word in `world.json`, review the source change, and check that the guide shows its art and rules after reopening. On a save with six cleared crates, try bringing in a crate with Work summary off. Separately, with consent on a disposable workspace, enable Work summary, expand a page or approve an app, then return the following morning. Check what arrived and whether the player understands how to turn the feature off.

## Can they use what they learned outside the game?

Use a fresh disposable workspace. Ask each player, “What would you use dohc for? How would you explain it to a friend?” Write down their first answer without giving examples. Count an explanation when it names something they keep, how an app can change it, and how someone else or their agent could continue from that change. Record each part separately. Aim for at least four of five to explain all three in their own words.

Then ask them to pick a list they would use, make a way to collect answers, enter a fictional answer and correct one detail. Give them five minutes without directions. Count a success when they find the saved answer in their list, change it and show how to undo the edit. Record time to first answer, wrong turns, requests for help and whether they know who can see the answer. A participant who stops counts in the results. Aim for at least four independent completions.

In a separate run, let a new helper with access take over without the original transcript. Give two entries the same name. Have the first player point to one, name a detail to keep and request a different change. Check the saved record, the untouched namesake, the kept detail and who appears in History. Try a conflicting edit before the helper saves. Record any silent overwrite or wrong record as a failure.

Compare with the same job in a folder with the same helper. Alternate which version each player tries first. Include setup, time spent waiting, reviews and facts the player repeats. Keep automated runs and human observations separate. Report who actually tried it before making claims about an age group.

## Repeatable checks

Run `pnpm qa:e2e -- --grep "Workshop Island|island's Open|first key press reaches the island|Beat 3 tracks"` in a [prepared checkout](verify-agent-work.md). The [desktop scenarios](../../apps/desktop/e2e/workshop-island-first-run.spec.ts) exercise the actual editor, restart, and later quest states. The [game tests](../../examples/workshop-island/workshop-island.test.mts) cover alternate solutions, reactions, and work arrivals. Inspect a narrow split beside Things, both themes, keyboard use, and reduced motion. Check that the cue points to the right object, the action stays reachable, and the next step follows the saved change.

Automation checks that the interactions work. Only playtests can measure how quickly newcomers learn and whether they want to continue.
