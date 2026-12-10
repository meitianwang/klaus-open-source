//! Windows Credential Manager generic-credential reader and cross-platform blob decoder.
//!
//! Ecosystem tools write generic credentials under slightly different target naming
//! conventions (`{service}:{account}`, `{service}/{account}`, `{account}.{service}`, or
//! `TargetName = {service}` with `UserName = {account}`), store `CredentialBlob` as
//! either UTF-8 bytes or UTF-16LE wide text, and split secrets larger than Win32
//! `CRED_MAX_CREDENTIAL_BLOB_SIZE` (2560 bytes) across numbered chunk entries.

use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[cfg(target_os = "windows")]
use crate::{NativeError, Result};

/// Maximum `CredentialBlobSize` accepted by Win32 `CredWriteW` (`CRED_MAX_CREDENTIAL_BLOB_SIZE`).
pub(super) const WINCRED_MAX_BLOB_BYTES: usize = 2560;

/// Hard upper bound on chunk count so malformed entries cannot cause unbounded reads.
const MAX_CREDENTIAL_CHUNKS: usize = 512;

/// Ordered `TargetName` candidates for a `(service, account)` pair in Windows Credential Manager.
///
/// - `{service}:{account}` matches `go-keyring` / `wincred` (for example `gemini:antigravity`).
/// - `{service}/{account}` matches `node-keytar` / Electron credential helpers.
/// - `{account}.{service}` matches Rust `keyring` default target formatting.
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
pub(super) fn candidate_target_names(service: &str, account: &str) -> [String; 3] {
    [
        format!("{service}:{account}"),
        format!("{service}/{account}"),
        format!("{account}.{service}"),
    ]
}

/// Prefix/suffix check when enumerating a service without an explicit account name.
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
pub(super) fn matches_service_wildcard(target_name: &str, service: &str) -> bool {
    if target_name == service {
        return true;
    }
    if target_name
        .strip_prefix(service)
        .is_some_and(|rest| rest.starts_with(':') || rest.starts_with('/'))
    {
        return true;
    }
    target_name
        .strip_suffix(service)
        .is_some_and(|prefix| prefix.len() > 1 && prefix.ends_with('.'))
}

/// Decode a credential secret blob stored as UTF-8 (with optional BOM / trailing NUL)
/// or UTF-16LE / UTF-16BE (with optional BOM / trailing wide NUL) into a UTF-8 `String`.
pub(super) fn decode_secret_text(raw: &[u8]) -> Option<String> {
    if raw.is_empty() {
        return Some(String::new());
    }
    if let Some(rest) = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return decode_utf8_no_interior_nul(rest);
    }
    if let Some(rest) = raw.strip_prefix(&[0xFF, 0xFE]) {
        return decode_utf16_bytes(rest, true, false);
    }
    if let Some(rest) = raw.strip_prefix(&[0xFE, 0xFF]) {
        return decode_utf16_bytes(rest, false, false);
    }

    let mut trimmed = raw;
    while trimmed.last() == Some(&0) {
        trimmed = &trimmed[..trimmed.len() - 1];
    }
    if trimmed.is_empty() {
        return Some(String::new());
    }
    if !trimmed.contains(&0) {
        return std::str::from_utf8(trimmed).ok().map(str::to_owned);
    }

    // Interior NUL bytes before non-zero bytes indicate BOM-less UTF-16 text
    // (written by Windows Credential Manager UI, PowerShell, or wide Win32 callers).
    // Infer endianness from zero-byte lanes across 16-bit pairs (ties default to
    // Windows native UTF-16LE) and reject binary control bytes so arbitrary binary
    // payloads are not misinterpreted as text.
    let little_endian = infer_bomless_utf16_le(raw);
    decode_utf16_bytes(raw, little_endian, true)
}

/// Normalize a credential blob to UTF-8 bytes when it is valid UTF-8 or UTF-16 text.
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
pub(super) fn normalize_credential_blob(raw: &[u8]) -> Option<Vec<u8>> {
    decode_secret_text(raw).map(String::into_bytes)
}

fn infer_bomless_utf16_le(raw: &[u8]) -> bool {
    let mut odd_zeros = 0usize;
    let mut even_zeros = 0usize;
    for pair in raw.chunks_exact(2) {
        if pair[0] == 0 && pair[1] == 0 {
            continue;
        }
        if pair[1] == 0 {
            odd_zeros += 1;
        } else if pair[0] == 0 {
            even_zeros += 1;
        }
    }
    odd_zeros >= even_zeros
}

