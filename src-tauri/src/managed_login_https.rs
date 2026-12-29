//! Identity service wire adapter; intended for a dedicated native login worker.
use super::*;
use reqwest::{header, Client, StatusCode};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::{future::Future, time::UNIX_EPOCH};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use tokio::runtime::{Builder, Handle, Runtime};

const WIRE_BUDGET: Duration = Duration::from_secs(8);
const POLL_CANCEL: Duration = Duration::from_millis(25);
const MAX_RESPONSE: usize = 48 * 1024;

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    const THUMBPRINT: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const KEY: &str = "request-id-1234567890";
    const ORIGIN: &str = "https://id.example.test";

    #[test]
    fn managed_task_list_projection_does_not_forward_extra_fields() {
        let body = br#"{"code":0,"data":{"items":[{"id":"task-1","kind":"OPEN_TASK","status":"QUEUED","stage":"QUEUED","updated_at":"2026-01-01T00:00:00Z","artifact_refs":["not-projected"]}],"next_cursor":"next"}}"#;
        let page = project_task_page(body).unwrap();
        assert_eq!(page["items"][0]["id"], "task-1");
        assert!(page["items"][0].get("artifact_refs").is_none());
        assert_eq!(page["nextCursor"], "next");
        assert_eq!(
            project_task_page(br#"{"code":0,"data":{"items":[],"next_cursor":null}}"#).unwrap()
                ["items"],
            json!([])
        );
        assert!(project_task_page(br#"{"code":503003,"data":null}"#).is_none());
        assert!(
            project_task_page(br#"{"code":0,"data":{"items":[{}],"next_cursor":null}}"#).is_none()
        );
    }

    #[test]
    fn detail_read_binds_requested_task_and_only_projects_authorized_references() {
        let origin = Url::parse("https://127.0.0.1:55443").unwrap();
        assert_eq!(
            Url::parse(&format!("{origin}/api/v2/tasks"))
                .unwrap()
                .path(),
            "//api/v2/tasks"
        );
        assert_eq!(
            origin.join("/api/v2/tasks").unwrap().path(),
            "/api/v2/tasks"
        );
        assert_eq!(
            task_detail_url(&origin, "task-1").unwrap().path(),
            "/api/v2/tasks/task-1"
        );
        for id in ["", "..", "a/b", "a?x=1", "a%2fb", "https://other"] {
            assert!(task_detail_url(&origin, id).is_none());
        }
        let body = br#"{"code":0,"data":{"id":"task-1","status":"SUCCEEDED","stage":"SUCCEEDED","artifact_refs":[{"id":"a1","version_id":"v1","digest":"not-forwarded"}],"material_refs":["not-forwarded"]}}"#;
        assert!(project_task_detail(body, "task-2").is_none());
        assert_eq!(
            project_task_detail(body, "task-1").unwrap(),
            json!({"state":"ready","id":"task-1","status":"SUCCEEDED","stage":"SUCCEEDED","artifacts":[{"id":"a1","version":"v1"}]})
        );
        assert!(project_task_detail(br#"{"code":403001,"data":null}"#, "task-1").is_none());
    }

    #[test]
    fn resource_read_limits_routes_and_projection() {
        let origin = Url::parse("https://127.0.0.1:55443").unwrap();
        let read: ResourceRead = serde_json::from_value(json!({"mode":"list","kind":"MODEL",
            "accessState":"AVAILABLE","q":"模型 & kind=MCP","cursor":"earlier"}))
        .unwrap();
        let url = read.url(&origin).unwrap();
        assert_eq!(url.origin(), origin.origin());
        assert_eq!(url.path(), "/api/v2/resources");
        assert_eq!(
            url.query_pairs().collect::<Vec<_>>(),
            vec![
                ("kind".into(), "MODEL".into()),
                ("access_state".into(), "AVAILABLE".into()),
                ("limit".into(), "20".into()),
                ("q".into(), "模型 & kind=MCP".into()),
                ("cursor".into(), "earlier".into())
            ]
        );
        for id in ["..", "x/y", "https://other", "x%2fy", "x?next"] {
            assert!(ResourceRead::Detail { id: id.into() }
                .url(&origin)
                .is_none());
        }
        assert!(
            serde_json::from_value::<ResourceRead>(json!({"mode":"detail","id":"r-1",
            "cursor":"earlier"}))
            .is_err()
        );
        let row = json!({"id":"r-1","kind":"MODEL","name":"模型","description":"说明",
            "active_version_id":"v-1","access_state":"AVAILABLE","compatibility":"COMPATIBLE",
            "allowed_actions":["resource.consume"],"origin_ref":"not-forwarded"});
        let page = |items, next_cursor| {
            serde_json::to_vec(&json!({"code":0,"data":{
            "items":items,"next_cursor":next_cursor}}))
            .unwrap()
        };
        let projected = read
            .project(&page(vec![row.clone()], json!("later")))
            .unwrap();
        assert_eq!(
            projected,
            json!({"state":"ready","nextCursor":"later","items":[{
            "id":"r-1","kind":"MODEL","name":"模型","description":"说明","version":"v-1",
            "accessState":"AVAILABLE","compatibility":"COMPATIBLE"}]})
        );
        assert!(read
            .project(&page(vec![row.clone(), row.clone()], Value::Null))
            .is_none());
        assert!(read
            .project(&page(vec![row.clone()], json!("earlier")))
            .is_none());
        assert!(read.project(br#"{"code":0,"data":{"items":[]}}"#).is_none());
        assert_eq!(
            read.project(&page(vec![], Value::Null)).unwrap()["items"],
            json!([])
        );
        for (field, value) in [
            ("compatibility", "UNKNOWN"),
            ("kind", "SKILL"),
            ("access_state", "REQUESTABLE"),
        ] {
            let mut mismatched = row.clone();
            mismatched[field] = json!(value);
            assert!(read.project(&page(vec![mismatched], Value::Null)).is_none());
        }
        let detail = ResourceRead::Detail { id: "r-1".into() };
        assert_eq!(detail.url(&origin).unwrap().path(), "/api/v2/resources/r-1");
        let body = serde_json::to_vec(&json!({"code":0,"data":row})).unwrap();
        assert_eq!(detail.project(&body).unwrap()["detail"]["id"], "r-1");
        assert!(ResourceRead::Detail { id: "r-2".into() }
            .project(&body)
            .is_none());
    }

    #[test]
    #[ignore = "requires the isolated password task-list wire and actual HTTPS Control Plane"]
    fn isolated_task_list_uses_native_https() {
        let env = |name| std::env::var(name).expect("missing isolated test setting");
        let origin = Url::parse(&env("WB_TEST_TASK_CONTROL_ORIGIN")).unwrap();
        assert_eq!(origin.scheme(), "https");
        assert_eq!(origin.host_str(), Some("127.0.0.1"));
        assert!(origin.port().is_some());
        assert!(origin.username().is_empty() && origin.password().is_none());
        let ca = std::fs::read(env("WB_TEST_TASK_CONTROL_CA")).unwrap();
        let ca = reqwest::Certificate::from_pem(&ca).unwrap();
        let client = identity_client_builder()
            .min_tls_version(reqwest::tls::Version::TLS_1_3)
            .tls_certs_only([ca])
            .build()
            .unwrap();
        let adapter = HttpsIdentityAdapter {
            origin: origin.clone(), // Unused: only exercise the Control Plane read.
            connection: String::new(),
            tenant: String::new(),
            proof: NoProof,
            client: client.clone(),
            control_client: client,
            control_origin: origin,
            runtime: Builder::new_current_thread().enable_all().build().unwrap(),
        };
        // This isolated credential is the same bearer used for task admission;
        // no refresh token or synthetic session validation is involved.
        let session = NativeSession {
            access_token: std::fs::read_to_string(env("WB_TEST_TASK_ACCESS_FILE")).unwrap(),
            session_id: String::new(),
            refresh_token: String::new(),
            token_type: String::new(),
            access_expires_at: String::new(),
            refresh_expires_at: String::new(),
            session_expires_at: String::new(),
        };
        let phase = env("WB_TEST_TASK_LIST_EXPECT");
        if phase == "completed" || phase == "artifact-revoked" {
            let task_id = env("WB_TEST_TASK_LIST_ID");
            let detail = adapter.task_detail(&session, &task_id);
            if phase == "completed" {
                assert_eq!(detail["state"], "ready");
                assert_eq!(detail["id"], task_id);
                assert_eq!(detail["status"], "SUCCEEDED");
                assert_eq!(
                    detail["artifacts"],
                    json!([{"id":"fixture-model-result","version":"v1"}])
                );
            } else {
                assert_eq!(detail, json!({"state":"forbidden","httpStatus":403}));
            }
            return;
        }
        if phase == "detail" {
            let task_id = env("WB_TEST_TASK_LIST_ID");
            let detail = adapter.task_detail(&session, &task_id);
            assert_eq!(detail["state"], "ready");
            assert_eq!(detail["id"], task_id);
            assert_eq!(detail["status"], "QUEUED");
            assert_eq!(detail["artifacts"], json!([]));
            let missing = adapter.task_detail(&session, "missing-isolated-task");
            assert_eq!(missing, json!({"state":"taskNotFound","httpStatus":404}));
            return;
        }
        let page = adapter.list_tasks(&session, None);
        match phase.as_str() {
            "visible" => {
                assert_eq!(page["state"], "ready");
                assert_eq!(page["items"].as_array().unwrap().len(), 1);
                assert_eq!(page["items"][0]["id"], env("WB_TEST_TASK_LIST_ID"));
                assert_eq!(page["items"][0]["status"], "QUEUED");
            }
            "revoked" => {
                assert_eq!(page["state"], "ready");
                assert_eq!(page["items"], json!([]));
            }
            "list-revoked" => assert_eq!(page, json!({"state":"forbidden","httpStatus":403})),
            _ => panic!("unsupported isolated assertion phase"),
        }
    }

    struct NoProof;
    impl DeviceProofProvider for NoProof {
        fn thumbprint(&self) -> &str {
            THUMBPRINT
        }
        fn sign_exchange(
            &self,
            _: &Url,
            _: Instant,
            _: &dyn Fn() -> bool,
        ) -> Result<String, LoginError> {
            panic!("invalid requests must stop before signing")
        }
    }

    #[cfg(all(target_os = "macos", debug_assertions))]
    #[test]
    #[ignore = "requires the explicit debug window trust profile and both local HTTPS services"]
    fn debug_window_discovers_password_with_scoped_certificates() {
        let profile = ManagedProfile::embedded().unwrap().unwrap();
        assert!(allow_debug_tls(&profile));
        assert!(scoped_local_tls(&profile).unwrap().is_some());
        assert_eq!(
            login_methods(&profile).unwrap(),
            LoginMethods {
                password: true,
                browser: false
            }
        );
    }

    #[test]
    #[ignore = "requires the isolated local Identity stack and its trusted CA"]
    fn local_identity_tls13_uses_system_trust() {
        let profile = ManagedProfile::embedded().unwrap().unwrap();
        assert_eq!(profile.environment, LOCAL_MANAGED);
        let adapter = HttpsIdentityAdapter::new(&profile, NoProof).unwrap();
        let url = profile
            .identity_origin
            .join(&format!("{ROOT}/login-providers"))
            .unwrap();
        let status = adapter.runtime.block_on(async {
            adapter
                .client
                .get(url)
                .timeout(WIRE_BUDGET)
                .send()
                .await
                .unwrap()
                .status()
        });
        assert_eq!(status, StatusCode::OK);
    }

    #[test]
    #[ignore = "requires a running local password Identity and two isolated test certificates"]
    fn local_password_discovery_checks_scoped_tls_trust() {
        let profile = ManagedProfile::embedded().unwrap().unwrap();
        assert_eq!(profile.environment, LOCAL_MANAGED);
        let mut adapter = HttpsIdentityAdapter::new(&profile, NoProof).unwrap();
        let client = |var: &str| {
            let file = std::env::var_os(var).expect("set the isolated test certificate path");
            let pem = std::fs::read(file).expect("read the isolated test certificate");
            let cert = reqwest::Certificate::from_pem(&pem).expect("parse the test certificate");
            identity_client_builder()
                .min_tls_version(reqwest::tls::Version::TLS_1_3)
                .tls_certs_only([cert])
                .build()
                .expect("create a client with only the test certificate trusted")
        };
        let url = profile
            .identity_origin
            .join(&format!("{ROOT}/login-providers"))
            .unwrap();
        let fetch = |adapter: &HttpsIdentityAdapter<NoProof>, tenant: &str| {
            let mut endpoint = url.clone();
            endpoint
                .query_pairs_mut()
                .append_pair("tenant_hint", tenant);
            adapter.send(
                adapter.client.get(endpoint),
                StatusCode::OK,
                LoginError::TransactionUnavailable,
                Instant::now() + WIRE_BUDGET,
                &|| false,
            )
        };
        adapter.client = client("WB_TEST_WRONG_IDENTITY_CA");
        assert!(matches!(
            fetch(&adapter, &profile.tenant),
            Err(LoginError::TransactionUnavailable)
        ));
        adapter.client = client("WB_TEST_LOCAL_IDENTITY_CA");
        let reply = fetch(&adapter, &profile.tenant).expect("discover enabled login providers");
        let data: Value = decode(&reply.bytes).expect("decode provider discovery response");
        assert_eq!(
            data["items"],
            json!([{"connection_id": "platform-account", "provider": "localaccount",
                "display_name": "平台账号", "login_enabled": true}])
        );
        assert_eq!(data["next_cursor"], Value::Null);
        let foreign =
            fetch(&adapter, "unallocated-tenant").expect("filter providers by tenant hint");
        let data: Value = decode(&foreign.bytes).expect("decode filtered provider response");
        assert_eq!(data["items"], json!([]));
    }

    #[cfg(all(target_os = "macos", feature = "managed-login-device"))]
    #[test]
    #[ignore = "requires an isolated password Identity and a temporary provisioned test account"]
    fn local_password_session_uses_native_proof() {
        use crate::managed_login::device::{random_id, MacDeviceProof};
        use zeroize::Zeroizing;
        let profile = ManagedProfile::embedded().unwrap().unwrap();
        assert_eq!(profile.environment, LOCAL_MANAGED);
        let account = std::env::var("WB_TEST_PASSWORD_ACCOUNT").unwrap();
        let secret_path = std::env::var_os("WB_TEST_PASSWORD_FILE").unwrap();
        let password =
            Zeroizing::new(std::fs::read_to_string(secret_path).expect("read test credential"));
        let pem = std::fs::read(std::env::var_os("WB_TEST_LOCAL_IDENTITY_CA").unwrap()).unwrap();
        let proof = if std::env::var_os("WB_TEST_REQUIRE_SECURE_ENCLAVE").is_some() {
            MacDeviceProof::create(&profile, Instant::now() + WIRE_BUDGET, &|| false).expect(
                "create the production Secure Enclave key; software fallback is not allowed",
            )
        } else {
            MacDeviceProof::software_fixture(&profile).expect("create in-memory test key")
        };
        let mut adapter = HttpsIdentityAdapter::new(&profile, proof).unwrap();
        adapter.client = identity_client_builder()
            .tls_certs_only([reqwest::Certificate::from_pem(&pem).unwrap()])
            .build()
            .unwrap();
        let deadline = Instant::now() + WIRE_BUDGET;
        let key = random_id().unwrap();
        assert_eq!(
            adapter.discover(deadline, &|| false).unwrap(),
            LoginMethods {
                password: true,
                browser: false
            }
        );
        assert!(matches!(
            adapter.password_session(&account, "", &key, deadline, &|| false),
            Err(LoginError::InvalidAttempt)
        ));
        assert!(matches!(
            adapter.password_session(&account, &password, &key, deadline, &|| true),
            Err(LoginError::Canceled)
        ));
        let wrong = Zeroizing::new(random_id().unwrap());
        let wrong_key = random_id().unwrap();
        assert!(matches!(
            adapter.password_session(&account, &wrong, &wrong_key, deadline, &|| false),
            Err(LoginError::ExchangeUnavailable)
        ));
        let first = adapter
            .password_session(&account, &password, &key, deadline, &|| false)
            .expect("native password login");
        let retry = adapter
            .password_session(&account, &password, &key, deadline, &|| false)
            .expect("idempotent native password retry");
        // Do not include credentials in assertion diagnostics.
        assert!(
            first.session_id == retry.session_id
                && first.access_token == retry.access_token
                && first.refresh_token == retry.refresh_token,
            "retry did not return the original session"
        );
        // A separate Control Plane certificate is not trusted by the Identity-only client.
        let control_pem =
            std::fs::read(std::env::var_os("WB_TEST_LOCAL_CONTROL_CA").unwrap()).unwrap();
        let control_deadline = Instant::now() + WIRE_BUDGET;
        adapter.control_client = adapter.client.clone();
        assert!(matches!(
            adapter.verify_control(&profile, &first, control_deadline, &|| false),
            Err(LoginError::ControlIdentityUnavailable)
        ));
        adapter.control_client = identity_client_builder()
            .min_tls_version(reqwest::tls::Version::TLS_1_3)
            .tls_certs_only([reqwest::Certificate::from_pem(&control_pem).unwrap()])
            .build()
            .unwrap();
        let identity = adapter
            .verify_control(&profile, &first, control_deadline, &|| false)
            .expect("read verified Identity through HTTPS Control Plane");
        assert_eq!(identity.employee, account);
        assert_eq!(identity.tenant, profile.tenant);
        assert_eq!(identity.environment, LOCAL_MANAGED);
        assert!(
            identity.projection.is_none(),
            "identity pilot must not project permissions"
        );
    }

    #[test]
    fn discovery_only_advertises_password_and_the_enabled_fixed_external_connection() {
        let entry = |id: &str, provider: &str, enabled| WireProvider {
            connection_id: id.into(),
            provider: provider.into(),
            login_enabled: enabled,
        };
        let project =
            |items, next_cursor| enabled_methods(WireProviders { items, next_cursor }, "fixed");
        assert_eq!(
            project(
                vec![
                    entry("fixed", "oidc", true),
                    entry("platform-account", "localaccount", true)
                ],
                None
            ),
            LoginMethods {
                password: true,
                browser: true
            }
        );
        assert_eq!(
            project(
                vec![
                    entry("other", "oidc", true),
                    entry("fixed", "localaccount", true),
                    entry("platform-account", "localaccount", false),
                    entry("fixed", "oidc", false)
                ],
                None
            ),
            LoginMethods::default()
        );
        assert_eq!(
            project(
                vec![entry("fixed", "oidc", true)],
                Some("unconsumed".into())
            ),
            LoginMethods::default()
        );
    }

    #[test]
    fn rejects_wrong_route_origin_and_device_before_signing() {
        let profile = ManagedProfile::provisioned([
            Some(ORIGIN),
            Some("connection"),
            Some("https://control.example.test"),
            Some(ORIGIN),
            Some("tenant"),
            Some("identity-pilot"),
            Some("office"),
        ])
        .unwrap()
        .unwrap();
        let adapter = HttpsIdentityAdapter::new(&profile, NoProof).unwrap();
        let wrong_connection = adapter.create(
            TransactionRequest {
                endpoint: Url::parse(&format!("{ORIGIN}{ROOT}/login-transactions")).unwrap(),
                connection_id: "other-connection",
                redirect_uri: "http://127.0.0.1:12345/callback",
                state: THUMBPRINT,
                challenge: THUMBPRINT,
                device_thumbprint: THUMBPRINT,
                idempotency_key: KEY,
            },
            Instant::now() + Duration::from_secs(1),
            &|| false,
        );
        assert!(matches!(wrong_connection, Err(LoginError::InvalidProfile)));
        let route = format!("{ROOT}/session-exchanges");
        let valid = format!("{ORIGIN}{route}");
        let different_device = format!("B{}", &THUMBPRINT[1..]);
        for (url, device, failure) in [
            (
                format!("https://other.example.test{route}"),
                THUMBPRINT,
                LoginError::InvalidProfile,
            ),
            (
                format!("{valid}?debug=1"),
                THUMBPRINT,
                LoginError::InvalidProfile,
            ),
            (
                format!("{ORIGIN}{ROOT}/login-transactions"),
                THUMBPRINT,
                LoginError::InvalidProfile,
            ),
            (valid, different_device.as_str(), LoginError::InvalidAttempt),
        ] {
            let result = adapter.exchange(
                ExchangeRequest {
                    endpoint: Url::parse(&url).unwrap(),
                    transaction_id: "tx",
                    code: THUMBPRINT,
                    verifier: THUMBPRINT,
                    device_thumbprint: device,
                    idempotency_key: KEY,
                },
                Instant::now() + Duration::from_secs(1),
                &|| false,
            );
            assert!(matches!(result, Err(actual) if actual == failure));
        }
    }

    #[test]
    fn validates_status_content_type_location_and_proof_header() {
        let mut headers = header::HeaderMap::new();
        headers.insert(
            header::CONTENT_TYPE,
            header::HeaderValue::from_static("application/json; charset=utf-8"),
        );
        assert!(response_metadata(StatusCode::CREATED, &headers, StatusCode::CREATED).is_err());
        headers.insert(
            header::LOCATION,
            header::HeaderValue::from_static("https://id.example.test/start"),
        );
        assert!(
            response_metadata(StatusCode::CREATED, &headers, StatusCode::CREATED)
                .unwrap()
                .is_some()
        );
        assert!(response_metadata(
            StatusCode::TEMPORARY_REDIRECT,
            &headers,
            StatusCode::CREATED
        )
        .is_err());
        assert!(response_metadata(StatusCode::OK, &headers, StatusCode::OK).is_err());
        headers.append(
            header::LOCATION,
            header::HeaderValue::from_static("https://id.example.test/other"),
        );
        assert!(response_metadata(StatusCode::CREATED, &headers, StatusCode::CREATED).is_err());
        assert!(proof_header("a.b.c").unwrap().is_sensitive());
        for malformed in ["", "a.b", "a..c", "a.b.c.d", "a.b. c", "a.b.c="] {
            assert!(proof_header(malformed).is_err());
        }
    }

    #[test]
    fn rejects_malformed_or_expired_session_results() {
        let mut session = json!({"code":0,"message":"success","data":{
            "session_id":"session-a","access_token":"access-a","refresh_token":"refresh-a","token_type":"Bearer",
            "access_expires_at":"2030-01-01T01:00:00.123456789Z","refresh_expires_at":"2030-01-01T02:00:00Z","session_expires_at":"2030-01-01T02:00:00Z"
        }});
        let now = timestamp("2030-01-01T00:00:00Z").unwrap();
        let decode_session = |v: &Value| decode::<NativeSession>(&serde_json::to_vec(v).unwrap());
        assert!(decode_session(&session).unwrap().validate(now).is_ok());
        assert!(decode_session(&session)
            .unwrap()
            .validate(now + Duration::from_secs(7200))
            .is_err());
        session["data"]["refresh_token"] = json!("access-a");
        assert!(decode_session(&session).unwrap().validate(now).is_err());
        session["code"] = json!(403001);
        assert!(decode_session(&session).is_err());
        assert!(decode::<Value>(br#"{"code":5,"code":0,"message":"x","data":null}"#).is_err());
    }

    fn verification_fixture() -> (ManagedProfile, NativeSession, Value, Value) {
        let profile = ManagedProfile::provisioned([
            Some(ORIGIN),
            Some("connection"),
            Some("https://control.example.test"),
            Some("https://issuer.example.test"),
            Some("tenant-a"),
            Some("identity-pilot"),
            Some("office-a"),
        ])
        .unwrap()
        .unwrap();
        let session = NativeSession {
            session_id: "s1".into(),
            access_token: "test-access".into(),
            refresh_token: "test-refresh".into(),
            token_type: "Bearer".into(),
            access_expires_at: "2099-01-01T01:00:00Z".into(),
            refresh_expires_at: "2099-01-01T02:00:00Z".into(),
            session_expires_at: "2099-01-01T02:00:00Z".into(),
        };
        let env = json!({"environment_ref":"identity-pilot","issuer":"https://issuer.example.test","audience":"control-plane-api","api_versions":["v2"]});
        let principal = json!({"employee_id":"employee-a","tenant_id":"tenant-a","environment_ref":"identity-pilot","expires_at":"2099-01-01T02:00:00Z"});
        (profile, session, env, principal)
    }

    fn identity_reply(data: &Value) -> Vec<u8> {
        serde_json::to_vec(&json!({"code":0,"message":"success","data":data})).unwrap()
    }

    #[test]
    fn control_verification_sends_only_access_token_after_environment_check() {
        let (profile, session, env, principal) = verification_fixture();
        let mut calls = 0;
        let result = verify_control_with(
            &profile,
            &session,
            Instant::now() + Duration::from_secs(1),
            &|| false,
            |url, credential| {
                calls += 1;
                assert_eq!(url.origin(), profile.control_origin.origin());
                match (calls, url.path(), credential) {
                    (1, "/api/v2/environment", None) => Ok(identity_reply(&env)),
                    (2, "/api/v2/me", Some(value)) => {
                        assert!(value.is_sensitive());
                        assert!(value.as_bytes() == b"Bearer test-access");
                        Ok(identity_reply(&principal))
                    }
                    _ => panic!("unexpected control-plane request"),
                }
            },
        )
        .unwrap();
        assert_eq!(calls, 2);
        assert_eq!(
            (
                &*result.employee,
                &*result.tenant,
                &*result.environment,
                &*result.profile
            ),
            ("employee-a", "tenant-a", "identity-pilot", "office-a")
        );
        assert_eq!(
            result.expires_at,
            timestamp(&session.access_expires_at).unwrap()
        );
    }

    #[test]
    fn local_control_checks_the_exact_loopback_issuer_before_sending_a_token() {
        const ISSUER: &str = "https://127.0.0.1:18083";
        let profile = ManagedProfile::provisioned([
            Some(ISSUER),
            Some("local-connection"),
            Some("https://127.0.0.1:18081"),
            Some(ISSUER),
            Some("tenant-a"),
            Some(LOCAL_MANAGED),
            Some("local-office"),
        ])
        .unwrap()
        .unwrap();
        let (_, session, mut env, mut principal) = verification_fixture();
        env["environment_ref"] = json!(LOCAL_MANAGED);
        principal["environment_ref"] = json!(LOCAL_MANAGED);
        for (issuer, accepted) in [(ISSUER, true), ("https://127.0.0.1:18443", false)] {
            env["issuer"] = json!(issuer);
            let mut sends = 0;
            let result = verify_control_with(
                &profile,
                &session,
                Instant::now() + Duration::from_secs(1),
                &|| false,
                |url, credential| match url.path() {
                    "/api/v2/environment" => {
                        assert!(credential.is_none());
                        Ok(identity_reply(&env))
                    }
                    "/api/v2/me" => {
                        assert!(credential.is_some());
                        sends += 1;
                        Ok(identity_reply(&principal))
                    }
                    _ => panic!("unexpected control-plane request"),
                },
            );
            assert_eq!(result.is_ok(), accepted);
            assert_eq!(sends, usize::from(accepted));
        }
    }

    #[test]
    fn mismatched_environment_or_cancellation_prevents_credential_send() {
        let (profile, session, env, _) = verification_fixture();
        for (field, value) in [
            ("issuer", json!("https://other.example.test")),
            ("audience", json!("elsewhere")),
            ("environment_ref", json!("local-demo")),
            ("api_versions", json!(["v1", "v2"])),
        ] {
            let mut changed = env.clone();
            changed[field] = value;
            let result = verify_control_with(
                &profile,
                &session,
                Instant::now() + Duration::from_secs(1),
                &|| false,
                |url, credential| {
                    assert_eq!(url.path(), "/api/v2/environment");
                    assert!(credential.is_none());
                    Ok(identity_reply(&changed))
                },
            );
            assert!(matches!(result, Err(LoginError::ControlIdentityMismatch)));
        }
        let canceled = Cell::new(false);
        let result = verify_control_with(
            &profile,
            &session,
            Instant::now() + Duration::from_secs(1),
            &|| canceled.get(),
            |url, credential| {
                assert_eq!(url.path(), "/api/v2/environment");
                assert!(credential.is_none());
                canceled.set(true);
                Ok(identity_reply(&env))
            },
        );
        assert!(matches!(result, Err(LoginError::Canceled)));
    }

    #[test]
    fn rejects_mismatched_expired_or_non_identity_principal() {
        let (profile, session, env, principal) = verification_fixture();
        for (field, value, expected) in [
            (
                "tenant_id",
                json!("other-tenant"),
                LoginError::ControlIdentityMismatch,
            ),
            (
                "environment_ref",
                json!("task-bff-pilot"),
                LoginError::ControlIdentityMismatch,
            ),
            (
                "expires_at",
                json!("2000-01-01T00:00:00Z"),
                LoginError::Expired,
            ),
            (
                "role",
                json!("owner"),
                LoginError::ControlIdentityUnavailable,
            ),
        ] {
            let mut changed = principal.clone();
            changed[field] = value;
            let result = verify_control_with(
                &profile,
                &session,
                Instant::now() + Duration::from_secs(1),
                &|| false,
                |url, _| {
                    Ok(identity_reply(if url.path() == "/api/v2/environment" {
                        &env
                    } else {
                        &changed
                    }))
                },
            );
            assert!(matches!(result, Err(actual) if actual == expected));
        }
    }

    #[test]
    #[ignore = "requires an isolated loopback TLS fixture with 503002, recovery, 403 and 401 responses"]
    fn isolated_permission_refresh_over_https() {
        let (mut profile, session, _, _) = verification_fixture();
        let origin = Url::parse(&std::env::var("WB_TEST_POLICY_ORIGIN").unwrap()).unwrap();
        assert_eq!(origin.scheme(), "https");
        assert_eq!(origin.host_str(), Some("127.0.0.1"));
        assert!(
            origin.port().is_some() && origin.username().is_empty() && origin.password().is_none()
        );
        profile.control_origin = origin.clone();
        let ca = std::fs::read(std::env::var("WB_TEST_POLICY_CA").unwrap()).unwrap();
        let client = identity_client_builder()
            .min_tls_version(reqwest::tls::Version::TLS_1_3)
            .tls_certs_only([reqwest::Certificate::from_pem(&ca).unwrap()])
            .build()
            .unwrap();
        let adapter = HttpsIdentityAdapter {
            origin: origin.clone(),
            connection: String::new(),
            tenant: profile.tenant.clone(),
            proof: NoProof,
            client: client.clone(),
            control_client: client,
            control_origin: origin,
            runtime: Builder::new_current_thread().enable_all().build().unwrap(),
        };
        let refresh = || adapter.refresh_permissions(&profile, &session);
        assert!(matches!(refresh(), Err(LoginError::PermissionUnavailable)));
        let actor = refresh().unwrap();
        assert_eq!(actor.employee, "employee-a");
        let projection = actor.projection.unwrap();
        assert_eq!(projection.revision, "rev-2");
        assert!(projection.capabilities.is_empty());
        assert!(matches!(refresh(), Err(LoginError::PermissionDenied)));
        assert!(matches!(refresh(), Err(LoginError::Expired)));
    }

    #[test]
    fn permission_outage_requires_exact_http_and_business_status() {
        let body = br#"{"code":503002,"message":"unavailable","data":null}"#;
        assert_eq!(
            permission_failure(StatusCode::SERVICE_UNAVAILABLE, body),
            LoginError::PermissionUnavailable
        );
        assert_eq!(
            permission_failure(StatusCode::OK, body),
            LoginError::ControlIdentityUnavailable
        );
        for bad in [
            "{}",
            r#"{"code":503003,"message":"other","data":null}"#,
            r#"{"code":503002,"message":"other","data":{}}"#,
        ] {
            assert_eq!(
                permission_failure(StatusCode::SERVICE_UNAVAILABLE, bad.as_bytes()),
                LoginError::ControlIdentityUnavailable
            );
        }
    }

    #[test]
    fn accepts_complete_target_me_and_does_not_turn_pilot_identity_into_permissions() {
        let (profile, session, env, mut principal) = verification_fixture();
        let verify = |principal: &Value| {
            verify_control_with(
                &profile,
                &session,
                Instant::now() + Duration::from_secs(1),
                &|| false,
                |url, _| {
                    Ok(identity_reply(if url.path() == "/api/v2/environment" {
                        &env
                    } else {
                        principal
                    }))
                },
            )
        };
        assert!(verify(&principal).unwrap().projection.is_none());
        principal["display_name"] = json!("员工甲");
        principal["policy_revision"] = json!("rev-1");
        principal["capabilities"] = json!([]);
        let empty = verify(&principal).unwrap().projection.unwrap();
        assert!(empty.capabilities.is_empty());
        principal["capabilities"] = json!(["project.read"]);
        let projection = verify(&principal).unwrap().projection.unwrap();
        assert_eq!(projection.revision, "rev-1");
        assert_eq!(projection.capabilities, ["project.read"]);
        for (field, bad) in [
            ("capabilities", json!(null)),
            ("policy_revision", json!("bad revision")),
            ("display_name", json!(" ")),
            ("capabilities", json!(vec!["project.read"; 101])),
        ] {
            let mut invalid = principal.clone();
            invalid[field] = bad;
            assert!(verify(&invalid).is_err(), "invalid {field}");
        }
        principal.as_object_mut().unwrap().remove("capabilities");
        assert!(verify(&principal).is_err());
    }

    #[test]
    fn pending_io_observes_cancel_and_deadline() {
        let runtime = Builder::new_current_thread().enable_all().build().unwrap();
        let polls = Cell::new(0);
        let cancel = || {
            polls.set(polls.get() + 1);
            polls.get() >= 3
        };
        let canceled = runtime.block_on(await_wire(
            Instant::now() + Duration::from_secs(2),
            &cancel,
            std::future::pending::<()>(),
        ));
        assert_eq!(canceled, Err(LoginError::Canceled));
        let expired = runtime.block_on(await_wire(
            Instant::now() + Duration::from_millis(20),
            &|| false,
            std::future::pending::<()>(),
        ));
        assert_eq!(expired, Err(LoginError::Expired));
    }
}

/// A native provider must keep its private key outside the renderer and generate
/// a fresh, standards-compliant POST proof for this exact endpoint on each call.
/// It must honor cancellation/deadline and never expose the private key.
pub(crate) trait DeviceProofProvider {
    fn thumbprint(&self) -> &str;
    fn sign_exchange(
        &self,
        endpoint: &Url,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<String, LoginError>;
    fn sign_password(
        &self,
        _endpoint: &Url,
        _deadline: Instant,
        _canceled: &dyn Fn() -> bool,
    ) -> Result<String, LoginError> {
        Err(LoginError::DeviceProofUnavailable)
    }
}

pub(crate) struct HttpsIdentityAdapter<P> {
    origin: Url,
    connection: String,
    tenant: String,
    proof: P,
    client: Client,
    control_client: Client,
    control_origin: Url,
    runtime: Runtime,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope<T> {
    code: i32,
    #[serde(rename = "message")]
    _message: String,
    data: T,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireTransaction {
    login_transaction_id: String,
    authorization_url: String,
    expires_at: String,
}

// Deliberately not Debug/Serialize: tokens stay native and out of logs/IPC.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NativeSession {
    session_id: String,
    access_token: String,
    refresh_token: String,
    token_type: String,
    access_expires_at: String,
    refresh_expires_at: String,
    session_expires_at: String,
}

#[derive(Default, Debug, PartialEq, Eq)]
pub(crate) struct LoginMethods {
    pub password: bool,
    pub browser: bool,
}

#[derive(Deserialize)]
struct WireProvider {
    connection_id: String,
    provider: String,
    login_enabled: bool,
}

#[derive(Deserialize)]
struct WireProviders {
    items: Vec<WireProvider>,
    next_cursor: Option<String>,
}

fn enabled_methods(list: WireProviders, fixed_connection: &str) -> LoginMethods {
    let mut methods = LoginMethods::default();
    // This build supports one provisioned external connection. Do not show
    // another tenant's or unprovisioned connection, nor infer a brand.
    if list.next_cursor.is_none() {
        for entry in list.items.into_iter().filter(|entry| entry.login_enabled) {
            if entry.provider == "localaccount" && entry.connection_id == "platform-account" {
                methods.password = true;
            } else if entry.provider != "localaccount"
                && entry.connection_id != "platform-account"
                && entry.connection_id == fixed_connection
                && identifier(&entry.provider)
            {
                methods.browser = true;
            }
        }
    }
    methods
}

pub(crate) fn login_methods(profile: &ManagedProfile) -> Result<LoginMethods, LoginError> {
    struct DiscoveryOnly;
    impl DeviceProofProvider for DiscoveryOnly {
        fn thumbprint(&self) -> &str {
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        }
        fn sign_exchange(
            &self,
            _: &Url,
            _: Instant,
            _: &dyn Fn() -> bool,
        ) -> Result<String, LoginError> {
            Err(LoginError::DeviceProofUnavailable)
        }
    }
    HttpsIdentityAdapter::new(profile, DiscoveryOnly)?
        .discover(Instant::now() + WIRE_BUDGET, &|| false)
}

fn identity_client_builder() -> reqwest::ClientBuilder {
    Client::builder()
        .tls_backend_rustls()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
}

#[cfg(all(target_os = "macos", debug_assertions))]
fn scoped_local_tls(profile: &ManagedProfile) -> Result<Option<(Client, Client)>, LoginError> {
    let roots = (
        option_env!("WB_DEBUG_IDENTITY_CA_PEM"),
        option_env!("WB_DEBUG_CONTROL_CA_PEM"),
    );
    match roots {
        (None, None) => Ok(None),
        (Some(identity), Some(control)) if allow_debug_tls(profile) && identity != control => {
            fn client(pem: &str) -> Result<Client, LoginError> {
                let cert = reqwest::Certificate::from_pem(pem.as_bytes())
                    .map_err(|_| LoginError::InvalidProfile)?;
                identity_client_builder()
                    .min_tls_version(reqwest::tls::Version::TLS_1_3)
                    .tls_certs_only([cert])
                    .build()
                    .map_err(|_| LoginError::InvalidProfile)
            }
            Ok(Some((client(identity)?, client(control)?)))
        }
        _ => Err(LoginError::InvalidProfile),
    }
}

#[cfg(all(target_os = "macos", debug_assertions))]
fn allow_debug_tls(profile: &ManagedProfile) -> bool {
    profile.environment == LOCAL_MANAGED
        && profile.id == "password-window-local"
        && profile.issuer == profile.identity_origin
        && profile.identity_origin != profile.control_origin
        && [&profile.identity_origin, &profile.control_origin]
            .into_iter()
            .all(|url| {
                url.scheme() == "https"
                    && url.host_str() == Some("127.0.0.1")
                    && url.port().is_some()
            })
}

fn managed_tls_clients(profile: &ManagedProfile) -> Result<(Client, Client), LoginError> {
    #[cfg(all(target_os = "macos", debug_assertions))]
    if let Some(clients) = scoped_local_tls(profile)? {
        return Ok(clients);
    }
    let _ = profile;
    // Release builds always use platform trust; runners cannot supply certificate overrides.
    let client = identity_client_builder()
        .build()
        .map_err(|_| LoginError::TransactionUnavailable)?;
    Ok((client.clone(), client))
}

impl<P: DeviceProofProvider> HttpsIdentityAdapter<P> {
    pub(crate) fn new(profile: &ManagedProfile, proof: P) -> Result<Self, LoginError> {
        if Handle::try_current().is_ok() || !canonical_secret(proof.thumbprint()) {
            return Err(LoginError::InvalidAttempt);
        }
        let runtime = Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| LoginError::TransactionUnavailable)?;
        // On macOS the previous Secure Transport backend cannot offer TLS 1.3.
        // Rustls negotiates it while reqwest's platform verifier checks system trust.
        let (client, control_client) = managed_tls_clients(profile)?;
        Ok(Self {
            origin: profile.identity_origin.clone(),
            connection: profile.connection_id.clone(),
            tenant: profile.tenant.clone(),
            proof,
            client,
            control_client,
            control_origin: profile.control_origin.clone(),
            runtime,
        })
    }

    fn admit(
        &self,
        endpoint: &Url,
        route: &str,
        thumbprint: &str,
        key: &str,
    ) -> Result<(), LoginError> {
        if self.origin.join(&format!("{ROOT}/{route}")).ok().as_ref() != Some(endpoint) {
            return Err(LoginError::InvalidProfile);
        }
        if !canonical_secret(thumbprint)
            || thumbprint != self.proof.thumbprint()
            || !base64url(key, 16, 128)
        {
            return Err(LoginError::InvalidAttempt);
        }
        Ok(())
    }

    fn post(
        &self,
        request: Post<'_>,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<WireResponse, LoginError> {
        let mut builder = self
            .client
            .post(request.endpoint)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json")
            .header("Idempotency-Key", request.key)
            .body(serde_json::to_vec(&request.body).map_err(|_| LoginError::InvalidAttempt)?);
        if let Some(proof) = request.proof {
            builder = builder.header("DPoP", proof);
        }
        self.send(
            builder,
            request.expected,
            request.failure,
            deadline,
            canceled,
        )
    }

    fn send(
        &self,
        builder: reqwest::RequestBuilder,
        expected: StatusCode,
        failure: LoginError,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<WireResponse, LoginError> {
        check(deadline, canceled)?;
        if Handle::try_current().is_ok() {
            return Err(failure);
        }
        let budget = deadline.min(Instant::now() + WIRE_BUDGET);
        self.runtime
            .block_on(await_wire(budget, canceled, async move {
                let response = builder.send().await.map_err(|_| ())?;
                read_wire(response, expected).await
            }))
            .and_then(|result| result.map_err(|_| failure))
    }

    pub(crate) fn discover(
        &self,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<LoginMethods, LoginError> {
        let mut endpoint = self
            .origin
            .join(&format!("{ROOT}/login-providers"))
            .map_err(|_| LoginError::InvalidProfile)?;
        endpoint
            .query_pairs_mut()
            .append_pair("tenant_hint", &self.tenant);
        let reply = self.send(
            self.client
                .get(endpoint)
                .header(header::ACCEPT, "application/json"),
            StatusCode::OK,
            LoginError::TransactionUnavailable,
            deadline,
            canceled,
        )?;
        let list = decode(&reply.bytes).map_err(|_| LoginError::TransactionUnavailable)?;
        Ok(enabled_methods(list, &self.connection))
    }

    pub(crate) fn password_session(
        &self,
        account: &str,
        password: &str,
        key: &str,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<NativeSession, LoginError> {
        #[derive(serde::Serialize)]
        struct Credentials<'a> {
            tenant_id: &'a str,
            account: &'a str,
            password: &'a str,
        }
        check(deadline, canceled)?;
        if account.is_empty()
            || account.len() > 128
            || account.trim() != account
            || password.is_empty()
            || password.len() > 1024
        {
            return Err(LoginError::InvalidAttempt);
        }
        let endpoint = self
            .origin
            .join(&format!("{ROOT}/password-sessions"))
            .map_err(|_| LoginError::InvalidProfile)?;
        self.admit(&endpoint, "password-sessions", self.proof.thumbprint(), key)?;
        let proof = proof_header(&self.proof.sign_password(&endpoint, deadline, canceled)?)?;
        check(deadline, canceled)?;
        // Serialize borrowed fields directly. The TLS transport necessarily owns
        // the request bytes until completion; neither body nor tokens are logged.
        let body = serde_json::to_vec(&Credentials {
            tenant_id: &self.tenant,
            account,
            password,
        })
        .map_err(|_| LoginError::InvalidAttempt)?;
        let request = self
            .client
            .post(endpoint)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json")
            .header("Idempotency-Key", key)
            .header("DPoP", proof)
            .body(body);
        let result = self.send(
            request,
            StatusCode::OK,
            LoginError::ExchangeUnavailable,
            deadline,
            canceled,
        )?;
        let session: NativeSession =
            decode(&result.bytes).map_err(|_| LoginError::ExchangeUnavailable)?;
        session
            .validate(SystemTime::now())
            .map_err(|_| LoginError::ExchangeUnavailable)?;
        Ok(session)
    }

    pub(crate) fn list_tasks(&self, session: &NativeSession, cursor: Option<String>) -> Value {
        if cursor
            .as_ref()
            .is_some_and(|c| c.is_empty() || c.len() > 2048)
        {
            return json!({"state":"invalidCursor"});
        }
        let Ok(mut url) = self.control_origin.join("/api/v2/tasks") else {
            return json!({"state":"connectionError"});
        };
        url.query_pairs_mut().append_pair("limit", "20");
        if let Some(cursor) = cursor {
            url.query_pairs_mut().append_pair("cursor", &cursor);
        }
        self.read_tasks(session, url, None)
    }

    pub(crate) fn task_detail(&self, session: &NativeSession, task_id: &str) -> Value {
        let Some(url) = task_detail_url(&self.control_origin, task_id) else {
            return json!({"state":"invalidTask"});
        };
        self.read_tasks(session, url, Some(task_id))
    }

    pub(crate) fn read_resources(&self, session: &NativeSession, query: ResourceRead) -> Value {
        let Some(url) = query.url(&self.control_origin) else {
            return json!({"state":"invalidQuery"});
        };
        let not_found = match query {
            ResourceRead::Detail { .. } => "resourceNotFound",
            ResourceRead::List { .. } => "notConnected",
        };
        self.read_control(session, url, not_found, |headers, body| {
            response_metadata(StatusCode::OK, headers, StatusCode::OK).ok()?;
            let mut cache = headers.get_all(header::CACHE_CONTROL).iter();
            if cache.next()?.to_str().ok()? != "no-store" || cache.next().is_some() {
                return None;
            }
            query.project(body)
        })
    }

    pub(crate) fn workflow_definition(
        &self,
        session: &NativeSession,
        operation: WorkflowOperation,
    ) -> Option<Value> {
        let request = operation
            .request(&self.control_client, &self.control_origin)?
            .bearer_auth(&session.access_token)
            .header(header::ACCEPT, "application/json");
        self.runtime.block_on(async move {
            tokio::time::timeout(Duration::from_secs(5), async move {
                let mut reply = request.send().await.ok()?;
                let status = reply.status();
                let headers = reply.headers();
                let mut tags = headers.get_all(header::ETAG).iter();
                let etag = tags
                    .next()
                    .and_then(|tag| tag.to_str().ok())
                    .map(str::to_owned);
                if tags.next().is_some() {
                    return None;
                }
                if status == StatusCode::OK {
                    response_metadata(status, headers, StatusCode::OK).ok()?;
                    let mut cache = headers.get_all(header::CACHE_CONTROL).iter();
                    if cache.next()?.to_str().ok()? != "no-store" || cache.next().is_some() {
                        return None;
                    }
                }
                let mut bytes = Vec::new();
                while let Some(chunk) = reply.chunk().await.ok()? {
                    if chunk.len() > WORKFLOW_BODY_LIMIT - bytes.len() {
                        return None;
                    }
                    bytes.extend_from_slice(&chunk);
                }
                let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                let projected = if status == StatusCode::OK {
                    json!({"code":body.get("code"),"data":body.get("data")})
                } else {
                    json!({"code":body.get("code")})
                };
                let mut result = json!({"status":status.as_u16(),"body":projected});
                if status == StatusCode::OK {
                    if let Some(tag) = etag {
                        result["etag"] = json!(tag);
                    }
                }
                Some(result)
            })
            .await
            .ok()
            .flatten()
        })
    }

    fn read_tasks(&self, session: &NativeSession, url: Url, task_id: Option<&str>) -> Value {
        let not_found = if task_id.is_some() {
            "taskNotFound"
        } else {
            "notConnected"
        };
        self.read_control(session, url, not_found, |_, body| match task_id {
            Some(id) => project_task_detail(body, id),
            None => project_task_page(body),
        })
    }

    fn read_control(
        &self,
        session: &NativeSession,
        url: Url,
        not_found: &str,
        project: impl FnOnce(&header::HeaderMap, &[u8]) -> Option<Value>,
    ) -> Value {
        let request = self
            .control_client
            .get(url)
            .bearer_auth(&session.access_token)
            .header(header::ACCEPT, "application/json");
        self.runtime.block_on(async move {
            tokio::time::timeout(Duration::from_secs(5), async move {
                let Ok(mut response) = request.send().await else {
                    return json!({"state":"connectionError"});
                };
                let status = response.status();
                if status != StatusCode::OK {
                    let state = match status.as_u16() {
                        401 => "unauthenticated",
                        403 => "forbidden",
                        404 => not_found,
                        503 => "dependencyUnavailable",
                        _ => "requestFailed",
                    };
                    return json!({"state":state,"httpStatus":status.as_u16()});
                }
                const LIMIT: usize = 1024 * 1024;
                let mut body = Vec::new();
                loop {
                    match response.chunk().await {
                        Ok(Some(chunk)) if chunk.len() <= LIMIT - body.len() => {
                            body.extend_from_slice(&chunk)
                        }
                        Ok(None) => break,
                        _ => return json!({"state":"invalidResponse","httpStatus":200}),
                    }
                }
                project(response.headers(), &body)
                    .unwrap_or_else(|| json!({"state":"invalidResponse","httpStatus":200}))
            })
            .await
            .unwrap_or_else(|_| json!({"state":"timeout"}))
        })
    }

    // 已登录时仅重查固定 /me 路径，首次登录仍要求完整环境与身份核验。
    pub(crate) fn refresh_permissions(
        &self,
        profile: &ManagedProfile,
        session: &NativeSession,
    ) -> Result<VerifiedIdentity, LoginError> {
        let failure = LoginError::ControlIdentityUnavailable;
        if Handle::try_current().is_ok() || profile.control_origin != self.control_origin {
            return Err(failure);
        }
        session
            .validate(SystemTime::now())
            .map_err(|_| LoginError::Expired)?;
        let url = self
            .control_origin
            .join("/api/v2/me")
            .map_err(|_| LoginError::InvalidProfile)?;
        let request = self
            .control_client
            .get(url)
            .bearer_auth(&session.access_token)
            .header(header::ACCEPT, "application/json");
        let reply = self
            .runtime
            .block_on(async move {
                tokio::time::timeout(WIRE_BUDGET, async move {
                    let response = request
                        .send()
                        .await
                        .map_err(|_| LoginError::ControlIdentityUnavailable)?;
                    let status = response.status();
                    match status {
                        StatusCode::UNAUTHORIZED => return Err(LoginError::Expired),
                        StatusCode::FORBIDDEN => return Err(LoginError::PermissionDenied),
                        StatusCode::SERVICE_UNAVAILABLE | StatusCode::OK => (),
                        _ => return Err(LoginError::ControlIdentityUnavailable),
                    }
                    let wire = read_wire(response, status)
                        .await
                        .map_err(|_| LoginError::ControlIdentityUnavailable)?;
                    if status != StatusCode::OK {
                        return Err(permission_failure(status, &wire.bytes));
                    }
                    Ok(wire.bytes)
                })
                .await
            })
            .map_err(|_| failure)??;
        verify_me(profile, session, &reply)
    }

    pub(crate) fn verify_control(
        &self,
        profile: &ManagedProfile,
        session: &NativeSession,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<VerifiedIdentity, LoginError> {
        if profile.control_origin != self.control_origin
            || profile.identity_origin != self.origin
            || profile.tenant != self.tenant
        {
            return Err(LoginError::ControlIdentityMismatch);
        }
        verify_control_with(
            profile,
            session,
            deadline,
            canceled,
            |url, authorization| {
                let mut builder = self
                    .control_client
                    .get(url)
                    .header(header::ACCEPT, "application/json");
                if let Some(value) = authorization {
                    builder = builder.header(header::AUTHORIZATION, value);
                }
                self.send(
                    builder,
                    StatusCode::OK,
                    LoginError::ControlIdentityUnavailable,
                    deadline,
                    canceled,
                )
                .map(|reply| reply.bytes)
            },
        )
    }
}

fn control_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !matches!(id, "." | "..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}

fn task_detail_url(origin: &Url, id: &str) -> Option<Url> {
    if !control_id(id) {
        return None;
    }
    origin.join(&format!("/api/v2/tasks/{id}")).ok()
}

const WORKFLOW_BODY_LIMIT: usize = 1024 * 1024;
const WORKFLOW_DEFINITIONS: &str = "/api/v2/workflow-definitions";

// The webview supplies business arguments only, never a URL or arbitrary headers.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum WorkflowOperation {
    List {
        cursor: Option<String>,
    },
    Open {
        id: String,
    },
    Save {
        id: String,
        etag: String,
        key: String,
        body: String,
    },
}

fn workflow_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

impl WorkflowOperation {
    fn request(self, client: &Client, origin: &Url) -> Option<reqwest::RequestBuilder> {
        let draft_url = |id: &str| {
            if !workflow_uuid(id) {
                return None;
            }
            origin
                .join(&format!("{WORKFLOW_DEFINITIONS}/{id}/draft"))
                .ok()
        };
        match self {
            Self::List { cursor } => {
                let mut url = origin.join(WORKFLOW_DEFINITIONS).ok()?;
                url.query_pairs_mut().append_pair("limit", "20");
                if let Some(cursor) = cursor {
                    if cursor.is_empty()
                        || cursor.len() > 4096
                        || cursor.chars().any(char::is_control)
                    {
                        return None;
                    }
                    url.query_pairs_mut().append_pair("cursor", &cursor);
                }
                Some(client.get(url))
            }
            Self::Open { id } => Some(client.get(draft_url(&id)?)),
            Self::Save {
                id,
                etag,
                key,
                body,
            } => {
                let tag = etag.strip_prefix('"')?.strip_suffix('"')?;
                if tag.is_empty()
                    || tag.len() > 256
                    || !tag.bytes().all(|b| matches!(b, 0x21 | 0x23..=0x7e))
                    || !workflow_uuid(&key)
                    || body.len() > WORKFLOW_BODY_LIMIT
                {
                    return None;
                }
                let parsed: Value = serde_json::from_str(&body).ok()?;
                let fields = parsed.as_object()?;
                if fields.len() != 2
                    || !fields.get("layout")?.is_object()
                    || fields.get("dsl")?.get("workflow_id")?.as_str()? != id
                {
                    return None;
                }
                Some(
                    client
                        .put(draft_url(&id)?)
                        .header(header::CONTENT_TYPE, "application/json")
                        .header(header::IF_MATCH, etag)
                        .header("Idempotency-Key", key)
                        .body(body),
                )
            }
        }
    }
}

#[cfg(test)]
#[test]
fn workflow_operations_build_only_fixed_requests() {
    let client = Client::new();
    let origin = Url::parse("https://127.0.0.1:55443").unwrap();
    let id = "65e81382-8acd-4a86-b05e-64605431d06b";
    let key = "344ad48f-a845-429d-ae5b-53555f0c50ed";
    let list = WorkflowOperation::List {
        cursor: Some("a&limit=99".into()),
    }
    .request(&client, &origin)
    .unwrap()
    .build()
    .unwrap();
    assert_eq!(list.method(), reqwest::Method::GET);
    assert_eq!(list.url().path(), WORKFLOW_DEFINITIONS);
    assert_eq!(list.url().query_pairs().count(), 2);
    assert_eq!(list.url().query_pairs().last().unwrap().1, "a&limit=99");
    let body = format!(r#"{{"dsl":{{"workflow_id":"{id}"}},"layout":{{}}}}"#);
    let save = |etag: &str, body: String| {
        WorkflowOperation::Save {
            id: id.into(),
            etag: etag.into(),
            key: key.into(),
            body,
        }
        .request(&client, &origin)
    };
    let put = save("\"draft-1\"", body.clone()).unwrap().build().unwrap();
    assert_eq!(put.method(), reqwest::Method::PUT);
    assert_eq!(
        put.url().path(),
        format!("{WORKFLOW_DEFINITIONS}/{id}/draft")
    );
    assert_eq!(put.headers()[header::IF_MATCH], "\"draft-1\"");
    assert_eq!(put.headers()["idempotency-key"], key);
    assert_eq!(put.body().unwrap().as_bytes().unwrap(), body.as_bytes());
    assert!(save("W/\"draft-1\"", body).is_none());
    assert!(save(
        "\"draft-1\"",
        r#"{"dsl":{"workflow_id":"other"},"layout":{}}"#.into()
    )
    .is_none());
    assert!(WorkflowOperation::Open {
        id: "../other".into()
    }
    .request(&client, &origin)
    .is_none());
    assert!(serde_json::from_value::<WorkflowOperation>(
        json!({"kind":"list","url":"https://elsewhere.invalid"})
    )
    .is_err());
}

const RESOURCE_PAGE_SIZE: usize = 20;

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum ResourceRead {
    List {
        kind: String,
        #[serde(rename = "accessState")]
        access_state: String,
        q: Option<String>,
        cursor: Option<String>,
    },
    Detail {
        id: String,
    },
}

fn bounded_text(text: &str, max: usize) -> bool {
    !text.trim().is_empty() && text.chars().take(max + 1).count() <= max
}

impl ResourceRead {
    fn url(&self, origin: &Url) -> Option<Url> {
        match self {
            Self::Detail { id } if control_id(id) => {
                origin.join(&format!("/api/v2/resources/{id}")).ok()
            }
            Self::List {
                kind,
                access_state,
                q,
                cursor,
            } if matches!(kind.as_str(), "MODEL" | "SKILL" | "MCP")
                && matches!(access_state.as_str(), "AVAILABLE" | "REQUESTABLE")
                && q.as_deref()
                    .is_none_or(|s| bounded_text(s, 256) && !s.chars().any(char::is_control))
                && cursor
                    .as_deref()
                    .is_none_or(|s| bounded_text(s, 2048) && !s.chars().any(char::is_control)) =>
            {
                let mut url = origin.join("/api/v2/resources").ok()?;
                {
                    let mut pairs = url.query_pairs_mut();
                    pairs
                        .append_pair("kind", kind)
                        .append_pair("access_state", access_state)
                        .append_pair("limit", &RESOURCE_PAGE_SIZE.to_string());
                    if let Some(q) = q {
                        pairs.append_pair("q", q);
                    }
                    if let Some(cursor) = cursor {
                        pairs.append_pair("cursor", cursor);
                    }
                }
                Some(url)
            }
            _ => None,
        }
    }

    fn project(&self, body: &[u8]) -> Option<Value> {
        match self {
            Self::Detail { id } => {
                let ResourceEnvelope { code: 0, data: row } =
                    serde_json::from_slice::<ResourceEnvelope<ResourceWire>>(body).ok()?
                else {
                    return None;
                };
                if row.id != *id {
                    return None;
                }
                Some(json!({"state":"ready", "detail":row.project()?}))
            }
            Self::List {
                kind,
                access_state,
                cursor,
                ..
            } => {
                // The cursor must be present, even on the last page (JSON null).
                let ResourceEnvelope {
                    code: 0,
                    data: page,
                } = serde_json::from_slice::<ResourceEnvelope<ResourcePageWire>>(body).ok()?
                else {
                    return None;
                };
                let next = match page.next_cursor {
                    Value::Null => None,
                    Value::String(s)
                        if bounded_text(&s, 2048)
                            && !s.chars().any(char::is_control)
                            && cursor.as_ref() != Some(&s) =>
                    {
                        Some(s)
                    }
                    _ => return None,
                };
                if page.items.len() > RESOURCE_PAGE_SIZE {
                    return None;
                }
                let mut seen = std::collections::HashSet::new();
                let mut items = Vec::with_capacity(page.items.len());
                for row in &page.items {
                    if &row.kind != kind
                        || &row.access_state != access_state
                        || !seen.insert(&row.id)
                    {
                        return None;
                    }
                    items.push(row.project()?);
                }
                Some(json!({"state":"ready", "items":items, "nextCursor":next}))
            }
        }
    }
}

#[derive(Deserialize)]
struct ResourceEnvelope<T> {
    code: u32,
    data: T,
}

#[derive(Deserialize)]
struct ResourcePageWire {
    items: Vec<ResourceWire>,
    next_cursor: Value,
}

#[derive(Deserialize)]
struct ResourceWire {
    id: String,
    kind: String,
    name: String,
    description: String,
    active_version_id: Option<String>,
    access_state: String,
    compatibility: String,
}

impl ResourceWire {
    fn project(&self) -> Option<Value> {
        if !control_id(&self.id)
            || !bounded_text(&self.name, 256)
            || !bounded_text(&self.description, 4096)
            || self
                .active_version_id
                .as_deref()
                .is_some_and(|id| !control_id(id))
            || !matches!(self.kind.as_str(), "MODEL" | "SKILL" | "MCP")
            || !matches!(
                self.access_state.as_str(),
                "AVAILABLE" | "REQUESTABLE" | "BLOCKED" | "NOT_AUTHORIZED"
            )
            || !matches!(
                self.compatibility.as_str(),
                "COMPATIBLE" | "ADAPTER_REQUIRED" | "INCOMPATIBLE" | "UNKNOWN"
            )
            || self.access_state == "AVAILABLE" && self.compatibility != "COMPATIBLE"
        {
            return None;
        }
        Some(
            json!({"id":self.id,"kind":self.kind,"name":self.name,"description":self.description,
            "version":self.active_version_id,"accessState":self.access_state,"compatibility":self.compatibility}),
        )
    }
}

fn project_task_detail(body: &[u8], id: &str) -> Option<Value> {
    let envelope: Value = serde_json::from_slice(body).ok()?;
    let row = &envelope["data"];
    if envelope["code"].as_u64()? != 0 || row["id"].as_str()? != id {
        return None;
    }
    let refs = row["artifact_refs"]
        .as_array()?
        .iter()
        .map(|item| Some(json!({"id":item["id"].as_str()?,"version":item["version_id"].as_str()?})))
        .collect::<Option<Vec<_>>>()?;
    Some(
        json!({"state":"ready","id":id,"status":row["status"].as_str()?,
        "stage":row["stage"].as_str()?,"artifacts":refs}),
    )
}

// Only the fields rendered by the workspace leave the native boundary.
fn project_task_page(body: &[u8]) -> Option<Value> {
    let envelope: Value = serde_json::from_slice(body).ok()?;
    if envelope["code"].as_u64()? != 0 {
        return None;
    }
    let data = envelope["data"].as_object()?;
    let cursor = match data.get("next_cursor")? {
        Value::Null => None,
        Value::String(s) if !s.is_empty() && s.len() <= 2048 => Some(s),
        _ => return None,
    };
    let items = data.get("items")?.as_array()?;
    if items.len() > 20 {
        return None;
    }
    let items = items
        .iter()
        .map(|row| {
            Some(
                json!({"id":row["id"].as_str()?,"kind":row["kind"].as_str()?,
            "status":row["status"].as_str()?,"stage":row["stage"].as_str()?,
            "updatedAt":row["updated_at"].as_str()?}),
            )
        })
        .collect::<Option<Vec<_>>>()?;
    Some(json!({"state":"ready","items":items,"nextCursor":cursor}))
}

// The target /me projection is a UI hint, never an authorization decision.
#[derive(Clone)]
pub(crate) struct CapabilityProjection {
    pub display_name: String,
    pub revision: String,
    pub capabilities: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct VerifiedIdentity {
    pub employee: String,
    pub tenant: String,
    pub environment: String,
    pub profile: String,
    pub expires_at: SystemTime,
    pub projection: Option<CapabilityProjection>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireEnvironment {
    environment_ref: String,
    issuer: String,
    audience: String,
    api_versions: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WirePrincipal {
    employee_id: String,
    tenant_id: String,
    environment_ref: String,
    expires_at: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireActor {
    employee_id: String,
    tenant_id: String,
    environment_ref: String,
    expires_at: String,
    display_name: String,
    policy_revision: String,
    capabilities: Vec<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum WireMe {
    Actor(WireActor),
    Principal(WirePrincipal),
}

impl WireMe {
    fn into_parts(self) -> Result<(WirePrincipal, Option<CapabilityProjection>), LoginError> {
        match self {
            Self::Principal(principal) => Ok((principal, None)),
            Self::Actor(actor) => {
                if actor.display_name.trim().is_empty()
                    || actor.display_name.chars().count() > 256
                    || actor.display_name.chars().any(char::is_control)
                    || !identifier(&actor.policy_revision)
                    || actor.capabilities.len() > 100
                    || !actor.capabilities.iter().all(|value| identifier(value))
                {
                    return Err(LoginError::ControlIdentityMismatch);
                }
                Ok((
                    WirePrincipal {
                        employee_id: actor.employee_id,
                        tenant_id: actor.tenant_id,
                        environment_ref: actor.environment_ref,
                        expires_at: actor.expires_at,
                    },
                    Some(CapabilityProjection {
                        display_name: actor.display_name,
                        revision: actor.policy_revision,
                        capabilities: actor.capabilities,
                    }),
                ))
            }
        }
    }
}

fn verify_control_with(
    profile: &ManagedProfile,
    session: &NativeSession,
    deadline: Instant,
    canceled: &dyn Fn() -> bool,
    mut fetch: impl FnMut(Url, Option<header::HeaderValue>) -> Result<Vec<u8>, LoginError>,
) -> Result<VerifiedIdentity, LoginError> {
    use LoginError::{
        ControlIdentityMismatch as Mismatch, ControlIdentityUnavailable as Unavailable,
    };
    let url = |path| {
        profile
            .control_origin
            .join(path)
            .map_err(|_| LoginError::InvalidProfile)
    };
    check(deadline, canceled)?;
    let environment: WireEnvironment =
        decode(&fetch(url("/api/v2/environment")?, None)?).map_err(|_| Unavailable)?;
    let issuer = environment
        .issuer
        .strip_suffix('/')
        .unwrap_or(&environment.issuer);
    if managed_origin(issuer, &profile.environment).ok().as_ref() != Some(&profile.issuer)
        || environment.audience != "control-plane-api"
        || environment.environment_ref != profile.environment
        || environment.api_versions.as_slice() != ["v2"]
    {
        return Err(Mismatch);
    }
    check(deadline, canceled)?;
    session
        .validate(SystemTime::now())
        .map_err(|_| LoginError::Expired)?;
    let mut authorization =
        header::HeaderValue::from_str(&format!("Bearer {}", session.access_token))
            .map_err(|_| Mismatch)?;
    authorization.set_sensitive(true);
    let reply = fetch(url("/api/v2/me")?, Some(authorization))?;
    check(deadline, canceled)?;
    verify_me(profile, session, &reply)
}

fn verify_me(
    profile: &ManagedProfile,
    session: &NativeSession,
    bytes: &[u8],
) -> Result<VerifiedIdentity, LoginError> {
    use LoginError::ControlIdentityMismatch as Mismatch;
    let me: WireMe = decode(bytes).map_err(|_| LoginError::ControlIdentityUnavailable)?;
    let (principal, projection) = me.into_parts()?;
    if !identifier(&principal.employee_id)
        || principal.tenant_id != profile.tenant
        || principal.environment_ref != profile.environment
    {
        return Err(Mismatch);
    }
    let expires_at = timestamp(&principal.expires_at)
        .map_err(|_| Mismatch)?
        .min(timestamp(&session.access_expires_at).map_err(|_| Mismatch)?);
    if expires_at <= SystemTime::now() {
        return Err(LoginError::Expired);
    }
    Ok(VerifiedIdentity {
        employee: principal.employee_id,
        tenant: principal.tenant_id,
        environment: principal.environment_ref,
        profile: profile.id.clone(),
        expires_at,
        projection,
    })
}

struct Post<'a> {
    endpoint: Url,
    key: &'a str,
    proof: Option<header::HeaderValue>,
    body: Value,
    expected: StatusCode,
    failure: LoginError,
}

struct WireResponse {
    location: Option<String>,
    bytes: Vec<u8>,
}

async fn read_wire(
    mut response: reqwest::Response,
    expected: StatusCode,
) -> Result<WireResponse, ()> {
    let location = response_metadata(response.status(), response.headers(), expected)?;
    if response
        .content_length()
        .is_some_and(|n| n > MAX_RESPONSE as u64)
    {
        return Err(());
    }
    let mut bytes = Vec::new();
    while let Some(part) = response.chunk().await.map_err(|_| ())? {
        if part.len() > MAX_RESPONSE - bytes.len() {
            return Err(());
        }
        bytes.extend_from_slice(&part);
    }
    Ok(WireResponse { location, bytes })
}

// 仅 /me 的明确权限故障可进入已核验会话的降级路径；其他 503 不是空权限。
fn permission_failure(status: StatusCode, body: &[u8]) -> LoginError {
    if status == StatusCode::SERVICE_UNAVAILABLE {
        if let Ok(value) = serde_json::from_slice::<Value>(body) {
            if value["code"].as_u64() == Some(503002)
                && value.get("data").is_some_and(Value::is_null)
                && value["message"].as_str().is_some_and(|s| !s.is_empty())
            {
                return LoginError::PermissionUnavailable;
            }
        }
    }
    LoginError::ControlIdentityUnavailable
}

fn response_metadata(
    status: StatusCode,
    headers: &header::HeaderMap,
    expected: StatusCode,
) -> Result<Option<String>, ()> {
    let mut content = headers.get_all(header::CONTENT_TYPE).iter();
    let media = content.next().ok_or(())?.to_str().map_err(|_| ())?;
    if status != expected
        || content.next().is_some()
        || !media
            .split(';')
            .next()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json"))
    {
        return Err(());
    }
    let mut locations = headers.get_all(header::LOCATION).iter();
    match (expected, locations.next(), locations.next()) {
        (StatusCode::CREATED, Some(location), None) => {
            let location = location.to_str().map_err(|_| ())?;
            if location.is_empty() || location.len() > 2048 {
                return Err(());
            }
            Ok(Some(location.to_owned()))
        }
        (StatusCode::OK | StatusCode::SERVICE_UNAVAILABLE, None, None) => Ok(None),
        _ => Err(()),
    }
}

async fn await_wire<T>(
    deadline: Instant,
    canceled: &dyn Fn() -> bool,
    future: impl Future<Output = T>,
) -> Result<T, LoginError> {
    check(deadline, canceled)?;
    let mut ticker = tokio::time::interval(POLL_CANCEL);
    let timeout = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline));
    tokio::pin!(future, timeout);
    loop {
        tokio::select! {
            biased;
            _ = &mut timeout => return Err(LoginError::Expired),
            _ = ticker.tick() => check(deadline, canceled)?,
            value = &mut future => { check(deadline, canceled)?; return Ok(value); }
        }
    }
}

fn decode<T: DeserializeOwned>(body: &[u8]) -> Result<T, ()> {
    let result: Envelope<T> = serde_json::from_slice(body).map_err(|_| ())?;
    if result.code == 0 {
        Ok(result.data)
    } else {
        Err(())
    }
}

fn timestamp(value: &str) -> Result<SystemTime, ()> {
    let value = OffsetDateTime::parse(value, &Rfc3339).map_err(|_| ())?;
    let seconds = u64::try_from(value.unix_timestamp()).map_err(|_| ())?;
    UNIX_EPOCH
        .checked_add(Duration::new(seconds, value.nanosecond()))
        .ok_or(())
}

fn token(value: &str) -> bool {
    let bare = value.trim_end_matches('=');
    value.len() <= 16_384
        && !bare.is_empty()
        && bare
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._~+/-".contains(&b))
}

impl NativeSession {
    fn validate(&self, now: SystemTime) -> Result<(), ()> {
        let (access, refresh, session) = (
            timestamp(&self.access_expires_at)?,
            timestamp(&self.refresh_expires_at)?,
            timestamp(&self.session_expires_at)?,
        );
        if identifier(&self.session_id)
            && self.token_type == "Bearer"
            && token(&self.access_token)
            && token(&self.refresh_token)
            && self.access_token != self.refresh_token
            && now < access
            && now < refresh
            && access <= session
            && refresh <= session
        {
            Ok(())
        } else {
            Err(())
        }
    }
}

fn proof_header(value: &str) -> Result<header::HeaderValue, LoginError> {
    let mut parts = value.split('.');
    if value.len() > 8192
        || !(0..3).all(|_| parts.next().is_some_and(|p| base64url(p, 1, 8192)))
        || parts.next().is_some()
    {
        return Err(LoginError::InvalidAttempt);
    }
    let mut value = header::HeaderValue::from_str(value).map_err(|_| LoginError::InvalidAttempt)?;
    value.set_sensitive(true);
    Ok(value)
}

impl<P: DeviceProofProvider> IdentityAdapter for HttpsIdentityAdapter<P> {
    type Session = NativeSession;

    fn create(
        &self,
        request: TransactionRequest<'_>,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<Transaction, LoginError> {
        if request.connection_id != self.connection {
            return Err(LoginError::InvalidProfile);
        }
        self.admit(
            &request.endpoint,
            "login-transactions",
            request.device_thumbprint,
            request.idempotency_key,
        )?;
        let reply = self.post(Post {
            endpoint: request.endpoint, key: request.idempotency_key, proof: None, expected: StatusCode::CREATED,
            failure: LoginError::TransactionUnavailable,
            body: json!({"connection_id":request.connection_id, "redirect_uri":request.redirect_uri,
                "client_state":request.state, "code_challenge":request.challenge, "device_key_thumbprint":request.device_thumbprint}),
        }, deadline, canceled)?;
        let tx: WireTransaction =
            decode(&reply.bytes).map_err(|_| LoginError::TransactionUnavailable)?;
        Ok(Transaction {
            id: tx.login_transaction_id,
            authorization_url: tx.authorization_url,
            location: reply.location.ok_or(LoginError::TransactionUnavailable)?,
            expires_at: timestamp(&tx.expires_at)
                .map_err(|_| LoginError::TransactionUnavailable)?,
        })
    }

    fn exchange(
        &self,
        request: ExchangeRequest<'_>,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<NativeSession, LoginError> {
        check(deadline, canceled)?;
        self.admit(
            &request.endpoint,
            "session-exchanges",
            request.device_thumbprint,
            request.idempotency_key,
        )?;
        let proof = self
            .proof
            .sign_exchange(&request.endpoint, deadline, canceled)?;
        let reply = self.post(Post {
            endpoint: request.endpoint, key: request.idempotency_key, proof: Some(proof_header(&proof)?),
            expected: StatusCode::OK, failure: LoginError::ExchangeUnavailable,
            body: json!({"login_transaction_id":request.transaction_id, "exchange_code":request.code, "code_verifier":request.verifier}),
        }, deadline, canceled)?;
        let session: NativeSession =
            decode(&reply.bytes).map_err(|_| LoginError::ExchangeUnavailable)?;
        session
            .validate(SystemTime::now())
            .map_err(|_| LoginError::ExchangeUnavailable)?;
        Ok(session)
    }
}
