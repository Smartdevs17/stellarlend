import { BucketAuthorizer, type BucketContext, type BucketStore } from '../../../contracts/accrual/LTV_bucket/index';

export async function updateLtvBucket(token: string, context: Omit<BucketContext, 'scope'>,
  authorizer: BucketAuthorizer, store: BucketStore): Promise<void> {
  const claims = authorizer.verify(token, { ...context, scope: 'ltv:update' });
  if (!await store.applyOnce(claims)) throw new Error('NONCE_REPLAYED');
}
