import { createHash } from 'crypto';
import { Logger } from '../utils/logger';

export interface Attestation {
  id: string;
  issuer: string;
  subject: string;
  claims: Record<string, unknown>;
  issuedAt: number;
  expiresAt: number;
  signature: string;
}

export interface RevocationRecord {
  attestationId: string;
  revokedAt: number;
  reason: string;
  revokedBy: string;
  replayNonce: string;
}

export interface ReplayEntry {
  attestationId: string;
  operationType: 'issue' | 'revoke';
  timestamp: number;
  nonce: string;
  hash: string;
}

export class AttestationRevocationService {
  private attestations: Map<string, Attestation> = new Map();
  private revocations: Map<string, RevocationRecord> = new Map();
  private replayLog: ReplayEntry[] = [];
  private nonceCache: Set<string> = new Set();

  constructor(private readonly logger: Logger) {}

  public issueAttestation(attestation: Attestation): boolean {
    if (this.attestations.has(attestation.id)) {
      this.logger.warn('Attestation already exists', { id: attestation.id });
      return false;
    }

    const nonce = this.generateNonce();
    const replayEntry: ReplayEntry = {
      attestationId: attestation.id,
      operationType: 'issue',
      timestamp: Date.now(),
      nonce,
      hash: this.computeHash(attestation),
    };

    this.attestations.set(attestation.id, attestation);
    this.replayLog.push(replayEntry);
    this.nonceCache.add(nonce);

    this.logger.info('Attestation issued', {
      id: attestation.id,
      issuer: attestation.issuer,
      subject: attestation.subject,
      nonce,
    });

    return true;
  }

  public revokeAttestation(
    attestationId: string,
    reason: string,
    revokedBy: string,
    nonce?: string,
  ): RevocationRecord | null {
    const attestation = this.attestations.get(attestationId);
    if (!attestation) {
      this.logger.warn('Cannot revoke non-existent attestation', { attestationId });
      return null;
    }

    if (this.revocations.has(attestationId)) {
      this.logger.warn('Attestation already revoked', { attestationId });
      return null;
    }

    const replayNonce = nonce ?? this.generateNonce();

    if (this.nonceCache.has(replayNonce)) {
      this.logger.error('Nonce reuse detected; replay attack prevented', {
        attestationId,
        nonce: replayNonce,
      });
      return null;
    }

    const revocation: RevocationRecord = {
      attestationId,
      revokedAt: Date.now(),
      reason,
      revokedBy,
      replayNonce,
    };

    this.revocations.set(attestationId, revocation);
    this.nonceCache.add(replayNonce);

    const replayEntry: ReplayEntry = {
      attestationId,
      operationType: 'revoke',
      timestamp: revocation.revokedAt,
      nonce: replayNonce,
      hash: this.computeRevocationHash(revocation),
    };

    this.replayLog.push(replayEntry);

    this.logger.info('Attestation revoked', {
      attestationId,
      reason,
      revokedBy,
      nonce: replayNonce,
    });

    return revocation;
  }

  public isRevoked(attestationId: string): boolean {
    return this.revocations.has(attestationId);
  }

  public getAttestation(attestationId: string): Attestation | null {
    const attestation = this.attestations.get(attestationId);
    if (!attestation) return null;

    if (this.isRevoked(attestationId)) {
      this.logger.info('Attempted to retrieve revoked attestation', {
        attestationId,
      });
      return null;
    }

    if (Date.now() > attestation.expiresAt) {
      this.logger.info('Attempted to retrieve expired attestation', {
        attestationId,
      });
      return null;
    }

    return attestation;
  }

  public verifyAttestation(attestationId: string): boolean {
    const attestation = this.getAttestation(attestationId);
    if (!attestation) return false;

    const computedHash = this.computeHash(attestation);
    const issuanceEntry = this.replayLog.find(
      (entry) => entry.attestationId === attestationId && entry.operationType === 'issue',
    );

    if (!issuanceEntry || issuanceEntry.hash !== computedHash) {
      this.logger.warn('Attestation verification failed', { attestationId });
      return false;
    }

    return true;
  }

  public replayOperations(fromTimestamp: number): ReplayEntry[] {
    const entries = this.replayLog.filter((entry) => entry.timestamp >= fromTimestamp);

    this.logger.info('Replaying operations', {
      fromTimestamp,
      entryCount: entries.length,
    });

    return entries;
  }

  public validateReplayLog(): boolean {
    const seenNonces = new Set<string>();

    for (const entry of this.replayLog) {
      if (seenNonces.has(entry.nonce)) {
        this.logger.error('Replay log validation failed; duplicate nonce', {
          attestationId: entry.attestationId,
          nonce: entry.nonce,
        });
        return false;
      }
      seenNonces.add(entry.nonce);

      if (entry.operationType === 'issue') {
        const attestation = this.attestations.get(entry.attestationId);
        if (!attestation) {
          this.logger.error('Replay log validation failed; missing attestation', {
            attestationId: entry.attestationId,
          });
          return false;
        }

        const computedHash = this.computeHash(attestation);
        if (computedHash !== entry.hash) {
          this.logger.error('Replay log validation failed; hash mismatch', {
            attestationId: entry.attestationId,
          });
          return false;
        }
      } else if (entry.operationType === 'revoke') {
        const revocation = this.revocations.get(entry.attestationId);
        if (!revocation) {
          this.logger.error('Replay log validation failed; missing revocation', {
            attestationId: entry.attestationId,
          });
          return false;
        }

        const computedHash = this.computeRevocationHash(revocation);
        if (computedHash !== entry.hash) {
          this.logger.error('Replay log validation failed; revocation hash mismatch', {
            attestationId: entry.attestationId,
          });
          return false;
        }
      }
    }

    this.logger.info('Replay log validation passed', {
      totalEntries: this.replayLog.length,
    });

    return true;
  }

  private generateNonce(): string {
    return `${Date.now()}_${Math.random().toString(36).substr(2, 16)}`;
  }

  private computeHash(attestation: Attestation): string {
    const data = JSON.stringify({
      id: attestation.id,
      issuer: attestation.issuer,
      subject: attestation.subject,
      claims: attestation.claims,
      issuedAt: attestation.issuedAt,
      expiresAt: attestation.expiresAt,
    });

    return createHash('sha256').update(data).digest('hex');
  }

  private computeRevocationHash(revocation: RevocationRecord): string {
    const data = JSON.stringify({
      attestationId: revocation.attestationId,
      revokedAt: revocation.revokedAt,
      reason: revocation.reason,
      revokedBy: revocation.revokedBy,
      replayNonce: revocation.replayNonce,
    });

    return createHash('sha256').update(data).digest('hex');
  }

  public getStats() {
    return {
      totalAttestations: this.attestations.size,
      totalRevocations: this.revocations.size,
      replayLogSize: this.replayLog.length,
      nonceCacheSize: this.nonceCache.size,
      activeAttestations: Array.from(this.attestations.values()).filter(
        (att) => !this.isRevoked(att.id) && Date.now() <= att.expiresAt,
      ).length,
    };
  }
}
