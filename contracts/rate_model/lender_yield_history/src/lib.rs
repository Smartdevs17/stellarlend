#![no_std]
//! Signed and byte-bounded lender yield history (issue #1979).

pub const RECORD_BYTES: usize = 16;
pub const MAX_RECORDS: usize = 128;
pub const MIN_RECORDS: usize = 2;
pub const MAX_HISTORY_BYTES: usize = RECORD_BYTES * MAX_RECORDS;
pub const MAX_YIELD_BPS: u64 = 100_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct YieldPoint { pub timestamp_secs: u64, pub yield_bps: u64 }
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HistoryError { TooLarge, LengthMismatch, Malformed, TooFewRecords, TooManyRecords, BadSignature, NonMonotonicTime, FutureRecord, StaleHistory, YieldOutOfBounds }
pub trait YieldHistoryVerifier { fn verify(&self, payload: &[u8], signature: &[u8]) -> bool; }

/// Verify bytes before exposing decoded records. A host verifier should use Ed25519.
pub fn verify_history<'a, V: YieldHistoryVerifier>(declared_len: usize, payload: &[u8], signature: &[u8], now_secs: u64, max_age_secs: u64, verifier: &V, out: &'a mut [YieldPoint; MAX_RECORDS]) -> Result<&'a [YieldPoint], HistoryError> {
    if declared_len > MAX_HISTORY_BYTES { return Err(HistoryError::TooLarge); }
    if declared_len != payload.len() { return Err(HistoryError::LengthMismatch); }
    if payload.len() % RECORD_BYTES != 0 { return Err(HistoryError::Malformed); }
    let count = payload.len() / RECORD_BYTES;
    if count < MIN_RECORDS { return Err(HistoryError::TooFewRecords); }
    if count > MAX_RECORDS { return Err(HistoryError::TooManyRecords); }
    if signature.len() != 64 || !verifier.verify(payload, signature) { return Err(HistoryError::BadSignature); }
    let mut previous = 0;
    for (i, slot) in out.iter_mut().take(count).enumerate() {
        let offset = i * RECORD_BYTES;
        let timestamp = u64::from_be_bytes(payload[offset..offset+8].try_into().unwrap());
        let yield_bps = u64::from_be_bytes(payload[offset+8..offset+16].try_into().unwrap());
        if i > 0 && timestamp <= previous { return Err(HistoryError::NonMonotonicTime); }
        if timestamp > now_secs { return Err(HistoryError::FutureRecord); }
        if yield_bps > MAX_YIELD_BPS { return Err(HistoryError::YieldOutOfBounds); }
        *slot = YieldPoint { timestamp_secs: timestamp, yield_bps };
        previous = timestamp;
    }
    if max_age_secs == 0 || now_secs - previous > max_age_secs { return Err(HistoryError::StaleHistory); }
    Ok(&out[..count])
}
#[cfg(test)]
extern crate std;

#[cfg(test)]
mod tests {
    use super::*;
    use std::vec::Vec;

    struct Accept;
    impl YieldHistoryVerifier for Accept {
        fn verify(&self, _: &[u8], signature: &[u8]) -> bool { signature == &[7; 64] }
    }

    fn data(points: &[(u64, u64)]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for (timestamp, yield_bps) in points {
            bytes.extend_from_slice(&timestamp.to_be_bytes());
            bytes.extend_from_slice(&yield_bps.to_be_bytes());
        }
        bytes
    }

    fn empty_output() -> [YieldPoint; MAX_RECORDS] {
        [YieldPoint { timestamp_secs: 0, yield_bps: 0 }; MAX_RECORDS]
    }

    #[test]
    fn accepts_signed_fresh_history() {
        let bytes = data(&[(90, 100), (100, 200)]);
        let mut output = empty_output();
        let history = verify_history(bytes.len(), &bytes, &[7; 64], 100, 20, &Accept, &mut output).unwrap();
        assert_eq!(history[1].yield_bps, 200);
    }

    #[test]
    fn checks_size_before_signature() {
        let mut output = empty_output();
        assert_eq!(verify_history(MAX_HISTORY_BYTES + 1, &[], &[0; 64], 100, 20, &Accept, &mut output), Err(HistoryError::TooLarge));
    }

    #[test]
    fn rejects_mismatched_malformed_or_short_payloads() {
        let mut output = empty_output();
        assert_eq!(verify_history(32, &[0; 16], &[7; 64], 100, 20, &Accept, &mut output), Err(HistoryError::LengthMismatch));
        assert_eq!(verify_history(17, &[0; 17], &[7; 64], 100, 20, &Accept, &mut output), Err(HistoryError::Malformed));
        assert_eq!(verify_history(16, &[0; 16], &[7; 64], 100, 20, &Accept, &mut output), Err(HistoryError::TooFewRecords));
    }

    #[test]
    fn rejects_bad_signatures_and_nonmonotonic_points() {
        let mut output = empty_output();
        let bytes = data(&[(90, 1), (100, 2)]);
        assert_eq!(verify_history(bytes.len(), &bytes, &[0; 64], 100, 20, &Accept, &mut output), Err(HistoryError::BadSignature));
        let bytes = data(&[(100, 1), (100, 2)]);
        assert_eq!(verify_history(bytes.len(), &bytes, &[7; 64], 100, 20, &Accept, &mut output), Err(HistoryError::NonMonotonicTime));
    }

    #[test]
    fn rejects_future_stale_and_excess_yield() {
        let mut output = empty_output();
        for bytes in [data(&[(90, 1), (101, 2)]), data(&[(1, 1), (2, 2)]), data(&[(90, 1), (100, MAX_YIELD_BPS + 1)])] {
            assert!(verify_history(bytes.len(), &bytes, &[7; 64], 100, 20, &Accept, &mut output).is_err());
        }
    }
}