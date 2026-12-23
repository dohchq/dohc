# dohc phone app

Reuse `@dohc/interface-words`.

## Builds and access

- Keep sample data out of installable builds: wrap build-specific routes in `sampleOnly` or `signedInOnly`, copy the inline condition from [sampleBuild.ts](src/sampleBuild.ts) at each sample `require` (Metro cannot fold an imported flag), and reuse signed-in screens through `SampleAccount`.
- Gate owner writes with `writesIn` and Group chat with `canWriteGroupChat` in [phoneWrites.ts](src/server/phoneWrites.ts). Joined workspaces allow no owner writes; members can post only in reachable read-write Groups. Write gates do not apply to revoking an app or managing personal agents.
- Open only approved apps. Keep Kotlin navigation in `modules/app-web-view` aligned with `src/apps/appNavigation.ts` and `AppRunner.tsx`.
- Send iOS push directly through APNs using the raw token from `expo-notifications`.

## State

- Check `SignIn.isCurrent()` before applying server results; use `requestGenerations()` (`src/server/client.ts`) when one read supersedes another.
- Validate restored views with a `codec` in `src/server/workspaceData.ts` (bump it on semantic changes even when shape stays the same; `CACHE_FORMAT` tracks cache schema only).
- Save user work in `kept.db` via `transaction` (`src/server/keptStore.ts`). Never discard a damaged store without consent.

## Controls

- Use 17 pt Dynamic Type body text, SF Symbols with `symbolFallback` for iOS chrome, and Lucide for content. Omit tooltips.
- Use `src/touch.ts` (44 pt iOS / 48 dp Android targets, Android ripples) and `src/confirm.ts` (mark Delete, Forget, Leave, and Remove as destructive). Give every swipe or long press a visible alternative.
- Dock the composer to the keyboard; place dismissible toasts above the composer or canvas controls with a visible close button.
- Android utility screens use `src/AndroidHeader.tsx` (mirror iOS `Stack.Toolbar` actions in `headerRight` with `HeaderButton`) and handle Back via `src/backCloses.ts`.
