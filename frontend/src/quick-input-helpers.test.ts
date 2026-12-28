import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'bun:test'
import {
  DoubleEscapeTracker,
  QuickInputHistory,
  TIER2_CONTINUOUS_SILENCE_MS,
  VoiceEndpointDetector,
  computeWaveformBars,
  formatPillWaveformLevels,
  formatQuickInputSubmitError,
  formatShortcutBadge,
  formatTurnReceiptSummary,
  playVoiceCue,
  readCompanionInputMode,
  readSoundMuted,
  resolveAutoVoiceFallback,
  shouldAutoRelistenTier2,
  shouldAutoStartCompanionVoice,
  shouldAutoSubmitVoiceTranscript,
  shouldCancelVoiceOnKeydown,
  shouldDismissReceiptOnVoiceActivity,
  shouldHideOnBlur,
  shouldSpeakBrowserTtsSummary,
  writeCompanionInputMode,
  writeSoundMuted,
} from './quick-input-helpers'

describe('quick-input-helpers (P1-2 / P2-5)', () => {
  test('QuickInputHistory enforces cap, moves duplicates to front, and preserves drafts across ArrowUp/ArrowDown', () => {
    const history = new QuickInputHistory('test', undefined, 3)
    expect(history.previous('draft')).toBeNull()
    history.record('first')
    history.record('first')
    history.record('second')
    history.record('third')
    history.record('fourth')
    // Newest first, capped at 3.
    expect(history.list()).toEqual(['fourth', 'third', 'second'])

    expect(history.previous('my current draft')).toBe('fourth')
    expect(history.previous('ignored')).toBe('third')
    expect(history.previous('ignored')).toBe('second')
    // Clamped at oldest entry.
    expect(history.previous('ignored')).toBe('second')
    expect(history.next()).toBe('third')
    expect(history.next()).toBe('fourth')
    // Stepping past newest restores the exact unsent draft.
    expect(history.next()).toBe('my current draft')
    expect(history.next()).toBeNull()
  })

  test('computeWaveformBars maps silence to low floor and loud audio to high bars', () => {
    const silent = new Uint8Array(64).fill(128)
    const silentBars = computeWaveformBars(silent, 12)
    expect(silentBars.length).toBe(12)
    expect(silentBars.every(v => v <= 0.25)).toBe(true)

    const loud = new Uint8Array(64)
    for (let i = 0; i < loud.length; i++) loud[i] = i % 2 === 0 ? 255 : 0
    const loudBars = computeWaveformBars(loud, 12)
    expect(loudBars.length).toBe(12)
    expect(loudBars.every(v => v >= 0.8)).toBe(true)
  })

  test('playVoiceCue returns false when muted and never throws without Web Audio', () => {
    expect(playVoiceCue('start', true)).toBe(false)
    expect(playVoiceCue('end', false)).toBe(false)
  })

  test('readSoundMuted and writeSoundMuted persist mute state via StorageLike', () => {
    const store = new Map<string, string>()
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
    }
    expect(readSoundMuted(storage)).toBe(false)
    writeSoundMuted(true, storage)
    expect(readSoundMuted(storage)).toBe(true)
    writeSoundMuted(false, storage)
    expect(readSoundMuted(storage)).toBe(false)
  })

  test('formatTurnReceiptSummary formats bilingual turn receipts', () => {
    const receipt = {
      sessionId: 's1',
      completedAt: '2026-12-27T10:00:00.000Z',
      stepCount: 4,
      totalDurationMs: 1850,
      appName: 'Safari',
      steps: [],
    }
    expect(formatTurnReceiptSummary(receipt, 'zh')).toContain('4 步')
    expect(formatTurnReceiptSummary(receipt, 'zh')).toContain('Safari')
    expect(formatTurnReceiptSummary(receipt, 'en')).toContain('4 actions')
    expect(formatTurnReceiptSummary(receipt, 'en')).toContain('Safari')
  })

  const makeWave = (peak: number) => {
    const buf = new Uint8Array(32).fill(128)
    buf[0] = Math.min(255, Math.round(128 + peak * 128))
    return buf
  }

  test('VoiceEndpointDetector stops automatically after trailing silence once real speech occurs', () => {
    const vad = new VoiceEndpointDetector({
      speechThreshold: 0.045,
      minSpeechMs: 180,
      silenceStopMs: 1350,
      noSpeechTimeoutMs: 5500,
    })
    vad.reset(1000)
    // Initial brief click (< minSpeechMs) followed by silence does not trigger stop-speech.
    expect(vad.sample(makeWave(0.08), 1050, false)).toBe('continue')
    expect(vad.sample(makeWave(0.01), 1120, false)).toBe('continue')
    expect(vad.sample(makeWave(0.01), 2600, false)).toBe('continue')

    // Sustained speech (> 180ms) followed by 1350ms silence triggers stop-speech.
    expect(vad.sample(makeWave(0.12), 3000, false)).toBe('continue')
    expect(vad.sample(makeWave(0.11), 3250, true)).toBe('continue')
    expect(vad.sample(makeWave(0.01), 3300, true)).toBe('continue')
    expect(vad.sample(makeWave(0.01), 4500, true)).toBe('continue')
    expect(vad.sample(makeWave(0.01), 4650, true)).toBe('stop-speech')
  })

  test('VoiceEndpointDetector stops with stop-no-speech after sustained silence without audio or transcript', () => {
    const vad = new VoiceEndpointDetector({ noSpeechTimeoutMs: 5000 })
    vad.reset(100)
    expect(vad.sample(makeWave(0.005), 4900, false)).toBe('continue')
    expect(vad.sample(makeWave(0.005), 5150, false)).toBe('stop-no-speech')
  })

  test('VoiceEndpointDetector arms trailing silence when partial transcript arrives even at low mic gain', () => {
    const vad = new VoiceEndpointDetector({ silenceStopMs: 1200 })
    vad.reset(0)
    expect(vad.sample(makeWave(0.01), 500, true)).toBe('continue')
    expect(vad.sample(makeWave(0.01), 1600, true)).toBe('continue')
    expect(vad.sample(makeWave(0.01), 1750, true)).toBe('stop-speech')
  })

  test('shouldAutoSubmitVoiceTranscript auto-submits only when input started empty and has no draft', () => {
    expect(shouldAutoSubmitVoiceTranscript({ inputWasEmptyAtStart: true, currentInputText: '' })).toBe(true)
    expect(shouldAutoSubmitVoiceTranscript({ inputWasEmptyAtStart: true, currentInputText: '   ' })).toBe(true)
    expect(shouldAutoSubmitVoiceTranscript({ inputWasEmptyAtStart: false, currentInputText: '草稿' })).toBe(false)
    expect(shouldAutoSubmitVoiceTranscript({ inputWasEmptyAtStart: true, currentInputText: '用户刚打字' })).toBe(false)
  })

  test('quick-input-main never calls blocking window.alert()', () => {
    const source = readFileSync(fileURLToPath(new URL('./quick-input-main.ts', import.meta.url)), 'utf8')
    expect(source).not.toMatch(/\balert\s*\(/)
  })

  test('shouldAutoStartCompanionVoice enables hands-free voice on open unless text-locked, suppressed, or drafting', () => {
    expect(shouldAutoStartCompanionVoice({
      companionEnabled: true,
      preferTextMode: false,
      hasDraftText: false,
      voiceState: 'idle',
      autoVoiceSuppressed: false,
    })).toBe(true)

    expect(shouldAutoStartCompanionVoice({
      companionEnabled: false,
      preferTextMode: false,
      hasDraftText: false,
      voiceState: 'idle',
      autoVoiceSuppressed: false,
    })).toBe(false)

    expect(shouldAutoStartCompanionVoice({
      companionEnabled: true,
      preferTextMode: true,
      hasDraftText: false,
      voiceState: 'idle',
      autoVoiceSuppressed: false,
    })).toBe(false)

    expect(shouldAutoStartCompanionVoice({
      companionEnabled: true,
      preferTextMode: false,
      hasDraftText: true,
      voiceState: 'idle',
      autoVoiceSuppressed: false,
    })).toBe(false)

    expect(shouldAutoStartCompanionVoice({
      companionEnabled: true,
      preferTextMode: false,
      hasDraftText: false,
      voiceState: 'idle',
      autoVoiceSuppressed: true,
    })).toBe(false)
  })

  test('shouldCancelVoiceOnKeydown cancels voice on direct typing or IME without blocking shortcuts', () => {
    expect(shouldCancelVoiceOnKeydown({ key: 'a' })).toBe(true)
    expect(shouldCancelVoiceOnKeydown({ key: '打开' })).toBe(false)
    expect(shouldCancelVoiceOnKeydown({ key: 'Process' })).toBe(true)
    expect(shouldCancelVoiceOnKeydown({ key: 'Unidentified', isComposing: true })).toBe(true)
    expect(shouldCancelVoiceOnKeydown({ key: 'Backspace' })).toBe(true)
    expect(shouldCancelVoiceOnKeydown({ key: 'd', metaKey: true })).toBe(false)
    expect(shouldCancelVoiceOnKeydown({ key: 'd', ctrlKey: true })).toBe(false)
    expect(shouldCancelVoiceOnKeydown({ key: 'Escape' })).toBe(false)
    expect(shouldCancelVoiceOnKeydown({ key: 'Enter' })).toBe(false)
  })

  test('resolveAutoVoiceFallback warns gently once on auto-start failure and suppresses nagging loops', () => {
    expect(resolveAutoVoiceFallback({ autoStarted: true, alreadyNotified: false })).toEqual({
      suppressFutureAutoStart: true,
      showNotice: true,
      tone: 'warn',
    })
    expect(resolveAutoVoiceFallback({ autoStarted: true, alreadyNotified: true })).toEqual({
      suppressFutureAutoStart: true,
      showNotice: false,
      tone: 'warn',
    })
    expect(resolveAutoVoiceFallback({ autoStarted: false, alreadyNotified: true })).toEqual({
      suppressFutureAutoStart: false,
      showNotice: true,
      tone: 'error',
    })
  })

  test('formatQuickInputSubmitError never renders opaque quick-input-failed and preserves actionable host errors', () => {
    const labels = { submitFailed: '发送失败', unconfirmed: '请去主窗口确认' }
    expect(formatQuickInputSubmitError('quick-input-failed', 'zh', labels)).not.toContain('quick-input-failed')
    expect(formatQuickInputSubmitError('模型源登录已失效，请在「设置 → 模型」重新登录或切换', 'zh', labels)).toBe('模型源登录已失效，请在「设置 → 模型」重新登录或切换')
    expect(formatQuickInputSubmitError('quick-input-submission-unconfirmed', 'zh', labels)).toBe('请去主窗口确认')
    expect(formatQuickInputSubmitError('model quota exceeded', 'en', { submitFailed: 'Could not send', unconfirmed: 'Check main window' })).toBe('Could not send: model quota exceeded')
  })

  test('readCompanionInputMode and writeCompanionInputMode remember input preference cleanly', () => {
    const store = new Map<string, string>()
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
    }
    expect(readCompanionInputMode(storage)).toBe('voiceWithEditor')
    writeCompanionInputMode('text', storage)
    expect(readCompanionInputMode(storage)).toBe('text')
    writeCompanionInputMode('voice', storage)
    expect(readCompanionInputMode(storage)).toBe('voice')
    store.set('klaus:screen-companion-input-mode:v1', 'invalid')
    expect(readCompanionInputMode(storage)).toBe('voiceWithEditor')
  })

  test('DoubleEscapeTracker detects rapid double-Esc emergency stop and resets after window expiry', () => {
    const tracker = new DoubleEscapeTracker(450)
    expect(tracker.press(1000)).toBe('single')
    expect(tracker.press(1350)).toBe('double')
    // Next press after double starts a fresh pair.
    expect(tracker.press(1500)).toBe('single')
    // Expired window returns single again.
    expect(tracker.press(2100)).toBe('single')
    tracker.reset()
    expect(tracker.press(2200)).toBe('single')
  })

  test('formatShortcutBadge formats macOS and Windows shortcuts accurately', () => {
    expect(formatShortcutBadge('Alt+Space', true)).toBe('⌥Space')
    expect(formatShortcutBadge('CommandOrControl+Shift+.', true)).toBe('⌘⇧.')
    expect(formatShortcutBadge('Alt+Space', false)).toBe('Alt+Space')
    expect(formatShortcutBadge('CommandOrControl+Shift+.', false)).toBe('Ctrl+Shift+.')
  })

  test('shouldHideOnBlur keeps orb, collapsed capsule, active companion, realtime voice, and visible receipts pinned', () => {
    expect(shouldHideOnBlur({ form: 'orb', isCompanionActive: false, hasReceipt: false })).toBe(false)
    expect(shouldHideOnBlur({ form: 'collapsed', isCompanionActive: false, hasReceipt: false })).toBe(false)
    expect(shouldHideOnBlur({ form: 'expanded', isCompanionActive: true, hasReceipt: false })).toBe(false)
    expect(shouldHideOnBlur({ form: 'expanded', isCompanionActive: false, hasReceipt: true })).toBe(false)
    expect(shouldHideOnBlur({ form: 'expanded', isCompanionActive: false, hasReceipt: false, isRealtimeActive: true })).toBe(false)
    expect(shouldHideOnBlur({ form: 'expanded', isCompanionActive: false, hasReceipt: false, isRealtimeActive: false })).toBe(true)
  })

  test('full-duplex continuous voice helpers handle receipt dismissal, Tier 2 700ms relisten, TTS suppression, and pill waveforms', () => {
    expect(TIER2_CONTINUOUS_SILENCE_MS).toBe(700)
    expect(shouldDismissReceiptOnVoiceActivity({ hasReceipt: true, speechStarted: true })).toBe(true)
    expect(shouldDismissReceiptOnVoiceActivity({ hasReceipt: true, userTranscriptDelta: true })).toBe(true)
    expect(shouldDismissReceiptOnVoiceActivity({ hasReceipt: true, isControlling: true })).toBe(true)
    expect(shouldDismissReceiptOnVoiceActivity({ hasReceipt: false, speechStarted: true })).toBe(false)
    expect(shouldDismissReceiptOnVoiceActivity({ hasReceipt: true })).toBe(false)

    expect(shouldAutoRelistenTier2({ tier2ContinuousActive: true, preferTextMode: false, autoVoiceSuppressed: false, islandVisible: true })).toBe(true)
    expect(shouldAutoRelistenTier2({ tier2ContinuousActive: false, preferTextMode: false, autoVoiceSuppressed: false, islandVisible: true })).toBe(false)
    expect(shouldAutoRelistenTier2({ tier2ContinuousActive: true, preferTextMode: true, autoVoiceSuppressed: false, islandVisible: true })).toBe(false)
    expect(shouldAutoRelistenTier2({ tier2ContinuousActive: true, preferTextMode: false, autoVoiceSuppressed: false, islandVisible: false })).toBe(false)

    expect(shouldSpeakBrowserTtsSummary({ ttsEnabled: true, hasSummary: true, isRealtimeActive: true })).toBe(false)
    expect(shouldSpeakBrowserTtsSummary({ ttsEnabled: true, hasSummary: true, isRealtimeActive: false })).toBe(true)
    expect(shouldSpeakBrowserTtsSummary({ ttsEnabled: false, hasSummary: true, isRealtimeActive: false })).toBe(false)

    const quiet = formatPillWaveformLevels(0, 0, undefined, 5)
    expect(quiet).toHaveLength(5)
    expect(quiet.every(v => v >= 0.18 && v <= 1)).toBe(true)
    const loud = formatPillWaveformLevels(0.55, 0.4, [0.5, 0.8, 0.6, 0.4], 5)
    expect(loud.some((v, idx) => v > quiet[idx]!)).toBe(true)
  })
})
