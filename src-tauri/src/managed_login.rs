//! Native login sequence. The future adapter owns device proofs, HTTPS and token storage.
use crate::identity_callback::CallbackListener;
use std::io;
use std::time::{Duration, Instant, SystemTime};
use tauri::Url;

const ROOT: &str = "/api/v1/identity";
const LOCAL_MANAGED: &str = "local-managed";

#[cfg(feature = "managed-login-https")]
#[path = "managed_login_https.rs"]
pub(crate) mod https;

#[cfg(all(target_os = "macos", feature = "managed-login-device"))]
#[path = "managed_login_device.rs"]
pub(crate) mod device;

#[cfg(all(target_os = "macos", feature = "managed-login-device"))]
#[path = "managed_login_controller.rs"]
pub(crate) mod controller;

#[cfg(all(target_os = "macos", feature = "managed-login-device"))]
#[path = "managed_session.rs"]
pub(crate) mod session;

#[cfg(all(target_os = "macos", feature = "managed-login-ui"))]
#[path = "managed_login_ipc.rs"]
pub(crate) mod ipc;

/// Non-secret settings supplied by the trusted release build, never by the
/// renderer, a runtime environment variable or a writable desktop setting.
/// This profile declares identity expectations, not roles or task permissions.
pub(crate) struct ManagedProfile {
    identity_origin: Url,
    connection_id: String,
    control_origin: Url,
    issuer: Url,
    tenant: String,
    environment: String,
    id: String,
}

impl ManagedProfile {
    pub(crate) fn embedded() -> Result<Option<Self>, LoginError> {
        Self::provisioned([
            option_env!("WB_MANAGED_IDENTITY_ORIGIN"),
            option_env!("WB_MANAGED_IDENTITY_CONNECTION"),
            option_env!("WB_MANAGED_CONTROL_ORIGIN"),
            option_env!("WB_MANAGED_ISSUER"),
            option_env!("WB_MANAGED_TENANT"),
            option_env!("WB_MANAGED_ENVIRONMENT"),
            option_env!("WB_MANAGED_PROFILE_ID"),
        ])
    }

    fn provisioned(fields: [Option<&str>; 7]) -> Result<Option<Self>, LoginError> {
        if fields.iter().all(Option::is_none) {
            return Ok(None);
        }
        let [Some(identity), Some(connection), Some(control), Some(issuer), Some(tenant), Some(environment), Some(id)] =
            fields
        else {
            return Err(LoginError::InvalidProfile);
        };
        if ![connection, tenant, environment, id]
            .into_iter()
            .all(identifier)
            || ["local-demo", "local-target"]
                .into_iter()
                .any(|v| environment.eq_ignore_ascii_case(v))
        {
            return Err(LoginError::InvalidProfile);
        }
        if environment != LOCAL_MANAGED && environment.eq_ignore_ascii_case(LOCAL_MANAGED) {
            return Err(LoginError::InvalidProfile);
        }
        Ok(Some(Self {
            identity_origin: managed_origin(identity, environment)?,
            connection_id: connection.to_owned(),
            control_origin: managed_origin(control, environment)?,
            issuer: managed_origin(issuer, environment)?,
            tenant: tenant.to_owned(),
            environment: environment.to_owned(),
            id: id.to_owned(),
        }))
    }
}

fn managed_origin(value: &str, environment: &str) -> Result<Url, LoginError> {
    if value.len() > 512 || !value.is_ascii() {
        return Err(LoginError::InvalidProfile);
    }
    let url = Url::parse(value).map_err(|_| LoginError::InvalidProfile)?;
    if url.scheme() != "https" || url.origin().ascii_serialization() != value {
        return Err(LoginError::InvalidProfile);
    }
    // Local trust is explicit and cannot be inferred from a hostname or resolved DNS address.
    if environment == LOCAL_MANAGED {
        let host = url.host_str().unwrap_or_default();
        let ip = host.trim_start_matches('[').trim_end_matches(']');
        return match ip.parse::<std::net::IpAddr>() {
            Ok(ip) if ip.is_loopback() && url.port() != Some(0) => Ok(url),
            _ => Err(LoginError::InvalidProfile),
        };
    }
    let valid_host = url.host_str().is_some_and(|host| {
        host.len() <= 253
            && host.contains('.')
            && host.parse::<std::net::IpAddr>().is_err()
            && !host.ends_with(".localhost")
            && !host.ends_with(".invalid")
            && host.split('.').all(|label| {
                !label.is_empty()
                    && label.len() <= 63
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
    });
    if !valid_host {
        return Err(LoginError::InvalidProfile);
    }
    Ok(url)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum LoginError {
    InvalidProfile,
    InvalidAttempt,
    InvalidLaunch,
    Canceled,
    Expired,
    CallbackUnavailable,
    TransactionUnavailable,
    BrowserUnavailable,
    DeviceProofUnavailable,
    ExchangeUnavailable,
    ControlIdentityUnavailable,
    ControlIdentityMismatch,
    PermissionUnavailable,
    PermissionDenied,
}

pub(crate) struct Attempt<'a> {
    pub state: &'a str,
    pub challenge: &'a str,
    pub verifier: &'a str,
    pub device_thumbprint: &'a str,
    pub start_key: &'a str,
    pub exchange_key: &'a str,
}

pub(crate) struct TransactionRequest<'a> {
    pub endpoint: Url,
    pub connection_id: &'a str,
    pub redirect_uri: &'a str,
    pub state: &'a str,
    pub challenge: &'a str,
    pub device_thumbprint: &'a str,
    pub idempotency_key: &'a str,
}

pub(crate) struct Transaction {
    pub id: String,
    pub authorization_url: String,
    pub location: String,
    pub expires_at: SystemTime,
}

pub(crate) struct ExchangeRequest<'a> {
    pub endpoint: Url,
    pub transaction_id: &'a str,
    pub code: &'a str,
    pub verifier: &'a str,
    pub device_thumbprint: &'a str,
    pub idempotency_key: &'a str,
}

