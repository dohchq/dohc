## Try it

1. In `roadmap-pm`, choose **Load sample roadmap**.
2. Open `eng-triage`, approve its access, and give a new item an estimate.
3. Go back to `roadmap-pm`. Find that item and assign it a priority and a milestone.
4. Open `exec-rollup` to see how many items are planned.

## What's in it

All three apps use the same **Roadmap** Collection. Each one has a different view of the work.

| App | What you can do |
| --- | --- |
| `roadmap-pm` | Add items, plan milestones, and archive finished work. |
| `eng-triage` | Estimate, start, finish, or reopen work. |
| `exec-rollup` | Check progress by status, milestone, and area. |

## The rules

An engineer estimates an item before a product manager can plan it. Work can start once the item has a priority and a milestone.

If two people change the same item, the second person needs to reload it and check the first change before trying again.

## Who can do what

Share `eng-triage` with each engineer by name. Give them access to `listItems`, `triageItem`, and `updateStatus`. The [setup guide](https://github.com/dohchq/dohc/blob/main/examples/team-roadmap/README.md#try-it) lists the commands.

[Share a link](/docs/share-an-app) to `exec-rollup` for a read-only summary. People with that link see counts. Titles, notes, and names stay private. Choose **Refresh** for new totals.

## Benchmark

The [benchmark](https://github.com/dohchq/dohc/blob/main/examples/team-roadmap/README.md#benchmark) runs against 5,000 items so you can test how the roadmap handles a busy team.
