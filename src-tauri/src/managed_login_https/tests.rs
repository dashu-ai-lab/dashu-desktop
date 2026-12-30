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
    fn usage_read_uses_fixed_routes_and_keeps_unknown_settlement_null() {
        let origin = Url::parse("https://127.0.0.1:55443").unwrap();
        let employees = UsageRead::Employees {
            from: "2026-12-01T00:00:00Z".into(),
            to: "2026-12-27T00:00:00Z".into(),
            subject_ref: "employee_1".into(),
        };
        let url = employees.url(&origin).unwrap();
        assert_eq!(url.path(), "/api/v2/usage/employees");
        assert_eq!(
            url.query_pairs().collect::<Vec<_>>(),
            vec![
                ("from".into(), "2026-12-01T00:00:00Z".into()),
                ("to".into(), "2026-12-27T00:00:00Z".into()),
                ("subject_ref".into(), "employee_1".into()),
            ]
        );
        let detail = UsageRead::Invocation {
            invocation_id: "inv_1".into(),
        };
        assert_eq!(
            detail.url(&origin).unwrap().path(),
            "/api/v2/usage/invocations/inv_1"
        );
        for bad in ["../x", "inv/1", "inv?x=1", "https://other"] {
            assert!(UsageRead::Invocation {
                invocation_id: bad.into()
            }
            .url(&origin)
            .is_none());
        }
        assert!(UsageRead::Employees {
            from: "not-a-time".into(),
            to: "2026-12-27T00:00:00Z".into(),
            subject_ref: "employee_1".into(),
        }
        .url(&origin)
        .is_none());
        let body = br#"{"code":0,"data":{"items":[{"employee_id":"employee_1","display_name":null,
            "metrics":{"invocation_count":1,"unknown_count":1,"cost_unknown_count":1,
            "costs":[{"currency":"CNY","confirmed_amount":null,"estimated_amount":null}]}}],
            "as_of":"2026-12-27T00:00:00Z"}}"#;
        let page = employees.project(body).unwrap();
        assert_eq!(page["items"][0]["employeeId"], "employee_1");
        assert_eq!(page["items"][0]["confirmedCost"], Value::Null);
        assert_eq!(page["items"][0]["estimatedCost"], Value::Null);
        assert_eq!(page["items"][0]["costUnknownCount"], 1);
        assert!(page["items"][0].get("metrics").is_none());
        assert!(employees.project(br#"{"code":403001,"data":null}"#).is_none());
        let detail_body = br#"{"code":0,"data":{"invocation_id":"inv_1","employee_id":"employee_1",
            "task_id":null,"resource_id":"model_1","unit":"TOKEN","reserved":"100","settled":null,
            "secret":"must-not-forward"}}"#;
        let projected = detail.project(detail_body).unwrap();
        assert_eq!(projected["settled"], Value::Null);
        assert_eq!(projected["reserved"], "100");
        assert!(projected.get("secret").is_none());
        assert!(UsageRead::Invocation {
            invocation_id: "inv_2".into()
        }
        .project(detail_body)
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
