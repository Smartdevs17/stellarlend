import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';

export const MIGRATION_VETO_DOMAIN = 'stellarlend:migration-veto:v1';
export const MIGRATION_GENESIS_HASH = '0'.repeat(64);

export type MigrationLifecycleStatus = 'pending_veto' | 'vetoed' | 'executed' | 'cancelled';

export type MigrationAuditEvent =
  | 'migration_scheduled'
  | 'migration_vetoed'
  | 'migration_veto_quorum'
  | 'migration_executed'
  | 'migration_cancelled';

export interface MigrationGuardian {
  guardianId: string;
  publicKeyPem: string;
  weight: number;
}

export interface MigrationSpec {
  migrationId: string;
  contractAddress: string;
  fromVersion: string;
  toVersion: string;
  wasmHashHex: string;
  stateChecksumHex: string;
}

export interface SignedMigrationAuditEntry {
  sequence: number;
  migrationId: string;
  event: MigrationAuditEvent;
  actorId: string;
  publicKeyPem: string;
  specDigest: string;
  summary: string;
  timestampSecs: number;
  nonce: number;
  signatureHex: string;
  prevHash: string;
  entryHash: string;
}

export interface MigrationRecord {
  spec: MigrationSpec;
  specDigest: string;
  proposerId: string;
  status: MigrationLifecycleStatus;
  openedAtSecs: number;
  vetoDeadlineSecs: number;
  vetoThresholdWeight: number;
  accumulatedVetoWeight: number;
  vetoingGuardians: string[];
  executedAtSecs?: number;
}

export interface MigrationCoordinatorConfig {
  guardians: readonly MigrationGuardian[];
  proposers: Readonly<Record<string, string>>;
  vetoThresholdWeight: number;
  minVetoWindowSecs: number;
  auditorKeyPair?: { actorId: string; publicKeyPem: string; privateKeyPem: string };
  onEvent?: (event: string, fields: Record<string, unknown>) => void;
}

export function generateMigrationKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

export function computeMigrationSpecDigest(spec: MigrationSpec): string {
  const canonical = [
    spec.migrationId,
    spec.contractAddress,
    spec.fromVersion,
    spec.toVersion,
    spec.wasmHashHex.toLowerCase(),
    spec.stateChecksumHex.toLowerCase(),
  ].join('|');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function buildMigrationSigningPayload(fields: {
  event: MigrationAuditEvent;
  migrationId: string;
  actorId: string;
  specDigest: string;
  summary: string;
  timestampSecs: number;
  nonce: number;
}): string {
  return [
    MIGRATION_VETO_DOMAIN,
    fields.event,
    fields.migrationId,
    fields.actorId,
    fields.specDigest,
    fields.summary.replace(/\|/g, '%7C').replace(/\r?\n/g, ' '),
    String(fields.timestampSecs),
    String(fields.nonce),
  ].join('|');
}

export function signMigrationIntent(
  fields: Parameters<typeof buildMigrationSigningPayload>[0],
  privateKeyPem: string,
): string {
  const payload = buildMigrationSigningPayload(fields);
  return sign(null, Buffer.from(payload, 'utf8'), privateKeyPem).toString('hex');
}

export function computeMigrationAuditHash(
  entry: Omit<SignedMigrationAuditEntry, 'entryHash'>,
): string {
  const raw = [
    MIGRATION_VETO_DOMAIN,
    String(entry.sequence),
    entry.prevHash,
    entry.migrationId,
    entry.event,
    entry.actorId,
    entry.specDigest,
    entry.summary.replace(/\|/g, '%7C').replace(/\r?\n/g, ' '),
    String(entry.timestampSecs),
    String(entry.nonce),
    entry.signatureHex.toLowerCase(),
  ].join('|');
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function verifyMigrationAuditChain(
  entries: readonly SignedMigrationAuditEntry[],
): { valid: boolean; headHash: string; checked: number; reason?: string } {
  let prevHash = MIGRATION_GENESIS_HASH;
  let lastTs = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || entry.sequence !== i + 1) {
      return { valid: false, headHash: prevHash, checked: i, reason: 'sequence discontinuity' };
    }
    if (entry.prevHash !== prevHash) {
      return { valid: false, headHash: prevHash, checked: i, reason: 'hash chain mismatch' };
    }
    if (entry.timestampSecs < lastTs) {
      return { valid: false, headHash: prevHash, checked: i, reason: 'non-monotonic timestamp' };
    }
    if (computeMigrationAuditHash(entry) !== entry.entryHash) {
      return { valid: false, headHash: prevHash, checked: i, reason: 'tampered entryHash' };
    }
    const payload = buildMigrationSigningPayload(entry);
    const sigValid =
      /^[0-9a-fA-F]{128}$/.test(entry.signatureHex) &&
      verify(null, Buffer.from(payload, 'utf8'), entry.publicKeyPem, Buffer.from(entry.signatureHex, 'hex'));
    if (!sigValid) {
      return { valid: false, headHash: prevHash, checked: i, reason: 'invalid Ed25519 signature' };
    }
    prevHash = entry.entryHash;
    lastTs = entry.timestampSecs;
  }
  return { valid: true, headHash: prevHash, checked: entries.length };
}