fn decode_utf8_no_interior_nul(bytes: &[u8]) -> Option<String> {
    let mut trimmed = bytes;
    while trimmed.last() == Some(&0) {
        trimmed = &trimmed[..trimmed.len() - 1];
    }
    if trimmed.contains(&0) {
        return None;
    }
    std::str::from_utf8(trimmed).ok().map(str::to_owned)
}

fn is_allowed_text_char(ch: char) -> bool {
    (ch >= ' ' && ch != '\u{7f}') || matches!(ch, '\t' | '\n' | '\r')
}

fn decode_utf16_bytes(
    bytes: &[u8],
    little_endian: bool,
    reject_control_chars: bool,
) -> Option<String> {
    if bytes.is_empty() || !bytes.len().is_multiple_of(2) {
        return None;
    }
    let mut units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| {
            if little_endian {
                u16::from_le_bytes([pair[0], pair[1]])
            } else {
                u16::from_be_bytes([pair[0], pair[1]])
            }
        })
        .collect();
    while units.last() == Some(&0) {
        units.pop();
    }
    if units.contains(&0) {
        return None;
    }
    let decoded = String::from_utf16(&units).ok()?;
    if reject_control_chars && !decoded.chars().all(is_allowed_text_char) {
        return None;
    }
    Some(decoded)
}

/// Parse a `keytar` / Electron chunked secret envelope: `{"content":"...","hasNextChunk":true|false}`.
fn parse_keytar_chunk_envelope(raw: &[u8]) -> Option<(String, bool)> {
    let text = decode_secret_text(raw)?;
    let trimmed = text.trim();
    if !trimmed.starts_with('{') || !trimmed.ends_with('}') {
        return None;
    }
    let Value::Object(map) = serde_json::from_str(trimmed).ok()? else {
        return None;
    };
    if map.len() != 2 {
        return None;
    }
    let content = map.get("content")?.as_str()?;
    let has_next = map.get("hasNextChunk")?.as_bool()?;
    Some((content.to_owned(), has_next))
}

/// Reassemble a single or multi-chunk credential stored under `base_target`.
///
/// Supports:
/// 1. `keytar` JSON chunk envelopes (`{"content":"...","hasNextChunk":true}`) split across
///    `{base_target}`, `{base_target}-1`, `{base_target}-2`, ... (or `/{idx}` / `:{idx}`).
/// 2. Raw multi-chunk blobs split across `{base_target}` + `{base_target}/1`, `{base_target}/2`, ...
///    (or `:{idx}`, or `-{idx}` when the base chunk fills `WINCRED_MAX_BLOB_BYTES`), concatenating
///    raw bytes before UTF-8 / UTF-16 decoding so multi-byte code points split across chunk
///    boundaries remain intact.
/// 3. Zero-indexed chunk sequences (`{base_target}/0`, `{base_target}/1`, ... or `:0`, `:1`, ...)
///    when no standalone `{base_target}` entry exists.
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
pub(super) fn reassemble_credential_target<E, F>(
    base_target: &str,
    preserve_raw_bytes: bool,
    mut fetch_raw: F,
) -> std::result::Result<Option<Vec<u8>>, ReassembleError<E>>
where
    F: FnMut(&str) -> std::result::Result<Option<Vec<u8>>, E>,
{
    let max_bytes = crate::credentials::MAX_RECORD_BYTES;
    match fetch_raw(base_target).map_err(ReassembleError::Store)? {
        Some(first_raw) => {
            if first_raw.len() > max_bytes {
                return Err(ReassembleError::Code("credential_record_too_large"));
            }
            if !preserve_raw_bytes {
                if let Some((first_part, has_next)) = parse_keytar_chunk_envelope(&first_raw) {
                    return collect_envelope_chunks(
                        base_target,
                        first_part,
                        has_next,
                        1,
                        None,
                        &mut fetch_raw,
                    );
                }
            }

            let seps: &[char] = if preserve_raw_bytes {
                if first_raw.len() == WINCRED_MAX_BLOB_BYTES {
                    &['/']
                } else {
                    &[]
                }
            } else if first_raw.len() == WINCRED_MAX_BLOB_BYTES {
                &['/', ':', '-']
            } else {
                &['/', ':']
            };

            for &sep in seps {
                let first_cont = format!("{base_target}{sep}1");
                if let Some(chunk1) = fetch_raw(&first_cont).map_err(ReassembleError::Store)? {
                    let mut combined = first_raw;
                    append_bounded(&mut combined, &chunk1, max_bytes)?;
                    for idx in 2..MAX_CREDENTIAL_CHUNKS {
                        let key = format!("{base_target}{sep}{idx}");
                        let Some(part) = fetch_raw(&key).map_err(ReassembleError::Store)? else {
                            let out = if preserve_raw_bytes {
                                combined
                            } else {
                                normalize_credential_blob(&combined).unwrap_or(combined)
                            };
                            return Ok(Some(out));
                        };
                        append_bounded(&mut combined, &part, max_bytes)?;
                    }
                    return Err(ReassembleError::Code("credential_record_too_large"));
                }
            }

            let out = if preserve_raw_bytes {
                first_raw
            } else {
                normalize_credential_blob(&first_raw).unwrap_or(first_raw)
            };
            Ok(Some(out))
        }
        None => {
            if preserve_raw_bytes {
                return Ok(None);
            }
            for sep in ['/', ':'] {
                let zero_key = format!("{base_target}{sep}0");
                let Some(chunk0) = fetch_raw(&zero_key).map_err(ReassembleError::Store)? else {
                    continue;
                };
                if chunk0.len() > max_bytes {
                    return Err(ReassembleError::Code("credential_record_too_large"));
                }
                if let Some((first_part, has_next)) = parse_keytar_chunk_envelope(&chunk0) {
                    return collect_envelope_chunks(
                        base_target,
                        first_part,
                        has_next,
                        1,
                        Some(sep),
                        &mut fetch_raw,
                    );
                }
                let mut combined = chunk0;
                for idx in 1..MAX_CREDENTIAL_CHUNKS {
                    let key = format!("{base_target}{sep}{idx}");
                    let Some(part) = fetch_raw(&key).map_err(ReassembleError::Store)? else {
                        return Ok(Some(
                            normalize_credential_blob(&combined).unwrap_or(combined),
                        ));
                    };
                    append_bounded(&mut combined, &part, max_bytes)?;
                }
                return Err(ReassembleError::Code("credential_record_too_large"));
            }
            Ok(None)
        }
    }
}

