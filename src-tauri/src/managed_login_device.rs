//! macOS sender proof for session exchange; not device enrollment or attestation.
use super::{https::DeviceProofProvider, *};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use p256::{ecdsa::Signature, PublicKey};
use security_framework::{
    access_control::{ProtectionMode, SecAccessControl},
    key::{Algorithm, GenerateKeyOptions, KeyType, SecKey, Token},
    random::SecRandom,
};
use security_framework_sys::access_control::kSecAccessControlPrivateKeyUsage;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::time::UNIX_EPOCH;
use zeroize::Zeroizing;

/// One login attempt owns a native key handle. No persistent record is created;
/// login across app restarts is intentionally not provided by this component.
pub(crate) struct MacDeviceProof {
    key: SecKey,
    endpoint: Url,
    password_endpoint: Url,
    jwk: PublicJwk,
    thumbprint: String,
}

// Field order is RFC 7638 canonical order for the public EC key thumbprint.
#[derive(Serialize)]
struct PublicJwk {
    crv: &'static str,
    kty: &'static str,
    x: String,
    y: String,
}

pub(crate) struct PreparedAttempt {
    state: String,
    challenge: String,
    verifier: Zeroizing<String>,
    device_thumbprint: String,
    start_key: String,
    exchange_key: String,
}

impl PreparedAttempt {
    pub(crate) fn borrow(&self) -> Attempt<'_> {
        Attempt {
            state: &self.state,
            challenge: &self.challenge,
            verifier: &self.verifier,
            device_thumbprint: &self.device_thumbprint,
            start_key: &self.start_key,
            exchange_key: &self.exchange_key,
        }
    }
}

pub(super) fn random_id() -> Result<String, LoginError> {
    let mut bytes = Zeroizing::new([0_u8; 32]);
    SecRandom::default()
        .copy_bytes(&mut bytes[..])
        .map_err(|_| LoginError::DeviceProofUnavailable)?;
    Ok(URL_SAFE_NO_PAD.encode(&bytes[..]))
}

fn p256_options() -> GenerateKeyOptions {
    let mut options = GenerateKeyOptions::default();
    options
        .set_key_type(KeyType::ec_sec_prime_random())
        .set_size_in_bits(256);
    options
}

impl MacDeviceProof {
    pub(crate) fn create(
        profile: &ManagedProfile,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<Self, LoginError> {
        check(deadline, canceled)?;
        let protection = SecAccessControl::create_with_protection(
            Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly),
            kSecAccessControlPrivateKeyUsage,
        )
        .map_err(|error| {
            eprintln!(
                "managed login: device access control failed; status={}",
                error.code()
            );
            LoginError::DeviceProofUnavailable
        })?;
        let mut options = p256_options();
        options
            .set_token(Token::SecureEnclave)
            .set_access_control(protection);
        // Do not specify a storage location: the key is non-permanent. Do not
        // retry with a software key when hardware, access or signing fails.
        let key = SecKey::new(&options).map_err(|error| {
            eprintln!(
                "managed login: Secure Enclave key creation failed; status={}",
                error.code()
            );
            LoginError::DeviceProofUnavailable
        })?;
        check(deadline, canceled)?;
        Self::from_key(profile, key)
    }

    fn from_key(profile: &ManagedProfile, key: SecKey) -> Result<Self, LoginError> {
        let public = key
            .public_key()
            .and_then(|public| public.external_representation())
            .ok_or(LoginError::DeviceProofUnavailable)?;
        let point: &[u8] = public.bytes();
        if point.len() != 65 || point[0] != 4 || PublicKey::from_sec1_bytes(point).is_err() {
            return Err(LoginError::DeviceProofUnavailable);
        }
        let jwk = PublicJwk {
            crv: "P-256",
            kty: "EC",
            x: URL_SAFE_NO_PAD.encode(&point[1..33]),
            y: URL_SAFE_NO_PAD.encode(&point[33..65]),
        };
        let canonical = serde_json::to_vec(&jwk).map_err(|_| LoginError::DeviceProofUnavailable)?;
        let thumbprint = URL_SAFE_NO_PAD.encode(Sha256::digest(canonical));
        let endpoint = profile
            .identity_origin
            .join(&format!("{ROOT}/session-exchanges"))
            .map_err(|_| LoginError::InvalidProfile)?;
        let password_endpoint = profile
            .identity_origin
            .join(&format!("{ROOT}/password-sessions"))
            .map_err(|_| LoginError::InvalidProfile)?;
        Ok(Self {
            key,
            endpoint,
            password_endpoint,
            jwk,
            thumbprint,
        })
    }

