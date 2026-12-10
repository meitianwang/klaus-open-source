use super::qoder::decrypt_safe_storage;
use super::{Keychain, Platform, MAX_RECORD_BYTES};
use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::{json, Map, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use zeroize::{Zeroize, Zeroizing};

#[cfg(windows)]
use std::ptr::null_mut;
#[cfg(windows)]
use windows_sys::Win32::Foundation::{LocalFree, HLOCAL};
#[cfg(windows)]
use windows_sys::Win32::Security::Cryptography::{
    CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};

const UNREADABLE: &str = "qwenwork_local_secret_unreadable";
const AUTH_FILE_NAME: &str = "auth-v2.dat";
const LOCAL_STATE_FILE_NAME: &str = "Local State";
const MAX_LOCAL_STATE_BYTES: u64 = 16 * 1024 * 1024;
const MACOS_KEYCHAIN_SERVICE: &str = "QwenWorkCN Safe Storage";
const MACOS_KEYCHAIN_ACCOUNT: &str = "QwenWorkCN Key";

pub(super) type DpapiUnprotect = dyn Fn(&[u8]) -> Result<Zeroizing<Vec<u8>>, &'static str>;

pub(super) fn read(home: &Path, platform: Platform, keychain: &dyn Keychain) -> Value {
    read_with_dpapi(home, platform, keychain, &dpapi_unprotect)
}

fn read_with_dpapi(
    home: &Path,
    platform: Platform,
    keychain: &dyn Keychain,
    unprotect: &DpapiUnprotect,
) -> Value {
    // The retired QoderWork store is never a QwenWork fallback location.
    let user_data = match candidate_roots(home, platform)
        .into_iter()
        .find(|dir| dir.join(AUTH_FILE_NAME).exists())
    {
        Some(dir) => dir,
        None => return json!({"present": false}),
    };
    let auth_path = user_data.join(AUTH_FILE_NAME);
    let load = || -> Result<Value, &'static str> {
        let plain = match platform {
            Platform::MacOs => {
                let blob = read_bounded(&auth_path)?;
                let bytes = keychain
                    .read(MACOS_KEYCHAIN_SERVICE, Some(MACOS_KEYCHAIN_ACCOUNT))
                    .map_err(|_| "qwenwork_local_keychain_denied")?
                    .ok_or("qwenwork_local_keychain_denied")?;
                let secret = std::str::from_utf8(&bytes)
                    .map_err(|_| "qwenwork_local_keychain_denied")?
                    .trim();
                if secret.is_empty() {
                    return Err("qwenwork_local_keychain_denied");
                }
                Zeroizing::new(decrypt_safe_storage(&blob, secret).map_err(|_| UNREADABLE)?)
            }
            Platform::Windows => {
                let blob = read_bounded(&auth_path)?;
                decrypt_windows_safe_storage(&user_data, &blob, unprotect)?
            }
            Platform::Linux | Platform::Unsupported => {
                return Err("qwenwork_local_platform_unsupported");
            }
        };
        let stored: Value = serde_json::from_slice(&plain).map_err(|_| UNREADABLE)?;
        to_klaus_credential(home, &user_data, &stored)
    };
    match load() {
        Ok(credential) => json!({
            "present": true,
            "userInfo": credential["userInfo"].clone(),
            "machineId": credential["machineId"].clone(),
        }),
        Err(error) => json!({"present": true, "error": error}),
    }
}

fn candidate_roots(home: &Path, platform: Platform) -> Vec<PathBuf> {
    match platform {
        Platform::MacOs => vec![home.join("Library/Application Support/QwenWorkCN")],
        Platform::Windows => {
            let mut roots = Vec::new();
            if same_directory_as_env(home, "USERPROFILE") {
                if let Some(app_data) = std::env::var_os("APPDATA") {
                    roots.push(PathBuf::from(app_data).join("QwenWorkCN"));
                }
            }
            let default_roaming = home.join("AppData/Roaming/QwenWorkCN");
            if !roots.contains(&default_roaming) {
                roots.push(default_roaming);
            }
            roots
        }
        Platform::Linux | Platform::Unsupported => vec![
            home.join(".config/QwenWorkCN"),
            home.join("Library/Application Support/QwenWorkCN"),
        ],
    }
}