export class MigrationVetoCoordinator {
  private readonly guardians = new Map<string, MigrationGuardian>();
  private readonly proposers: Readonly<Record<string, string>>;
  private readonly vetoThresholdWeight: number;
  private readonly minVetoWindowSecs: number;
  private readonly auditorKeyPair?: { actorId: string; publicKeyPem: string; privateKeyPem: string };
  private readonly onEvent?: (event: string, fields: Record<string, unknown>) => void;
  private readonly migrations = new Map<string, MigrationRecord>();
  private readonly auditLog: SignedMigrationAuditEntry[] = [];
  private readonly actorNonces = new Map<string, number>();
  private auditorNonce = 0;

  constructor(config: MigrationCoordinatorConfig) {
    if (!Number.isInteger(config.vetoThresholdWeight) || config.vetoThresholdWeight <= 0) {
      throw new Error('vetoThresholdWeight must be a positive integer');
    }
    if (!Number.isInteger(config.minVetoWindowSecs) || config.minVetoWindowSecs <= 0) {
      throw new Error('minVetoWindowSecs must be a positive integer');
    }
    let totalWeight = 0;
    for (const g of config.guardians) {
      if (!g.guardianId.trim() || g.weight <= 0 || !g.publicKeyPem.includes('BEGIN PUBLIC KEY')) {
        throw new Error(`Invalid guardian configuration: ${g.guardianId}`);
      }
      this.guardians.set(g.guardianId, { ...g });
      totalWeight += g.weight;
    }
    if (totalWeight < config.vetoThresholdWeight) {
      throw new Error('Guardian total weight below vetoThresholdWeight');
    }
    this.proposers = { ...config.proposers };
    this.vetoThresholdWeight = config.vetoThresholdWeight;
    this.minVetoWindowSecs = config.minVetoWindowSecs;
    this.auditorKeyPair = config.auditorKeyPair;
    this.onEvent = config.onEvent;
  }

