# Reviewable Dutch Auction Curve (#1909)

Separates Dutch auction validation, point evaluation, and trajectory sampling into
small reviewable stages in `contracts/auction/Dutch_auction_curve/index.ts`,
reusing canonical math from `contracts/accrual/Dutch_auction_curve.ts` and
supporting flashloan auction pricing in `contracts/flashloan/Dutch_auction_curve.ts`.

## Validation

```bash
npx vitest run contracts/auction/Dutch_auction_curve contracts/flashloan/Dutch_auction_curve.test.ts
```
