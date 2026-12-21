import { BucketAuthorizer, type BucketContext, type BucketStore } from '../../../../contracts/accrual/LTV_bucket/index';

/** The signed value is the exact rate to apply; callers cannot substitute a new rate. */
export async function updateInterestRate(token: string, context: Omit<BucketContext, 'scope'>,
  authorizer: BucketAuthorizer, store: BucketStore): Promise<void> {
  const claims = authorizer.verify(token, { ...context, scope: 'rate:update' });
  if (!await store.applyOnce(claims)) throw new Error('NONCE_REPLAYED');
}
