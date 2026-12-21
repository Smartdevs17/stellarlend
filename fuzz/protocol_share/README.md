# fuzz/protocol_share

Deterministic fuzz harness for `contracts/rate_model/protocol_share.ts` (issue #1972).

`runProtocolShareFuzz({ seed, iterations })` draws amounts up to i128::MAX and
up to 8 recipients whose shares add up to at most 100%, then checks:

- **conservation**: recipient shares plus the supplier remainder equal the interest
- **no negative shares**
- **floor rounding**: each share is `floor(interest * bps / 10000)`
- **monotonicity**: one more unit of interest never lowers a share

It then feeds hostile amounts (negative, fractional, exponent, hex, padded, NaN,
Infinity, unsafe integers, above i128::MAX, non-numbers) and checks that each is
refused with `ProtocolShareError`. The report lists up to 10 failures with the
inputs, and the same seed reproduces them.

```bash
npx vitest run fuzz/protocol_share contracts/rate_model/protocol_share.test.ts
```
