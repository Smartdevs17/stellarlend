#![no_std]
//! Typed parameter primitives for the lending pool (issue #1760).

pub mod registry;
pub mod update;

pub use registry::{
    AssetParameters, AssetParametersUpdate, ParameterError, ParameterRegistry, BPS_DIVISOR,
    MAX_ASSETS, MAX_RESERVE_FACTOR_BPS,
};
pub use update::{
    PendingUpdate, UpdateError, UpdateQueue, MAX_UPDATE_DELAY_SECS, MIN_UPDATE_DELAY_SECS,
    UPDATE_GRACE_SECS,
};
