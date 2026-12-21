#![no_std]
//! Signed, bounded liquidation rate-shock scenarios (issue #1980).

pub const HEADER_BYTES: usize = 28;
pub const RECORD_BYTES: usize = 56;
pub const MAX_SCENARIOS: usize = 64;
pub const MAX_SCENARIO_BYTES: usize = 4 * 1024;
pub const MAX_INTENT_TTL_SECS: u64 = 300;
pub const MAX_USED_NONCES: usize = 256;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ShockScenario { pub asset_id:u32, pub shock_bps:i32, pub oracle_price:u128, pub collateral:u128, pub debt:u128 }
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ScenarioError { TooLarge, LengthMismatch, Malformed, TooManyScenarios, BadSignature, NotYetValid, Expired, TtlTooLong, InvalidShock, InvalidAsset, InvalidPrice, NonceReplayed, ReplayCacheFull }
pub trait ScenarioVerifier { fn verify(&self, signer: u64, payload: &[u8], signature: &[u8]) -> bool; }

pub struct RateShockGate { used: [Option<(u64,u64)>; MAX_USED_NONCES] }
impl RateShockGate {
    pub const fn new() -> Self { Self { used: [None; MAX_USED_NONCES] } }
    pub fn verify_and_record<'a,V:ScenarioVerifier>(&mut self, verifier:&V, signer:u64, declared_len:usize, payload:&[u8], signature:&[u8], now_secs:u64, out:&'a mut [ShockScenario;MAX_SCENARIOS]) -> Result<&'a [ShockScenario],ScenarioError> {
        if declared_len > MAX_SCENARIO_BYTES { return Err(ScenarioError::TooLarge); }
        if declared_len != payload.len() { return Err(ScenarioError::LengthMismatch); }
        if payload.len() < HEADER_BYTES { return Err(ScenarioError::Malformed); }
        if signature.len() != 64 || !verifier.verify(signer,payload,signature) { return Err(ScenarioError::BadSignature); }
        let nonce=read_u64(payload,0); let issued=read_u64(payload,8); let expires=read_u64(payload,16); let count=read_u32(payload,24) as usize;
        if expires <= issued { return Err(ScenarioError::Expired); }
        if expires - issued > MAX_INTENT_TTL_SECS { return Err(ScenarioError::TtlTooLong); }
        if now_secs < issued { return Err(ScenarioError::NotYetValid); }
        if now_secs >= expires { return Err(ScenarioError::Expired); }
        if count == 0 || count > MAX_SCENARIOS { return Err(ScenarioError::TooManyScenarios); }
        let expected=HEADER_BYTES.checked_add(count.checked_mul(RECORD_BYTES).ok_or(ScenarioError::Malformed)?).ok_or(ScenarioError::Malformed)?;
        if payload.len()!=expected { return Err(ScenarioError::Malformed); }
        let mut free=None;
        for (i,slot) in self.used.iter_mut().enumerate() { if matches!(slot,Some((_,expiry)) if *expiry<=now_secs) { *slot=None; } if slot.is_none() && free.is_none() { free=Some(i); } }
        if self.used.iter().flatten().any(|(seen,_)|*seen==nonce) { return Err(ScenarioError::NonceReplayed); }
        let slot=free.ok_or(ScenarioError::ReplayCacheFull)?;
        for (i,record) in out.iter_mut().take(count).enumerate() {
            let o=HEADER_BYTES+i*RECORD_BYTES; let asset=read_u32(payload,o); let shock=read_i32(payload,o+4);
            if asset==0 { return Err(ScenarioError::InvalidAsset); }
            if !(-9_900..=10_000).contains(&shock) { return Err(ScenarioError::InvalidShock); }
            let price=read_u128(payload,o+8); if price==0 { return Err(ScenarioError::InvalidPrice); }
            *record=ShockScenario{asset_id:asset,shock_bps:shock,oracle_price:price,collateral:read_u128(payload,o+24),debt:read_u128(payload,o+40)};
        }
        self.used[slot]=Some((nonce,expires));
        Ok(&out[..count])
    }
}
impl Default for RateShockGate { fn default()->Self { Self::new() } }
fn read_u32(b:&[u8],o:usize)->u32 { u32::from_be_bytes(b[o..o+4].try_into().unwrap()) }
fn read_i32(b:&[u8],o:usize)->i32 { i32::from_be_bytes(b[o..o+4].try_into().unwrap()) }
fn read_u64(b:&[u8],o:usize)->u64 { u64::from_be_bytes(b[o..o+8].try_into().unwrap()) }
fn read_u128(b:&[u8],o:usize)->u128 { u128::from_be_bytes(b[o..o+16].try_into().unwrap()) }
#[cfg(test)]
extern crate std;

