# What should we show in a desktop demo?

We have time for one example. Pick a change someone can try in a local home. This is a practice decision for our demo.

## Evidence to check

- [Find a Room message](https://github.com/dohchq/dohc/pull/5817). The [search test](https://github.com/dohchq/dohc/blob/99293bb628fb7309b237235aa98f929b466f3c3e/apps/desktop/src/renderer/canvas/CanvasAdd.test.tsx#L893-L963) checks that choosing a result opens the right conversation.
- [Keep a draft while quoting a page](https://github.com/dohchq/dohc/pull/5825). Check what the [browser test](https://github.com/dohchq/dohc/blob/d2886283cf9a24e0b9c834c92a0e3facbfef36db/apps/desktop/e2e/canvas-browser.spec.ts#L140-L153) says about sending the quote.
- [Review a field removal](https://github.com/dohchq/dohc/pull/5827). The [dialog test](https://github.com/dohchq/dohc/blob/57f1d5c6c336877bd4280a3d7aa02ae42f2cb1eb/apps/desktop/src/renderer/CollectionFieldsDialog.test.tsx#L195-L208) checks that the warning mentions saved values.

## Next turn

Open the Handoff list for the latest checks. Record what the linked source proves and when you checked it. Say if you also tried the action in the app. Leave the choice of demo to the presenter.
