# dohc phone app

Follow the [interface guide](../../.agents/skills/dohc-interface/SKILL.md) and reuse `@dohc/interface-words`.

## Builds and access

- Keep sample data out of installable builds. Wrap build-specific routes in `sampleOnly` or `signedInOnly`. At each sample `require`, copy the inline condition from [sampleBuild.ts](src/sampleBuild.ts). Metro cannot fold an imported flag. Reuse signed-in screens through `SampleAccount`.
- Gate owner writes with `writesIn` and Group chat with `canWriteGroupChat` in [phoneWrites.ts](src/server/phoneWrites.ts). Joined workspaces allow no owner writes. Members can post only in reachable read-write Groups. Workspace write gates do not apply to revoking an app or managing personal agents.
- Open only approved apps. Keep Kotlin navigation in `modules/app-web-view` aligned with `src/apps/appNavigation.ts` and `AppRunner.tsx`.
- Send iOS push directly through APNs using the raw token from `expo-notifications`.

## State

- Check `SignIn.isCurrent()` before applying server results. Use `requestGenerations()` from `src/server/client.ts` when one read supersedes another.
- Validate restored views with a `codec` in `src/server/workspaceData.ts`. Change the codec when meaning changes even if shape stays the same. `CACHE_FORMAT` tracks only the cache schema.
- Save user work in `kept.db` through `transaction` in `src/server/keptStore.ts`. Never discard a damaged store without consent.

## Controls

- Use native iOS navigation, large titles, sheets, and haptics, and Material equivalents on Android. Use 17 pt system body text with Dynamic Type. Reserve SF Symbols for iOS chrome with `symbolFallback`. Use Lucide for content.
- Use `src/touch.ts` for 44 pt iOS and 48 dp Android targets and Android ripples. Give every swipe or long press a visible alternative. Omit tooltips.
- Use `src/confirm.ts` for choices and confirmations. Mark Delete, Forget, Leave, and Remove as destructive.
- Dock the composer to the keyboard. Place dismissible toasts above the composer or tab bar with a visible close button.
- Android tab stacks use `src/AndroidHeader.tsx`. Mirror iOS `Stack.Toolbar` actions in `headerRight` with `HeaderButton`. Handle Back through `src/backCloses.ts` before leaving.
