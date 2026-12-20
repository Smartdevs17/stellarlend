# Collateral Swap Boundary Fuzz Harness (#1914)

Seeded deterministic fuzz harness over the typed collateral swap boundary in
[`backend/src/services/collateral_swap.ts`](../../backend/src/services/collateral_swap.ts).

Verifies:
- rejection of identical assets, invalid numeric encodings, and disallowed router URLs
- exact fee conservation (`expectedOut + feeAmount === grossOut`)
- slippage limits (`effectiveSlippageBps <= maxSlippageBps`)
- post-swap health factor preservation (`postHealthFactorBps >= minHealthFactorBps`)

## Validation

```bash
npx vitest run fuzz/collateral_swap backend/src/services/collateral_swap.test.ts
```
