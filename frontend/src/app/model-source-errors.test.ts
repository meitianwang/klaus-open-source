import { describe, expect, test } from 'bun:test'
import { AUTH_ERROR_KEYS, knownModelSourceErrorText } from './model-source-errors'
import { I18N } from '../i18n/messages'

const WINDOWS_CREDENTIAL_CODES = [
  'windows_credential_operation_failed',
  'windows_credential_encryption_unavailable',
  'windows_credential_encryption_failed',
  'windows_credentials_decryption_failed',
  'windows_credentials_legacy_key_required',
  'windows_credentials_key_conflict',
  'windows_legacy_plaintext_proof_invalid',
  'windows_legacy_plaintext_credential_invalid',
  'windows_credential_migration_journal_required',
  'windows_credential_migration_prepare_failed',
  'windows_credential_migration_commit_pending',
  'windows_dpapi_credentials_not_migrated',
  'credential_file_write_failed',
  'credential_operation_outcome_unknown',
  'invalid_claude_credential',
] as const

describe('model-source-errors Windows credential mappings', () => {
  test('every Windows credential error code maps to localized en and zh messages', () => {
    const ttEn = (key: string) => I18N.en[key] ?? key
    const ttZh = (key: string) => I18N.zh[key] ?? key

    for (const code of WINDOWS_CREDENTIAL_CODES) {
      const key = AUTH_ERROR_KEYS[code]
      expect(key).toBeTruthy()
      const en = knownModelSourceErrorText(code, ttEn, 'subscription')
      const zh = knownModelSourceErrorText(code, ttZh, 'subscription')
      expect(en).toBeTruthy()
      expect(zh).toBeTruthy()
      expect(en).not.toBe(key)
      expect(zh).not.toBe(key)
      expect(en).not.toBe(code)
      expect(zh).not.toBe(code)
    }
  })
})
