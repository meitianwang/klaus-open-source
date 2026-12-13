use super::Keychain;
use serde_json::{json, Value};

/// Recent builds keep the OAuth token in a login-keychain generic password under
/// this service instead of the standalone file older builds wrote. Unified
/// sessions store the credential under `antigravity-unified`, while older
/// builds use `antigravity`.
pub(super) const KEYCHAIN_SERVICE: &str = "gemini";
pub(super) const KEYCHAIN_ACCOUNTS: [&str; 2] = ["antigravity-unified", "antigravity"];

/// Return the raw secret so the host can unwrap its envelope and validate the
/// token schema; the native layer deliberately does not parse provider documents.
pub(super) fn read_secret(keychain: &dyn Keychain) -> Value {
    for account in KEYCHAIN_ACCOUNTS {
        match keychain.read(KEYCHAIN_SERVICE, Some(account)) {
            Ok(None) => continue,
            Ok(Some(bytes)) => {
                return match super::windows_credman::decode_secret_text(&bytes) {
                    Some(text) if !text.trim().is_empty() => json!({"present": true, "raw": text}),
                    _ => json!({"present": true, "error": "antigravity_local_unreadable"}),
                };
            }
            Err(cause) if cause.code == "credential_keychain_platform_unsupported" => {
                return json!({"present": true, "error": "antigravity_local_platform_unsupported"});
            }
            Err(cause)
                if matches!(
                    cause.code,
                    "credential_record_unreadable" | "credential_record_too_large"
                ) =>
            {
                return json!({"present": true, "error": "antigravity_local_unreadable"});
            }
            Err(_) => {
                return json!({"present": true, "error": "antigravity_local_keychain_denied"});
            }
        }
    }
    json!({"present": false})
}
