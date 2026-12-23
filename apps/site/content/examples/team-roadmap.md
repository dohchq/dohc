## Try it

1. In **Roadmap**, choose **Load sample roadmap**.
2. Choose **+ → Apps** and select `team-roadmap/eng-triage`. Review **… → App access** and choose **Approve and open**.
3. Choose **Triage** on a new item. Enter an estimate in days and choose **Mark triaged**.
4. In **Roadmap**, choose **Plan** on that item. Pick a priority and a milestone, then choose **Save plan**.
5. Add `team-roadmap/exec-rollup` from **+ → Apps** and approve its read access. Check how many items are planned.

## How the apps work together

All three apps use the same **Roadmap** list. Each can only use the actions you approve for it.

| App | What you can do |
| --- | --- |
| **Roadmap** (`roadmap-pm`) | Add items, plan milestones and archive finished work. |
| **Triage** (`eng-triage`) | Estimate, start, finish or reopen work. |
| **Progress** (`exec-rollup`) | Check progress by status, milestone and area. |

## When work can start

An engineer must estimate an item before a product manager can plan it. Work can start once it has a priority and a milestone.

If someone else edits the same item first, reload it and check their change before trying again.

## Who can do what

To let an engineer estimate work, [connect a server and sync](/docs/share-an-app#connect-a-server).

1. Start a new canvas. Add `team-roadmap/eng-triage` from **+ → Apps** and **Items** from **+ → Table**.
2. Right-click the canvas tab, choose **Share canvas…** and enter the engineer's email. Choose **Can edit**.
3. Choose **Include** beside **Roadmap**. Select only **List roadmap items**, **Triage a new item** and **Start, finish, or reopen planned work**. Check the files and the full chat history in the Room before you choose **Share**.
4. Open the engineer's access menu and choose **Manage apps…**. Choose **Review** for `eng-triage`, check the actions and choose **Include app**.

[Share a link](/docs/share-an-app) to `exec-rollup` for a read-only summary. Anyone with the link sees counts. Titles, notes and names stay private. Choose **Refresh** for new totals.

## Benchmark

The [benchmark](https://github.com/dohchq/dohc/blob/main/examples/team-roadmap/README.md#benchmark) tests the roadmap with 5,000 items.