pub(super) fn same_directory_as_env(target: &Path, key: &str) -> bool {
    let Some(raw) = std::env::var_os(key) else {
        return false;
    };
    let env_path = Path::new(&raw);
    if env_path == target {
        return true;
    }
    match (
        std::fs::canonicalize(env_path),
        std::fs::canonicalize(target),
    ) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

#[cfg(windows)]
pub(super) fn dpapi_unprotect(blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, &'static str> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: blob.len() as u32,
        pbData: blob.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            null_mut(),
            std::ptr::null(),
            null_mut(),
            null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return Err(UNREADABLE);
    }
    let result =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        if !output.pbData.is_null() {
            LocalFree(output.pbData as HLOCAL);
        }
    }
    Ok(Zeroizing::new(result))
}

#[cfg(not(windows))]
pub(super) fn dpapi_unprotect(_blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, &'static str> {
    Err("qwenwork_local_platform_unsupported")
}

pub(super) fn decrypt_windows_safe_storage(
    user_data: &Path,
    blob: &[u8],
    unprotect: &DpapiUnprotect,
) -> Result<Zeroizing<Vec<u8>>, &'static str> {
    if blob.is_empty() {
        return Err("qwenwork_local_not_signed_in");
    }
    if let Some(body) = blob.strip_prefix(b"v10") {
        let key = load_windows_master_key(&user_data.join(LOCAL_STATE_FILE_NAME), unprotect)?;
        decrypt_windows_v10(&key, body)
    } else if !blob.starts_with(b"v") {
        unprotect(blob)
    } else {
        Err(UNREADABLE)
    }
}

fn load_windows_master_key(
    local_state_path: &Path,
    unprotect: &DpapiUnprotect,
) -> Result<Zeroizing<Vec<u8>>, &'static str> {
    let metadata = std::fs::symlink_metadata(local_state_path)
        .map_err(|_| "qwenwork_local_state_unreadable")?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("qwenwork_local_state_unreadable");
    }
    if metadata.len() > MAX_LOCAL_STATE_BYTES {
        return Err(UNREADABLE);
    }
    let bytes = std::fs::read(local_state_path).map_err(|_| "qwenwork_local_state_unreadable")?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| UNREADABLE)?;
    let encoded = value
        .get("os_crypt")
        .and_then(|section| section.get("encrypted_key"))
        .and_then(Value::as_str)
        .ok_or(UNREADABLE)?;
    let decoded = STANDARD.decode(encoded).map_err(|_| UNREADABLE)?;
    let dpapi_blob = decoded
        .strip_prefix(b"DPAPI")
        .filter(|rest| !rest.is_empty())
        .ok_or(UNREADABLE)?;
    let mut key = unprotect(dpapi_blob)?;
    if key.len() != 32 {
        key.zeroize();
        return Err(UNREADABLE);
    }
    Ok(key)
}

fn decrypt_windows_v10(
    key: &Zeroizing<Vec<u8>>,
    body: &[u8],
) -> Result<Zeroizing<Vec<u8>>, &'static str> {
    if body.len() < 12 + 16 {
        return Err(UNREADABLE);
    }
    let (nonce, ciphertext) = body.split_at(12);
    let cipher = Aes256Gcm::new_from_slice(key.as_slice()).map_err(|_| UNREADABLE)?;
    let plaintext = cipher
        .decrypt(Nonce::from_slice(nonce), ciphertext)
        .map_err(|_| UNREADABLE)?;
    Ok(Zeroizing::new(plaintext))
}

