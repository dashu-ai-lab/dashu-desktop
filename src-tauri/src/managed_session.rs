//! Native identity session activation. No IPC, business grants or persistent credentials.
//! Connect/disconnect and final controller destruction belong on a blocking native worker
//! (the active candidate owns a Tokio runtime). Only snapshot/cancel are nonblocking UI operations.
use super::{
    controller::{login_candidate, password_login_candidate, VerifiedCandidate},
    https::VerifiedIdentity,
    *,
};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, MutexGuard,
};

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SessionError {
    Busy,
    Stale,
    Unconfigured,
    Unavailable,
    Login(LoginError),
}

// Safe metadata only: no session ID, token, key, role or permissions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct IdentitySnapshot {
    pub generation: u64,
    pub employee: String,
    pub tenant: String,
    pub environment: String,
    pub profile: String,
    pub expires_at: SystemTime,
    pub display_name: Option<String>,
    pub policy_revision: Option<String>,
    pub capability_count: Option<usize>,
    pub admin_navigation: bool,
    pub permission_issue: Option<&'static str>,
}

impl IdentitySnapshot {
    fn project(&mut self, projection: Option<&https::CapabilityProjection>) {
        self.display_name = projection.map(|p| p.display_name.clone());
        self.policy_revision = projection.map(|p| p.revision.clone());
        self.capability_count = projection.map(|p| p.capabilities.len());
        self.admin_navigation = projection.is_some_and(|p| {
            p.capabilities
                .iter()
                .any(|v| v == "platform.admin.navigation")
        });
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct SessionSnapshot {
    pub active: Option<IdentitySnapshot>,
    pub pending_attempt: Option<u64>,
    pub canceling: bool,
}

struct Pending {
    id: u64,
    canceled: Arc<AtomicBool>,
}
struct Active<T> {
    identity: IdentitySnapshot,
    candidate: Arc<T>,
}
struct State<T> {
    sequence: u64,
    pending: Option<Pending>,
    active: Option<Active<T>>,
}
struct SessionSlot<T>(Mutex<State<T>>);
impl<T> Default for SessionSlot<T> {
    fn default() -> Self {
        Self(Mutex::new(State {
            sequence: 0,
            pending: None,
            active: None,
        }))
    }
}
impl<T> SessionSlot<T> {
    fn lock(&self) -> Result<MutexGuard<'_, State<T>>, SessionError> {
        self.0.lock().map_err(|_| SessionError::Unavailable)
    }
    fn snapshot(&self) -> Result<SessionSnapshot, SessionError> {
        let state = self.lock()?;
        Ok(SessionSnapshot {
            active: state
                .active
                .as_ref()
                .filter(|a| a.identity.expires_at > SystemTime::now())
                .map(|a| a.identity.clone()),
            pending_attempt: state.pending.as_ref().map(|p| p.id),
            canceling: state
                .pending
                .as_ref()
                .is_some_and(|p| p.canceled.load(Ordering::Acquire)),
        })
    }
    fn begin(&self) -> Result<(u64, Arc<AtomicBool>), SessionError> {
        let mut state = self.lock()?;
        if state.pending.is_some() {
            return Err(SessionError::Busy);
        }
        let id = state
            .sequence
            .checked_add(1)
            .ok_or(SessionError::Unavailable)?;
        state.sequence = id;
        let canceled = Arc::new(AtomicBool::new(false));
        state.pending = Some(Pending {
            id,
            canceled: canceled.clone(),
        });
        Ok((id, canceled))
    }
    fn cancel(&self, attempt: u64) -> Result<(), SessionError> {
        let state = self.lock()?;
        let pending = state
            .pending
            .as_ref()
            .filter(|p| p.id == attempt)
            .ok_or(SessionError::Stale)?;
        pending.canceled.store(true, Ordering::Release);
        // Keep the slot occupied until the worker acknowledges cancellation.
        Ok(())
    }
    fn connect_with(
        &self,
        login: impl FnOnce(&dyn Fn() -> bool) -> Result<Option<(T, VerifiedIdentity)>, LoginError>,
    ) -> Result<IdentitySnapshot, SessionError> {
        let (id, canceled) = self.begin()?;
        let outcome = login(&|| canceled.load(Ordering::Acquire));
        // Cancel and activate share the lock: a late result can never commit after
        // a cancellation that was acknowledged for this attempt.
        let (snapshot, previous) = {
            let mut state = self.lock()?;
            if state.pending.as_ref().map(|p| p.id) != Some(id) {
                return Err(SessionError::Stale);
            }
            state.pending = None;
            if canceled.load(Ordering::Acquire) {
                return Err(SessionError::Login(LoginError::Canceled));
            }
            let (candidate, identity) = outcome
                .map_err(SessionError::Login)?
                .ok_or(SessionError::Unconfigured)?;
            if identity.expires_at <= SystemTime::now() {
                return Err(SessionError::Login(LoginError::Expired));
            }
            let mut snapshot = IdentitySnapshot {
                generation: id,
                employee: identity.employee,
                tenant: identity.tenant,
                environment: identity.environment,
                profile: identity.profile,
                expires_at: identity.expires_at,
                display_name: None,
                policy_revision: None,
                capability_count: None,
                admin_navigation: false,
                permission_issue: None,
            };
            snapshot.project(identity.projection.as_ref());
            let previous = state.active.replace(Active {
                identity: snapshot.clone(),
                candidate: Arc::new(candidate),
            });
            (snapshot, previous)
        };
        drop(previous); // Release credentials/runtime on this blocking worker.
        Ok(snapshot)
    }
    fn candidate(&self, generation: u64) -> Result<Arc<T>, SessionError> {
        self.lock()?
            .active
            .as_ref()
            .filter(|a| {
                a.identity.generation == generation && a.identity.expires_at > SystemTime::now()
            })
            .map(|a| Arc::clone(&a.candidate))
            .ok_or(SessionError::Stale)
    }
    fn apply_permissions(
        &self,
        generation: u64,
        result: Result<VerifiedIdentity, LoginError>,
    ) -> Result<IdentitySnapshot, SessionError> {
        let mut state = self.lock()?;
        let current = &mut state
            .active
            .as_mut()
            .filter(|a| {
                a.identity.generation == generation && a.identity.expires_at > SystemTime::now()
            })
            .ok_or(SessionError::Stale)?
            .identity;
        // 先清除旧投影，只有同一会话的完整新快照可以恢复入口。
        current.project(None);
        current.permission_issue = Some("unavailable");
        match result {
            Ok(new)
                if new.employee == current.employee
                    && new.tenant == current.tenant
                    && new.environment == current.environment
                    && new.profile == current.profile
                    && new.expires_at > SystemTime::now() =>
            {
                current.expires_at = current.expires_at.min(new.expires_at);
                if new.projection.is_some() {
                    current.project(new.projection.as_ref());
                    current.permission_issue = None;
                }
            }
            Err(LoginError::PermissionDenied) => current.permission_issue = Some("denied"),
            Err(LoginError::PermissionUnavailable) => {
                current.permission_issue = Some("policyUnavailable")
            }
            Err(LoginError::ControlIdentityUnavailable) => (),
            _ => {
                // 失效或主体变化不能降级成已登录。不要取消另一账号正在进行的登录。
                let previous = state.active.take();
                drop(state);
                drop(previous);
                return Err(SessionError::Stale);
            }
        }
        Ok(current.clone())
    }
    fn business_candidate(&self, generation: u64) -> Result<Arc<T>, SessionError> {
        self.lock()?
            .active
            .as_ref()
            .filter(|a| {
                a.identity.generation == generation
                    && a.identity.expires_at > SystemTime::now()
                    && a.identity.permission_issue.is_none()
            })
            .map(|a| Arc::clone(&a.candidate))
            .ok_or(SessionError::Stale)
    }
    fn disconnect(&self, generation: u64) -> Result<(), SessionError> {
        let previous = {
            let mut state = self.lock()?;
            if state.active.as_ref().map(|a| a.identity.generation) != Some(generation) {
                return Err(SessionError::Stale);
            }
            if let Some(pending) = &state.pending {
                pending.canceled.store(true, Ordering::Release);
            }
            state.active.take()
        };
        drop(previous);
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct ManagedSessionController(SessionSlot<VerifiedCandidate>, Mutex<()>);
impl ManagedSessionController {
    pub(crate) fn refresh_permissions(
        &self,
        generation: u64,
    ) -> Result<IdentitySnapshot, SessionError> {
        let _request = self.1.try_lock().map_err(|_| SessionError::Busy)?;
        let candidate = self.0.candidate(generation)?;
        self.0
            .apply_permissions(generation, candidate.refresh_permissions())
    }

    // 调用方持有请求锁。已降级的会话只允许显式重试，不自动重放业务请求。
    fn checked_candidate(&self, generation: u64) -> Result<Arc<VerifiedCandidate>, SessionError> {
        let candidate = self.0.business_candidate(generation)?;
        if self
            .0
            .snapshot()?
            .active
            .is_some_and(|a| a.generation == generation && a.policy_revision.is_some())
        {
            self.0
                .apply_permissions(generation, candidate.refresh_permissions())?;
        }
        self.0.business_candidate(generation)
    }

    pub(crate) fn workflow_definition(
        &self,
        generation: u64,
        operation: super::https::WorkflowOperation,
    ) -> Result<Option<serde_json::Value>, SessionError> {
        let _request = self.1.try_lock().map_err(|_| SessionError::Busy)?;
        let candidate = self.checked_candidate(generation)?;
        let result = candidate.workflow_definition(operation);
        self.0.candidate(generation)?;
        Ok(result)
    }

    pub(crate) fn read_resources(
        &self,
        generation: u64,
        query: super::https::ResourceRead,
    ) -> Result<serde_json::Value, SessionError> {
        let _read = self.1.try_lock().map_err(|_| SessionError::Busy)?;
        let candidate = self.checked_candidate(generation)?;
        let result = candidate.read_resources(query);
        self.0.candidate(generation)?;
        Ok(result)
    }

    pub(crate) fn read_tasks(
        &self,
        generation: u64,
        cursor: Option<String>,
        task_id: Option<String>,
    ) -> Result<serde_json::Value, SessionError> {
        let _read = self.1.try_lock().map_err(|_| SessionError::Busy)?;
        let candidate = self.checked_candidate(generation)?;
        let result = candidate.read_tasks(cursor, task_id);
        self.0.candidate(generation)?;
        Ok(result)
    }

    pub(crate) fn read_usage(
        &self,
        generation: u64,
        query: super::https::UsageRead,
    ) -> Result<serde_json::Value, SessionError> {
        let _read = self.1.try_lock().map_err(|_| SessionError::Busy)?;
        let candidate = self.checked_candidate(generation)?;
        let result = candidate.read_usage(query);
        self.0.candidate(generation)?;
        Ok(result)
    }
    pub(crate) fn connect(&self) -> Result<IdentitySnapshot, SessionError> {
        self.0.connect_with(|canceled| {
            login_candidate(canceled).map(|candidate| {
                candidate.map(|mut c| {
                    let mut identity = c.identity.clone();
                    identity.projection = c.identity.projection.take();
                    (c, identity)
                })
            })
        })
    }
    pub(crate) fn connect_password(
        &self,
        account: &str,
        password: zeroize::Zeroizing<String>,
    ) -> Result<IdentitySnapshot, SessionError> {
        self.0.connect_with(|canceled| {
            password_login_candidate(account, password, canceled).map(|candidate| {
                candidate.map(|mut c| {
                    let mut identity = c.identity.clone();
                    identity.projection = c.identity.projection.take();
                    (c, identity)
                })
            })
        })
    }
    pub(crate) fn snapshot(&self) -> Result<SessionSnapshot, SessionError> {
        self.0.snapshot()
    }
    pub(crate) fn cancel(&self, attempt: u64) -> Result<(), SessionError> {
        self.0.cancel(attempt)
    }
    pub(crate) fn disconnect(&self, generation: u64) -> Result<(), SessionError> {
        self.0.disconnect(generation)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    fn identity(employee: &str) -> VerifiedIdentity {
        VerifiedIdentity {
            employee: employee.into(),
            tenant: "tenant-a".into(),
            environment: "identity-pilot".into(),
            profile: "profile-a".into(),
            expires_at: SystemTime::now() + Duration::from_secs(60),
            projection: None,
        }
    }
    fn connect(slot: &SessionSlot<()>, employee: &str) -> IdentitySnapshot {
        slot.connect_with(|_| Ok(Some(((), identity(employee)))))
            .unwrap()
    }
    #[test]
    fn admin_navigation_is_scoped_to_the_active_session() {
        let slot = SessionSlot::default();
        let mut verified = identity("employee-42");
        verified.projection = Some(https::CapabilityProjection {
            display_name: "管理员".into(),
            revision: "rev-1".into(),
            capabilities: vec!["platform.admin.navigation".into()],
        });
        let first = slot.connect_with(|_| Ok(Some(((), verified)))).unwrap();
        assert!(first.admin_navigation);
        let second = connect(&slot, "admin");
        assert!(!second.admin_navigation);
    }
    #[test]
    fn policy_outage_clears_grants_and_recovers_only_from_new_projection() {
        let slot = SessionSlot::default();
        let mut actor = identity("employee-42");
        actor.projection = Some(https::CapabilityProjection {
            display_name: "管理员".into(),
            revision: "rev-1".into(),
            capabilities: vec!["platform.admin.navigation".into()],
        });
        let first = slot
            .connect_with(|_| Ok(Some(((), actor.clone()))))
            .unwrap();
        let id = first.generation;
        let degraded = slot
            .apply_permissions(id, Err(LoginError::PermissionUnavailable))
            .unwrap();
        assert_eq!(degraded.permission_issue, Some("policyUnavailable"));
        assert_eq!(degraded.policy_revision, None);
        assert_eq!(degraded.capability_count, None);
        assert!(!degraded.admin_navigation);
        assert_eq!(slot.business_candidate(id), Err(SessionError::Stale));
        assert_eq!(slot.snapshot().unwrap().active, Some(degraded));
        assert!(slot
            .apply_permissions(id, Ok(identity("employee-42")))
            .unwrap()
            .permission_issue
            .is_some());
        let projection = actor.projection.as_mut().unwrap();
        projection.capabilities.clear();
        projection.revision = "rev-2".into();
        let recovered = slot.apply_permissions(id, Ok(actor)).unwrap();
        assert_eq!(recovered.generation, id);
        assert_eq!(recovered.permission_issue, None);
        assert_eq!(recovered.policy_revision.as_deref(), Some("rev-2"));
        assert_eq!(recovered.capability_count, Some(0));
        assert!(!recovered.admin_navigation);
        assert!(slot.business_candidate(id).is_ok());
    }

    #[test]
    fn permission_refresh_rejects_expiry_switch_and_unverified_login() {
        let slot = SessionSlot::<()>::default();
        assert!(slot
            .connect_with(|_| Err(LoginError::PermissionUnavailable))
            .is_err());
        assert!(slot.snapshot().unwrap().active.is_none());
        let old = connect(&slot, "a");
        let new = connect(&slot, "b");
        assert!(slot
            .apply_permissions(old.generation, Err(LoginError::PermissionUnavailable))
            .is_err());
        assert_eq!(slot.snapshot().unwrap().active, Some(new.clone()));
        let denied = slot
            .apply_permissions(new.generation, Err(LoginError::PermissionDenied))
            .unwrap();
        assert_eq!(denied.permission_issue, Some("denied"));
        assert!(slot
            .apply_permissions(new.generation, Ok(identity("a")))
            .is_err());
        assert!(slot.snapshot().unwrap().active.is_none());
        let next = connect(&slot, "b");
        assert!(slot
            .apply_permissions(next.generation, Err(LoginError::Expired))
            .is_err());
        assert!(slot.snapshot().unwrap().active.is_none());
    }

    #[test]
    fn read_generation_becomes_stale_after_switch_or_logout() {
        let slot = SessionSlot::default();
        let first = connect(&slot, "a");
        let in_flight = slot.candidate(first.generation).unwrap();
        let next = connect(&slot, "b");
        assert_eq!(slot.candidate(first.generation), Err(SessionError::Stale));
        assert!(!Arc::ptr_eq(
            &in_flight,
            &slot.candidate(next.generation).unwrap()
        ));
        slot.disconnect(next.generation).unwrap();
        assert_eq!(slot.candidate(next.generation), Err(SessionError::Stale));
    }

    #[test]
    fn activation_is_atomic_and_stale_disconnect_cannot_remove_new_session() {
        let slot = SessionSlot::default();
        let old = connect(&slot, "a");
        let next = slot
            .connect_with(|_| {
                assert_eq!(slot.snapshot().unwrap().active, Some(old.clone()));
                Ok(Some(((), identity("b"))))
            })
            .unwrap();
        assert_ne!(old.generation, next.generation);
        assert_eq!(slot.disconnect(old.generation), Err(SessionError::Stale));
        assert_eq!(slot.snapshot().unwrap().active, Some(next.clone()));
        slot.disconnect(next.generation).unwrap();
        assert!(slot.snapshot().unwrap().active.is_none());
    }
    #[test]
    fn failure_unconfigured_and_expiry_preserve_active_session() {
        let slot = SessionSlot::default();
        let old = connect(&slot, "a");
        assert_eq!(
            slot.connect_with(|_| Err(LoginError::ControlIdentityMismatch)),
            Err(SessionError::Login(LoginError::ControlIdentityMismatch))
        );
        assert_eq!(
            slot.connect_with(|_| Ok(None)),
            Err(SessionError::Unconfigured)
        );
        let mut expired = identity("b");
        expired.expires_at = SystemTime::UNIX_EPOCH;
        assert_eq!(
            slot.connect_with(|_| Ok(Some(((), expired)))),
            Err(SessionError::Login(LoginError::Expired))
        );
        assert_eq!(slot.snapshot().unwrap().active, Some(old));
        assert_eq!(slot.snapshot().unwrap().pending_attempt, None);
    }
    #[test]
    fn concurrent_cancel_fences_late_success_and_blocks_second_login() {
        let slot = Arc::new(SessionSlot::default());
        let old = connect(&slot, "a");
        let (ready, entered) = mpsc::channel();
        let (release, proceed) = mpsc::channel();
        let worker = slot.clone();
        let thread = std::thread::spawn(move || {
            worker.connect_with(|canceled| {
                ready.send(()).unwrap();
                proceed.recv().unwrap();
                assert!(canceled());
                Ok(Some(((), identity("b"))))
            })
        });
        entered.recv().unwrap();
        let snapshot = slot.snapshot().unwrap();
        let attempt = snapshot.pending_attempt.unwrap();
        assert_eq!(snapshot.active, Some(old.clone()));
        assert_eq!(slot.cancel(old.generation), Err(SessionError::Stale));
        slot.cancel(attempt).unwrap();
        assert!(slot.snapshot().unwrap().canceling);
        assert_eq!(
            slot.connect_with(|_| panic!("must not start")),
            Err(SessionError::Busy)
        );
        release.send(()).unwrap();
        assert_eq!(
            thread.join().unwrap(),
            Err(SessionError::Login(LoginError::Canceled))
        );
        assert_eq!(slot.snapshot().unwrap().active, Some(old));
        assert_eq!(slot.snapshot().unwrap().pending_attempt, None);
    }
    #[test]
    fn disconnect_cancels_pending_and_expired_identity_is_not_visible() {
        let slot = SessionSlot::default();
        let old = connect(&slot, "a");
        assert_eq!(
            slot.connect_with(|canceled| {
                slot.disconnect(old.generation).unwrap();
                assert!(canceled());
                Ok(Some(((), identity("b"))))
            }),
            Err(SessionError::Login(LoginError::Canceled))
        );
        assert!(slot.snapshot().unwrap().active.is_none());
        connect(&slot, "c");
        slot.lock()
            .unwrap()
            .active
            .as_mut()
            .unwrap()
            .identity
            .expires_at = SystemTime::UNIX_EPOCH;
        assert!(slot.snapshot().unwrap().active.is_none());
    }
    #[test]
    fn controller_can_be_owned_by_a_native_worker() {
        fn send_sync<T: Send + Sync>() {}
        send_sync::<ManagedSessionController>();
    }
}
