# developer-portal/app/pause_switch

Read-only portal view of the flash loan pause switch (issue #1934).

The single source of truth is `contracts/flashloan/pause_switch.ts`. This
module imports `PauseSwitch` and its state types and projects them into a
frozen `PauseSwitchPortalView` with a status label and `actionEnabled` flag.
It holds no pause state of its own and exposes no pause or unpause mutations.

- `createPauseSwitchView(source, hooks)` reads `source.getState()` and calls
  the optional `onView` telemetry hook (hook failures are ignored).
- `new PauseSwitchPortal(source, hooks).read()` renders the current view.
- `portal.subscribe(listener)` forwards contract pause changes as views and
  returns an unsubscribe function.
- `portal.isPaused()` delegates directly to the contract switch.

Contract-side guards:

- `pause` refuses already paused state (`ALREADY_PAUSED`).
- `unpause` refuses active state (`NOT_PAUSED`).
- Unauthorised callers are refused with `UNAUTHORIZED`.
- Every accepted transition emits a `PauseChangeEvent` through `onChange` and
  to all subscribers.

```bash
npx vitest run contracts/flashloan/pause_switch.test.ts developer-portal/app/pause_switch
```