  scheduleMigration(params: {
    spec: MigrationSpec;
    proposerId: string;
    openedAtSecs: number;
    windowSecs?: number;
    nonce: number;
    signatureHex: string;
  }): MigrationRecord {
    const proposerKey = this.proposers[params.proposerId];
    if (!proposerKey) {
      throw new Error(`Unauthorized proposer: ${params.proposerId}`);
    }
    if (this.migrations.has(params.spec.migrationId)) {
      throw new Error(`Migration already exists: ${params.spec.migrationId}`);
    }
    const windowSecs = params.windowSecs ?? this.minVetoWindowSecs;
    if (windowSecs < this.minVetoWindowSecs) {
      throw new Error(`windowSecs ${windowSecs} below minVetoWindowSecs ${this.minVetoWindowSecs}`);
    }
    if (!/^[0-9a-fA-F]{64}$/.test(params.spec.wasmHashHex) || !/^[0-9a-fA-F]{64}$/.test(params.spec.stateChecksumHex)) {
      throw new Error('wasmHashHex and stateChecksumHex must be 64-char hex digests');
    }

    const specDigest = computeMigrationSpecDigest(params.spec);
    const summary = `${params.spec.fromVersion}->${params.spec.toVersion}:window=${windowSecs}`;
    this.verifySignedIntent(
      {
        event: 'migration_scheduled',
        migrationId: params.spec.migrationId,
        actorId: params.proposerId,
        specDigest,
        summary,
        timestampSecs: params.openedAtSecs,
        nonce: params.nonce,
      },
      params.signatureHex,
      proposerKey,
    );

    const record: MigrationRecord = {
      spec: { ...params.spec },
      specDigest,
      proposerId: params.proposerId,
      status: 'pending_veto',
      openedAtSecs: params.openedAtSecs,
      vetoDeadlineSecs: params.openedAtSecs + windowSecs,
      vetoThresholdWeight: this.vetoThresholdWeight,
      accumulatedVetoWeight: 0,
      vetoingGuardians: [],
    };
    this.migrations.set(params.spec.migrationId, record);
    this.appendAuditEntry({
      migrationId: params.spec.migrationId,
      event: 'migration_scheduled',
      actorId: params.proposerId,
      publicKeyPem: proposerKey,
      specDigest,
      summary,
      timestampSecs: params.openedAtSecs,
      nonce: params.nonce,
      signatureHex: params.signatureHex,
    });
    this.emit('migration_scheduled', { migrationId: params.spec.migrationId, vetoDeadlineSecs: record.vetoDeadlineSecs });
    return this.cloneRecord(record);
  }

  vetoMigration(params: {
    migrationId: string;
    guardianId: string;
    specDigest: string;
    reason: string;
    castAtSecs: number;
    nonce: number;
    signatureHex: string;
  }): MigrationRecord {
    const record = this.requireMigration(params.migrationId);
    if (record.status !== 'pending_veto') {
      throw new Error(`Migration '${params.migrationId}' is not active (${record.status})`);
    }
    if (params.castAtSecs < record.openedAtSecs || params.castAtSecs >= record.vetoDeadlineSecs) {
      throw new Error(`Veto outside active window [${record.openedAtSecs}, ${record.vetoDeadlineSecs})`);
    }
    const guardian = this.guardians.get(params.guardianId);
    if (!guardian) {
      throw new Error(`Unauthorized guardian: ${params.guardianId}`);
    }
    if (record.vetoingGuardians.includes(params.guardianId)) {
      throw new Error(`Duplicate veto from guardian: ${params.guardianId}`);
    }
    if (params.specDigest.toLowerCase() !== record.specDigest) {
      throw new Error('specDigest mismatch on guardian veto');
    }
    const summary = params.reason.trim();
    if (!summary) {
      throw new Error('Veto reason must not be empty');
    }

    this.verifySignedIntent(
      {
        event: 'migration_vetoed',
        migrationId: record.spec.migrationId,
        actorId: guardian.guardianId,
        specDigest: record.specDigest,
        summary,
        timestampSecs: params.castAtSecs,
        nonce: params.nonce,
      },
      params.signatureHex,
      guardian.publicKeyPem,
    );

    record.vetoingGuardians.push(guardian.guardianId);
    record.accumulatedVetoWeight += guardian.weight;
    this.appendAuditEntry({
      migrationId: record.spec.migrationId,
      event: 'migration_vetoed',
      actorId: guardian.guardianId,
      publicKeyPem: guardian.publicKeyPem,
      specDigest: record.specDigest,
      summary,
      timestampSecs: params.castAtSecs,
      nonce: params.nonce,
      signatureHex: params.signatureHex,
    });
    this.emit('migration_veto_cast', {
      migrationId: record.spec.migrationId,
      guardianId: guardian.guardianId,
      accumulatedVetoWeight: record.accumulatedVetoWeight,
    });

    if (record.accumulatedVetoWeight >= record.vetoThresholdWeight) {
      record.status = 'vetoed';
      this.appendAuditorMilestone(
        record.spec.migrationId,
        'migration_veto_quorum',
        record.specDigest,
        `quorum=${record.accumulatedVetoWeight}/${record.vetoThresholdWeight}`,
        params.castAtSecs,
      );
      this.emit('migration_halted_by_veto', { migrationId: record.spec.migrationId });
    }
    return this.cloneRecord(record);
  }