#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub(super) enum ReassembleError<E> {
    Store(E),
    Code(&'static str),
}

fn append_bounded<E>(
    dst: &mut Vec<u8>,
    part: &[u8],
    max_bytes: usize,
) -> std::result::Result<(), ReassembleError<E>> {
    if dst.len().saturating_add(part.len()) > max_bytes {
        return Err(ReassembleError::Code("credential_record_too_large"));
    }
    dst.extend_from_slice(part);
    Ok(())
}

fn collect_envelope_chunks<E, F>(
    base_target: &str,
    mut assembled: String,
    mut has_next: bool,
    mut idx: usize,
    mut locked_sep: Option<char>,
    fetch_raw: &mut F,
) -> std::result::Result<Option<Vec<u8>>, ReassembleError<E>>
where
    F: FnMut(&str) -> std::result::Result<Option<Vec<u8>>, E>,
{
    let max_bytes = crate::credentials::MAX_RECORD_BYTES;
    if assembled.len() > max_bytes {
        return Err(ReassembleError::Code("credential_record_too_large"));
    }
    while has_next {
        if idx >= MAX_CREDENTIAL_CHUNKS {
            return Err(ReassembleError::Code("credential_record_too_large"));
        }
        let chunk_raw = if let Some(sep) = locked_sep {
            fetch_raw(&format!("{base_target}{sep}{idx}")).map_err(ReassembleError::Store)?
        } else {
            let mut found = None;
            for sep in ['-', '/', ':'] {
                if let Some(bytes) =
                    fetch_raw(&format!("{base_target}{sep}{idx}")).map_err(ReassembleError::Store)?
                {
                    locked_sep = Some(sep);
                    found = Some(bytes);
                    break;
                }
            }
            found
        };
        let Some(raw) = chunk_raw else {
            return Err(ReassembleError::Code("credential_record_unreadable"));
        };
        let Some((part, next)) = parse_keytar_chunk_envelope(&raw) else {
            return Err(ReassembleError::Code("credential_record_unreadable"));
        };
        if assembled.len().saturating_add(part.len()) > max_bytes {
            return Err(ReassembleError::Code("credential_record_too_large"));
        }
        assembled.push_str(&part);
        has_next = next;
        idx += 1;
    }
    Ok(Some(assembled.into_bytes()))
}