#[cfg(test)]
mod tests {
    use super::*;
    use std::vec::Vec;

    struct Accept;
    impl ScenarioVerifier for Accept {
        fn verify(&self, _: u64, _: &[u8], signature: &[u8]) -> bool { signature == &[7; 64] }
    }

    fn put_u32(bytes: &mut Vec<u8>, value: u32) { bytes.extend_from_slice(&value.to_be_bytes()); }
    fn put_u64(bytes: &mut Vec<u8>, value: u64) { bytes.extend_from_slice(&value.to_be_bytes()); }
    fn put_u128(bytes: &mut Vec<u8>, value: u128) { bytes.extend_from_slice(&value.to_be_bytes()); }

    fn payload(nonce: u64, shock_bps: i32) -> Vec<u8> {
        let mut bytes = Vec::new();
        put_u64(&mut bytes, nonce);
        put_u64(&mut bytes, 100);
        put_u64(&mut bytes, 200);
        put_u32(&mut bytes, 1);
        put_u32(&mut bytes, 1);
        bytes.extend_from_slice(&shock_bps.to_be_bytes());
        put_u128(&mut bytes, 10);
        put_u128(&mut bytes, 20);
        put_u128(&mut bytes, 5);
        bytes
    }

    fn output() -> [ShockScenario; MAX_SCENARIOS] {
        [ShockScenario { asset_id: 0, shock_bps: 0, oracle_price: 0, collateral: 0, debt: 0 }; MAX_SCENARIOS]
    }

    #[test]
    fn accepts_signed_scenario_and_consumes_nonce() {
        let bytes = payload(1, -500);
        let mut gate = RateShockGate::new();
        let mut out = output();
        let result = gate.verify_and_record(&Accept, 7, bytes.len(), &bytes, &[7; 64], 150, &mut out).unwrap();
        assert_eq!(result[0].shock_bps, -500);
        assert_eq!(gate.verify_and_record(&Accept, 7, bytes.len(), &bytes, &[7; 64], 151, &mut out), Err(ScenarioError::NonceReplayed));
    }

    #[test]
    fn checks_length_before_signature() {
        let mut gate = RateShockGate::new();
        let mut out = output();
        assert_eq!(gate.verify_and_record(&Accept, 7, MAX_SCENARIO_BYTES + 1, &[], &[0; 64], 150, &mut out), Err(ScenarioError::TooLarge));
    }

    #[test]
    fn refuses_bad_signatures_and_shocks() {
        let mut gate = RateShockGate::new();
        let mut out = output();
        let bytes = payload(1, 0);
        assert_eq!(gate.verify_and_record(&Accept, 7, bytes.len(), &bytes, &[0; 64], 150, &mut out), Err(ScenarioError::BadSignature));
        let bytes = payload(2, 10_001);
        assert_eq!(gate.verify_and_record(&Accept, 7, bytes.len(), &bytes, &[7; 64], 150, &mut out), Err(ScenarioError::InvalidShock));
    }

    #[test]
    fn rejects_ttl_and_time_boundaries() {
        let mut gate = RateShockGate::new();
        let mut out = output();
        let mut bytes = payload(1, 0);
        bytes[16..24].copy_from_slice(&500u64.to_be_bytes());
        assert_eq!(gate.verify_and_record(&Accept, 7, bytes.len(), &bytes, &[7; 64], 150, &mut out), Err(ScenarioError::TtlTooLong));
        let bytes = payload(2, 0);
        assert_eq!(gate.verify_and_record(&Accept, 7, bytes.len(), &bytes, &[7; 64], 99, &mut out), Err(ScenarioError::NotYetValid));
        assert_eq!(gate.verify_and_record(&Accept, 7, bytes.len(), &bytes, &[7; 64], 200, &mut out), Err(ScenarioError::Expired));
    }

    #[test]
    fn rejects_malformed_envelopes_and_invalid_records() {
        let mut gate = RateShockGate::new();
        let mut out = output();
        let mut bytes = payload(1, 0);
        bytes[28..32].copy_from_slice(&0u32.to_be_bytes());
        assert_eq!(gate.verify_and_record(&Accept, 7, bytes.len(), &bytes, &[7; 64], 150, &mut out), Err(ScenarioError::InvalidAsset));
        let mut bytes = payload(2, 0);
        bytes.pop();
        assert_eq!(gate.verify_and_record(&Accept, 7, bytes.len(), &bytes, &[7; 64], 150, &mut out), Err(ScenarioError::Malformed));
    }
}