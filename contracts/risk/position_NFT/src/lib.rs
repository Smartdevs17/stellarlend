#![no_std]
//! Tokenized lending position NFT registry and risk guards (issue #1987).
//!
//! Each minted [`PositionNft`] represents an isolated collateral/debt position
//! that can be inspected, updated, transferred (when healthy and transferable),
//! and burned once debt is repaid to zero.

/// Basis-points denominator (100% = 10_000 bps).
pub const BPS_DENOMINATOR: u32 = 10_000;

/// Minimum health factor (100% = 10_000 bps) required to transfer a position NFT.
pub const MIN_TRANSFER_HEALTH_BPS: u32 = 10_000;

/// Default maximum number of tracked positions in [`PositionNftRegistry`].
pub const DEFAULT_MAX_POSITIONS: usize = 64;

/// Errors returned by [`PositionNftRegistry`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PositionNftError {
    DuplicateTokenId,
    NotFound,
    Unauthorized,
    InvalidOwner,
    NonTransferable,
    OutstandingDebt { debt_amount: i128 },
    UnhealthyPosition { health_bps: u32, min_bps: u32 },
    InvalidParameters,
    CapacityExceeded,
}

/// Risk tier classification derived from a position's health factor.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RiskTier {
    /// Debt is zero or health factor >= 150% (15_000 bps).
    Safe,
    /// Health factor in [115%, 150%).
    Moderate,
    /// Health factor in [100%, 115%).
    Elevated,
    /// Health factor < 100% (liquidatable).
    Critical,
}

/// Tokenized collateral-and-debt lending position.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PositionNft {
    pub token_id: u64,
    pub owner: [u8; 32],
    pub collateral_amount: i128,
    pub debt_amount: i128,
    pub collateral_factor_bps: u32,
    pub minted_at_secs: u64,
    pub transferable: bool,
}

impl PositionNft {
    /// Computes the position health factor in basis points:
    /// `floor((collateral_amount * collateral_factor_bps) / debt_amount)`.
    /// Returns `u32::MAX` when `debt_amount == 0`.
    pub fn health_factor_bps(&self) -> Result<u32, PositionNftError> {
        if self.collateral_amount < 0
            || self.debt_amount < 0
            || self.collateral_factor_bps == 0
            || self.collateral_factor_bps > BPS_DENOMINATOR
        {
            return Err(PositionNftError::InvalidParameters);
        }
        if self.debt_amount == 0 {
            return Ok(u32::MAX);
        }
        let weighted = self
            .collateral_amount
            .checked_mul(self.collateral_factor_bps as i128)
            .ok_or(PositionNftError::InvalidParameters)?;
        let ratio = weighted / self.debt_amount;
        if ratio > u32::MAX as i128 {
            Ok(u32::MAX)
        } else {
            Ok(ratio as u32)
        }
    }

    /// Classifies the position into a [`RiskTier`].
    pub fn risk_tier(&self) -> Result<RiskTier, PositionNftError> {
        let hf = self.health_factor_bps()?;
        Ok(match hf {
            0..=9_999 => RiskTier::Critical,
            10_000..=11_499 => RiskTier::Elevated,
            11_500..=14_999 => RiskTier::Moderate,
            _ => RiskTier::Safe,
        })
    }
}

#[derive(Clone, Copy, Debug)]
struct Slot {
    occupied: bool,
    position: PositionNft,
}

impl Default for Slot {
    fn default() -> Self {
        Self {
            occupied: false,
            position: PositionNft {
                token_id: 0,
                owner: [0u8; 32],
                collateral_amount: 0,
                debt_amount: 0,
                collateral_factor_bps: 0,
                minted_at_secs: 0,
                transferable: false,
            },
        }
    }
}

/// Fixed-capacity `no_std` registry for tokenized lending positions.
#[derive(Clone, Debug)]
pub struct PositionNftRegistry<const N: usize = DEFAULT_MAX_POSITIONS> {
    slots: [Slot; N],
    active_count: usize,
}

impl<const N: usize> Default for PositionNftRegistry<N> {
    fn default() -> Self {
        Self::new()
    }
}

impl<const N: usize> PositionNftRegistry<N> {
    pub fn new() -> Self {
        Self {
            slots: [Slot::default(); N],
            active_count: 0,
        }
    }

    pub const fn active_count(&self) -> usize {
        self.active_count
    }

    /// Mints a new position NFT after validating parameters and uniqueness.
    pub fn mint(&mut self, position: PositionNft) -> Result<(), PositionNftError> {
        if position.owner == [0u8; 32] {
            return Err(PositionNftError::InvalidOwner);
        }
        position.health_factor_bps()?;

        let mut free_idx = None;
        for (i, slot) in self.slots.iter().enumerate() {
            if slot.occupied && slot.position.token_id == position.token_id {
                return Err(PositionNftError::DuplicateTokenId);
            }
            if !slot.occupied && free_idx.is_none() {
                free_idx = Some(i);
            }
        }

        let idx = free_idx.ok_or(PositionNftError::CapacityExceeded)?;
        self.slots[idx] = Slot {
            occupied: true,
            position,
        };
        self.active_count += 1;
        Ok(())
    }

    /// Looks up a position NFT by `token_id`.
    pub fn get(&self, token_id: u64) -> Option<&PositionNft> {
        self.slots
            .iter()
            .find(|s| s.occupied && s.position.token_id == token_id)
            .map(|s| &s.position)
    }