/// Group enumerated wildcard targets by logical base account so continuation chunks
/// (whose `LastWritten` timestamp is >= chunk 0) collapse onto their base target
/// instead of being mistaken for standalone credentials.
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
pub(super) fn select_newest_wildcard_base_target(
    service: &str,
    entries: &[(String, u64)],
) -> Option<String> {
    let matching: Vec<(&str, u64)> = entries
        .iter()
        .filter(|(target, _)| matches_service_wildcard(target, service))
        .map(|(target, ts)| (target.as_str(), *ts))
        .collect();
    if matching.is_empty() {
        return None;
    }
    let known: HashSet<&str> = matching.iter().map(|(t, _)| *t).collect();
    let mut best_by_base: HashMap<String, u64> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for (target, ts) in matching {
        let base = logical_base_target(service, target, &known);
        if let Some(existing) = best_by_base.get_mut(&base) {
            if ts > *existing {
                *existing = ts;
            }
        } else {
            order.push(base.clone());
            best_by_base.insert(base, ts);
        }
    }

    let mut winner: Option<(String, u64)> = None;
    for base in order {
        let ts = best_by_base[&base];
        if winner.as_ref().is_none_or(|(_, best_ts)| ts >= *best_ts) {
            winner = Some((base, ts));
        }
    }
    winner.map(|(base, _)| base)
}