fn read_bounded(path: &Path) -> Result<Vec<u8>, &'static str> {
    let file = std::fs::File::open(path).map_err(|_| "qwenwork_local_state_unreadable")?;
    let mut bytes = Vec::new();
    file.take(MAX_RECORD_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "qwenwork_local_state_unreadable")?;
    if bytes.len() > MAX_RECORD_BYTES {
        return Err(UNREADABLE);
    }
    Ok(bytes)
}

fn text(source: &Value, key: &str) -> Option<String> {
    match source.get(key) {
        Some(Value::String(value)) if !value.trim().is_empty() => Some(value.clone()),
        Some(Value::Number(value)) => Some(value.to_string()),
        _ => None,
    }
}

fn timestamp(source: &Value, key: &str) -> Option<i64> {
    match source.get(key) {
        Some(Value::String(value)) => chrono::DateTime::parse_from_rfc3339(value)
            .ok()
            .map(|value| value.timestamp())
            .or_else(|| value.trim().parse::<i64>().ok().map(normalize_epoch)),
        Some(Value::Number(value)) => value.as_i64().map(normalize_epoch),
        _ => None,
    }
}

fn normalize_epoch(value: i64) -> i64 {
    if value > 100_000_000_000 {
        value / 1000
    } else {
        value
    }
}

fn valid_machine_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn read_machine_id_file(path: &Path) -> Option<String> {
    std::fs::read_to_string(path)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| valid_machine_id(value))
}

fn machine_id(home: &Path, user_data: &Path, stored: &Value) -> Option<String> {
    text(stored, "loginDeviceId")
        .filter(|value| valid_machine_id(value))
        .or_else(|| read_machine_id_file(&home.join(".qwenworkcn/machine-id")))
        .or_else(|| read_machine_id_file(&user_data.join("machine-id")))
}

fn copy_text(source: &Value, target: &mut Map<String, Value>, from: &str, to: &str) {
    if let Some(value) = text(source, from) {
        target.insert(to.into(), json!(value));
    }
}

