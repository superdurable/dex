// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

/// Stored offset that means no lease is held.
const DISARMED: u64 = 0;
/// How far before the first armed deadline offsets start, so later deadlines are never earlier.
const ORIGIN_LEAD: Duration = Duration::from_secs(3600);
/// The low bit of the authorization state, set once the newest acquisition is revoked.
const REVOKED_BIT: u64 = 1;

/// The node lease's local monotonic deadline; any thread reads it without locks or the runtime.
///
/// One handle may serve several lease acquisitions in turn. Each acquisition returns its own
/// [`LeaseAuthorization`], which a later acquisition ends for good.
#[derive(Clone, Debug)]
pub struct LeaseValidityDeadline {
    cell: Arc<DeadlineCell>,
}

#[derive(Debug)]
struct DeadlineCell {
    /// Derived from the first armed deadline, so a paused Tokio clock and real time never mix.
    origin: OnceLock<Instant>,
    /// Nanoseconds after `origin`, plus one; [`DISARMED`] when no lease is held.
    offset_nanos: AtomicU64,
    /// The newest acquisition's generation times two, plus [`REVOKED_BIT`] once it is revoked.
    authorization_state: AtomicU64,
    /// Serializes writers, so an older acquisition never changes a newer one's deadline.
    writers: Mutex<()>,
}

/// Whether one lease acquisition still authorizes serving at an instant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseValidity {
    /// The acquisition is the newest, not revoked, and its deadline has not passed.
    Valid,
    /// The deadline passed before a renewal extended it.
    Expired,
    /// The lease was lost before its deadline.
    Revoked,
    /// The lease was released, or this authorization never held one.
    NotHeld,
    /// A later acquisition on the same deadline replaced this one.
    Superseded,
}

/// What one lease acquisition authorizes; it never becomes valid again once a later
/// acquisition, a revocation, or a release ended it.
#[derive(Clone, Debug)]
pub struct LeaseAuthorization {
    cell: Arc<DeadlineCell>,
    /// Zero for an authorization that never held a lease.
    generation: u64,
}

impl DeadlineCell {
    fn new() -> Self {
        Self {
            origin: OnceLock::new(),
            offset_nanos: AtomicU64::new(DISARMED),
            authorization_state: AtomicU64::new(0),
            writers: Mutex::new(()),
        }
    }

    fn lock_writers(&self) -> MutexGuard<'_, ()> {
        self.writers.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn newest_generation(&self) -> u64 {
        self.authorization_state.load(Ordering::SeqCst) >> 1
    }

    fn store_deadline(&self, valid_until: Instant) {
        let origin = *self
            .origin
            .get_or_init(|| valid_until.checked_sub(ORIGIN_LEAD).unwrap_or(valid_until));
        let offset = valid_until.saturating_duration_since(origin);
        let offset_nanos = u64::try_from(offset.as_nanos())
            .unwrap_or(u64::MAX - 1)
            .min(u64::MAX - 1);
        self.offset_nanos.store(offset_nanos + 1, Ordering::SeqCst);
    }

    /// Starts a new acquisition; the state changes before the deadline, so readers detect it.
    fn authorize_until(self: &Arc<Self>, valid_until: Instant) -> LeaseAuthorization {
        let _writers = self.lock_writers();
        let generation = self.newest_generation() + 1;
        self.authorization_state
            .store(generation << 1, Ordering::SeqCst);
        self.store_deadline(valid_until);
        LeaseAuthorization {
            cell: Arc::clone(self),
            generation,
        }
    }

    fn armed_deadline(&self) -> Option<Instant> {
        match self.offset_nanos.load(Ordering::SeqCst) {
            DISARMED => None,
            stored => {
                let origin = self
                    .origin
                    .get()
                    .expect("arming sets the origin before it stores an offset");
                Some(*origin + Duration::from_nanos(stored - 1))
            }
        }
    }

    /// Returns the validity of acquisition `generation`, or of the newest one when `None`.
    fn validity_at(&self, generation: Option<u64>, now: Instant) -> LeaseValidity {
        let state_before = self.authorization_state.load(Ordering::SeqCst);
        let deadline = self.armed_deadline();
        let state_after = self.authorization_state.load(Ordering::SeqCst);
        let newest_generation = state_before >> 1;
        if generation == Some(0) || newest_generation == 0 {
            return LeaseValidity::NotHeld;
        }
        // A deadline read across another acquisition may belong to it.
        if state_after >> 1 != newest_generation
            || generation.is_some_and(|generation| generation != newest_generation)
        {
            return LeaseValidity::Superseded;
        }
        if state_after & REVOKED_BIT != 0 {
            return LeaseValidity::Revoked;
        }
        match deadline {
            None => LeaseValidity::NotHeld,
            Some(deadline) if now < deadline => LeaseValidity::Valid,
            Some(_) => LeaseValidity::Expired,
        }
    }

    /// Runs `change` under the writer lock while `generation` is the newest acquisition.
    fn change_if_newest(&self, generation: u64, change: impl FnOnce(&Self)) {
        let _writers = self.lock_writers();
        if generation != 0 && self.newest_generation() == generation {
            change(self);
        }
    }

    fn revoke(&self) {
        self.authorization_state
            .fetch_or(REVOKED_BIT, Ordering::SeqCst);
    }

    fn disarm(&self) {
        self.offset_nanos.store(DISARMED, Ordering::SeqCst);
    }
}

impl LeaseValidityDeadline {
    /// Creates a deadline that holds no lease until [`Self::authorize_until`] or
    /// [`Self::arm_until`] runs.
    pub fn disarmed() -> Self {
        Self {
            cell: Arc::new(DeadlineCell::new()),
        }
    }