// Implementations must honor the deadline and cancellation while doing I/O, reject
// redirects, use an independently configured TLS trust policy, and never log secrets.
// Exchange must sign a fresh proof for the exact endpoint with the bound device key.
pub(crate) trait IdentityAdapter {
    type Session;
    fn create(
        &self,
        request: TransactionRequest<'_>,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<Transaction, LoginError>;
    fn exchange(
        &self,
        request: ExchangeRequest<'_>,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<Self::Session, LoginError>;
}

fn identifier(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && !matches!(value, "." | "..")
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}

fn base64url(value: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

fn canonical_secret(value: &str) -> bool {
    base64url(value, 43, 43) && b"AEIMQUYcgkosw048".contains(&value.as_bytes()[42])
}

fn check(deadline: Instant, canceled: &dyn Fn() -> bool) -> Result<(), LoginError> {
    if canceled() {
        Err(LoginError::Canceled)
    } else if Instant::now() >= deadline {
        Err(LoginError::Expired)
    } else {
        Ok(())
    }
}

fn launch_url(origin: &Url, tx: &Transaction) -> Result<Url, LoginError> {
    let url = Url::parse(&tx.authorization_url).map_err(|_| LoginError::InvalidLaunch)?;
    let path = format!("{ROOT}/login-transactions/{}/authorization", tx.id);
    let ticket = url.query().and_then(|q| q.strip_prefix("launch_ticket="));
    if !identifier(&tx.id)
        || tx.location != tx.authorization_url
        || url.as_str() != tx.authorization_url
        || url.origin() != origin.origin()
        || url.path() != path
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !ticket.is_some_and(|v| base64url(v, 43, 43))
    {
        return Err(LoginError::InvalidLaunch);
    }
    Ok(url)
}

// The origin and connection are provisioned by the native managed profile; the
// attempt is generated by the native credential adapter, never by the renderer.
pub(crate) fn login<A: IdentityAdapter>(
    profile: &ManagedProfile,
    attempt: Attempt<'_>,
    adapter: &A,
    open_browser: impl FnOnce(&Url) -> Result<(), LoginError>,
    deadline: Instant,
    canceled: impl Fn() -> bool,
) -> Result<A::Session, LoginError> {
    check(deadline, &canceled)?;
    let url = &profile.identity_origin;
    if !canonical_secret(attempt.state)
        || !canonical_secret(attempt.challenge)
        || !canonical_secret(attempt.device_thumbprint)
        || !(43..=128).contains(&attempt.verifier.len())
        || !attempt
            .verifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
        || !base64url(attempt.start_key, 16, 128)
        || !base64url(attempt.exchange_key, 16, 128)
        || attempt.start_key == attempt.exchange_key
    {
        return Err(LoginError::InvalidAttempt);
    }
    let callback = CallbackListener::bind().map_err(|_| LoginError::CallbackUnavailable)?;
    let redirect = callback
        .redirect_uri()
        .map_err(|_| LoginError::CallbackUnavailable)?;
    let endpoint = |route| {
        url.join(&format!("{ROOT}/{route}"))
            .map_err(|_| LoginError::InvalidProfile)
    };
    check(deadline, &canceled)?;
    let tx = adapter.create(
        TransactionRequest {
            endpoint: endpoint("login-transactions")?,
            connection_id: &profile.connection_id,
            redirect_uri: &redirect,
            state: attempt.state,
            challenge: attempt.challenge,
            device_thumbprint: attempt.device_thumbprint,
            idempotency_key: attempt.start_key,
        },
        deadline,
        &canceled,
    )?;
    let browser = launch_url(url, &tx)?;
    let remaining = tx
        .expires_at
        .duration_since(SystemTime::now())
        .map_err(|_| LoginError::Expired)?;
    let deadline = deadline.min(Instant::now() + remaining.min(Duration::from_secs(600)));
    check(deadline, &canceled)?;
    open_browser(&browser)?;
    let code = callback
        .receive(&tx.id, attempt.state, deadline, &canceled)
        .map_err(|error| match error.kind() {
            io::ErrorKind::TimedOut => LoginError::Expired,
            io::ErrorKind::Interrupted => LoginError::Canceled,
            _ => LoginError::CallbackUnavailable,
        })?;
    check(deadline, &canceled)?;
    let session = adapter.exchange(
        ExchangeRequest {
            endpoint: endpoint("session-exchanges")?,
            transaction_id: &tx.id,
            code: &code,
            verifier: attempt.verifier,
            device_thumbprint: attempt.device_thumbprint,
            idempotency_key: attempt.exchange_key,
        },
        deadline,
        &canceled,
    )?;
    check(deadline, &canceled)?;
    Ok(session)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::{Cell, RefCell},
        io::Write,
        net::TcpStream,
    };
    const ORIGIN: &str = "https://identity.example.test";
    const SECRET: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const FIELDS: [Option<&str>; 7] = [
        Some(ORIGIN),
        Some("connection"),
        Some("https://control.example.test:8443"),
        Some("https://issuer.example.test"),
        Some("tenant-a"),
        Some("identity-pilot"),
        Some("office-a"),
    ];

    fn profile() -> ManagedProfile {
        ManagedProfile::provisioned(FIELDS).unwrap().unwrap()
    }

    #[test]
    fn managed_login_profile_is_optional_but_must_be_complete() {
        assert!(ManagedProfile::provisioned([None; 7]).unwrap().is_none());
        for index in 0..FIELDS.len() {
            let mut fields = FIELDS;
            fields[index] = None;
            assert!(matches!(
                ManagedProfile::provisioned(fields),
                Err(LoginError::InvalidProfile)
            ));
        }
        let profile = profile();
        assert_eq!(
            profile.control_origin.origin().ascii_serialization(),
            "https://control.example.test:8443"
        );
        assert_eq!(
            profile.issuer.origin().ascii_serialization(),
            "https://issuer.example.test"
        );
        assert_eq!(
            (&*profile.tenant, &*profile.environment, &*profile.id),
            ("tenant-a", "identity-pilot", "office-a")
        );
    }

    #[test]
    fn managed_login_profile_rejects_noncanonical_or_local_origins() {
        for value in [
            "http://identity.example.test",
            "https://user@identity.example.test",
            "https://identity.example.test/path",
            "https://identity.example.test?x=y",
            "https://identity.example.test#fragment",
            "https://identity.example.test/",
            "https://IDENTITY.example.test",
            "https://identity.example.test:443",
            "https://identity.example.test.",
            "https://identity..example.test",
            "https://identity.localhost",
            "https://identity.invalid",
            "https://127.0.0.1",
            "https://127.1",
            "https://[::1]",
            " https://identity.example.test",
            "https://identity%2eexample.test",
        ] {
            for index in [0, 2, 3] {
                let mut fields = FIELDS;
                fields[index] = Some(value);
                assert!(
                    matches!(
                        ManagedProfile::provisioned(fields),
                        Err(LoginError::InvalidProfile)
                    ),
                    "{value}"
                );
            }
        }
    }

    #[test]
    fn local_managed_profile_requires_https_loopback_origins_only() {
        let mut local = FIELDS;
        local[0] = Some("https://127.0.0.1:18083");
        local[2] = Some("https://[::1]:18080");
        local[3] = local[0];
        local[5] = Some(LOCAL_MANAGED);
        assert!(ManagedProfile::provisioned(local).unwrap().is_some());
        for value in [
            ORIGIN,
            "https://localhost:18083",
            "https://192.0.2.1:18083",
            "http://127.0.0.1:18083",
            "https://127.1:18083",
            "https://127.0.0.1:0",
            "https://127.0.0.1:443",
            "https://127.0.0.1:18083/callback",
        ] {
            for index in [0, 2, 3] {
                let mut fields = local;
                fields[index] = Some(value);
                assert!(matches!(
                    ManagedProfile::provisioned(fields),
                    Err(LoginError::InvalidProfile)
                ));
            }
        }
    }

    #[test]
    fn managed_login_profile_rejects_invalid_scope_and_demo_names() {
        for index in [1, 4, 5, 6] {
            for value in ["", "..", "tenant/other", " tenant-a"] {
                let mut fields = FIELDS;
                fields[index] = Some(value);
                assert!(matches!(
                    ManagedProfile::provisioned(fields),
                    Err(LoginError::InvalidProfile)
                ));
            }
        }
        for value in ["local-demo", "Local-Target"] {
            let mut fields = FIELDS;
            fields[5] = Some(value);
            assert!(matches!(
                ManagedProfile::provisioned(fields),
                Err(LoginError::InvalidProfile)
            ));
        }
    }

    struct Fixture {
        redirect: RefCell<String>,
        launch: String,
        exchanged: Cell<bool>,
    }
    impl IdentityAdapter for Fixture {
        type Session = &'static str;
        fn create(
            &self,
            req: TransactionRequest<'_>,
            _: Instant,
            _: &dyn Fn() -> bool,
        ) -> Result<Transaction, LoginError> {
            assert_eq!(
                req.endpoint.as_str(),
                format!("{ORIGIN}{ROOT}/login-transactions")
            );
            assert_eq!(
                (
                    req.connection_id,
                    req.state,
                    req.challenge,
                    req.device_thumbprint,
                    req.idempotency_key
                ),
                ("connection", SECRET, SECRET, SECRET, "start-0000000000")
            );
            self.redirect.replace(req.redirect_uri.to_owned());
            Ok(Transaction {
                id: "tx".into(),
                authorization_url: self.launch.clone(),
                location: self.launch.clone(),
                expires_at: SystemTime::now() + Duration::from_secs(5),
            })
        }
        fn exchange(
            &self,
            req: ExchangeRequest<'_>,
            _: Instant,
            _: &dyn Fn() -> bool,
        ) -> Result<Self::Session, LoginError> {
            assert_eq!(
                req.endpoint.as_str(),
                format!("{ORIGIN}{ROOT}/session-exchanges")
            );
            assert_eq!(
                (
                    req.transaction_id,
                    req.code,
                    req.verifier,
                    req.device_thumbprint,
                    req.idempotency_key
                ),
                ("tx", SECRET, SECRET, SECRET, "exchange-0000000")
            );
            self.exchanged.set(true);
            Ok("native-session")
        }
    }
    fn attempt() -> Attempt<'static> {
        Attempt {
            state: SECRET,
            challenge: SECRET,
            verifier: SECRET,
            device_thumbprint: SECRET,
            start_key: "start-0000000000",
            exchange_key: "exchange-0000000",
        }
    }
    fn fixture(origin: &str) -> Fixture {
        Fixture {
            redirect: RefCell::new(String::new()),
            launch: format!(
                "{origin}{ROOT}/login-transactions/tx/authorization?launch_ticket={SECRET}"
            ),
            exchanged: Cell::new(false),
        }
    }

    #[test]
    fn binds_before_launch_and_exchanges_only_matched_native_callback() {
        let adapter = fixture(ORIGIN);
        let session = login(
            &profile(),
            attempt(),
            &adapter,
            |launch| {
                assert_eq!(launch.as_str(), adapter.launch);
                assert!(!adapter.exchanged.get());
                let redirect = adapter.redirect.borrow();
                let host = redirect
                    .strip_prefix("http://")
                    .unwrap()
                    .strip_suffix("/identity/callback")
                    .unwrap();
                let mut stream = TcpStream::connect(host).unwrap();
                write!(stream, "GET /identity/callback?login_transaction_id=tx&client_state={SECRET}&exchange_code={SECRET} HTTP/1.1\r\nHost: {host}\r\n\r\n").unwrap();
                Ok(())
            },
            Instant::now() + Duration::from_secs(3),
            || false,
        );
        assert_eq!(session, Ok("native-session"));
        assert!(adapter.exchanged.get());
    }

    #[test]
    fn refuses_foreign_launch_and_does_not_exchange_after_cancellation() {
        let adapter = fixture("https://other.example.test");
        let deadline = Instant::now() + Duration::from_secs(3);
        assert_eq!(
            login(
                &profile(),
                attempt(),
                &adapter,
                |_| panic!("must not launch"),
                deadline,
                || false
            ),
            Err(LoginError::InvalidLaunch)
        );
        assert!(!adapter.exchanged.get());
        let adapter = fixture(ORIGIN);
        let canceled = Cell::new(false);
        assert_eq!(
            login(
                &profile(),
                attempt(),
                &adapter,
                |_| {
                    canceled.set(true);
                    Ok(())
                },
                deadline,
                || canceled.get()
            ),
            Err(LoginError::Canceled)
        );
        assert!(!adapter.exchanged.get());
    }
}