    pub(crate) fn prepare_attempt(&self) -> Result<PreparedAttempt, LoginError> {
        let verifier = Zeroizing::new(random_id()?);
        Ok(PreparedAttempt {
            state: random_id()?,
            challenge: URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())),
            verifier,
            device_thumbprint: self.thumbprint.clone(),
            start_key: random_id()?,
            exchange_key: random_id()?,
        })
    }
}

impl MacDeviceProof {
    #[cfg(test)]
    pub(crate) fn software_fixture(profile: &ManagedProfile) -> Result<Self, LoginError> {
        let key = SecKey::new(&p256_options()).map_err(|_| LoginError::DeviceProofUnavailable)?;
        Self::from_key(profile, key)
    }

    fn sign_post(
        &self,
        endpoint: &Url,
        expected: &Url,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<String, LoginError> {
        check(deadline, canceled)?;
        if endpoint != expected {
            return Err(LoginError::InvalidProfile);
        }
        let issued_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| LoginError::DeviceProofUnavailable)?
            .as_secs();
        let header = serde_json::json!({"alg":"ES256", "typ":"dpop+jwt", "jwk": &self.jwk});
        let claims = serde_json::json!({"htm":"POST", "htu":endpoint.as_str(), "iat":issued_at, "jti":random_id()?});
        let encode = |value: &serde_json::Value| {
            serde_json::to_vec(value)
                .map(|v| URL_SAFE_NO_PAD.encode(v))
                .map_err(|_| LoginError::DeviceProofUnavailable)
        };
        let input = format!("{}.{}", encode(&header)?, encode(&claims)?);
        check(deadline, canceled)?;
        let der = self
            .key
            .create_signature(Algorithm::ECDSASignatureMessageX962SHA256, input.as_bytes())
            .map_err(|_| LoginError::DeviceProofUnavailable)?;
        check(deadline, canceled)?;
        // Apple returns ASN.1 DER; JWS expects two fixed-width scalars. Use the
        // established parser rather than implementing ASN.1 or signing here.
        let signature =
            Signature::from_der(&der).map_err(|_| LoginError::DeviceProofUnavailable)?;
        Ok(format!(
            "{input}.{}",
            URL_SAFE_NO_PAD.encode(signature.to_bytes())
        ))
    }
}

impl DeviceProofProvider for MacDeviceProof {
    fn thumbprint(&self) -> &str {
        &self.thumbprint
    }

