//! Native-only task recovery storage. Do not expose raw reads or a renderer-chosen
//! binding to IPC. The managed identity component must supply the verified scope
//! and one stable private lock directory shared by all app processes.

use core_foundation::data::CFData;
use security_framework::item::{
    ItemAddOptions, ItemAddValue, ItemClass, ItemSearchOptions, Location, SearchResult,
};
#[cfg(test)]
use security_framework::os::macos::keychain::SecKeychain;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{File, OpenOptions};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const SERVICE: &str = "com.enterpriseai.desktop.task-recovery.v2";
const MAX_RECORD_BYTES: usize = 128 * 1024;
const ITEM_NOT_FOUND: i32 = -25300;
const DUPLICATE_ITEM: i32 = -25299;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RecoveryError {
    InvalidRecord,
    Unavailable,
}

type Result<T> = std::result::Result<T, RecoveryError>;

pub(crate) struct Binding<'a> {
    pub tenant: &'a str,
    pub environment: &'a str,
    pub employee: &'a str,
    pub profile: &'a str,
}

impl Binding<'_> {
    fn values(&self) -> [(&'static str, &str); 4] {
        [
            ("tenant", self.tenant),
            ("environment", self.environment),
            ("employee", self.employee),
            ("profile", self.profile),
        ]
    }

    fn account(&self) -> Result<String> {
        let values = self.values().map(|(_, value)| value);
        if values
            .iter()
            .any(|v| v.trim().is_empty() || v.encode_utf16().count() > 256)
        {
            return Err(RecoveryError::InvalidRecord);
        }
        // The Keychain metadata does not contain the literal enterprise identifiers.
        let encoded = serde_json::to_vec(&values).map_err(|_| RecoveryError::InvalidRecord)?;
        Ok(format!("{:x}", Sha256::digest(encoded)))
    }
}

// Private 0700 directory shared by all processes of the same app installation.
// Never accepts a renderer-supplied path.
#[cfg(feature = "task-recovery-native")]
pub(crate) fn private_dir() -> Result<PathBuf> {
    let base = std::env::temp_dir().join("com.enterpriseai.desktop.task-recovery");
    std::fs::create_dir_all(&base).map_err(|_| RecoveryError::Unavailable)?;
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700))
        .map_err(|_| RecoveryError::Unavailable)?;
    Ok(base)
}

pub(crate) struct KeychainRecoveryStore {
    dir: PathBuf,
    #[cfg(test)]
    fixture: Option<SecKeychain>,
}

impl KeychainRecoveryStore {
    pub(crate) fn new(private_dir: &Path) -> Result<Self> {
        let store = Self {
            dir: private_dir.to_path_buf(),
            #[cfg(test)]
            fixture: None,
        };
        store.lock()?;
        Ok(store)
    }

