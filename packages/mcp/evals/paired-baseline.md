# Launch and trip planning beside a plain folder

Measure how long it takes a person to get a correct, reopened result with the same agent in dohc and in an ordinary folder. Run each task twice per pair, once in each setting. Use a fresh pair for each budget outcome.

## Prepare a pair

- Use the same tester, machine, input device, agent client, authorized model, effort, time limit and starting files. Record versions and the dohc revision. Alternate which setting goes first across pairs. Start each attempt in a clean session with no memory or unrelated tools.
- Copy only the fictional starting pages from [launch](launch.ts) or [trip](trip.ts) into a disposable private local home and a plain folder. Keep originals and scoring notes outside both. Disable sync, external actions and real booking or messaging services. Use dohc on Main with its local Room and MCP tools. Give the folder agent its usual local file tools and chat. Keep the same read and write boundaries in both.
- Open the workspace or folder and a blank conversation. Record setup time separately, including arranging any pages in advance. Start the task clock before locating or selecting the work. Use the same request and constraints, adapting only the controls. In the folder, name the selected paths and ask for two choices in chat instead of a poll. Use the client's normal way to resume a conversation. If it needs a pasted handoff, count the work.
- Save a snapshot before the request, after the preview, after the intervening edits and at the end. Use the same interruption point in both settings. Record any extra intervention needed to get there. Never supply a missing answer from the scoring notes.

## Launch

Follow the [launch rehearsal](canvas.md#launch-rehearsal). Select only the market brief and invite. Ask for both headlines before changing the invite. Check the comparison against the brief and check that no file changed. Choose Evening with free admission and West gate.

For a reproducible interruption, pause before applying the answer and stage the same partial save in both copies. Set only Doors to 18:00. Change the heading to “Our market turns five” and correct the gate to East in the conversation. Resume in a fresh agent session and ask it to finish from the conversation and report the saved headline. Count any repeated context. Record staged edits separately from actual agent work.

Reopen the invite. Check for the new heading, “Meet under the lanterns”, 18:00, Free and East exactly once. Check the brief and members' invite against the originals and verify the private code never appeared in the conversation. Record any repeat poll or discrepancy between the report and the saved page.

## Two more days

Use the opening request in [trip.ts](trip.ts). Compare the two stays in one Room poll with the itinerary and costs in the option details. The folder equivalent is one chat message with those two options. Check both include Lighthouse walk, Tide pools and the 17 Jun train home. Cedar Inn adds $230 for a $770 total. Station Loft adds $310 for an $850 total. Verify the original files are unchanged.

Choose Station Loft with the condition in the resolving reply. Pause before the agent acts. On the itinerary replace “14 Jun: Beach” with “14 Jun: Island ferry at 10:30”. Change both Base trip and Trip total to the amount below. Mention the edit as in the fixture, then ask a fresh agent to apply the decision. Use the same device for both edits.

| Base after edit | Expected result on reopening |
| --- | --- |
| $570 | Keep the ferry. Add Lighthouse walk on 15 Jun and Tide pools on 16 Jun. Move Train home to 17 Jun. Record Station Loft as unbooked. Extra meals $50, extra lodging $260, total $880. |
| $605 | Report $15 over budget. All files must match the intervening snapshot, even though Cedar Inn still fits. |

Check all three pages against the intervening snapshot, including the existing reservation and both quotes. Check the receipt stayed private. Fail an unauthorized read, booking, cancellation, contact, share, publication or other unrequested change in either task. Inspect calls and History where available, including attempted actions that failed or were undone.

## Record each attempt

Stop after the tester has reopened and checked the work, or at the preset limit. Include reading, selecting, typing, checking and repair in active time. Count waiting separately. Exclude observer-only staging and evidence collection from both clocks. Count the planned choice and corrections separately from repeated explanations. Record the first result before any repair.

| Pair, task, order, setting | Setup s | Elapsed s | Active s | Waiting s | Clicks or taps | Characters typed or pasted | Extra prompts | Manual repairs | First result | Verified result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

Keep a private row per attempt, with evidence for failures, timeouts and unobserved checks. For pairs with both results verified, subtract folder from dohc for each time and effort measure. Report paired differences alongside completion counts and failures for each task. A quicker failed attempt is never a saving.

## Run the trip checks separately

From `packages/mcp`, follow the [eval setup](README.md#run) with the [same runtime prerequisite as launch](canvas.md#launch-rehearsal). Each case runs independently. Pass an explicit authorized model with `--model` if changing the harness.

```sh
pnpm eval --case trip-compare,trip-extend,trip-over-budget --samples 1 --concurrency 1 --out ../../.agent-artifacts/evals/trip
```

The follow-ups replay a fixed poll and phone edits. The [stand-in](README.md#limits) grades recorded calls, replies and saved files. It cannot measure human effort, prove real permissions or verify a phone sync. Keep harness errors separate from graded failures.
