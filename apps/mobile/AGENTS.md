# dohc phone app

The phone shares desktop terminology and voice (`.agents/skills/dohc-interface/SKILL.md`) and imports shared strings from `@dohc/interface-words`.

## Platform differences from desktop

- Touch targets are at least 44 pt on iOS and 48 dp on Android (`src/touch.ts`), with Android ripple feedback.
- Use native iOS navigation, large titles, sheets, and haptics on iOS, and Material equivalents on Android. Body text is 17 pt system font with Dynamic Type.
- Use SF Symbols only for iOS chrome controls (always with `symbolFallback`); use lucide for dohc content.
- Route confirmations and choice menus through `src/confirm.ts` (iOS action sheet; Android Material bottom sheet via `src/ChoiceSheet.tsx` or single-action `Alert`). Use destructive styling for Delete, Forget, Leave, and Remove.
- Every swipe or long-press action needs a visible equivalent control. No tooltips.
- Toasts sit above the tab bar or composer with a visible close button. The composer docks to the keyboard.
- On Android, tab stacks render `src/AndroidHeader.tsx`; `Stack.Toolbar` is iOS-only, so mirror actions as `headerRight` `HeaderButton`s. Handle Android back with `src/backCloses.ts` before leaving a screen.

## Write gates & safety invariants

- **Sample isolation.** Installable builds never ship or display sample data. Gate sample modules behind `src/sampleBuild.ts` and export build-specific routes with `sampleOnly` or `signedInOnly`. Prefer serving sample data to the server's screens through `src/account/SampleAccount.tsx` over a second, sample-only screen.
- **Phone write gate.** Signed-in builds stay read-only unless `phoneWrites` (`src/server/phoneWrites.ts`) is enabled; check `writesIn` / `canWriteGroupChat` for owner vs joined workspaces. A chat reads the gate as `AccountStores.writesOn`, which the sample account turns on for its in-memory outbox. Account settings aren't workspace writes and take no gate: App Revoke, and changing the account's own personal agents.
- **Sign-in & request generations.** Always check `SignIn.isCurrent()` before applying async server results, and use `requestGenerations()` (`src/server/client.ts`) for superseding reads so a sign-out, 401, or slower earlier read never overwrites newer state.
- **Persistence.** Each cached view declares a `codec` (`workspaceData.ts`) that types its value and checks it on restore; `CACHE_FORMAT` follows the `cache.db` table SQL by itself. To retire cached values whose meaning changed but whose shape didn't, change the codec. Durable user work lives in `kept.db` through `keptStore.ts` `transaction` (never silently delete a damaged `kept.db` without user consent).
- **App WebView parity.** Keep Android's Kotlin navigation rules in `modules/app-web-view` aligned with `src/apps/appNavigation.ts` and `src/apps/AppRunner.tsx`.
- **iOS push.** Use `expo-notifications` with the raw APNs token, never Expo's push service.
