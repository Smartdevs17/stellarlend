export interface TimelockProposal {
  proposalId: string;
  target: string;
  etaSec: number;
  executed: boolean;
  cancelled: boolean;
}

export interface TimelockPersistenceBoundary {
  save(proposal: TimelockProposal): Promise<void>;
  load(proposalId: string): Promise<TimelockProposal | null>;
}

export function canExecuteProposal(proposal: TimelockProposal, nowSec: number): boolean {
  return !proposal.executed && !proposal.cancelled && nowSec >= proposal.etaSec;
}

export async function scheduleTimelockProposal(
  store: TimelockPersistenceBoundary,
  proposalId: string,
  target: string,
  nowSec: number,
  minDelaySec = 3600,
): Promise<TimelockProposal> {
  const proposal: TimelockProposal = {
    proposalId,
    target,
    etaSec: nowSec + minDelaySec,
    executed: false,
    cancelled: false,
  };
  await store.save(proposal);
  return proposal;
}

export async function executeTimelockProposal(
  store: TimelockPersistenceBoundary,
  proposalId: string,
  nowSec: number,
): Promise<TimelockProposal> {
  const proposal = await store.load(proposalId);
  if (!proposal) throw new Error(`Proposal ${proposalId} not found`);
  if (!canExecuteProposal(proposal, nowSec)) {
    throw new Error(`Proposal ${proposalId} is not ready for execution`);
  }
  const updated: TimelockProposal = { ...proposal, executed: true };
  await store.save(updated);
  return updated;
}
