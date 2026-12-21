# Timelock Proposal Runbook

- **Persistence Boundary**: `TimelockPersistenceBoundary` isolates storage reads/writes from deterministic ETA and execution-state transitions.
- **Verification**: Ensure `nowSec >= proposal.etaSec` and neither `executed` nor `cancelled` is set before executing queued proposals.