    fn sign_exchange(
        &self,
        endpoint: &Url,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<String, LoginError> {
        self.sign_post(endpoint, &self.endpoint, deadline, canceled)
    }

    fn sign_password(
        &self,
        endpoint: &Url,
        deadline: Instant,
        canceled: &dyn Fn() -> bool,
    ) -> Result<String, LoginError> {
        self.sign_post(endpoint, &self.password_endpoint, deadline, canceled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{signature::Verifier, VerifyingKey};
    use serde_json::Value;

    fn profile() -> ManagedProfile {
        ManagedProfile::provisioned([
            Some("https://identity.example.test"),
            Some("connection"),
            Some("https://control.example.test"),
            Some("https://issuer.example.test"),
            Some("tenant"),
            Some("identity-pilot"),
            Some("office"),
        ])
        .unwrap()
        .unwrap()
    }

    fn fixture() -> MacDeviceProof {
        // Real Security framework signing with a test-only, in-memory software
        // key. It does not validate Secure Enclave or signed app provisioning.
        MacDeviceProof::from_key(&profile(), SecKey::new(&p256_options()).unwrap()).unwrap()
    }

    #[test]
    fn password_proof_is_bound_to_its_own_endpoint() {
        let device = fixture();
        let deadline = Instant::now() + Duration::from_secs(2);
        assert_eq!(
            device.sign_password(&device.endpoint, deadline, &|| false),
            Err(LoginError::InvalidProfile)
        );
        assert_eq!(
            device.sign_exchange(&device.password_endpoint, deadline, &|| false),
            Err(LoginError::InvalidProfile)
        );
        assert_eq!(
            device.sign_password(&device.password_endpoint, deadline, &|| true),
            Err(LoginError::Canceled)
        );
        let proof = device
            .sign_password(&device.password_endpoint, deadline, &|| false)
            .unwrap();
        let claims = proof.split('.').nth(1).unwrap();
        let claims: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).unwrap()).unwrap();
        assert_eq!(claims["htm"], "POST");
        assert_eq!(claims["htu"], device.password_endpoint.as_str());
    }

    #[test]
    fn binds_pkce_and_device_to_fresh_native_login_parameters() {
        let device = fixture();
        let first = device.prepare_attempt().unwrap();
        let second = device.prepare_attempt().unwrap();
        let (first, second) = (first.borrow(), second.borrow());
        for value in [
            first.state,
            first.challenge,
            first.verifier,
            first.device_thumbprint,
            first.start_key,
            first.exchange_key,
        ] {
            assert!(canonical_secret(value));
        }
        assert_eq!(
            first.challenge,
            URL_SAFE_NO_PAD.encode(Sha256::digest(first.verifier.as_bytes()))
        );
        assert_eq!(first.device_thumbprint, device.thumbprint());
        assert_ne!(first.state, second.state);
        assert_ne!(first.verifier, second.verifier);
        assert_ne!(first.start_key, first.exchange_key);
    }

    #[test]
    fn sign_proof_matches_server_shape_and_independent_verifier() {
        let device = fixture();
        let deadline = Instant::now() + Duration::from_secs(2);
        let decode = |value: &str| -> Value {
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(value).unwrap()).unwrap()
        };
        let first = device
            .sign_exchange(&device.endpoint, deadline, &|| false)
            .unwrap();
        let second = device
            .sign_exchange(&device.endpoint, deadline, &|| false)
            .unwrap();
        let parts: Vec<_> = first.split('.').collect();
        assert_eq!(parts.len(), 3);
        let header = decode(parts[0]);
        let claims = decode(parts[1]);
        assert_eq!(header.as_object().unwrap().len(), 3);
        assert_eq!(header["alg"], "ES256");
        assert_eq!(header["typ"], "dpop+jwt");
        assert_eq!(header["jwk"].as_object().unwrap().len(), 4);
        assert_eq!(header["jwk"]["crv"], "P-256");
        assert_eq!(header["jwk"]["kty"], "EC");
        assert_eq!(claims.as_object().unwrap().len(), 4);
        assert_eq!(claims["htm"], "POST");
        assert_eq!(claims["htu"], device.endpoint.as_str());
        assert!(claims["iat"].as_u64().is_some());
        assert!(canonical_secret(claims["jti"].as_str().unwrap()));
        assert_ne!(
            claims["jti"],
            decode(second.split('.').nth(1).unwrap())["jti"]
        );
        let mut point = vec![4];
        for axis in ["x", "y"] {
            point.extend(
                URL_SAFE_NO_PAD
                    .decode(header["jwk"][axis].as_str().unwrap())
                    .unwrap(),
            );
        }
        let key = VerifyingKey::from_sec1_bytes(&point).unwrap();
        let signature = Signature::from_slice(&URL_SAFE_NO_PAD.decode(parts[2]).unwrap()).unwrap();
        key.verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &signature)
            .unwrap();
        let canonical = serde_json::to_vec(&header["jwk"]).unwrap();
        assert_eq!(
            device.thumbprint(),
            URL_SAFE_NO_PAD.encode(Sha256::digest(canonical))
        );
    }

    #[test]
    fn rejects_other_routes_and_ended_attempts() {
        let device = fixture();
        let deadline = Instant::now() + Duration::from_secs(2);
        let wrong = device.endpoint.join("nonce").unwrap();
        assert_eq!(
            device.sign_exchange(&wrong, deadline, &|| false),
            Err(LoginError::InvalidProfile)
        );
        assert_eq!(
            device.sign_exchange(&device.endpoint, deadline, &|| true),
            Err(LoginError::Canceled)
        );
        assert!(matches!(
            MacDeviceProof::create(&profile(), Instant::now(), &|| false),
            Err(LoginError::Expired)
        ));
    }
}
