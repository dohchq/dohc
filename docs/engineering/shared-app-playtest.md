# Can two people build on each other's apps?

Run this experiment after one person can do their job on a canvas. Record where the current build stops and which steps need a prototype.

## Give each person a separate brief

Use two installations, different agents, and fictional data. Let each person build independently without agreeing on a data format or writing an integration together.

- **Printer** — Track stock by shirt size. Let customers check availability and place orders. Keep costs and other customers' orders private.
- **Organizer** — Track race registrations and shirt sizes. Order the right shirts from the printer without sharing the list of runners.

Once both apps work, have the printer send the organizer a share link. Watch whether the organizer can bring the live app onto their own canvas and use registration totals to prepare an order. Count any help, retyping, or custom code needed.

Have the printer change stock before the organizer confirms. Can the organizer see the change, adjust quantities, and place one order that both sides can verify? Check that private records stay private.

Have the organizer share their canvas with a test account that has no access to the printer's app. Check that sharing the canvas alone gives that account no way to fetch stock or place orders. After the printer revokes access, check that the organizer and their agent also lose those actions through that share.

## Can someone finish the order after the printer leaves?

Run this handoff separately from the app integration above. Use a named canvas share, two isolated profiles and different agents. Keep the sync server available throughout.

1. Have the printer leave a row for medium shirts in Stock with 18 available and a draft order quantity of 20. Keep costs in a separate private list. Ask them to record the decision to avoid backorders in the Room, link the Stock list, name the row, and leave the quantity unresolved. Include only Stock and the operations the organizer needs. Wait for sync, then close the printer's app and agent.
2. Give the organizer only the invitation and the goal of preparing a valid order. At View, check that they can inspect the included work and cannot post or edit it. At Comment, check that they can reply without editing stock. Use separate invitations or reconnect the printer between trials to change access, then take the printer offline again.
3. At Edit, have the organizer ask their own agent about the discrepancy from the Room. Check that opening the draft starts no run and preserves an unsent Room reply. Send the question. Only the organizer's agent should run. Confirm that the printer's private cost list is unavailable and the answer has not appeared in the Room.
4. Have the organizer ask their own agent to change the draft quantity to 18. Verify the saved row in the shared view, then have the organizer share their conclusion in the Room. Reopen the printer's app. Inspect the saved quantity and its history independently of the chat. Check that no request ran on the printer's account, including after reconnecting.
5. End access while the organizer has the canvas open. Try the same read and edit again through the shared view and the agent. Check that neither can fetch new data or save changes through the ended share.

Repeat with a folder and the same agents. Record setup time, corrections, copied context, questions for the printer and whether anyone had to reopen the original agent thread. Note which steps each build actually supports and where the next person got stuck.