  executeMigration(params: {
    migrationId: string;
    actorId: string;
    executedAtSecs: number;
    nonce: number;
    signatureHex: string;
  }): MigrationRecord {
    const record = this.requireMigration(params.migrationId);
    if (record.status !== 'pending_veto') {
      throw new Error(`Migration '${params.migrationId}' cannot execute in status '${record.status}'`);
    }
    if (params.executedAtSecs < record.vetoDeadlineSecs) {
      throw new Error(`Veto window still active until ${record.vetoDeadlineSecs}`);
    }
    const proposerKey = this.proposers[params.actorId];
    if (!proposerKey) {
      throw new Error(`Unauthorized executor: ${params.actorId}`);
    }
    const auditCheck = verifyMigrationAuditChain(this.auditLog);
    if (!auditCheck.valid) {
      throw new Error(`Cannot execute migration with compromised audit chain: ${auditCheck.reason}`);
    }

    const summary = `executed:${record.spec.fromVersion}->${record.spec.toVersion}:vetoWeight=${record.accumulatedVetoWeight}`;
    this.verifySignedIntent(
      {
        event: 'migration_executed',
        migrationId: record.spec.migrationId,
        actorId: params.actorId,
        specDigest: record.specDigest,
        summary,
        timestampSecs: params.executedAtSecs,
        nonce: params.nonce,
      },
      params.signatureHex,
      proposerKey,
    );

    record.status = 'executed';
    record.executedAtSecs = params.executedAtSecs;
    this.appendAuditEntry({
      migrationId: record.spec.migrationId,
      event: 'migration_executed',
      actorId: params.actorId,
      publicKeyPem: proposerKey,
      specDigest: record.specDigest,
      summary,
      timestampSecs: params.executedAtSecs,
      nonce: params.nonce,
      signatureHex: params.signatureHex,
    });
    this.emit('migration_executed', { migrationId: record.spec.migrationId, executedAtSecs: params.executedAtSecs });
    return this.cloneRecord(record);
  }

  cancelMigration(params: {
    migrationId: string;
    proposerId: string;
    reason: string;
    cancelledAtSecs: number;
    nonce: number;
    signatureHex: string;
  }): MigrationRecord {
    const record = this.requireMigration(params.migrationId);
    if (record.status !== 'pending_veto') {
      throw new Error(`Migration '${params.migrationId}' cannot be cancelled in status '${record.status}'`);
    }
    if (params.proposerId !== record.proposerId) {
      throw new Error('Only the scheduling proposer may cancel a pending migration');
    }
    const proposerKey = this.proposers[params.proposerId];
    if (!proposerKey) {
      throw new Error(`Missing proposer key: ${params.proposerId}`);
    }
    const summary = params.reason.trim();
    if (!summary) {
      throw new Error('Cancellation reason must not be empty');
    }
    this.verifySignedIntent(
      {
        event: 'migration_cancelled',
        migrationId: record.spec.migrationId,
        actorId: params.proposerId,
        specDigest: record.specDigest,
        summary,
        timestampSecs: params.cancelledAtSecs,
        nonce: params.nonce,
      },
      params.signatureHex,
      proposerKey,
    );

    record.status = 'cancelled';
    this.appendAuditEntry({
      migrationId: record.spec.migrationId,
      event: 'migration_cancelled',
      actorId: params.proposerId,
      publicKeyPem: proposerKey,
      specDigest: record.specDigest,
      summary,
      timestampSecs: params.cancelledAtSecs,
      nonce: params.nonce,
      signatureHex: params.signatureHex,
    });
    this.emit('migration_cancelled', { migrationId: record.spec.migrationId, reason: summary });
    return this.cloneRecord(record);
  }

