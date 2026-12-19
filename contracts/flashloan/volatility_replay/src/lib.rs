#![no_std]
//! Bounded volatility replay for the flash-loan volatility gate (issue #1976).
//!
//! Flash loans are paused while recent price volatility is above a limit. The
//! volatility comes from replaying a submitted window of price samples, which
//! is hostile input: an oversized window can exhaust the instruction budget,
//! and a crafted one (duplicate or out-of-order timestamps, zero prices) can
//! understate volatility and reopen flash loans during a price attack.
//! This crate puts hard ceilings on the replay before doing any arithmetic:
//!
//! - `declared_len` (the caller's content length in bytes) must equal the real
//!   encoded length and stay under `MAX_REPLAY_BYTES`;
//! - at most `MAX_REPLAY_SAMPLES` samples, and at least 2;
//! - timestamps strictly increasing (no duplicates, no reordering), prices > 0.

pub const BPS_DENOMINATOR: i128 = 10_000;
/// Encoded size of one sample: u64 timestamp + i128 price.
pub const SAMPLE_BYTES: usize = 8 + 16;
pub const MAX_REPLAY_SAMPLES: usize = 256;
pub const MAX_REPLAY_BYTES: usize = MAX_REPLAY_SAMPLES * SAMPLE_BYTES;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReplayError {
    /// Declared length is over the ceiling.
    ContentTooLarge {
        declared: usize,
        max: usize,
    },
    /// Declared length does not match the bytes actually supplied.
    LengthMismatch {
        declared: usize,
        actual: usize,
    },
    /// Payload is not a whole number of samples.
    Malformed,
    TooFewSamples,
    NonMonotonicTimestamp {
        index: usize,
    },
    InvalidPrice {
        index: usize,
    },
    Overflow,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Sample {
    pub timestamp: u64,
    pub price: i128,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct VolatilityStats {
    pub samples: u32,
    /// Largest absolute step-to-step return, in bps.
    pub max_abs_return_bps: i128,
    /// Mean absolute step-to-step return, in bps (floored).
    pub mean_abs_return_bps: i128,
}

/// Decode `payload` (big-endian `u64 timestamp || i128 price` records) after
/// checking it against the declared content length and the ceilings.
pub fn decode_replay<'a>(
    declared_len: usize,
    payload: &[u8],
    out: &'a mut [Sample; MAX_REPLAY_SAMPLES],
) -> Result<&'a [Sample], ReplayError> {
    if declared_len > MAX_REPLAY_BYTES {
        return Err(ReplayError::ContentTooLarge {
            declared: declared_len,
            max: MAX_REPLAY_BYTES,
        });
    }
    if payload.len() != declared_len {
        return Err(ReplayError::LengthMismatch {
            declared: declared_len,
            actual: payload.len(),
        });
    }
    if !payload.len().is_multiple_of(SAMPLE_BYTES) {
        return Err(ReplayError::Malformed);
    }
    let count = payload.len() / SAMPLE_BYTES;
    for (i, slot) in out.iter_mut().take(count).enumerate() {
        let chunk = &payload[i * SAMPLE_BYTES..(i + 1) * SAMPLE_BYTES];
        let mut ts = [0u8; 8];
        let mut px = [0u8; 16];
        ts.copy_from_slice(&chunk[..8]);
        px.copy_from_slice(&chunk[8..]);
        *slot = Sample {
            timestamp: u64::from_be_bytes(ts),
            price: i128::from_be_bytes(px),
        };
    }
    Ok(&out[..count])
}

