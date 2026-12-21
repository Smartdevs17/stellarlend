# fuzz/delegate_record

Deterministic fuzz harness for `contracts/liquidation/delegate_record.ts`
(issue #1935).

`runDelegateRecordFuzz({ seed, iterations })` submits seeded delegate-record
drafts to `ReviewableDelegateRecordService` and checks the review workflow:

- new records start `pending`, version `1`, and are not usable before review
- a delegator or delegatee cannot review their own record
- approve and reject append one history step and bump the version
- an approved record is usable once, then a second consume is refused
- a rejected record is never usable
- an expired record cannot be reviewed or consumed

The same seed always produces the same report, so a failure reproduces.

```bash
npx vitest run fuzz/delegate_record
```

The workflow rules and operational checks are in
`contracts/liquidation/delegate_record.README.md`.