    fn lock(&self) -> Result<File> {
        let directory =
            std::fs::symlink_metadata(&self.dir).map_err(|_| RecoveryError::Unavailable)?;
        if !self.dir.is_absolute() || !directory.is_dir() || directory.mode() & 0o077 != 0 {
            return Err(RecoveryError::Unavailable);
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .mode(0o600)
            .open(self.dir.join("task-recovery.lock"))
            .map_err(|_| RecoveryError::Unavailable)?;
        let meta = file.metadata().map_err(|_| RecoveryError::Unavailable)?;
        if !meta.is_file()
            || meta.nlink() != 1
            || meta.mode() & 0o077 != 0
            || meta.uid() != directory.uid()
            || meta.len() != 0
        {
            return Err(RecoveryError::Unavailable);
        }
        // Serialize read/compare/delete across processes. Never unlink the lock file.
        file.lock().map_err(|_| RecoveryError::Unavailable)?;
        Ok(file)
    }

    fn search(&self, account: &str) -> ItemSearchOptions {
        let mut options = ItemSearchOptions::new();
        options
            .class(ItemClass::generic_password())
            .service(SERVICE)
            .account(account);
        #[cfg(test)]
        if let Some(fixture) = &self.fixture {
            options.keychains(std::slice::from_ref(fixture));
            return options;
        }
        options.ignore_legacy_keychains();
        options
    }

    pub(crate) fn reserve(&self, binding: &Binding<'_>, original_json: &str) -> Result<bool> {
        let account = binding.account()?;
        record_key(binding, original_json)?;
        let _guard = self.lock()?;
        let value = ItemAddValue::Data {
            class: ItemClass::generic_password(),
            data: CFData::from_buffer(original_json.as_bytes()),
        };
        let mut options = ItemAddOptions::new(value);
        options
            .set_service(SERVICE)
            .set_account_name(account)
            .set_location(Location::DataProtectionKeychain);
        #[cfg(test)]
        if let Some(fixture) = &self.fixture {
            options.set_location(Location::FileKeychain(fixture.clone()));
        }
        match options.add() {
            Ok(()) => Ok(true),
            Err(error) if error.code() == DUPLICATE_ITEM => Ok(false),
            Err(_) => Err(RecoveryError::Unavailable),
        }
    }

    fn read_under_lock(&self, binding: &Binding<'_>, account: &str) -> Result<Option<String>> {
        let mut query = self.search(account);
        query.load_data(true).limit(2);
        match query.search() {
            Ok(mut items) if items.len() == 1 => match items.pop() {
                Some(SearchResult::Data(bytes)) => {
                    let json =
                        String::from_utf8(bytes).map_err(|_| RecoveryError::InvalidRecord)?;
                    record_key(binding, &json)?;
                    Ok(Some(json))
                }
                _ => Err(RecoveryError::InvalidRecord),
            },
            // A broad or ambiguous result is not a trustworthy recovery record.
            Ok(_) => Err(RecoveryError::InvalidRecord),
            Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
            Err(_) => Err(RecoveryError::Unavailable),
        }
    }

    pub(crate) fn read(&self, binding: &Binding<'_>) -> Result<Option<String>> {
        let account = binding.account()?;
        let _guard = self.lock()?;
        self.read_under_lock(binding, &account)
    }

    pub(crate) fn remove(&self, binding: &Binding<'_>, expected_key: &str) -> Result<()> {
        if !valid_key(expected_key) {
            return Err(RecoveryError::InvalidRecord);
        }
        let account = binding.account()?;
        let _guard = self.lock()?;
        if let Some(record) = self.read_under_lock(binding, &account)? {
            if record_key(binding, &record)? == expected_key {
                self.search(&account)
                    .delete()
                    .map_err(|_| RecoveryError::Unavailable)?;
            }
        }
        Ok(())
    }
}

fn valid_key(key: &str) -> bool {
    let b = key.as_bytes();
    b.len() == 36
        && b[14] == b'4'
        && b"89ab".contains(&b[19])
        && b.iter().enumerate().all(|(i, ch)| {
            if [8, 13, 18, 23].contains(&i) {
                *ch == b'-'
            } else {
                ch.is_ascii_digit() || (b'a'..=b'f').contains(ch)
            }
        })
}

pub(crate) fn record_key(binding: &Binding<'_>, original_json: &str) -> Result<String> {
    if original_json.len() > MAX_RECORD_BYTES {
        return Err(RecoveryError::InvalidRecord);
    }
    // Validate metadata without serializing Value back: JSON member order and bytes
    // of the original record must not change on the Rust round trip.
    let value: Value =
        serde_json::from_str(original_json).map_err(|_| RecoveryError::InvalidRecord)?;
    let obj = value.as_object().ok_or(RecoveryError::InvalidRecord)?;
    let saved = value["binding"]
        .as_object()
        .ok_or(RecoveryError::InvalidRecord)?;
    let key = value["key"].as_str().ok_or(RecoveryError::InvalidRecord)?;
    let safe_time = |v: &Value| v.as_u64().filter(|t| *t > 0 && *t <= 9_007_199_254_740_991);
    let (Some(reserved), Some(until)) = (
        safe_time(&value["reservedAt"]),
        safe_time(&value["replayUntil"]),
    ) else {
        return Err(RecoveryError::InvalidRecord);
    };
    let valid_command = match value["version"].as_u64() {
        Some(2) => obj.len() == 6 && value["body"].as_object().is_some_and(|b| b.len() == 1),
        Some(3) => obj.len() == 8 && valid_continuation_command(&value),
        _ => false,
    };
    if !valid_command
        || until <= reserved
        || !valid_key(key)
        || saved.len() != 4
        || binding
            .values()
            .iter()
            .any(|(field, expected)| value["binding"][field].as_str() != Some(*expected))
        || !value["body"]["submission"].is_object()
    {
        return Err(RecoveryError::InvalidRecord);
    }
    Ok(key.to_owned())
}

fn valid_coordinate(id: &str) -> bool {
    let bytes = id.as_bytes();
    (1..=128).contains(&bytes.len())
        && (bytes[0].is_ascii_alphanumeric() || bytes[0] == b'_')
        && bytes
            .iter()
            .all(|ch| ch.is_ascii_alphanumeric() || b"_.:-".contains(ch))
}

fn valid_continuation_command(value: &Value) -> bool {
    // Reuse the old Keychain slot and lock: v2 and v3 must not coexist for one binding.
    if value["kind"].as_str() != Some("TASK_CONTINUATION")
        || !value["parentTaskID"].as_str().is_some_and(valid_coordinate)
        || !value["body"]
            .as_object()
            .is_some_and(|body| body.len() == 2)
        || !value["body"]["submission"]
            .as_object()
            .is_some_and(|body| body.len() == 2)
    {
        return false;
    }
    let Some(refs) = value["body"]["artifact_refs"].as_array() else {
        return false;
    };
    let mut seen = std::collections::HashSet::new();
    (1..=100).contains(&refs.len())
        && refs.iter().all(|item| {
            let (Some(id), Some(version), Some(digest)) = (
                item["id"].as_str(),
                item["version_id"].as_str(),
                item["digest"].as_str(),
            ) else {
                return false;
            };
            item.as_object().is_some_and(|fields| fields.len() == 3)
                && valid_coordinate(id)
                && valid_coordinate(version)
                && digest.strip_prefix("sha256:").is_some_and(|hash| {
                    hash.len() == 64
                        && hash
                            .bytes()
                            .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
                })
                && seen.insert((id, version, digest))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use security_framework::os::macos::keychain::CreateOptions;
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Child, Command};

    const KEY: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const OTHER_KEY: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const FIXTURE_PASSWORD: &str = "only-for-the-temporary-test-keychain";
    const BINDING: Binding<'static> = Binding {
        tenant: "test-tenant",
        environment: "preview",
        employee: "employee",
        profile: "pilot",
    };
    const ORIGINAL: &str = r#"{ "version":2,"binding":{"tenant":"test-tenant","environment":"preview","employee":"employee","profile":"pilot"},"key":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","body":{"submission":{"input":{"z":"测试","a":true},"preview_digest":"fixture"}},"reservedAt":2000,"replayUntil":3000 }"#;

    #[test]
    fn validates_record_scope_version_key_and_deadline() {
        assert_eq!(record_key(&BINDING, ORIGINAL), Ok(KEY.to_owned()));
        for invalid in [
            ORIGINAL.replace("preview", "other"),
            ORIGINAL.replace("\"version\":2", "\"version\":1"),
            ORIGINAL.replace(KEY, "invalid"),
            ORIGINAL.replace("3000", "2000"),
            "x".repeat(MAX_RECORD_BYTES + 1),
        ] {
            assert_eq!(
                record_key(&BINDING, &invalid),
                Err(RecoveryError::InvalidRecord)
            );
        }
        let alt = Binding {
            employee: "other",
            ..BINDING
        };
        assert_ne!(BINDING.account().unwrap(), alt.account().unwrap());
        assert!(!BINDING.account().unwrap().contains("test-tenant"));
    }

    fn continuation_record() -> String {
        ORIGINAL.replace("\"version\":2", "\"version\":3,\"kind\":\"TASK_CONTINUATION\",\"parentTaskID\":\"task_a\"")
            .replace("\"body\":{", &format!("\"body\":{{\"artifact_refs\":[{{\"id\":\"artifact_a\",\"version_id\":\"v1\",\"digest\":\"sha256:{}\"}}],", "a".repeat(64)))
    }

    #[test]
    fn continuation_requires_typed_route_and_exact_source() {
        let original = continuation_record();
        assert_eq!(record_key(&BINDING, &original), Ok(KEY.to_owned()));
        for invalid in [
            original.replace("task_a", "../tasks"),
            original.replace("TASK_CONTINUATION", "TASK_CREATE"),
            original.replace("\"version\":3", "\"version\":2"),
            original.replace("\"version_id\":\"v1\"", "\"latest\":true"),
            original.replace("sha256:", "sha512:"),
        ] {
            assert_eq!(
                record_key(&BINDING, &invalid),
                Err(RecoveryError::InvalidRecord)
            );
        }
    }

    #[test]
    fn isolated_keychain_child() {
        let Some(dir) = std::env::var_os("ENTERPRISE_AI_TEST_KEYCHAIN_DIR") else {
            return;
        };
        let dir = PathBuf::from(dir);
        let mut fixture = SecKeychain::open(dir.join("fixture.keychain-db")).unwrap();
        fixture.unlock(Some(FIXTURE_PASSWORD)).unwrap();
        let store = KeychainRecoveryStore {
            dir,
            fixture: Some(fixture),
        };
        match std::env::var("ENTERPRISE_AI_TEST_KEYCHAIN_ACTION")
            .unwrap()
            .as_str()
        {
            "read" => assert_eq!(store.read(&BINDING).unwrap().as_deref(), Some(ORIGINAL)),
            "reserve" => println!("RESERVED={}", store.reserve(&BINDING, ORIGINAL).unwrap()),
            _ => panic!("unknown fixture action"),
        }
    }

    // 仅供跨服务测试子进程使用。绑定固定为夹具身份，不注册任何桌面 IPC。
    #[test]
    fn continuation_wire_keychain_child() {
        use std::io::Read;
        let Some(dir) = std::env::var_os("J1_WIRE_KEYCHAIN_DIR") else {
            return;
        };
        let dir = PathBuf::from(dir);
        let path = dir.join("continuation-wire.keychain-db");
        let mut fixture = if path.exists() {
            SecKeychain::open(&path).unwrap()
        } else {
            CreateOptions::new()
                .password(FIXTURE_PASSWORD)
                .create(&path)
                .unwrap()
        };
        fixture.unlock(Some(FIXTURE_PASSWORD)).unwrap();
        let store = KeychainRecoveryStore {
            dir,
            fixture: Some(fixture),
        };
        let binding = Binding {
            tenant: "tenant",
            environment: "test",
            employee: "employee",
            profile: "desktop-j1-wire",
        };
        let mut raw = String::new();
        std::io::stdin()
            .take((MAX_RECORD_BYTES * 2) as u64)
            .read_to_string(&mut raw)
            .unwrap();
        let command: Value = serde_json::from_str(&raw).unwrap();
        let result = match command["op"].as_str() {
            Some("reserve") => Value::Bool(
                store
                    .reserve(&binding, command["raw"].as_str().unwrap())
                    .unwrap(),
            ),
            Some("read") => store
                .read(&binding)
                .unwrap()
                .map_or(Value::Null, Value::String),
            Some("remove") => {
                store
                    .remove(&binding, command["key"].as_str().unwrap())
                    .unwrap();
                Value::Null
            }
            _ => panic!("unknown fixture operation"),
        };
        println!("J1_KEYCHAIN_RESULT={result}");
    }

    #[test]
    fn file_keychain_preserves_bytes_across_processes_and_compares_before_delete() {
        use std::process::Stdio;
        let dir = tempfile::tempdir().unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut fixture = CreateOptions::new()
            .password(FIXTURE_PASSWORD)
            .create(dir.path().join("fixture.keychain-db"))
            .unwrap();
        fixture.unlock(Some(FIXTURE_PASSWORD)).unwrap();
        let store = KeychainRecoveryStore {
            dir: dir.path().to_path_buf(),
            fixture: Some(fixture),
        };
        let launch = |action: &str| -> Child {
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "task_recovery::tests::isolated_keychain_child",
                    "--nocapture",
                ])
                .env("ENTERPRISE_AI_TEST_KEYCHAIN_DIR", dir.path())
                .env("ENTERPRISE_AI_TEST_KEYCHAIN_ACTION", action)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap()
        };
        assert_eq!(store.read(&BINDING), Ok(None));
        let (a, b) = (launch("reserve"), launch("reserve"));
        let outputs = [a.wait_with_output().unwrap(), b.wait_with_output().unwrap()].map(|out| {
            assert!(
                out.status.success(),
                "keychain fixture subprocess failed: {} {}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap()
        });
        assert_eq!(
            outputs
                .iter()
                .filter(|out| out.contains("RESERVED=true"))
                .count(),
            1
        );
        assert_eq!(
            outputs
                .iter()
                .filter(|out| out.contains("RESERVED=false"))
                .count(),
            1
        );
        assert!(launch("read").wait_with_output().unwrap().status.success());
        let other = Binding {
            profile: "different",
            ..BINDING
        };
        assert_eq!(store.read(&other), Ok(None));
        store.remove(&BINDING, OTHER_KEY).unwrap();
        assert_eq!(store.read(&BINDING).unwrap().as_deref(), Some(ORIGINAL));
        store.remove(&BINDING, KEY).unwrap();
        assert_eq!(store.read(&BINDING), Ok(None));
        let replacement = continuation_record().replace(KEY, OTHER_KEY);
        assert_eq!(store.reserve(&BINDING, &replacement), Ok(true));
        assert_eq!(store.reserve(&BINDING, ORIGINAL), Ok(false));
        store.remove(&BINDING, KEY).unwrap();
        assert_eq!(
            store.read(&BINDING).unwrap().as_deref(),
            Some(replacement.as_str())
        );
        store.remove(&BINDING, OTHER_KEY).unwrap();
    }
}
