export type PositionState = "open" | "upgrading" | "upgraded" | "closed";

export function assertPositionUpgradeTransition(from: PositionState, to: PositionState): void {
  const allowed: Record<PositionState, PositionState[]> = {
    open: ["upgrading", "closed"],
    upgrading: ["upgraded", "open"],
    upgraded: ["closed"],
    closed: [],
  };
  if (!allowed[from].includes(to)) {
    throw new Error(`Invalid position upgrade transition: ${from} -> ${to}`);
  }
}

export interface ExitBatchItem {
  userId: string;
  amount: bigint;
}

export function splitExitBatch(items: ExitBatchItem[], maxBatchSize: number): ExitBatchItem[][] {
  if (maxBatchSize < 1) throw new Error("maxBatchSize must be at least 1");
  const batches: ExitBatchItem[][] = [];
  for (let i = 0; i < items.length; i += maxBatchSize) {
    batches.push(items.slice(i, i + maxBatchSize));
  }
  return batches;
}

export interface DutchAuctionContext {
  startPrice: bigint;
  floorPrice: bigint;
  startSec: number;
  endSec: number;
  nowSec: number;
}

export type AuctionGuard = (ctx: DutchAuctionContext) => void;

export const requireValidAuctionWindow: AuctionGuard = (ctx) => {
  if (ctx.endSec <= ctx.startSec) throw new Error("Invalid Dutch auction window");
};

export const requireValidAuctionBounds: AuctionGuard = (ctx) => {
  if (ctx.startPrice < ctx.floorPrice) throw new Error("startPrice must be >= floorPrice");
};

export function computeDutchAuctionPrice(
  ctx: DutchAuctionContext,
  guards: AuctionGuard[] = [requireValidAuctionWindow, requireValidAuctionBounds],
): bigint {
  for (const guard of guards) guard(ctx);
  if (ctx.nowSec <= ctx.startSec) return ctx.startPrice;
  if (ctx.nowSec >= ctx.endSec) return ctx.floorPrice;
  const elapsed = BigInt(ctx.nowSec - ctx.startSec);
  const duration = BigInt(ctx.endSec - ctx.startSec);
  const drop = ((ctx.startPrice - ctx.floorPrice) * elapsed) / duration;
  return ctx.startPrice - drop;
}

export function applyReserveFactor(grossInterest: bigint, reserveFactorBps: bigint): {
  reserveShare: bigint;
  supplierShare: bigint;
} {
  if (grossInterest < 0n || reserveFactorBps < 0n || reserveFactorBps > 10_000n) {
    throw new Error("Invalid reserve factor parameters");
  }
  const reserveShare = (grossInterest * reserveFactorBps) / 10_000n;
  return {
    reserveShare,
    supplierShare: grossInterest - reserveShare,
  };
}