fn to_klaus_credential(
    home: &Path,
    user_data: &Path,
    stored: &Value,
) -> Result<Value, &'static str> {
    if stored.get("schemaVersion").and_then(Value::as_i64) != Some(2) {
        return Err(UNREADABLE);
    }
    let token = text(stored, "token").ok_or("qwenwork_local_not_signed_in")?;
    let user = stored
        .get("user")
        .filter(|value| value.is_object())
        .ok_or(UNREADABLE)?;
    let uid = text(user, "id").ok_or(UNREADABLE)?;
    let machine_id =
        machine_id(home, user_data, stored).ok_or("qwenwork_local_machine_id_missing")?;
    let mut out = Map::new();
    out.insert("uid".into(), json!(uid));
    out.insert("security_oauth_token".into(), json!(token.clone()));
    out.insert("access_token".into(), json!(token));
    if let Some(refresh) = text(stored, "refreshToken") {
        out.insert("refresh_token".into(), json!(refresh));
    }
    if let Some(value) = timestamp(stored, "expiresAt") {
        out.insert("expire_time".into(), json!(value));
    }
    if let Some(value) = timestamp(stored, "refreshTokenExpiresAt") {
        out.insert("refresh_token_expire_time".into(), json!(value));
    }
    for (from, to) in [
        ("name", "name"),
        ("email", "email"),
        ("imageUrl", "avatar_url"),
        ("orgId", "organization_id"),
        ("orgName", "organization_name"),
        ("orgType", "org_type"),
        ("teamId", "team_id"),
        ("planName", "plan_name"),
        ("planId", "plan_id"),
    ] {
        copy_text(user, &mut out, from, to);
    }
    if let Some(value) = user.get("isBiz").and_then(Value::as_bool) {
        out.insert("is_biz".into(), json!(value));
    }
    if let Some(tags) = user.get("orgTags").and_then(Value::as_array) {
        out.insert(
            "organization_tags".into(),
            Value::Array(
                tags.iter()
                    .filter_map(Value::as_str)
                    .map(|value| json!(value))
                    .collect(),
            ),
        );
    } else {
        out.insert("organization_tags".into(), json!([]));
    }
    let detail = user.get("detail").unwrap_or(&Value::Null);
    if let Some(value) = user
        .get("dataPolicyAgreed")
        .or_else(|| user.get("privacyPolicyAgreed"))
        .or_else(|| detail.get("dataPolicyAgreed"))
        .or_else(|| detail.get("privacyPolicyAgreed"))
        .and_then(Value::as_bool)
    {
        out.insert("data_policy_agreed".into(), json!(value));
    }
    copy_text(stored, &mut out, "loginMethod", "login_method");
    copy_text(stored, &mut out, "refreshStrategy", "refresh_strategy");
    copy_text(stored, &mut out, "oauthClientId", "oauth_client_id");
    copy_text(stored, &mut out, "oauthRedirectUri", "oauth_redirect_uri");
    copy_text(stored, &mut out, "openApiBase", "open_api_base");
    if let Some(value) = timestamp(stored, "loginTimestamp") {
        out.insert("login_timestamp".into(), json!(value));
    }
    Ok(json!({"machineId": machine_id, "userInfo": Value::Object(out)}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::FixtureKeychain;

    fn sample_stored_auth() -> Value {
        json!({
            "schemaVersion": 2,
            "token": "fake-qwenwork-token",
            "refreshToken": "fake-refresh",
            "expiresAt": "2027-01-15T08:00:00Z",
            "refreshTokenExpiresAt": "2027-02-15T08:00:00Z",
            "user": {
                "id": "fixture-user",
                "name": "Fixture User",
                "orgId": "fixture-org",
                "orgTags": ["enterprise"],
                "isBiz": true
            },
            "loginMethod": "device",
            "refreshStrategy": "device",
            "loginDeviceId": "01234567-89ab-cdef-0123-456789abcdef"
        })
    }

    #[test]
    fn imports_schema_two_without_changing_the_official_store() {
        use aes::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyIvInit};

        let fixture = tempfile::tempdir().unwrap();
        let home = fixture.path();
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../../contracts/vectors/qwenwork-login-vectors.json"
        ))
        .unwrap();
        let local_import = &vectors["localImport"];
        let path = home
            .join(local_import["macosUserDataRelPath"].as_str().unwrap())
            .join(local_import["authFile"].as_str().unwrap());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let secret = "fixture-safe-storage-key";
        let stored = sample_stored_auth();
        let mut key = [0u8; 16];
        pbkdf2::pbkdf2::<hmac::Hmac<sha1::Sha1>>(secret.as_bytes(), b"saltysalt", 1003, &mut key)
            .unwrap();
        let mut blob = b"v10".to_vec();
        blob.extend(
            cbc::Encryptor::<aes::Aes128>::new(&key.into(), &[b' '; 16].into())
                .encrypt_padded_vec_mut::<Pkcs7>(stored.to_string().as_bytes()),
        );
        std::fs::write(&path, &blob).unwrap();
        let before = std::fs::read(&path).unwrap();
        let keychain = FixtureKeychain::default();
        keychain
            .write(
                local_import["keychainService"].as_str().unwrap(),
                local_import["keychainAccount"].as_str().unwrap(),
                secret.as_bytes(),
            )
            .unwrap();

        let result = read(home, Platform::MacOs, &keychain);
        assert_eq!(result["present"], true);
        assert_eq!(result["machineId"], "01234567-89ab-cdef-0123-456789abcdef");
        assert_eq!(result["userInfo"]["uid"], "fixture-user");
        assert_eq!(
            result["userInfo"]["security_oauth_token"],
            "fake-qwenwork-token"
        );
        assert_eq!(
            result["userInfo"]["organization_tags"],
            json!(["enterprise"])
        );
        assert_eq!(result["userInfo"]["refresh_strategy"], "device");
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn imports_windows_safe_storage_v10_and_reports_unreadable_local_state() {
        let fixture = tempfile::tempdir().unwrap();
        let home = fixture.path();
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../../contracts/vectors/qwenwork-login-vectors.json"
        ))
        .unwrap();
        let local_import = &vectors["localImport"];
        let user_data = home.join(local_import["windowsUserDataRelPath"].as_str().unwrap());
        std::fs::create_dir_all(&user_data).unwrap();

        let master_key = [0x42u8; 32];
        let nonce = [0x24u8; 12];
        let stored = sample_stored_auth();
        let cipher = Aes256Gcm::new_from_slice(&master_key).unwrap();
        let ciphertext = cipher
            .encrypt(Nonce::from_slice(&nonce), stored.to_string().as_bytes())
            .unwrap();
        let mut blob = b"v10".to_vec();
        blob.extend_from_slice(&nonce);
        blob.extend_from_slice(&ciphertext);
        let auth_path = user_data.join(local_import["authFile"].as_str().unwrap());
        std::fs::write(&auth_path, &blob).unwrap();

        let unprotect = |wrapped: &[u8]| -> Result<Zeroizing<Vec<u8>>, &'static str> {
            let stripped = wrapped.strip_prefix(b"WRAP:").ok_or(UNREADABLE)?;
            Ok(Zeroizing::new(stripped.to_vec()))
        };
        let missing_state = read_with_dpapi(
            home,
            Platform::Windows,
            &FixtureKeychain::default(),
            &unprotect,
        );
        assert_eq!(missing_state["present"], true);
        assert_eq!(missing_state["error"], "qwenwork_local_state_unreadable");

        let mut dpapi_payload = b"DPAPIWRAP:".to_vec();
        dpapi_payload.extend_from_slice(&master_key);
        let local_state_path =
            user_data.join(local_import["windowsLocalStateFile"].as_str().unwrap());
        std::fs::write(
            &local_state_path,
            json!({ "os_crypt": { "encrypted_key": STANDARD.encode(&dpapi_payload) } }).to_string(),
        )
        .unwrap();

        let result = read_with_dpapi(
            home,
            Platform::Windows,
            &FixtureKeychain::default(),
            &unprotect,
        );
        assert_eq!(result["present"], true);
        assert_eq!(result["machineId"], "01234567-89ab-cdef-0123-456789abcdef");
        assert_eq!(result["userInfo"]["uid"], "fixture-user");
        assert_eq!(
            result["userInfo"]["security_oauth_token"],
            "fake-qwenwork-token"
        );
        assert_eq!(result["userInfo"]["refresh_strategy"], "device");

        let mut tampered = blob;
        let last = tampered.len() - 1;
        tampered[last] ^= 0xff;
        std::fs::write(&auth_path, &tampered).unwrap();
        let bad_tag = read_with_dpapi(
            home,
            Platform::Windows,
            &FixtureKeychain::default(),
            &unprotect,
        );
        assert_eq!(bad_tag["present"], true);
        assert_eq!(bad_tag["error"], "qwenwork_local_secret_unreadable");
    }

    #[cfg(windows)]
    #[test]
    fn imports_windows_dpapi_protected_master_key_end_to_end() {
        use windows_sys::Win32::Security::Cryptography::CryptProtectData;

        let fixture = tempfile::tempdir().unwrap();
        let home = fixture.path();
        let user_data = home.join("AppData/Roaming/QwenWorkCN");
        std::fs::create_dir_all(&user_data).unwrap();

        let master_key = [0x5au8; 32];
        let input = CRYPT_INTEGER_BLOB {
            cbData: master_key.len() as u32,
            pbData: master_key.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                null_mut(),
                null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        assert_ne!(ok, 0, "CryptProtectData failed");
        let protected =
            unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe {
            if !output.pbData.is_null() {
                LocalFree(output.pbData as HLOCAL);
            }
        }

        let mut raw_key = b"DPAPI".to_vec();
        raw_key.extend_from_slice(&protected);
        std::fs::write(
            user_data.join("Local State"),
            json!({ "os_crypt": { "encrypted_key": STANDARD.encode(raw_key) } }).to_string(),
        )
        .unwrap();

        let nonce = [0x11u8; 12];
        let cipher = Aes256Gcm::new_from_slice(&master_key).unwrap();
        let ciphertext = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                sample_stored_auth().to_string().as_bytes(),
            )
            .unwrap();
        let mut blob = b"v10".to_vec();
        blob.extend_from_slice(&nonce);
        blob.extend_from_slice(&ciphertext);
        std::fs::write(user_data.join("auth-v2.dat"), &blob).unwrap();

        let result = read(home, Platform::Windows, &FixtureKeychain::default());
        assert_eq!(result["present"], true);
        assert_eq!(result["userInfo"]["uid"], "fixture-user");
        assert_eq!(
            result["userInfo"]["security_oauth_token"],
            "fake-qwenwork-token"
        );
    }

    #[test]
    fn falls_back_to_machine_id_files_and_rejects_unsupported_linux() {
        let fixture = tempfile::tempdir().unwrap();
        let home = fixture.path();
        let user_data = home.join("AppData/Roaming/QwenWorkCN");
        std::fs::create_dir_all(&user_data).unwrap();
        std::fs::create_dir_all(home.join(".qwenworkcn")).unwrap();
        std::fs::write(
            home.join(".qwenworkcn/machine-id"),
            "01234567-89ab-cdef-0123-456789abcdef\n",
        )
        .unwrap();
        let stored = json!({
            "schemaVersion": 2,
            "token": "fake-token",
            "refreshToken": "fake-refresh",
            "expiresAt": "2027-01-15T08:00:00Z",
            "user": {"id": "fixture-user"}
        });
        let credential = to_klaus_credential(home, &user_data, &stored).unwrap();
        assert_eq!(
            credential["machineId"],
            "01234567-89ab-cdef-0123-456789abcdef"
        );

        std::fs::remove_file(home.join(".qwenworkcn/machine-id")).unwrap();
        std::fs::write(
            user_data.join("machine-id"),
            "fedcba98-7654-3210-fedc-ba9876543210\n",
        )
        .unwrap();
        let fallback_credential = to_klaus_credential(home, &user_data, &stored).unwrap();
        assert_eq!(
            fallback_credential["machineId"],
            "fedcba98-7654-3210-fedc-ba9876543210"
        );

        let linux_path = home.join(".config/QwenWorkCN/auth-v2.dat");
        std::fs::create_dir_all(linux_path.parent().unwrap()).unwrap();
        std::fs::write(linux_path, b"v10fixture").unwrap();
        assert_eq!(
            read(home, Platform::Linux, &FixtureKeychain::default())["error"],
            "qwenwork_local_platform_unsupported"
        );
    }

    #[test]
    fn does_not_read_the_independent_qoderwork_store() {
        let fixture = tempfile::tempdir().unwrap();
        let home = fixture.path();
        for rel in [
            "Library/Application Support/QoderWork/auth-v2.dat",
            "AppData/Roaming/QoderWork/auth-v2.dat",
        ] {
            let path = home.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, b"v10fixture").unwrap();
        }
        let keychain = FixtureKeychain::default();
        keychain
            .write(
                "QoderWork Safe Storage",
                "QoderWork Key",
                b"fixture-safe-storage-key",
            )
            .unwrap();

        assert_eq!(
            read(home, Platform::MacOs, &keychain),
            json!({"present": false})
        );
        assert_eq!(
            read(home, Platform::Windows, &keychain),
            json!({"present": false})
        );
    }
}
