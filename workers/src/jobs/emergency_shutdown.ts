export interface ShutdownContext {
  isShutdown: boolean;
  caller: string;
  guardians: string[];
  reason?: string;
}

export type ShutdownGuard = (ctx: ShutdownContext) => void;

export const requireProtocolActive: ShutdownGuard = (ctx) => {
  if (ctx.isShutdown) {
    throw new Error(`Protocol is in emergency shutdown: ${ctx.reason ?? "halted"}`);
  }
};

export const requireGuardianRole: ShutdownGuard = (ctx) => {
  if (!ctx.guardians.includes(ctx.caller)) {
    throw new Error(`Caller ${ctx.caller} lacks emergency guardian role`);
  }
};

export function composeShutdownGuards(...guards: ShutdownGuard[]): ShutdownGuard {
  return (ctx) => {
    for (const guard of guards) {
      guard(ctx);
    }
  };
}