/// Replay samples and compute volatility. Validates ordering and prices.
pub fn replay(samples: &[Sample]) -> Result<VolatilityStats, ReplayError> {
    if samples.len() > MAX_REPLAY_SAMPLES {
        return Err(ReplayError::ContentTooLarge {
            declared: samples.len() * SAMPLE_BYTES,
            max: MAX_REPLAY_BYTES,
        });
    }
    if samples.len() < 2 {
        return Err(ReplayError::TooFewSamples);
    }
    let mut max_abs = 0i128;
    let mut sum_abs = 0i128;
    for i in 0..samples.len() {
        if samples[i].price <= 0 {
            return Err(ReplayError::InvalidPrice { index: i });
        }
        if i == 0 {
            continue;
        }
        if samples[i].timestamp <= samples[i - 1].timestamp {
            return Err(ReplayError::NonMonotonicTimestamp { index: i });
        }
        let prev = samples[i - 1].price;
        let diff = (samples[i].price - prev)
            .checked_abs()
            .ok_or(ReplayError::Overflow)?;
        let ret = diff
            .checked_mul(BPS_DENOMINATOR)
            .ok_or(ReplayError::Overflow)?
            / prev;
        max_abs = max_abs.max(ret);
        sum_abs = sum_abs.checked_add(ret).ok_or(ReplayError::Overflow)?;
    }
    let steps = (samples.len() - 1) as i128;
    Ok(VolatilityStats {
        samples: samples.len() as u32,
        max_abs_return_bps: max_abs,
        mean_abs_return_bps: sum_abs / steps,
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReplayGateDecision {
    pub allowed: bool,
    pub max_return_bps: i128,
    pub stats: VolatilityStats,
}

/// Evaluate the flash-loan volatility gate and return both the decision and
/// computed [`VolatilityStats`] for contract event/metric emission.
/// Any replay error keeps flash loans closed (fail closed).
pub fn evaluate_flash_loan_gate(
    declared_len: usize,
    payload: &[u8],
    max_return_bps: i128,
) -> Result<ReplayGateDecision, ReplayError> {
    let mut buf = [Sample {
        timestamp: 0,
        price: 0,
    }; MAX_REPLAY_SAMPLES];
    let samples = decode_replay(declared_len, payload, &mut buf)?;
    let stats = replay(samples)?;
    Ok(ReplayGateDecision {
        allowed: stats.max_abs_return_bps <= max_return_bps,
        max_return_bps,
        stats,
    })
}

/// Flash loans stay open only while the worst step return is within the limit.
/// Any replay error keeps them closed (fail closed).
pub fn flash_loans_allowed(
    declared_len: usize,
    payload: &[u8],
    max_return_bps: i128,
) -> Result<bool, ReplayError> {
    Ok(evaluate_flash_loan_gate(declared_len, payload, max_return_bps)?.allowed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode(samples: &[(u64, i128)], out: &mut [u8]) -> usize {
        for (i, (ts, px)) in samples.iter().enumerate() {
            out[i * SAMPLE_BYTES..i * SAMPLE_BYTES + 8].copy_from_slice(&ts.to_be_bytes());
            out[i * SAMPLE_BYTES + 8..(i + 1) * SAMPLE_BYTES].copy_from_slice(&px.to_be_bytes());
        }
        samples.len() * SAMPLE_BYTES
    }

    #[test]
    fn replays_a_valid_window() {
        let mut buf = [0u8; MAX_REPLAY_BYTES + SAMPLE_BYTES];
        let n = encode(&[(1, 10_000), (2, 10_100), (3, 9_999)], &mut buf);
        let mut out = [Sample {
            timestamp: 0,
            price: 0,
        }; MAX_REPLAY_SAMPLES];
        let samples = decode_replay(n, &buf[..n], &mut out).unwrap();
        let stats = replay(samples).unwrap();
        assert_eq!(stats.samples, 3);
        assert_eq!(stats.max_abs_return_bps, 100); // 101/10100 -> 100 bps (floored)
        assert_eq!(stats.mean_abs_return_bps, 100);
        assert_eq!(flash_loans_allowed(n, &buf[..n], 100), Ok(true));
        assert_eq!(flash_loans_allowed(n, &buf[..n], 99), Ok(false));
    }

    #[test]
    fn enforces_content_length_ceilings() {
        let buf = [0u8; MAX_REPLAY_BYTES + SAMPLE_BYTES];
        assert_eq!(
            flash_loans_allowed(MAX_REPLAY_BYTES + SAMPLE_BYTES, &buf, 100),
            Err(ReplayError::ContentTooLarge {
                declared: MAX_REPLAY_BYTES + SAMPLE_BYTES,
                max: MAX_REPLAY_BYTES
            })
        );
        assert_eq!(
            flash_loans_allowed(48, &buf[..72], 100),
            Err(ReplayError::LengthMismatch {
                declared: 48,
                actual: 72
            })
        );
        assert_eq!(
            flash_loans_allowed(72, &buf[..48], 100),
            Err(ReplayError::LengthMismatch {
                declared: 72,
                actual: 48
            })
        );
        assert_eq!(
            flash_loans_allowed(50, &buf[..50], 100),
            Err(ReplayError::Malformed)
        );
    }

    #[test]
    fn a_full_window_at_the_ceiling_is_accepted() {
        let mut buf = [0u8; MAX_REPLAY_BYTES];
        let mut samples = [(0u64, 0i128); MAX_REPLAY_SAMPLES];
        for (i, s) in samples.iter_mut().enumerate() {
            *s = (i as u64 + 1, 1_000);
        }
        let n = encode(&samples, &mut buf);
        assert_eq!(flash_loans_allowed(n, &buf, 0), Ok(true));
    }

    #[test]
    fn crafted_windows_are_refused() {
        let s = |t, p| Sample {
            timestamp: t,
            price: p,
        };
        assert_eq!(replay(&[s(1, 100)]), Err(ReplayError::TooFewSamples));
        assert_eq!(
            replay(&[s(1, 100), s(1, 200)]),
            Err(ReplayError::NonMonotonicTimestamp { index: 1 })
        );
        assert_eq!(
            replay(&[s(2, 100), s(1, 200)]),
            Err(ReplayError::NonMonotonicTimestamp { index: 1 })
        );
        assert_eq!(
            replay(&[s(1, 100), s(2, 0)]),
            Err(ReplayError::InvalidPrice { index: 1 })
        );
        assert_eq!(
            replay(&[s(1, -5), s(2, 10)]),
            Err(ReplayError::InvalidPrice { index: 0 })
        );
        assert_eq!(
            replay(&[s(1, 1), s(2, i128::MAX)]),
            Err(ReplayError::Overflow)
        );
    }

    #[test]
    fn empty_and_single_sample_payloads_fail_closed() {
        assert_eq!(
            flash_loans_allowed(0, &[], 100),
            Err(ReplayError::TooFewSamples)
        );
        let mut buf = [0u8; SAMPLE_BYTES];
        let n = encode(&[(1, 10_000)], &mut buf);
        assert_eq!(
            flash_loans_allowed(n, &buf[..n], 100),
            Err(ReplayError::TooFewSamples)
        );
    }

    #[test]
    fn gate_decision_exposes_stats_and_negative_limit_fails_closed() {
        let mut buf = [0u8; SAMPLE_BYTES * 2];
        let n = encode(&[(10, 10_000), (20, 10_050)], &mut buf);
        let decision = evaluate_flash_loan_gate(n, &buf[..n], 50).unwrap();
        assert!(decision.allowed);
        assert_eq!(decision.max_return_bps, 50);
        assert_eq!(decision.stats.samples, 2);
        assert_eq!(decision.stats.max_abs_return_bps, 50);
        assert_eq!(decision.stats.mean_abs_return_bps, 50);

        let closed = evaluate_flash_loan_gate(n, &buf[..n], -1).unwrap();
        assert!(!closed.allowed);
    }

    #[test]
    fn direct_replay_enforces_sample_ceiling() {
        let too_many = [Sample {
            timestamp: 1,
            price: 100,
        }; MAX_REPLAY_SAMPLES + 1];
        assert_eq!(
            replay(&too_many),
            Err(ReplayError::ContentTooLarge {
                declared: (MAX_REPLAY_SAMPLES + 1) * SAMPLE_BYTES,
                max: MAX_REPLAY_BYTES,
            })
        );
    }
}