  getMigration(migrationId: string): MigrationRecord | undefined {
    const rec = this.migrations.get(migrationId);
    return rec ? this.cloneRecord(rec) : undefined;
  }

  exportSignedAuditBundle(migrationId?: string): readonly SignedMigrationAuditEntry[] {
    const list = migrationId ? this.auditLog.filter((e) => e.migrationId === migrationId) : this.auditLog;
    return list.map((e) => ({ ...e }));
  }

  private requireMigration(migrationId: string): MigrationRecord {
    const rec = this.migrations.get(migrationId);
    if (!rec) throw new Error(`Migration not found: ${migrationId}`);
    return rec;
  }

  private verifySignedIntent(
    fields: Parameters<typeof buildMigrationSigningPayload>[0],
    signatureHex: string,
    publicKeyPem: string,
  ): void {
    const prevNonce = this.actorNonces.get(fields.actorId) ?? 0;
    if (!Number.isSafeInteger(fields.nonce) || fields.nonce <= prevNonce) {
      throw new Error(`Replay or non-monotonic nonce for '${fields.actorId}': ${fields.nonce}`);
    }
    const payload = buildMigrationSigningPayload(fields);
    const valid =
      /^[0-9a-fA-F]{128}$/.test(signatureHex) &&
      verify(null, Buffer.from(payload, 'utf8'), publicKeyPem, Buffer.from(signatureHex, 'hex'));
    if (!valid) {
      throw new Error(`Invalid Ed25519 signature for '${fields.actorId}'`);
    }
    this.actorNonces.set(fields.actorId, fields.nonce);
  }

  private appendAuditEntry(
    partial: Omit<SignedMigrationAuditEntry, 'sequence' | 'prevHash' | 'entryHash'>,
  ): void {
    const prevHash = this.auditLog[this.auditLog.length - 1]?.entryHash ?? MIGRATION_GENESIS_HASH;
    const sequence = this.auditLog.length + 1;
    const base = { ...partial, sequence, prevHash, signatureHex: partial.signatureHex.toLowerCase() };
    this.auditLog.push({ ...base, entryHash: computeMigrationAuditHash(base) });
  }

  private appendAuditorMilestone(
    migrationId: string,
    event: 'migration_veto_quorum',
    specDigest: string,
    summary: string,
    timestampSecs: number,
  ): void {
    if (!this.auditorKeyPair) return;
    const nonce = ++this.auditorNonce;
    const signatureHex = signMigrationIntent(
      { event, migrationId, actorId: this.auditorKeyPair.actorId, specDigest, summary, timestampSecs, nonce },
      this.auditorKeyPair.privateKeyPem,
    );
    this.appendAuditEntry({
      migrationId,
      event,
      actorId: this.auditorKeyPair.actorId,
      publicKeyPem: this.auditorKeyPair.publicKeyPem,
      specDigest,
      summary,
      timestampSecs,
      nonce,
      signatureHex,
    });
  }

  private cloneRecord(rec: MigrationRecord): MigrationRecord {
    return { ...rec, spec: { ...rec.spec }, vetoingGuardians: [...rec.vetoingGuardians] };
  }

  private emit(event: string, fields: Record<string, unknown>): void {
    try {
      this.onEvent?.(event, fields);
    } catch { /* isolate observer errors */ }
  }
}