    /// Updates collateral and debt balances for an existing position.
    pub fn update_balances(
        &mut self,
        token_id: u64,
        collateral_amount: i128,
        debt_amount: i128,
    ) -> Result<PositionNft, PositionNftError> {
        let slot = self
            .slots
            .iter_mut()
            .find(|s| s.occupied && s.position.token_id == token_id)
            .ok_or(PositionNftError::NotFound)?;

        let mut next = slot.position;
        next.collateral_amount = collateral_amount;
        next.debt_amount = debt_amount;
        next.health_factor_bps()?;

        slot.position = next;
        Ok(next)
    }

    /// Transfers a position NFT to `new_owner` if `caller` is the current owner,
    /// the position is transferable, and its health factor clears [`MIN_TRANSFER_HEALTH_BPS`].
    pub fn transfer(
        &mut self,
        token_id: u64,
        caller: [u8; 32],
        new_owner: [u8; 32],
    ) -> Result<(), PositionNftError> {
        if new_owner == [0u8; 32] {
            return Err(PositionNftError::InvalidOwner);
        }
        let slot = self
            .slots
            .iter_mut()
            .find(|s| s.occupied && s.position.token_id == token_id)
            .ok_or(PositionNftError::NotFound)?;

        if slot.position.owner != caller {
            return Err(PositionNftError::Unauthorized);
        }
        if !slot.position.transferable {
            return Err(PositionNftError::NonTransferable);
        }
        let hf = slot.position.health_factor_bps()?;
        if hf < MIN_TRANSFER_HEALTH_BPS {
            return Err(PositionNftError::UnhealthyPosition {
                health_bps: hf,
                min_bps: MIN_TRANSFER_HEALTH_BPS,
            });
        }
        slot.position.owner = new_owner;
        Ok(())
    }

    /// Burns a position NFT once its debt has been completely repaid.
    pub fn burn(&mut self, token_id: u64, caller: [u8; 32]) -> Result<(), PositionNftError> {
        let slot = self
            .slots
            .iter_mut()
            .find(|s| s.occupied && s.position.token_id == token_id)
            .ok_or(PositionNftError::NotFound)?;

        if slot.position.owner != caller {
            return Err(PositionNftError::Unauthorized);
        }
        if slot.position.debt_amount > 0 {
            return Err(PositionNftError::OutstandingDebt {
                debt_amount: slot.position.debt_amount,
            });
        }
        slot.occupied = false;
        self.active_count -= 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_position(token_id: u64, owner: u8) -> PositionNft {
        PositionNft {
            token_id,
            owner: [owner; 32],
            collateral_amount: 20_000,
            debt_amount: 10_000,
            collateral_factor_bps: 8_000,
            minted_at_secs: 1_700_000_000,
            transferable: true,
        }
    }

    #[test]
    fn mint_transfer_update_and_burn_lifecycle() {
        let mut reg = PositionNftRegistry::<4>::new();
        reg.mint(sample_position(1, 1)).unwrap();
        assert_eq!(reg.active_count(), 1);

        let pos = reg.get(1).unwrap();
        assert_eq!(pos.health_factor_bps(), Ok(16_000));
        assert_eq!(pos.risk_tier(), Ok(RiskTier::Safe));

        reg.transfer(1, [1; 32], [2; 32]).unwrap();
        assert_eq!(reg.get(1).unwrap().owner, [2; 32]);

        // Cannot burn with outstanding debt
        assert_eq!(
            reg.burn(1, [2; 32]),
            Err(PositionNftError::OutstandingDebt {
                debt_amount: 10_000
            })
        );

        // Repay debt and burn
        reg.update_balances(1, 20_000, 0).unwrap();
        reg.burn(1, [2; 32]).unwrap();
        assert_eq!(reg.active_count(), 0);
        assert!(reg.get(1).is_none());
    }

    #[test]
    fn blocks_transfer_when_unhealthy_or_non_transferable() {
        let mut reg = PositionNftRegistry::<4>::new();
        let mut pos = sample_position(1, 1);
        pos.collateral_amount = 10_000;
        pos.debt_amount = 9_000; // weighted = 8_000 -> hf = 8_888 bps (< 10_000)
        reg.mint(pos).unwrap();
        assert_eq!(reg.get(1).unwrap().risk_tier(), Ok(RiskTier::Critical));

        assert_eq!(
            reg.transfer(1, [1; 32], [2; 32]),
            Err(PositionNftError::UnhealthyPosition {
                health_bps: 8_888,
                min_bps: MIN_TRANSFER_HEALTH_BPS
            })
        );

        let mut locked = sample_position(2, 1);
        locked.transferable = false;
        reg.mint(locked).unwrap();
        assert_eq!(
            reg.transfer(2, [1; 32], [2; 32]),
            Err(PositionNftError::NonTransferable)
        );
    }

    #[test]
    fn enforces_uniqueness_and_authorization() {
        let mut reg = PositionNftRegistry::<2>::new();
        reg.mint(sample_position(1, 1)).unwrap();
        assert_eq!(
            reg.mint(sample_position(1, 2)),
            Err(PositionNftError::DuplicateTokenId)
        );
        assert_eq!(
            reg.transfer(1, [9; 32], [2; 32]),
            Err(PositionNftError::Unauthorized)
        );
        assert_eq!(
            reg.transfer(1, [1; 32], [0; 32]),
            Err(PositionNftError::InvalidOwner)
        );
    }
}
