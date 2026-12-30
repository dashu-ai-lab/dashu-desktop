//! Native login composition, not a renderer command. Run on a dedicated worker.
use super::{
    device::MacDeviceProof,
    https::{HttpsIdentityAdapter, NativeSession, VerifiedIdentity},
    *,
};
use objc2::rc::autoreleasepool;
use objc2_app_kit::NSWorkspace;
use objc2_foundation::{NSString, NSURL};

const MAX_LOGIN_TIME: Duration = Duration::from_secs(300);

/// A checked candidate is not an active desktop session or a business grant.
/// Keep the credential and device key native and alive together; do not persist.
impl VerifiedCandidate {
    pub(crate) fn refresh_permissions(&self) -> Result<VerifiedIdentity, LoginError> {
        self._adapter
            .refresh_permissions(&self.profile, &self._session)
    }

    pub(crate) fn workflow_definition(
        &self,
        operation: super::https::WorkflowOperation,
    ) -> Option<serde_json::Value> {
        self._adapter.workflow_definition(&self._session, operation)
    }

    pub(crate) fn read_resources(&self, query: super::https::ResourceRead) -> serde_json::Value {
        self._adapter.read_resources(&self._session, query)
    }

    pub(crate) fn read_usage(&self, query: super::https::UsageRead) -> serde_json::Value {
        self._adapter.read_usage(&self._session, query)
    }

    pub(crate) fn read_tasks(
        &self,
        cursor: Option<String>,
        task_id: Option<String>,
    ) -> serde_json::Value {
        match (cursor, task_id) {
            (None, Some(id)) => self._adapter.task_detail(&self._session, &id),
            (cursor, None) => self._adapter.list_tasks(&self._session, cursor),
            _ => serde_json::json!({"state":"invalidTask"}),
        }
    }
}

pub(crate) struct VerifiedCandidate {
    pub identity: VerifiedIdentity,
    profile: ManagedProfile,
    _session: NativeSession,
    _adapter: HttpsIdentityAdapter<MacDeviceProof>,
}

pub(crate) fn login_candidate(
    canceled: impl Fn() -> bool,
) -> Result<Option<VerifiedCandidate>, LoginError> {
    let deadline = Instant::now() + MAX_LOGIN_TIME;
    check(deadline, &canceled)?;
    let Some(profile) = ManagedProfile::embedded()? else {
        return Ok(None);
    };
    let proof = MacDeviceProof::create(&profile, deadline, &canceled)?;
    let prepared = proof.prepare_attempt()?;
    let adapter = HttpsIdentityAdapter::new(&profile, proof)?;
    if !adapter.discover(deadline, &canceled)?.browser {
        return Err(LoginError::TransactionUnavailable);
    }
    let session = login(
        &profile,
        prepared.borrow(),
        &adapter,
        open_validated_launch,
        deadline,
        &canceled,
    )?;
    let identity = adapter.verify_control(&profile, &session, deadline, &canceled)?;
    check(deadline, &canceled)?;
    Ok(Some(VerifiedCandidate {
        identity,
        profile,
        _session: session,
        _adapter: adapter,
    }))
}

/// Native password candidate; no external transaction, browser, or renderer token.
pub(crate) fn password_login_candidate(
    account: &str,
    password: zeroize::Zeroizing<String>,
    canceled: impl Fn() -> bool,
) -> Result<Option<VerifiedCandidate>, LoginError> {
    let deadline = Instant::now() + Duration::from_secs(20);
    check(deadline, &canceled)?;
    let Some(profile) = ManagedProfile::embedded()? else {
        return Ok(None);
    };
    let proof = MacDeviceProof::create(&profile, deadline, &canceled)?;
    let adapter = HttpsIdentityAdapter::new(&profile, proof)?;
    if !adapter.discover(deadline, &canceled)?.password {
        return Err(LoginError::TransactionUnavailable);
    }
    let key = device::random_id()?;
    let result = adapter.password_session(account, &password, &key, deadline, &canceled);
    drop(password);
    let session = result?;
    let identity = adapter.verify_control(&profile, &session, deadline, &canceled)?;
    check(deadline, &canceled)?;
    Ok(Some(VerifiedCandidate {
        identity,
        profile,
        _session: session,
        _adapter: adapter,
    }))
}

// Only called by login after validating launch origin, route, ticket and
// Location. Avoid passing the short-lived ticket through process arguments.
fn open_validated_launch(url: &Url) -> Result<(), LoginError> {
    autoreleasepool(|_| {
        let url = NSURL::URLWithString(&NSString::from_str(url.as_str()))
            .ok_or(LoginError::BrowserUnavailable)?;
        if !NSWorkspace::sharedWorkspace().openURL(&url) {
            return Err(LoginError::BrowserUnavailable);
        }
        Ok(())
    })
}