    /// Records a new lease acquisition that is valid until `valid_until`.
    ///
    /// Returns the acquisition's own authorization. Every earlier authorization of this
    /// deadline is [`LeaseValidity::Superseded`] from now on.
    pub fn authorize_until(&self, valid_until: Instant) -> LeaseAuthorization {
        self.cell.authorize_until(valid_until)
    }

    /// Extends the newest acquisition until `valid_until`, or authorizes a first one.
    ///
    /// It never clears a revocation.
    pub fn arm_until(&self, valid_until: Instant) {
        let _writers = self.cell.lock_writers();
        if self.cell.newest_generation() == 0 {
            self.cell
                .authorization_state
                .store(1 << 1, Ordering::SeqCst);
        }
        self.cell.store_deadline(valid_until);
    }

    /// Records a released lease. A lost lease stays armed, so watchdogs still see its deadline;
    /// [`Self::revoke`] ends its validity.
    pub fn disarm(&self) {
        let _writers = self.cell.lock_writers();
        self.cell.disarm();
    }

    /// Records that the newest acquisition was lost: it is never valid again, while
    /// [`Self::armed_deadline`] keeps its deadline until the next acquisition or disarming.
    pub fn revoke(&self) {
        let _writers = self.cell.lock_writers();
        self.cell.revoke();
    }

    /// Returns the armed deadline, or `None` when no lease is held.
    pub fn armed_deadline(&self) -> Option<Instant> {
        self.cell.armed_deadline()
    }

    /// Returns whether a lease is held, was not revoked, and `now` is before its deadline.
    ///
    /// On a paused Tokio clock, pass `tokio::time::Instant::now().into_std()`.
    pub fn is_valid_at(&self, now: Instant) -> bool {
        self.cell.validity_at(None, now) == LeaseValidity::Valid
    }
}

impl Default for LeaseValidityDeadline {
    fn default() -> Self {
        Self::disarmed()
    }
}

impl LeaseAuthorization {
    /// Returns an authorization that never holds a lease, such as a hot standby's.
    pub fn unauthorized() -> Self {
        Self {
            cell: Arc::new(DeadlineCell::new()),
            generation: 0,
        }
    }

    /// Returns whether this acquisition authorizes serving at `now`, and why not otherwise.
    ///
    /// On a paused Tokio clock, pass `tokio::time::Instant::now().into_std()`.
    pub fn validity_at(&self, now: Instant) -> LeaseValidity {
        self.cell.validity_at(Some(self.generation), now)
    }

    /// Returns whether [`Self::validity_at`] is [`LeaseValidity::Valid`].
    pub fn is_valid_at(&self, now: Instant) -> bool {
        self.validity_at(now) == LeaseValidity::Valid
    }

    /// Extends this acquisition until `valid_until` after a renewal, unless a later one replaced it.
    ///
    /// It never clears a revocation.
    pub fn extend_until(&self, valid_until: Instant) {
        self.cell
            .change_if_newest(self.generation, |cell| cell.store_deadline(valid_until));
    }

    /// Records that this acquisition was lost; a later acquisition is unaffected.
    pub fn revoke(&self) {
        self.cell
            .change_if_newest(self.generation, DeadlineCell::revoke);
    }

    /// Records that this acquisition's lease was released; a later acquisition is unaffected.
    pub fn disarm(&self) {
        self.cell
            .change_if_newest(self.generation, DeadlineCell::disarm);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_later_acquisition_never_revives_an_earlier_authorization() {
        let deadline = LeaseValidityDeadline::disarmed();
        let now = Instant::now();
        let first = deadline.authorize_until(now + Duration::from_secs(1));
        first.revoke();
        assert_eq!(first.validity_at(now), LeaseValidity::Revoked);
        let second = deadline.authorize_until(now + Duration::from_secs(60));
        assert_eq!(first.validity_at(now), LeaseValidity::Superseded);
        assert_eq!(second.validity_at(now), LeaseValidity::Valid);
        assert!(deadline.is_valid_at(now));
    }

    #[test]
    fn an_earlier_authorization_never_changes_a_later_one() {
        let deadline = LeaseValidityDeadline::disarmed();
        let now = Instant::now();
        let first = deadline.authorize_until(now + Duration::from_secs(1));
        let second = deadline.authorize_until(now + Duration::from_secs(60));
        first.revoke();
        first.disarm();
        first.extend_until(now);
        assert_eq!(second.validity_at(now), LeaseValidity::Valid);
        assert_eq!(
            deadline.armed_deadline(),
            Some(now + Duration::from_secs(60))
        );
    }

    #[test]
    fn a_renewal_never_clears_a_revocation() {
        let deadline = LeaseValidityDeadline::disarmed();
        let now = Instant::now();
        let authorization = deadline.authorize_until(now + Duration::from_secs(1));
        deadline.revoke();
        authorization.extend_until(now + Duration::from_secs(60));
        deadline.arm_until(now + Duration::from_secs(60));
        assert_eq!(authorization.validity_at(now), LeaseValidity::Revoked);
        assert!(!deadline.is_valid_at(now));
        assert_eq!(
            deadline.armed_deadline(),
            Some(now + Duration::from_secs(60))
        );
    }

    #[test]
    fn validity_names_why_the_lease_no_longer_authorizes() {
        let deadline = LeaseValidityDeadline::disarmed();
        let now = Instant::now();
        let authorization = deadline.authorize_until(now + Duration::from_secs(1));
        assert_eq!(
            authorization.validity_at(now + Duration::from_secs(1)),
            LeaseValidity::Expired
        );
        authorization.disarm();
        assert_eq!(authorization.validity_at(now), LeaseValidity::NotHeld);
        assert_eq!(
            LeaseAuthorization::unauthorized().validity_at(now),
            LeaseValidity::NotHeld
        );
    }
}
