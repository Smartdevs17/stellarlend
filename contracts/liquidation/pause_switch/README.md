# Strategy-driven pause switch (#1908)

`contracts/liquidation/pause_switch/index.ts` is the shared pause core for
liquidation operations, and `contracts/oracle/pause_switch.ts` binds the
oracle domain to it. Every pausable domain is a `PauseStrategy` instead of a
branch in one growing switch.

## Strategies

A `PauseStrategy` declares:

| Field | Meaning |
| --- | --- |
| `scope` | Unique id, for example `global`, `liquidation` or `oracle`. |
| `label` | Human name shown in views. |
| `activeLabel` / `pausedLabel` | Optional display labels; default to `${label} active` / `${label} paused`. |
| `operations` | Operation names dispatched to the scope. The scope id always resolves to itself too. |
| `blockedBy` | Scopes whose pause also pauses this scope (evaluated transitively). |

Defaults:

- `global`: the protocol-wide switch, blocks everything that lists it.
- `liquidation` (`contracts/liquidation/pause_switch`): operations
  `liquidation`, `liquidate`, `seize`, `bad_debt`; blocked by `global`.
- `oracle` (`contracts/oracle/pause_switch.ts`): operations `oracle`,
  `oracle.price_read`, `oracle.price_update`; blocked by `global`.

`createLiquidationPauseSwitch()` and `createOraclePauseSwitch()` pre-load their
strategies; pass `strategies` to append extra domains. `register(strategy)`
adds a strategy to an existing switch. Scope ids and operation names are
unique; duplicate mappings, invalid names and dependency cycles are refused
with `INVALID_STRATEGY`.

## API

```ts
const pauseSwitch = createLiquidationPauseSwitch({
  authorizedActors: ['ops-admin'],
  events: createPauseSwitchEvents(),
});

pauseSwitch.pause('liquidate', 'ops-admin', 1_800_000_000, 'price feed incident');
pauseSwitch.isPaused('seize');            // true, effective state
pauseSwitch.getState('liquidation');      // direct switch state
pauseSwitch.getView('liquidation');       // effective state, labels, active blockers
pauseSwitch.ensureActive('seize');        // throws OPERATION_PAUSED with blockedBy
pauseSwitch.unpause('liquidation', 'ops-admin', 1_800_000_100);
```

- `pause(scopeOrOperation, actor, at?, reason?)` / `unpause(...)` dispatch to
  the owning scope and return the frozen direct `PauseState`.
- `getView` returns `{ scope, label, displayLabel, status, paused, ownPaused,
  blockedBy, operations, updatedAt, updatedBy, transitionCount }`, where
  `paused` is the effective state and `blockedBy` lists immediate paused
  dependencies. `list()` returns all views in registration order.
- `subscribe(listener)` receives accepted `PauseChangeEvent`s and returns an
  unsubscribe function.

## Rules

- Authorization uses `isAuthorized(actor)` when provided, otherwise
  `authorizedActors`. Empty or unauthorised actors get `UNAUTHORIZED`.
- Direct state is independent from dependencies: a child can be paused while
  `global` is paused, and it stays paused when the global pause is lifted
  until it is unpaused itself.
- `ALREADY_PAUSED` and `NOT_PAUSED` refer to the scope's direct state.
- Timestamps are non-negative safe integers and must not go backwards per
  scope (`INVALID_STATE`). Reasons are optional, trimmed, 1-500 characters
  (`INVALID_REASON`).
- Missing blocker dependencies and dependency cycles fail closed with
  `INVALID_STRATEGY`.
- `ensureActive` throws `OPERATION_PAUSED` when the effective state is paused.
- Every accepted transition emits a frozen change event to `events`,
  `onChange` and subscribers; sink, hook and listener failures are isolated.
  Refusals emit `pause_switch.transition_rejected.<CODE>`; blocked guards emit
  `pause_switch.operation_blocked`.

## Tests

- `contracts/liquidation/pause_switch/index.test.ts`
- `contracts/oracle/pause_switch.test.ts`

Run with `npx vitest run contracts/liquidation/pause_switch/index.test.ts contracts/oracle/pause_switch.test.ts`.