fn logical_base_target(service: &str, target: &str, known: &HashSet<&str>) -> String {
    if let Some((idx, sep)) = target
        .char_indices()
        .rev()
        .find(|&(_, ch)| matches!(ch, '/' | ':' | '-'))
    {
        let prefix = &target[..idx];
        let suffix = &target[idx + sep.len_utf8()..];
        if !suffix.is_empty()
            && suffix.bytes().all(|b| b.is_ascii_digit())
            && matches_service_wildcard(prefix, service)
        {
            if suffix == "0" && matches!(sep, '/' | ':') && !known.contains(prefix) {
                return prefix.to_owned();
            }
            let zero_slash = format!("{prefix}/0");
            let zero_colon = format!("{prefix}:0");
            if known.contains(prefix)
                || known.contains(zero_slash.as_str())
                || known.contains(zero_colon.as_str())
            {
                return prefix.to_owned();
            }
        }
    }
    target.to_owned()
}

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use core::ffi::c_void;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND, FILETIME};
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredEnumerateW, CredFree, CredReadW, CredWriteW, CREDENTIALW,
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };

    struct CredFreeGuard(*const c_void);

    impl Drop for CredFreeGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CredFree(self.0);
                }
            }
        }
    }

    fn to_wide_nul(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn wide_ptr_to_string(ptr: *const u16) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        let mut len = 0usize;
        while *ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(ptr, len);
        String::from_utf16(slice).ok()
    }

    fn filetime_u64(ft: FILETIME) -> u64 {
        ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
    }

    unsafe fn extract_raw_blob(cred: &CREDENTIALW) -> Result<Vec<u8>> {
        let size = cred.CredentialBlobSize as usize;
        if size > crate::credentials::MAX_RECORD_BYTES {
            return Err(crate::credentials::error("credential_record_too_large"));
        }
        if size == 0 || cred.CredentialBlob.is_null() {
            return Ok(Vec::new());
        }
        Ok(std::slice::from_raw_parts(cred.CredentialBlob, size).to_vec())
    }

    fn cred_read_raw_target(target_name: &str) -> Result<Option<(Vec<u8>, Option<String>)>> {
        let wide_target = to_wide_nul(target_name);
        let mut cred_ptr: *mut CREDENTIALW = null_mut();
        let ok = unsafe {
            CredReadW(
                wide_target.as_ptr(),
                CRED_TYPE_GENERIC,
                0,
                &mut cred_ptr,
            )
        };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_NOT_FOUND {
                return Ok(None);
            }
            return Err(NativeError::new(
                "credential_keychain_denied",
                format!("Win32 CredReadW error {err}"),
            ));
        }
        let _guard = CredFreeGuard(cred_ptr as *const c_void);
        if cred_ptr.is_null() {
            return Ok(None);
        }
        unsafe {
            let cred = &*cred_ptr;
            let blob = extract_raw_blob(cred)?;
            let user_name = wide_ptr_to_string(cred.UserName);
            Ok(Some((blob, user_name)))
        }
    }

    fn read_reassembled_target(
        target_name: &str,
        preserve_raw_bytes: bool,
    ) -> Result<Option<Vec<u8>>> {
        reassemble_credential_target(target_name, preserve_raw_bytes, |key| {
            Ok(cred_read_raw_target(key)?.map(|(bytes, _)| bytes))
        })
        .map_err(|err| match err {
            ReassembleError::Store(native_err) => native_err,
            ReassembleError::Code(code) => crate::credentials::error(code),
        })
    }

    pub(in crate::credentials) fn read_generic_password(
        service: &str,
        account: Option<&str>,
    ) -> Result<Option<Vec<u8>>> {
        if service.is_empty()
            || service.contains('\0')
            || account.is_some_and(|acc| acc.contains('\0'))
        {
            return Ok(None);
        }
        let preserve_raw = crate::credentials::is_product_keychain_service(service);

        if let Some(account) = account {
            for target in candidate_target_names(service, account) {
                if let Some(blob) = read_reassembled_target(&target, preserve_raw)? {
                    return Ok(Some(blob));
                }
            }
            if let Some((raw, user_name)) = cred_read_raw_target(service)? {
                if user_name.as_deref() == Some(account) {
                    let out = if preserve_raw {
                        raw
                    } else {
                        normalize_credential_blob(&raw).unwrap_or(raw)
                    };
                    return Ok(Some(out));
                }
            }
            return Ok(None);
        }

        if let Some(blob) = read_reassembled_target(service, preserve_raw)? {
            return Ok(Some(blob));
        }

        let mut enumerated: Vec<(String, u64)> = Vec::new();
        for filter in [
            format!("{service}:*"),
            format!("{service}/*"),
            format!("*.{service}"),
        ] {
            let wide_filter = to_wide_nul(&filter);
            let mut count = 0u32;
            let mut creds_ptr: *mut *mut CREDENTIALW = null_mut();
            let ok =
                unsafe { CredEnumerateW(wide_filter.as_ptr(), 0, &mut count, &mut creds_ptr) };
            if ok == 0 {
                let err = unsafe { GetLastError() };
                if err == ERROR_NOT_FOUND {
                    continue;
                }
                return Err(NativeError::new(
                    "credential_keychain_denied",
                    format!("Win32 CredEnumerateW error {err}"),
                ));
            }
            let _guard = CredFreeGuard(creds_ptr as *const c_void);
            if creds_ptr.is_null() || count == 0 {
                continue;
            }
            let entries = unsafe { std::slice::from_raw_parts(creds_ptr, count as usize) };
            for &entry_ptr in entries {
                if entry_ptr.is_null() {
                    continue;
                }
                unsafe {
                    let cred = &*entry_ptr;
                    if cred.Type != CRED_TYPE_GENERIC {
                        continue;
                    }
                    let Some(target) = wide_ptr_to_string(cred.TargetName) else {
                        continue;
                    };
                    if matches_service_wildcard(&target, service) {
                        enumerated.push((target, filetime_u64(cred.LastWritten)));
                    }
                }
            }
        }
        let Some(best_base) = select_newest_wildcard_base_target(service, &enumerated) else {
            return Ok(None);
        };
        read_reassembled_target(&best_base, preserve_raw)
    }

    fn write_single_target(target: &str, account: &str, chunk: &[u8]) -> Result<()> {
        let wide_target = to_wide_nul(target);
        let wide_user = to_wide_nul(account);
        let mut blob_copy = chunk.to_vec();
        let cred = CREDENTIALW {
            Flags: 0,
            Type: CRED_TYPE_GENERIC,
            TargetName: wide_target.as_ptr() as *mut u16,
            Comment: null_mut(),
            LastWritten: FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            },
            CredentialBlobSize: blob_copy.len() as u32,
            CredentialBlob: if blob_copy.is_empty() {
                null_mut()
            } else {
                blob_copy.as_mut_ptr()
            },
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: null_mut(),
            TargetAlias: null_mut(),
            UserName: wide_user.as_ptr() as *mut u16,
        };
        let ok = unsafe { CredWriteW(&cred, 0) };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            return Err(NativeError::new(
                "credential_keychain_denied",
                format!("Win32 CredWriteW error {err}"),
            ));
        }
        Ok(())
    }

    fn delete_overflow_chunks(base_target: &str) -> Result<()> {
        for idx in 1..MAX_CREDENTIAL_CHUNKS {
            let chunk_target = format!("{base_target}/{idx}");
            let wide_target = to_wide_nul(&chunk_target);
            let ok = unsafe { CredDeleteW(wide_target.as_ptr(), CRED_TYPE_GENERIC, 0) };
            if ok == 0 {
                let err = unsafe { GetLastError() };
                if err == ERROR_NOT_FOUND {
                    break;
                }
                return Err(NativeError::new(
                    "credential_keychain_denied",
                    format!("Win32 CredDeleteW error {err}"),
                ));
            }
        }
        Ok(())
    }

    pub(in crate::credentials) fn write_generic_password(
        service: &str,
        account: &str,
        bytes: &[u8],
    ) -> Result<()> {
        if !crate::credentials::is_product_keychain_service(service) {
            return Err(crate::credentials::error("INVALID_KEYCHAIN_SERVICE"));
        }
        if service.contains('\0') || account.is_empty() || account.contains('\0') {
            return Err(crate::credentials::error("INVALID_KEYCHAIN_ACCOUNT"));
        }
        if bytes.len() > crate::credentials::MAX_RECORD_BYTES {
            return Err(crate::credentials::error("credential_record_too_large"));
        }
        let chunks: Vec<&[u8]> = if bytes.is_empty() {
            vec![&[]]
        } else {
            bytes.chunks(WINCRED_MAX_BLOB_BYTES).collect()
        };
        if chunks.len() > MAX_CREDENTIAL_CHUNKS {
            return Err(crate::credentials::error("credential_record_too_large"));
        }

        let base_target = format!("{service}:{account}");
        delete_overflow_chunks(&base_target)?;
        for (idx, chunk) in chunks.into_iter().enumerate() {
            let target = if idx == 0 {
                base_target.clone()
            } else {
                format!("{base_target}/{idx}")
            };
            write_single_target(&target, account, chunk)?;
        }
        Ok(())
    }

    pub(in crate::credentials) fn delete_generic_password(
        service: &str,
        account: &str,
    ) -> Result<()> {
        if !crate::credentials::is_product_keychain_service(service) {
            return Err(crate::credentials::error("INVALID_KEYCHAIN_SERVICE"));
        }
        if service.contains('\0') || account.is_empty() || account.contains('\0') {
            return Err(crate::credentials::error("INVALID_KEYCHAIN_ACCOUNT"));
        }
        for target in candidate_target_names(service, account) {
            delete_overflow_chunks(&target)?;
            let wide_target = to_wide_nul(&target);
            let ok = unsafe { CredDeleteW(wide_target.as_ptr(), CRED_TYPE_GENERIC, 0) };
            if ok == 0 {
                let err = unsafe { GetLastError() };
                if err != ERROR_NOT_FOUND {
                    return Err(NativeError::new(
                        "credential_keychain_denied",
                        format!("Win32 CredDeleteW error {err}"),
                    ));
                }
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
pub(super) use imp::{delete_generic_password, read_generic_password, write_generic_password};

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn target_candidates_cover_wincred_keytar_and_keyring_conventions() {
        assert_eq!(
            candidate_target_names("gemini", "antigravity"),
            [
                "gemini:antigravity",
                "gemini/antigravity",
                "antigravity.gemini"
            ]
        );
        assert!(matches_service_wildcard(
            "Claude Code-credentials",
            "Claude Code-credentials"
        ));
        assert!(matches_service_wildcard(
            "Claude Code-credentials:default",
            "Claude Code-credentials"
        ));
        assert!(matches_service_wildcard(
            "Claude Code-credentials/default",
            "Claude Code-credentials"
        ));
        assert!(matches_service_wildcard(
            "default.Claude Code-credentials",
            "Claude Code-credentials"
        ));
        assert!(!matches_service_wildcard(
            ".Claude Code-credentials",
            "Claude Code-credentials"
        ));
        assert!(!matches_service_wildcard(
            "Claude Code-credentials-extra:default",
            "Claude Code-credentials"
        ));
    }

    #[test]
    fn decodes_utf8_bom_nul_terminated_utf16_and_macos_parity_vectors() {
        // Parity vectors shared with macos_keychain tests:
        assert_eq!(decode_secret_text(b"").as_deref(), Some(""));
        assert_eq!(
            decode_secret_text(b"go-keyring-base64:eyJ0b2tlbiI6MX0=").as_deref(),
            Some("go-keyring-base64:eyJ0b2tlbiI6MX0=")
        );
        assert_eq!(
            decode_secret_text(b"0123456789abcdef0123456789abcdef").as_deref(),
            Some("0123456789abcdef0123456789abcdef")
        );
        assert_eq!(
            decode_secret_text(b"hello\"world").as_deref(),
            Some("hello\"world")
        );
        assert_eq!(decode_secret_text(b"0x").as_deref(), Some("0x"));
        assert_eq!(
            decode_secret_text(&[0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef]),
            None
        );
        // Binary bytes containing an interior zero byte with a control byte must not
        // be misclassified as BOM-less UTF-16 text.
        assert_eq!(decode_secret_text(&[0x01, 0x00, 0x89, 0xab]), None);

        let multiline_cjk =
            "{\n  \"claudeAiOauth\": {\"accessToken\": \"sk-ant-oat01-fixture\"},\n  \"displayName\": \"小梅\"\n}";
        assert_eq!(
            decode_secret_text(multiline_cjk.as_bytes()).as_deref(),
            Some(multiline_cjk)
        );
        let multiline_utf16le: Vec<u8> = multiline_cjk
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        assert_eq!(
            decode_secret_text(&multiline_utf16le).as_deref(),
            Some(multiline_cjk)
        );

        let json = r#"{"token":{"access_token":"ya29.fixture","refresh_token":"1//fixture"},"auth_method":"consumer","id_token_email":"user@example.test"}"#;
        assert_eq!(decode_secret_text(json.as_bytes()).as_deref(), Some(json));

        let mut nul_terminated = json.as_bytes().to_vec();
        nul_terminated.push(0);
        assert_eq!(
            decode_secret_text(&nul_terminated).as_deref(),
            Some(json)
        );

        let mut utf8_bom = vec![0xEF, 0xBB, 0xBF];
        utf8_bom.extend_from_slice(json.as_bytes());
        assert_eq!(decode_secret_text(&utf8_bom).as_deref(), Some(json));

        // UTF-16LE with trailing wide NUL and BOM.
        let utf16le: Vec<u8> = json.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let mut utf16le_bom = vec![0xFF, 0xFE];
        utf16le_bom.extend_from_slice(&utf16le);
        utf16le_bom.extend_from_slice(&[0x00, 0x00]);
        assert_eq!(decode_secret_text(&utf16le_bom).as_deref(), Some(json));

        // UTF-16BE with BOM.
        let mut utf16be_bom = vec![0xFE, 0xFF];
        utf16be_bom.extend(json.encode_utf16().flat_map(u16::to_be_bytes));
        assert_eq!(decode_secret_text(&utf16be_bom).as_deref(), Some(json));

        // Corrupt bytes must fail decoding rather than silently lossy-replacing.
        assert_eq!(decode_secret_text(&[0xFF]), None);
        assert_eq!(decode_secret_text(&[0xFF, 0xFE, 0x00, 0xD8]), None);
    }

    #[test]
    fn reassembles_keytar_json_envelopes_and_raw_multibyte_chunks() {
        // 1. `keytar` / Electron `ChunkedPasswordStorage` JSON envelopes (`-1`, `-2`, ...),
        //    including chunks stored as UTF-16LE wide strings.
        let full_secret = json!({
            "claudeAiOauth": {
                "accessToken": "sk-ant-oat01-".to_owned() + &"a".repeat(3200),
                "refreshToken": "sk-ant-ort01-".to_owned() + &"r".repeat(1800),
            },
            "displayName": "小梅"
        })
        .to_string();
        let chars: Vec<char> = full_secret.chars().collect();
        let c0: String = chars[..2000].iter().collect();
        let c1: String = chars[2000..4000].iter().collect();
        let c2: String = chars[4000..].iter().collect();

        let mut store: HashMap<String, Vec<u8>> = HashMap::new();
        let env0 = json!({"content": c0, "hasNextChunk": true}).to_string();
        let env1_utf16: Vec<u8> = json!({"content": c1, "hasNextChunk": true})
            .to_string()
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        let env2 = json!({"content": c2, "hasNextChunk": false}).to_string();
        store.insert("Claude Code-credentials/default".into(), env0.into_bytes());
        store.insert("Claude Code-credentials/default-1".into(), env1_utf16);
        store.insert("Claude Code-credentials/default-2".into(), env2.into_bytes());

        let assembled = reassemble_credential_target(
            "Claude Code-credentials/default",
            false,
            |key| Ok::<_, ()>(store.get(key).cloned()),
        )
        .unwrap()
        .unwrap();
        assert_eq!(String::from_utf8(assembled).unwrap(), full_secret);

        // Missing continuation chunk must fail closed instead of returning partial JSON.
        store.remove("Claude Code-credentials/default-2");
        assert_eq!(
            reassemble_credential_target("Claude Code-credentials/default", false, |key| {
                Ok::<_, ()>(store.get(key).cloned())
            }),
            Err(ReassembleError::Code("credential_record_unreadable"))
        );

        // 2. Raw 2560-byte chunks that split a 3-byte UTF-8 CJK character ("小" = E5 B0 8F)
        //    right across the chunk boundary.
        let prefix = "{\"pad\":\"".to_owned() + &"x".repeat(WINCRED_MAX_BLOB_BYTES - 10);
        let raw_doc = format!("{prefix}小梅\"}}");
        let raw_bytes = raw_doc.as_bytes();
        assert!(raw_bytes.len() > WINCRED_MAX_BLOB_BYTES);
        // Confirm chunk 0 alone is invalid UTF-8 because the 3-byte sequence is split.
        assert!(std::str::from_utf8(&raw_bytes[..WINCRED_MAX_BLOB_BYTES]).is_err());

        let mut raw_store: HashMap<String, Vec<u8>> = HashMap::new();
        raw_store.insert(
            "gemini:antigravity".into(),
            raw_bytes[..WINCRED_MAX_BLOB_BYTES].to_vec(),
        );
        raw_store.insert(
            "gemini:antigravity/1".into(),
            raw_bytes[WINCRED_MAX_BLOB_BYTES..].to_vec(),
        );
        let raw_assembled = reassemble_credential_target("gemini:antigravity", false, |key| {
            Ok::<_, ()>(raw_store.get(key).cloned())
        })
        .unwrap()
        .unwrap();
        assert_eq!(String::from_utf8(raw_assembled).unwrap(), raw_doc);

        // 3. Zero-indexed chunks (`{target}:0`, `{target}:1`) when no base entry exists.
        let mut zero_store: HashMap<String, Vec<u8>> = HashMap::new();
        let utf16_doc: Vec<u8> = raw_doc.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let mid = WINCRED_MAX_BLOB_BYTES;
        zero_store.insert("gemini:antigravity:0".into(), utf16_doc[..mid].to_vec());
        zero_store.insert("gemini:antigravity:1".into(), utf16_doc[mid..].to_vec());
        let zero_assembled = reassemble_credential_target("gemini:antigravity", false, |key| {
            Ok::<_, ()>(zero_store.get(key).cloned())
        })
        .unwrap()
        .unwrap();
        assert_eq!(String::from_utf8(zero_assembled).unwrap(), raw_doc);
    }

    #[test]
    fn wildcard_selection_collapses_continuation_chunks_onto_base_target() {
        // Chunk 2 has a newer timestamp than chunk 0, yet the base target must win.
        let entries = vec![
            ("Claude Code-credentials/older".to_owned(), 100),
            ("Claude Code-credentials/default".to_owned(), 200),
            ("Claude Code-credentials/default-1".to_owned(), 201),
            ("Claude Code-credentials/default-2".to_owned(), 202),
        ];
        assert_eq!(
            select_newest_wildcard_base_target("Claude Code-credentials", &entries).as_deref(),
            Some("Claude Code-credentials/default")
        );

        // A standalone account ending in `-1` without a sibling base target is NOT stripped.
        let standalone = vec![("Claude Code-credentials/team-1".to_owned(), 300)];
        assert_eq!(
            select_newest_wildcard_base_target("Claude Code-credentials", &standalone).as_deref(),
            Some("Claude Code-credentials/team-1")
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_credman_roundtrips_single_and_multichunk_product_entries_and_refuses_foreign_writes()
    {
        // Foreign namespaces are strictly read-only in every session type.
        assert_eq!(
            write_generic_password("gemini", "antigravity", b"{}")
                .unwrap_err()
                .code,
            "INVALID_KEYCHAIN_SERVICE"
        );
        assert_eq!(
            delete_generic_password("gemini", "antigravity")
                .unwrap_err()
                .code,
            "INVALID_KEYCHAIN_SERVICE"
        );

        let service = format!("agent-engine-wintest{}", std::process::id());
        let account = "slot";
        struct Cleanup(String, String);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = delete_generic_password(&self.0, &self.1);
            }
        }
        let _cleanup = Cleanup(service.clone(), account.into());

        match read_generic_password(&service, Some(account)) {
            Ok(None) => {}
            Ok(Some(_)) => panic!("unexpected pre-existing test credential"),
            // Non-interactive S4U / OpenSSH public-key sessions have no Win32 Credential
            // Manager logon set (ERROR_NO_SUCH_LOGON_SESSION = 1312) and must surface a
            // clean `credential_keychain_denied` verdict instead of crashing.
            Err(err)
                if err.code == "credential_keychain_denied" && err.message.contains("1312") =>
            {
                return;
            }
            Err(err) => panic!("unexpected CredReadW error: {err:?}"),
        }

        // 1. Multi-chunk payload (> 2560 bytes) with CJK text across chunk boundaries.
        let large_payload = json!({
            "token": "wincred-large-".to_owned() + &"z".repeat(6000),
            "displayName": "小梅"
        })
        .to_string()
        .into_bytes();
        assert!(large_payload.len() > WINCRED_MAX_BLOB_BYTES * 2);
        write_generic_password(&service, account, &large_payload).unwrap();
        assert_eq!(
            read_generic_password(&service, Some(account))
                .unwrap()
                .as_deref(),
            Some(large_payload.as_slice())
        );
        assert_eq!(
            read_generic_password(&service, None).unwrap().as_deref(),
            Some(large_payload.as_slice())
        );

        // 2. Overwriting with a small single-chunk payload must purge prior overflow chunks.
        let small_payload = br#"{"token":"wincred-small"}"#;
        write_generic_password(&service, account, small_payload).unwrap();
        assert_eq!(
            read_generic_password(&service, Some(account))
                .unwrap()
                .as_deref(),
            Some(&small_payload[..])
        );

        delete_generic_password(&service, account).unwrap();
        assert_eq!(read_generic_password(&service, Some(account)).unwrap(), None);
    }
}
