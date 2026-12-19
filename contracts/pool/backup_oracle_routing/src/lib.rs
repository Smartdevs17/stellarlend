#![no_std]
//! Bounded backup oracle quote routing (issue #1978).

pub const MAX_ORACLE_SOURCES: usize = 8;
pub const MAX_QUOTE_CONTENT_LENGTH: u32 = 8 * 1024;
pub const MAX_QUOTE_AGE_SECS: u64 = 3_600;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct OracleQuote {
    pub source_id: u32,
    pub price: u128,
    pub published_at_secs: u64,
    pub content_length: u32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RoutedQuote {
    pub source_id: u32,
    pub price: u128,
    pub published_at_secs: u64,
    pub skipped_quotes: u32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RouteError {
    UnauthorizedAdmin,
    TooManySources,
    TooManyQuotes,
    EmptySourceList,
    DuplicateSource,
    DuplicateQuote,
    InvalidSource,
    InvalidAgeLimit,
    NoUsableQuote,
}

/// Holds the admin-configured source priority used for every routing decision.
pub struct BackupOracleRouter {
    source_priority: [u32; MAX_ORACLE_SOURCES],
    source_count: usize,
    max_age_secs: u64,
}

impl BackupOracleRouter {
    pub fn new(source_priority: &[u32], max_age_secs: u64) -> Result<Self, RouteError> {
        validate_config(source_priority, max_age_secs)?;
        let mut configured = [0; MAX_ORACLE_SOURCES];
        configured[..source_priority.len()].copy_from_slice(source_priority);
        Ok(Self { source_priority: configured, source_count: source_priority.len(), max_age_secs })
    }

    /// Replace source order or freshness only after the host authorizes an admin.
    pub fn update_config(
        &mut self,
        caller_is_admin: bool,
        source_priority: &[u32],
        max_age_secs: u64,
    ) -> Result<(), RouteError> {
        if !caller_is_admin { return Err(RouteError::UnauthorizedAdmin); }
        validate_config(source_priority, max_age_secs)?;
        self.source_priority = [0; MAX_ORACLE_SOURCES];
        self.source_priority[..source_priority.len()].copy_from_slice(source_priority);
        self.source_count = source_priority.len();
        self.max_age_secs = max_age_secs;
        Ok(())
    }

    /// Use the configured order; invalid quotes are skipped for safe failover.
    pub fn route(&self, quotes: &[OracleQuote], now_secs: u64) -> Result<RoutedQuote, RouteError> {
        route_backup(&self.source_priority[..self.source_count], quotes, now_secs, self.max_age_secs)
    }
}

fn validate_config(source_priority: &[u32], max_age_secs: u64) -> Result<(), RouteError> {
    if source_priority.is_empty() { return Err(RouteError::EmptySourceList); }
    if source_priority.len() > MAX_ORACLE_SOURCES { return Err(RouteError::TooManySources); }
    if max_age_secs == 0 || max_age_secs > MAX_QUOTE_AGE_SECS { return Err(RouteError::InvalidAgeLimit); }
    for (index, source_id) in source_priority.iter().enumerate() {
        if *source_id == 0 { return Err(RouteError::InvalidSource); }
        if source_priority[..index].contains(source_id) { return Err(RouteError::DuplicateSource); }
    }
    Ok(())
}

fn route_backup(
    source_priority: &[u32],
    quotes: &[OracleQuote],
    now_secs: u64,
    max_age_secs: u64,
) -> Result<RoutedQuote, RouteError> {
    if quotes.len() > MAX_ORACLE_SOURCES { return Err(RouteError::TooManyQuotes); }
    for (index, quote) in quotes.iter().enumerate() {
        if quotes[..index].iter().any(|prior| prior.source_id == quote.source_id) {
            return Err(RouteError::DuplicateQuote);
        }
    }
    let mut skipped = 0;
    for source_id in source_priority {
        let quote = match quotes.iter().find(|quote| quote.source_id == *source_id) {
            Some(quote) => quote,
            None => { skipped += 1; continue; }
        };
        if quote.content_length > MAX_QUOTE_CONTENT_LENGTH || quote.price == 0
            || quote.published_at_secs > now_secs
            || now_secs - quote.published_at_secs > max_age_secs {
            skipped += 1;
            continue;
        }
        return Ok(RoutedQuote {
            source_id: quote.source_id,
            price: quote.price,
            published_at_secs: quote.published_at_secs,
            skipped_quotes: skipped,
        });
    }
    Err(RouteError::NoUsableQuote)
}

#[cfg(test)]
extern crate std;

#[cfg(test)]
mod tests {
    use super::*;

    fn quote(source_id: u32, price: u128, at: u64, length: u32) -> OracleQuote {
        OracleQuote { source_id, price, published_at_secs: at, content_length: length }
    }
    fn router() -> BackupOracleRouter { BackupOracleRouter::new(&[1, 2], 60).unwrap() }

    #[test]
    fn selects_primary_in_admin_configured_order() {
        let routed = router().route(&[quote(1, 10, 100, 20), quote(2, 11, 100, 20)], 100).unwrap();
        assert_eq!(routed.source_id, 1);
    }

    #[test]
    fn falls_back_after_oversize_stale_future_or_zero_quotes() {
        let routed = router().route(&[quote(1, 10, 100, MAX_QUOTE_CONTENT_LENGTH + 1), quote(2, 11, 100, 20)], 100).unwrap();
        assert_eq!(routed.source_id, 2);
        assert_eq!(routed.skipped_quotes, 1);
    }

    #[test]
    fn rejects_invalid_or_unauthorized_configuration() {
        assert_eq!(BackupOracleRouter::new(&[], 10).err(), Some(RouteError::EmptySourceList));
        assert_eq!(BackupOracleRouter::new(&[1; 9], 10).err(), Some(RouteError::TooManySources));
        assert_eq!(BackupOracleRouter::new(&[1, 1], 10).err(), Some(RouteError::DuplicateSource));
        assert_eq!(BackupOracleRouter::new(&[0], 10).err(), Some(RouteError::InvalidSource));
        assert_eq!(BackupOracleRouter::new(&[1], MAX_QUOTE_AGE_SECS + 1).err(), Some(RouteError::InvalidAgeLimit));
        assert_eq!(router().update_config(false, &[3], 30), Err(RouteError::UnauthorizedAdmin));
    }

    #[test]
    fn valid_admin_update_replaces_sources_and_age_atomically() {
        let mut router = router();
        assert_eq!(router.update_config(true, &[3], 30), Ok(()));
        assert_eq!(router.route(&[quote(3, 1, 100, 10)], 100).unwrap().source_id, 3);
    }

    #[test]
    fn fails_closed_without_fresh_quotes() {
        let router = router();
        assert_eq!(router.route(&[quote(1, 0, 100, 2)], 100), Err(RouteError::NoUsableQuote));
        assert_eq!(router.route(&[quote(1, 1, 100, 2)], 161), Err(RouteError::NoUsableQuote));
        assert_eq!(router.route(&[quote(1, 1, 101, 2)], 100), Err(RouteError::NoUsableQuote));
    }

    #[test]
    fn accepts_exact_age_and_length_ceilings() {
        let routed = router().route(&[quote(1, 1, 40, MAX_QUOTE_CONTENT_LENGTH)], 100).unwrap();
        assert_eq!(routed.source_id, 1);
    }
}
