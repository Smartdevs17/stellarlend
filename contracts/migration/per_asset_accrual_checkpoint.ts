export interface AccrualCheckpoint {
  asset: string;
  accrualIndex: bigint;
  checkpointTimestamp: number;
}

export interface CheckpointProposal {
  id: string;
  checkpoint: AccrualCheckpoint;
  proposer: string;
  approvals: string[];
  eta: number;
  executed: boolean;
  cancelled: boolean;
}

export interface TimelockMultisigConfig {
  signers: readonly string[];
  quorum: number;
  minDelaySeconds: number;
  onEvent?: (event: string, payload: Record<string, unknown>) => void;
}

/**
 * Enforces per-asset accrual checkpoint updates behind an M-of-N timelocked
 * multisig with strict monotonicity guarantees (#1983).
 */
export class TimelockedAccrualCheckpointGovernor {
  private readonly signers: Set<string>;
  private readonly quorum: number;
  private readonly minDelaySeconds: number;
  private readonly onEvent?: (event: string, payload: Record<string, unknown>) => void;
  private readonly proposals = new Map<string, CheckpointProposal>();
  private readonly committed = new Map<string, AccrualCheckpoint>();
  private seq = 0;

  constructor(config: TimelockMultisigConfig) {
    const unique = new Set(config.signers.map((s) => s.trim()).filter(Boolean));
    if (unique.size === 0 || config.quorum < 1 || config.quorum > unique.size) {
      throw new Error('Invalid multisig quorum configuration');
    }
    if (!Number.isInteger(config.minDelaySeconds) || config.minDelaySeconds <= 0) {
      throw new Error('minDelaySeconds must be a positive integer');
    }
    this.signers = unique;
    this.quorum = config.quorum;
    this.minDelaySeconds = config.minDelaySeconds;
    this.onEvent = config.onEvent;
  }

  propose(proposer: string, checkpoint: AccrualCheckpoint, nowSeconds: number): CheckpointProposal {
    this.assertSigner(proposer);
    this.assertMonotonic(checkpoint);
    const id = `chk-${++this.seq}`;
    const proposal: CheckpointProposal = {
      id,
      checkpoint: { ...checkpoint },
      proposer,
      approvals: [proposer],
      eta: nowSeconds + this.minDelaySeconds,
      executed: false,
      cancelled: false,
    };
    this.proposals.set(id, proposal);
    this.onEvent?.('checkpoint_proposed', { id, asset: checkpoint.asset, proposer, eta: proposal.eta });
    return { ...proposal, approvals: [...proposal.approvals] };
  }

  approve(proposalId: string, signer: string): CheckpointProposal {
    this.assertSigner(signer);
    const proposal = this.requireActiveProposal(proposalId);
    if (!proposal.approvals.includes(signer)) {
      proposal.approvals.push(signer);
      this.onEvent?.('checkpoint_approved', {
        id: proposalId,
        signer,
        approvals: proposal.approvals.length,
      });
    }
    return { ...proposal, approvals: [...proposal.approvals] };
  }

  cancel(proposalId: string, signer: string): void {
    this.assertSigner(signer);
    const proposal = this.requireActiveProposal(proposalId);
    proposal.cancelled = true;
    this.onEvent?.('checkpoint_cancelled', { id: proposalId, signer });
  }

  execute(proposalId: string, nowSeconds: number): AccrualCheckpoint {
    const proposal = this.requireActiveProposal(proposalId);
    if (proposal.approvals.length < this.quorum) {
      throw new Error(`Insufficient approvals: ${proposal.approvals.length} < ${this.quorum}`);
    }
    if (nowSeconds < proposal.eta) {
      throw new Error(`Timelock not expired: now ${nowSeconds} < eta ${proposal.eta}`);
    }
    this.assertMonotonic(proposal.checkpoint);

    proposal.executed = true;
    this.committed.set(proposal.checkpoint.asset, { ...proposal.checkpoint });
    this.onEvent?.('checkpoint_executed', {
      id: proposalId,
      asset: proposal.checkpoint.asset,
      accrualIndex: proposal.checkpoint.accrualIndex.toString(),
    });
    return { ...proposal.checkpoint };
  }

  getCommitted(asset: string): AccrualCheckpoint | undefined {
    const current = this.committed.get(asset);
    return current ? { ...current } : undefined;
  }

  private assertSigner(actor: string): void {
    if (!this.signers.has(actor)) {
      throw new Error(`Unauthorized signer: ${actor}`);
    }
  }

  private requireActiveProposal(id: string): CheckpointProposal {
    const proposal = this.proposals.get(id);
    if (!proposal) throw new Error(`Proposal not found: ${id}`);
    if (proposal.executed) throw new Error(`Proposal already executed: ${id}`);
    if (proposal.cancelled) throw new Error(`Proposal cancelled: ${id}`);
    return proposal;
  }

  private assertMonotonic(next: AccrualCheckpoint): void {
    if (!next.asset.trim() || next.accrualIndex <= 0n || next.checkpointTimestamp <= 0) {
      throw new Error('Invalid accrual checkpoint payload');
    }
    const prev = this.committed.get(next.asset);
    if (prev) {
      if (next.accrualIndex < prev.accrualIndex) {
        throw new Error(`Non-monotonic accrualIndex for ${next.asset}`);
      }
      if (next.checkpointTimestamp <= prev.checkpointTimestamp) {
        throw new Error(`Non-monotonic checkpointTimestamp for ${next.asset}`);
      }
    }
  }
}
