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

1. Share only the `team-roadmap/eng-triage` folder with the engineer by name. They can read all the files in that folder. Keep the roadmap and the other app folders private.
2. Run `dohc dataset describe` on `team-roadmap/roadmap/dataset.json` to find the operation IDs for `listItems`, `triageItem` and `updateStatus`.
3. Use [dohc dataset setGrant](/docs/cli-mcp-sdk#dohc-dataset-setgrant) to grant those three actions to the engineer’s share. The engineer can also call those actions from the CLI or an agent.

[Share a link](/docs/share-an-app) to `exec-rollup` for a read-only summary. Anyone with the link sees counts. Titles, notes and names stay private. Choose **Refresh** for new totals.

## Benchmark

The [benchmark](https://github.com/dohchq/dohc/blob/main/examples/team-roadmap/README.md#benchmark) tests the roadmap with 5,000 items.
