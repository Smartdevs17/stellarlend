export interface SignedIntent {
  intentId: string;
  signer: string;
  nonce: number;
  expiresAtMs: number;
  signature: string;
  payload: Record<string, unknown>;
}

export interface IntentDispatcherAdapter {
  readonly name: string;
  verifySignature(intent: SignedIntent): boolean;
  dispatch(intent: SignedIntent): Promise<{ txHash: string }>;
}

export interface DispatchMetrics {
  dispatched: number;
  rejected: number;
}

export class SignedIntentDispatcher {
  private readonly metrics: DispatchMetrics = { dispatched: 0, rejected: 0 };
  private readonly adapter: IntentDispatcherAdapter;

  constructor(adapter: IntentDispatcherAdapter) {
    this.adapter = adapter;
  }

  async execute(intent: SignedIntent, nowMs = Date.now()) {
    if (nowMs > intent.expiresAtMs || !this.adapter.verifySignature(intent)) {
      this.metrics.rejected += 1;
      throw new Error(`Rejected signed intent ${intent.intentId} via ${this.adapter.name}`);
    }
    const res = await this.adapter.dispatch(intent);
    this.metrics.dispatched += 1;
    return res;
  }

  getMetrics(): DispatchMetrics {
    return { ...this.metrics };
  }
}
