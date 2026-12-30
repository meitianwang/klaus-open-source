import { VoiceSessionCapture, type PcmCaptureHandle } from './chat/voice-session-capture'
import { DictationPipeline } from './chat/voice-pipeline'
import { voiceErrorKey } from './chat/voice-errors'
import { VOICE_AUDIO_MAX_MS, isVoiceInputSource, type VoiceInputSource } from '../../shared/voice-input'
import { installTabFocusPolicy } from './app/tab-focus-policy'
import { PetRealtimeClient } from './pets/realtime-client'
import type { PetLiveVoiceState, PetVoiceEvent } from '../../contracts/desktop-pet-voice'
import { CompanionOrbController } from './companion-orb'
import startCueUrl from '../assets/companion-audio/start.m4a'
import endCueUrl from '../assets/companion-audio/end.m4a'
import confirmCueUrl from '../assets/companion-audio/confirm.m4a'
import pauseCueUrl from '../assets/companion-audio/pause.m4a'
import completeCueUrl from '../assets/companion-audio/complete.m4a'
import deadAirCueUrl from '../assets/companion-audio/dead-air.m4a'
import {
  DoubleEscapeTracker,
  QuickInputHistory,
  RealtimeReconnectController,
  TIER2_CONTINUOUS_SILENCE_MS,
  VoiceEndpointDetector,
  computeWaveformBars,
  extract12BandLogSpectrum,
  formatPillWaveformLevels,
  formatQuickInputSubmitError,
  formatShortcutBadge,
  formatTurnReceiptSummary,
  playVoiceCue,
  readCompanionInputMode,
  readSoundMuted,
  registerCompanionAudioAssets,
  resolveAutoVoiceFallback,
  shouldAutoRelistenTier2,
  shouldAutoStartCompanionVoice,
  shouldAutoSubmitVoiceTranscript,
  shouldCancelVoiceOnKeydown,
  shouldDismissReceiptOnVoiceActivity,
  shouldHideOnBlur,
  shouldSpeakBrowserTtsSummary,
  startDeadAirAmbient,
  stopDeadAirAmbient,
  writeCompanionInputMode,
  writeSoundMuted,
  type CompanionInputMode,
  type CompanionWaveformPreset,
  type IslandGlassForm,
  type QuickInputTurnReceipt,
  type VoiceEndpointDecision,
} from './quick-input-helpers'

registerCompanionAudioAssets({
  start: startCueUrl,
  end: endCueUrl,
  confirm: confirmCueUrl,
  pause: pauseCueUrl,
  complete: completeCueUrl,
  deadAir: deadAirCueUrl,
})

installTabFocusPolicy()

const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '')

// Vite inlines this page and its narrow bridge into quick-input.html.
const api = (window as any).klausQuickInput
const stageEl = document.getElementById('qi-stage') as HTMLElement | null
const orbBtn = document.getElementById('qi-orb') as HTMLButtonElement | null
const pillEl = document.getElementById('qi-pill') as HTMLElement | null
const pillExpandBtn = document.getElementById('qi-pill-expand') as HTMLButtonElement | null
const pillWaveformEl = document.getElementById('qi-pill-waveform') as HTMLElement | null
const pillWaveBars = pillWaveformEl ? Array.from(pillWaveformEl.querySelectorAll<HTMLElement>('.qi-pill-wave-bar')) : []
const pillLabelEl = document.getElementById('qi-pill-label') as HTMLElement | null
const pillMuteBtn = document.getElementById('qi-pill-mute') as HTMLButtonElement | null
const pillHangupBtn = document.getElementById('qi-pill-hangup') as HTMLButtonElement | null
const pillStopBtn = document.getElementById('qi-pill-stop') as HTMLButtonElement | null
const pillOrbBtn = document.getElementById('qi-pill-orb') as HTMLButtonElement | null
const pillCloseBtn = document.getElementById('qi-pill-close') as HTMLButtonElement | null
const voiceStatusEl = document.getElementById('qi-voice-status') as HTMLElement | null
const voiceStatusTextEl = document.getElementById('qi-voice-status-text') as HTMLElement | null
const btnHangup = document.getElementById('qi-btn-hangup') as HTMLButtonElement | null
const btnCollapse = document.getElementById('qi-btn-collapse') as HTMLButtonElement | null
const btnOrb = document.getElementById('qi-btn-orb') as HTMLButtonElement | null
const btnClose = document.getElementById('qi-btn-close') as HTMLButtonElement | null
const input = document.getElementById('qi-input') as HTMLInputElement
const logoEl = document.getElementById('qi-logo') as HTMLElement | null
const micBtn = document.getElementById('qi-mic') as HTMLButtonElement | null
const muteCueBtn = document.getElementById('qi-btn-mute-cue') as HTMLButtonElement | null
const waveformEl = document.getElementById('qi-waveform') as HTMLElement | null
const waveBars = waveformEl ? Array.from(waveformEl.querySelectorAll<HTMLElement>('.qi-wave-bar')) : []
const receiptEl = document.getElementById('qi-receipt') as HTMLElement | null
const activityPlatterEl = document.getElementById('qi-activity-platter') as HTMLElement | null
const activityPrimaryEl = document.getElementById('qi-activity-primary') as HTMLElement | null
const activityPrimaryLabelEl = document.getElementById('qi-activity-primary-label') as HTMLElement | null
const activityPrimaryMetaEl = document.getElementById('qi-activity-primary-meta') as HTMLElement | null
const activitySecondaryEl = document.getElementById('qi-activity-secondary') as HTMLElement | null
const activitySecondaryLabelEl = document.getElementById('qi-activity-secondary-label') as HTMLElement | null
const activitySecondaryMetaEl = document.getElementById('qi-activity-secondary-meta') as HTMLElement | null
const receiptSummaryEl = document.getElementById('qi-receipt-summary') as HTMLElement | null
const receiptAnswerEl = document.getElementById('qi-receipt-answer') as HTMLElement | null
const receiptStepsEl = document.getElementById('qi-receipt-steps') as HTMLElement | null
const receiptNotesPanelEl = document.getElementById('qi-receipt-notes-panel') as HTMLElement | null
const receiptFollowupBtn = document.getElementById('qi-receipt-followup') as HTMLButtonElement | null
const receiptUndoBtn = document.getElementById('qi-receipt-undo') as HTMLButtonElement | null
const receiptNotesBtn = document.getElementById('qi-receipt-notes') as HTMLButtonElement | null
const receiptToggleBtn = document.getElementById('qi-receipt-toggle') as HTMLButtonElement | null
const receiptDismissBtn = document.getElementById('qi-receipt-dismiss') as HTMLButtonElement | null
const orbCanvas = document.getElementById('qi-orb-canvas') as HTMLCanvasElement | null
const liveText = document.getElementById('qi-live-text')
const noticeEl = document.getElementById('qi-notice') as HTMLElement | null
const companionBar = document.getElementById('qi-companion-bar') as HTMLElement | null
const statusPill = document.getElementById('qi-status-pill') as HTMLElement | null
const statusText = document.getElementById('qi-status-text') as HTMLElement | null
const btnSpeed = document.getElementById('qi-btn-speed') as HTMLButtonElement | null
const btnPauseResume = document.getElementById('qi-btn-pause-resume') as HTMLButtonElement | null
const btnClearGuides = document.getElementById('qi-btn-clear-guides') as HTMLButtonElement | null
const btnStop = document.getElementById('qi-btn-stop') as HTMLButtonElement | null
let submitting = false, pageGeneration = 0, focusedOnce = false
let activationId: string | undefined
let noticeTimer: ReturnType<typeof setTimeout> | undefined
let receiptFadeTimer: ReturnType<typeof setTimeout> | undefined
let dismissedReceiptKey: string | undefined
let spokenReceiptKey: string | undefined
let receiptExpanded = false
let receiptNotesOpen = false
let receiptHovered = false
let orbAudioEnergy = 0
let realtimeMicLevel = 0
let realtimeOutputLevel = 0
let realtimeOutputBands: number[] = [0, 0, 0, 0]
let realtimeStateSyncedAtMs = 0
const REALTIME_PREFLIGHT_REUSE_TTL_MS = 30_000
let realtimeState: PetLiveVoiceState = {
  transport: 'webrtc',
  available: false,
  phase: 'inactive',
  generation: 0,
  microphoneMuted: false,
  speakerMuted: false,
  activity: 'inactive',
  transcript: [],
}
let tier2ContinuousActive = false
let tier2RelistenTimer: ReturnType<typeof setTimeout> | undefined
let lastRealtimeUserTranscriptId = ''
let islandVisible = true
let islandForm: IslandGlassForm = 'expanded'
let lastSubmittedSummary = ''
const storage = (() => { try { return localStorage } catch { return undefined } })()
let inputMode: CompanionInputMode = readCompanionInputMode(storage)
let preferTextMode = inputMode === 'text'
let autoVoiceSuppressed = false
let autoVoiceNoticeShown = false
const inputHistory = new QuickInputHistory('default', storage, 20)
let cueMuted = readSoundMuted(storage)
const doubleEscape = new DoubleEscapeTracker(450)

interface CompanionState {
  mode: 'new-conversation' | 'control-companion'
  sessionId?: string
  status?: 'controlling' | 'guiding' | 'paused'
  guideCount: number
  appName?: string
  activeStepLabel?: string
  pointerSpeed?: 'slow' | 'medium' | 'fast'
  keepActiveOnHide?: boolean
  companionEnabled?: boolean
  companionModelSpeed?: 'fast' | 'balanced' | 'deliberate'
  companionDefaultInput?: 'voice' | 'text'
  companionAutoVoice?: boolean
  companionSoundCue?: boolean
  companionTtsSummary?: boolean
  companionFocusLock?: boolean
  companionWaveformPreset?: CompanionWaveformPreset
  companionHaloBrightenMs?: number
  companionHaloDimMs?: number
  companionWaveformFallSpeed?: number
  summonShortcut?: string
  stopShortcut?: string
  preferredForm?: IslandGlassForm
  notes?: Array<{ id: string; title: string; preview: string; updatedAt: string }>
  lastReceipt?: QuickInputTurnReceipt
}
let companionState: CompanionState = { mode: 'new-conversation', guideCount: 0 }
let previousCompanionMode: 'new-conversation' | 'control-companion' = 'new-conversation'

const VOICE_KEY_LABEL = isMac ? '⌘D' : 'Ctrl+D'

const COPY = {
  en: {
    brandTitle: 'Screen Companion',
    realtimeLive: 'Listening',
    realtimeConnecting: 'Connecting…',
    realtimeSpeaking: 'Speaking',
    realtimeMuted: 'Muted',
    placeholder: 'Type a command…',
    voicePlaceholder: 'Speak or type…',
    companionPlaceholder: 'Speak or type…',
    listening: 'Listening',
    runningBackground: 'Working',
    doubleEscHint: 'Press Esc again to stop',
    autoVoiceFallback: `Microphone unavailable — typing mode active (${VOICE_KEY_LABEL} to retry)`,
    noSpeech: 'No speech detected — try speaking again.',
    followup: 'Follow up',
    undo: 'Undo',
    notes: 'Notes',
    details: 'Details',
    hideDetails: 'Hide',
    speedSlow: 'Slow',
    speedMedium: 'Medium',
    speedFast: 'Fast',
    muteCueLabel: 'Mute voice cue tone',
    unmuteCueLabel: 'Unmute voice cue tone',
    statusControlling: 'Working',
    statusGuiding: 'Guiding',
    statusPaused: 'Paused',
    pause: 'Pause',
    resume: 'Resume',
    clearGuides: 'Clear guides',
    stop: 'Stop',
    micDenied: 'Microphone access is denied. Grant it in System Settings, then try again.',
    noCreds: 'Custom voice input needs a transcription key in Settings → Model Sources or an account source in Settings → Voice.',
    failed: 'Transcription failed',
    submitFailed: 'Could not send',
    unconfirmed: 'Check the main Klaus window to confirm whether this message was sent.',
    tooLarge: 'The recording is too large.',
    sourceUnavailable: 'The selected voice input source is unavailable. Choose one in Settings → Voice.',
    sourceChanged: 'The voice input source changed. Start a new recording.',
    providerAuth: 'Sign in to the selected speech provider in Settings → Voice.',
    providerUsage: 'The selected speech provider reached its usage limit. Check allowance before retrying.',
    providerFailed: 'The selected speech provider could not transcribe this recording. Please retry.',
  },
  zh: {
    brandTitle: '屏幕协作',
    realtimeLive: '聆听中',
    realtimeConnecting: '连接中…',
    realtimeSpeaking: '播报中',
    realtimeMuted: '已静音',
    placeholder: '输入指令…',
    voicePlaceholder: '说话或打字…',
    companionPlaceholder: '说话或打字…',
    listening: '聆听中',
    runningBackground: '执行中',
    doubleEscHint: '再按一次 Esc 停止',
    autoVoiceFallback: `麦克风未就绪，已切换打字模式（按 ${VOICE_KEY_LABEL} 可重试语音）`,
    noSpeech: '没听清，请重试',
    followup: '继续追问',
    undo: '撤销',
    notes: '笔记',
    details: '步骤',
    hideDetails: '收起',
    speedSlow: '慢速',
    speedMedium: '中速',
    speedFast: '快速',
    muteCueLabel: '关闭提示音',
    unmuteCueLabel: '开启提示音',
    statusControlling: '执行中',
    statusGuiding: '屏幕标注',
    statusPaused: '已暂停',
    pause: '暂停',
    resume: '继续',
    clearGuides: '清标注',
    stop: '停止',
    micDenied: '麦克风权限未开启，请在系统设置中授权后重试。',
    noCreds: '自定义语音输入需要转写密钥，请在「设置 → 模型来源」或「设置 → 语音」中配置。',
    failed: '语音转写失败',
    submitFailed: '发送失败',
    unconfirmed: '请先在 Klaus 主窗口确认该消息是否已发送。',
    tooLarge: '录音时长过长。',
    sourceUnavailable: '所选语音输入来源不可用，请在「设置 → 语音」中切换。',
    sourceChanged: '语音输入来源已变更，请重新开始录音。',
    providerAuth: '请在「设置 → 语音」中登录所选语音服务。',
    providerUsage: '所选语音服务已达额度上限，请检查后重试。',
    providerFailed: '语音服务未能完成转写，请重试。',
  },
}

function voiceFailure(code: string): string {
  const key = voiceErrorKey(code), copy = COPY[lang]
  if (key === 'voice_source_unavailable') return copy.sourceUnavailable
  if (key === 'voice_source_changed') return copy.sourceChanged
  if (key === 'voice_provider_auth_required') return copy.providerAuth
  if (key === 'voice_provider_usage_limit') return copy.providerUsage
  if (key) return copy.providerFailed
  return `${copy.failed}: ${code}`
}

let lang: 'en' | 'zh' = 'en'
type NoticeTone = 'info' | 'warn' | 'error'

function hasVisibleNotice(): boolean {
  return Boolean(noticeEl && !noticeEl.hidden)
}

function hasVisibleReceipt(): boolean {
  return Boolean(receiptEl && !receiptEl.hidden)
}

function syncWindowGeometry() {
  void api?.setForm?.({
    form: islandForm,
    hasNotice: hasVisibleNotice(),
    hasReceipt: hasVisibleReceipt(),
  })?.catch?.(() => {})
}

function setIslandForm(next: IslandGlassForm, options?: { focusInput?: boolean }) {
  islandForm = next
  if (stageEl) stageEl.dataset.form = next
  syncWindowGeometry()
  ensureOrbAnimation()
  if (next === 'expanded' && options?.focusInput !== false) {
    requestAnimationFrame(() => input.focus())
  }
}

function scheduleReceiptAutoDismiss() {
  if (receiptFadeTimer) {
    clearTimeout(receiptFadeTimer)
    receiptFadeTimer = undefined
  }
  if (!hasVisibleReceipt() || receiptExpanded || receiptHovered) return
  receiptFadeTimer = setTimeout(() => {
    receiptFadeTimer = undefined
    if (receiptHovered || receiptExpanded) return
    dismissReceipt()
  }, 8500)
}

function dismissReceipt() {
  if (receiptFadeTimer) {
    clearTimeout(receiptFadeTimer)
    receiptFadeTimer = undefined
  }
  if (companionState.lastReceipt) {
    dismissedReceiptKey = `${companionState.lastReceipt.sessionId}:${companionState.lastReceipt.completedAt}`
  }
  receiptExpanded = false
  if (receiptEl) receiptEl.hidden = true
  if (receiptStepsEl) receiptStepsEl.hidden = true
  syncWindowGeometry()
}

function clearNotice() {
  if (noticeTimer) {
    clearTimeout(noticeTimer)
    noticeTimer = undefined
  }
  const wasVisible = hasVisibleNotice()
  if (noticeEl) {
    noticeEl.hidden = true
    noticeEl.textContent = ''
    delete noticeEl.dataset.tone
  }
  if (wasVisible) syncWindowGeometry()
}

/** Non-blocking detached inline notice pill beneath the island; never steals focus or spawns a modal dialog. */
function showNotice(text: string | undefined, tone: NoticeTone = 'info', durationMs?: number) {
  if (!noticeEl || !text) return
  if (noticeTimer) clearTimeout(noticeTimer)
  const wasHidden = noticeEl.hidden
  noticeEl.hidden = false
  noticeEl.dataset.tone = tone
  noticeEl.textContent = text
  if (wasHidden) syncWindowGeometry()
  const timeout = durationMs ?? (tone === 'error' ? 4800 : tone === 'warn' ? 3200 : 2500)
  noticeTimer = setTimeout(() => {
    noticeTimer = undefined
    if (noticeEl) {
      noticeEl.hidden = true
      noticeEl.textContent = ''
      delete noticeEl.dataset.tone
      syncWindowGeometry()
    }
  }, timeout)
}

function isRealtimeActive(): boolean {
  return realtimeState.phase === 'active' || realtimeState.phase === 'connecting'
}

function isAnyContinuousVoiceActive(): boolean {
  return isRealtimeActive() || tier2ContinuousActive || state === 'recording' || state === 'starting'
}

function updateLiveWaveforms(): void {
  const active = isAnyContinuousVoiceActive()
  if (pillWaveBars.length) {
    const levels = formatPillWaveformLevels(
      realtimeState.microphoneMuted ? 0 : Math.max(realtimeMicLevel, orbAudioEnergy),
      realtimeState.speakerMuted ? 0 : realtimeOutputLevel,
      realtimeOutputBands,
      pillWaveBars.length,
    )
    for (let i = 0; i < pillWaveBars.length; i++) {
      const pct = active ? (levels[i] ?? 0.2) : 0.2
      pillWaveBars[i]!.style.height = `${Math.max(3, Math.round(pct * 15))}px`
    }
  }
  if (isRealtimeActive() && waveBars.length && waveformEl) {
    const micEnergy = realtimeState.microphoneMuted ? 0 : realtimeMicLevel
    const speakerEnergy = realtimeState.speakerMuted ? 0 : realtimeOutputLevel
    const hasAudioActivity = realtimeState.activity === 'speaking' || micEnergy >= 0.025 || speakerEnergy >= 0.02
    waveformEl.hidden = !hasAudioActivity
    if (hasAudioActivity) {
      waveformEl.dataset.voice = realtimeState.microphoneMuted
        ? 'realtime-muted'
        : realtimeState.activity === 'speaking'
          ? 'realtime-speaking'
          : 'realtime-listening'
      const levels = waveBars.length === 12 && !realtimeState.speakerMuted && realtimeOutputLevel > 0.02
        ? lastRealtimeBands12
        : formatPillWaveformLevels(
            micEnergy,
            speakerEnergy,
            realtimeOutputBands,
            waveBars.length,
          )
      for (let i = 0; i < waveBars.length; i++) {
        const pct = levels[i] ?? 0.22
        waveBars[i]!.style.height = `${Math.max(4, Math.round(pct * 18))}px`
      }
    }
  } else if (waveformEl && state === 'recording') {
    waveformEl.hidden = false
    waveformEl.dataset.voice = 'recording'
  }
}

const orbController = orbCanvas
  ? new CompanionOrbController(orbCanvas, () => ({
      microphone: realtimeState.microphoneMuted ? 0 : Math.max(realtimeMicLevel, orbAudioEnergy),
      output: realtimeState.speakerMuted ? 0 : realtimeOutputLevel,
      outputBands: realtimeOutputBands,
      activity: isRealtimeActive()
        ? realtimeState.activity
        : state === 'recording'
          ? 'listening'
          : 'inactive',
      status: companionState.mode === 'control-companion' ? (companionState.status ?? 'controlling') : 'idle',
      muted: realtimeState.microphoneMuted,
      reducedMotion: typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true,
    }))
  : undefined

const reconnectController = new RealtimeReconnectController()
let realtimeUserEnded = false
let lastRealtimeBands12: number[] = Array(12).fill(0.16)
let lastRealtimeNoiseFloor = 12

const realtimeClient = api?.realtimeState && api?.negotiateRealtime && api?.endRealtime && api?.realtimeControl
  ? new PetRealtimeClient({
      enablePeerReservation: true,
      onReviewAudioChunk: chunk => {
        void api?.appendReviewAudio?.({
          ...chunk,
          sessionId: companionState.sessionId,
        }).catch(() => {})
      },
      transport: {
        state: () => api.realtimeState(),
        negotiate: value => api.negotiateRealtime(value),
        end: value => api.endRealtime(value),
        control: value => api.realtimeControl(value),
        appendAudio: api.realtimeAudio ? value => api.realtimeAudio(value) : undefined,
      },
      state: next => {
        const wasConnected = realtimeState.phase === 'active'
        realtimeState = next
        if (next.phase === 'active') {
          realtimeUserEnded = false
          reconnectController.reset()
        }
        if (next.phase === 'inactive') {
          realtimeMicLevel = 0
          realtimeOutputLevel = 0
          realtimeOutputBands = [0, 0, 0, 0]
          if (waveformEl && state === 'idle') waveformEl.hidden = true
          if (wasConnected && !realtimeUserEnded && !preferTextMode) {
            reconnectController.schedule({
              onTick: sec => {
                showNotice(
                  lang === 'zh' ? `语音连接断开，${sec} 秒后自动重连… 按 Esc 取消` : `Voice disconnected, reconnecting in ${sec}s… Esc to cancel`,
                  'warn',
                  1500,
                )
              },
              onReconnect: () => {
                void startContinuousVoice({ auto: true })
              },
              onExhausted: () => {
                showNotice(
                  lang === 'zh' ? '语音重连未成功，可继续打字或手动重试' : 'Voice reconnect failed — keep typing or retry',
                  'warn',
                  4000,
                )
              },
            })
          }
        }
        // Auto-collapse prior completion receipt when the user speaks turn 2 / turn 3.
        const latestUser = [...next.transcript].reverse().find(item => item.role === 'user' && item.text.trim().length > 0)
        const hasNewUserTranscript = Boolean(latestUser && latestUser.id !== lastRealtimeUserTranscriptId)
        if (latestUser) lastRealtimeUserTranscriptId = latestUser.id
        if (shouldDismissReceiptOnVoiceActivity({
          hasReceipt: hasVisibleReceipt(),
          userTranscriptDelta: hasNewUserTranscript,
          isControlling: companionState.mode === 'control-companion' && companionState.status === 'controlling',
        })) {
          dismissReceipt()
        }
        // Stream only non-empty live transcript text; avoid duplicating status words.
        const latest = next.transcript[next.transcript.length - 1]
        if (liveText && isRealtimeActive()) {
          if (latest?.text?.trim()) {
            liveText.hidden = false
            liveText.textContent = latest.text.trim()
            liveText.scrollTop = liveText.scrollHeight
          } else {
            liveText.hidden = true
            liveText.textContent = ''
          }
        } else if (liveText && state === 'idle') {
          liveText.hidden = true
          liveText.textContent = ''
        }
        renderCompanion()
        updateLiveWaveforms()
      },
      error: failure => {
        const msg = failure.message || String(failure)
        showNotice(msg, 'warn', 3500)
        renderCompanion()
      },
      level: value => {
        realtimeMicLevel = value
        updateLiveWaveforms()
      },
      inputBins: bins => {
        if (realtimeState.activity !== 'speaking') {
          const spec = extract12BandLogSpectrum(bins, {
            preset: companionState.companionWaveformPreset ?? 'balanced',
            prevBands: lastRealtimeBands12,
            noiseFloor: lastRealtimeNoiseFloor,
            fallSpeed: companionState.companionWaveformFallSpeed,
          })
          lastRealtimeBands12 = spec.bands
          lastRealtimeNoiseFloor = spec.nextNoiseFloor
          updateLiveWaveforms()
        }
      },
      outputLevel: value => {
        realtimeOutputLevel = value
        updateLiveWaveforms()
      },
      outputBins: bins => {
        const spec = extract12BandLogSpectrum(bins, {
          preset: companionState.companionWaveformPreset ?? 'balanced',
          prevBands: lastRealtimeBands12,
          noiseFloor: lastRealtimeNoiseFloor,
          fallSpeed: companionState.companionWaveformFallSpeed,
        })
        lastRealtimeBands12 = spec.bands
        lastRealtimeNoiseFloor = spec.nextNoiseFloor
        updateLiveWaveforms()
      },
      outputBands: bands => {
        realtimeOutputBands = bands
        updateLiveWaveforms()
      },
      onSpeechStarted: () => {
        if (shouldDismissReceiptOnVoiceActivity({ hasReceipt: hasVisibleReceipt(), speechStarted: true })) {
          dismissReceipt()
        }
        if (realtimeState.activity === 'speaking' || realtimeClient?.snapshot().activity === 'speaking') {
          void realtimeClient?.interrupt().catch(() => {})
        }
      },
      onTimings: timings => {
        ;(window as unknown as Record<string, unknown>).__klausCompanionRealtimeTimings = timings
      },
    })
  : undefined

api?.onRealtimeEvent?.((event: PetVoiceEvent) => {
  if (!realtimeClient || !event || typeof event !== 'object') return
  if (event.type === 'state' && event.state) {
    realtimeStateSyncedAtMs = Date.now()
    realtimeClient.applyState(event.state)
  } else if (event.type === 'audio' && typeof event.audio === 'string') {
    realtimeClient.audio({ generation: event.generation, audio: event.audio })
  } else if (event.type === 'speech_started') {
    realtimeClient.speechStarted(event.generation)
  }
})

function renderCompanion() {
  const copy = COPY[lang]
  const active = companionState.mode === 'control-companion'
  const status = active ? (companionState.status ?? 'controlling') : 'idle'
  const stopBadge = formatShortcutBadge(companionState.stopShortcut || 'CommandOrControl+Shift+.', isMac)
  const realtimeLive = isRealtimeActive()
  const voiceListening = realtimeLive || state === 'recording'
  const continuousVoiceLive = isAnyContinuousVoiceActive()
  if (companionBar) companionBar.hidden = !active
  input.placeholder = active
    ? copy.companionPlaceholder
    : voiceListening
      ? copy.voicePlaceholder
      : copy.placeholder
  const voiceHeaderState = realtimeLive
    ? (realtimeState.phase === 'connecting'
      ? 'connecting'
      : realtimeState.microphoneMuted
        ? 'muted'
        : realtimeState.activity === 'speaking'
          ? 'speaking'
          : 'listening')
    : state === 'recording'
      ? 'listening'
      : 'idle'
  if (logoEl) {
    logoEl.dataset.status = status
    logoEl.dataset.voice = voiceHeaderState
  }
  if (orbBtn) {
    orbBtn.dataset.status = status
    orbBtn.dataset.voice = realtimeLive
      ? (realtimeState.microphoneMuted
        ? 'realtime-muted'
        : realtimeState.activity === 'speaking'
          ? 'realtime-speaking'
          : 'realtime-listening')
      : state
  }
  if (pillEl) {
    pillEl.dataset.status = status
    pillEl.dataset.voice = realtimeLive
      ? (realtimeState.microphoneMuted ? 'muted' : realtimeState.activity)
      : state === 'recording'
        ? 'listening'
        : 'idle'
  }
  if (pillWaveformEl) pillWaveformEl.hidden = !continuousVoiceLive
  if (pillMuteBtn) {
    pillMuteBtn.hidden = !realtimeLive
    pillMuteBtn.classList.toggle('is-muted', realtimeState.microphoneMuted)
    pillMuteBtn.setAttribute('aria-pressed', realtimeState.microphoneMuted ? 'true' : 'false')
  }
  if (pillHangupBtn) {
    pillHangupBtn.hidden = !continuousVoiceLive
    const tip = lang === 'zh' ? '结束语音通话' : 'End voice call'
    pillHangupBtn.title = tip
    pillHangupBtn.setAttribute('aria-label', tip)
  }
  if (btnHangup) {
    btnHangup.hidden = !continuousVoiceLive
    const tip = lang === 'zh' ? '结束语音通话' : 'End voice call'
    btnHangup.title = tip
    btnHangup.setAttribute('aria-label', tip)
  }
  if (btnCollapse) {
    const tip = lang === 'zh' ? '收起为顶部胶囊' : 'Collapse to top bar'
    btnCollapse.title = tip
    btnCollapse.setAttribute('aria-label', tip)
  }
  if (btnOrb) {
    const tip = lang === 'zh' ? '最小化为悬浮球' : 'Minimize to floating orb'
    btnOrb.title = tip
    btnOrb.setAttribute('aria-label', tip)
  }
  if (pillOrbBtn) {
    const tip = lang === 'zh' ? '最小化为悬浮球' : 'Minimize to floating orb'
    pillOrbBtn.title = tip
    pillOrbBtn.setAttribute('aria-label', tip)
  }
  if (btnClose) {
    const tip = lang === 'zh' ? '关闭屏幕协作' : 'Close Screen Companion'
    btnClose.title = tip
    btnClose.setAttribute('aria-label', tip)
  }
  if (pillCloseBtn) {
    const tip = lang === 'zh' ? '关闭屏幕协作' : 'Close Screen Companion'
    pillCloseBtn.title = tip
    pillCloseBtn.setAttribute('aria-label', tip)
  }
  if (voiceStatusEl && voiceStatusTextEl) {
    voiceStatusEl.hidden = voiceHeaderState === 'idle'
    voiceStatusEl.dataset.state = voiceHeaderState
    voiceStatusTextEl.textContent = voiceHeaderState === 'connecting'
      ? copy.realtimeConnecting
      : voiceHeaderState === 'muted'
        ? copy.realtimeMuted
        : voiceHeaderState === 'speaking'
          ? copy.realtimeSpeaking
          : copy.listening
  }
  if (activityPlatterEl && activityPrimaryEl && activitySecondaryEl) {
    const items: Array<{ label: string; meta: string; tone: 'control' | 'voice' | 'paused' }> = []
    if (active) {
      const controlLabel = companionState.activeStepLabel
        || (companionState.appName
          ? (lang === 'zh' ? `控屏中 · ${companionState.appName}` : `Controlling · ${companionState.appName}`)
          : (status === 'paused' ? (lang === 'zh' ? '已暂停控屏' : 'Control paused') : (lang === 'zh' ? '控屏执行中' : 'Controlling screen')))
      items.push({
        label: controlLabel,
        meta: status === 'paused' ? (lang === 'zh' ? '暂停' : 'Paused') : (lang === 'zh' ? '进行中' : 'Active'),
        tone: status === 'paused' ? 'paused' : 'control',
      })
    }
    if (realtimeLive) {
      items.push({
        label: voiceHeaderState === 'speaking'
          ? (lang === 'zh' ? '全双工语音播报中' : 'Speaking live')
          : voiceHeaderState === 'muted'
            ? (lang === 'zh' ? '语音已静音' : 'Voice muted')
            : (lang === 'zh' ? '全双工语音聆听中' : 'Listening live'),
        meta: lang === 'zh' ? '语音' : 'Voice',
        tone: 'voice',
      })
    }
    if ((companionState.guideCount ?? 0) > 0 && items.length < 2) {
      items.push({
        label: lang === 'zh' ? `屏幕标注 (${companionState.guideCount} 组)` : `Screen guides (${companionState.guideCount})`,
        meta: lang === 'zh' ? '标注' : 'Guide',
        tone: 'control',
      })
    }
    const showPlatter = items.length >= 2 || (active && islandForm === 'expanded')
    activityPlatterEl.hidden = !showPlatter
    if (showPlatter && items[0]) {
      activityPrimaryEl.hidden = false
      activityPrimaryEl.dataset.tone = items[0].tone
      if (activityPrimaryLabelEl) activityPrimaryLabelEl.textContent = items[0].label
      if (activityPrimaryMetaEl) activityPrimaryMetaEl.textContent = items[0].meta
    } else {
      activityPrimaryEl.hidden = true
    }
    if (showPlatter && items[1]) {
      activitySecondaryEl.hidden = false
      activitySecondaryEl.dataset.tone = items[1].tone
      if (activitySecondaryLabelEl) activitySecondaryLabelEl.textContent = items[1].label
      if (activitySecondaryMetaEl) activitySecondaryMetaEl.textContent = items[1].meta
    } else {
      activitySecondaryEl.hidden = true
    }
  }
  if (micBtn) {
    if (realtimeLive) {
      micBtn.dataset.voiceState = realtimeState.phase === 'connecting'
        ? 'connecting'
        : realtimeState.microphoneMuted
          ? 'realtime-muted'
          : realtimeState.activity === 'speaking'
            ? 'realtime-speaking'
            : 'realtime-listening'
      micBtn.disabled = realtimeState.phase === 'connecting'
    } else {
      micBtn.dataset.voiceState = state
      micBtn.disabled = state === 'transcribing' || state === 'starting'
    }
  }
  if (pillLabelEl) {
    if (active) {
      if (status === 'paused') {
        pillLabelEl.textContent = copy.statusPaused
      } else if (companionState.activeStepLabel) {
        pillLabelEl.textContent = companionState.activeStepLabel
      } else {
        const base = status === 'guiding' ? copy.statusGuiding : copy.statusControlling
        pillLabelEl.textContent = companionState.appName ? `${base} · ${companionState.appName}` : base
      }
    } else if (lastSubmittedSummary) {
      pillLabelEl.textContent = `${copy.runningBackground} · ${lastSubmittedSummary}`
    } else if (voiceHeaderState !== 'idle') {
      pillLabelEl.textContent = voiceHeaderState === 'connecting'
        ? copy.realtimeConnecting
        : voiceHeaderState === 'muted'
          ? copy.realtimeMuted
          : voiceHeaderState === 'speaking'
            ? copy.realtimeSpeaking
            : copy.listening
    } else {
      pillLabelEl.textContent = copy.brandTitle
    }
  }
  if (pillStopBtn) {
    pillStopBtn.hidden = !active
    pillStopBtn.textContent = `${copy.stop} ${stopBadge}`
  }
  if (muteCueBtn) {
    muteCueBtn.hidden = state !== 'recording'
    muteCueBtn.setAttribute('aria-pressed', cueMuted ? 'true' : 'false')
    muteCueBtn.setAttribute('aria-label', cueMuted ? copy.unmuteCueLabel : copy.muteCueLabel)
  }
  const receipt = companionState.lastReceipt
  const receiptKey = receipt ? `${receipt.sessionId}:${receipt.completedAt}` : undefined
  const showReceipt = Boolean(!active && receipt && (receipt.stepCount > 0 || Boolean(receipt.summaryText)) && receiptKey !== dismissedReceiptKey)
  if (receiptEl && receiptSummaryEl && receiptStepsEl) {
    const wasVisible = !receiptEl.hidden
    if (showReceipt && receipt) {
      receiptEl.hidden = false
      if (!wasVisible) {
        playVoiceCue('complete', cueMuted)
        stopDeadAirAmbient()
      }
      receiptSummaryEl.textContent = receipt.stepCount > 0
        ? formatTurnReceiptSummary(receipt, lang)
        : (lang === 'zh' ? '屏幕协作已完成' : 'Screen Companion finished')
      if (receiptAnswerEl) {
        if (receipt.summaryText) {
          receiptAnswerEl.hidden = false
          receiptAnswerEl.textContent = receipt.summaryText
        } else {
          receiptAnswerEl.hidden = true
          receiptAnswerEl.textContent = ''
        }
      }
      if (receiptFollowupBtn) receiptFollowupBtn.textContent = copy.followup
      if (receiptUndoBtn) {
        receiptUndoBtn.hidden = receipt.canUndo !== true
        receiptUndoBtn.textContent = copy.undo
      }
      const noteRows = Array.isArray(companionState.notes) ? companionState.notes : []
      if (receiptNotesBtn) {
        receiptNotesBtn.hidden = noteRows.length === 0
        receiptNotesBtn.textContent = `${copy.notes} (${noteRows.length})`
      }
      if (receiptNotesPanelEl) {
        receiptNotesPanelEl.hidden = !receiptNotesOpen || noteRows.length === 0
        receiptNotesPanelEl.innerHTML = ''
        for (const note of noteRows.slice(0, 6)) {
          const item = document.createElement('div')
          item.className = 'qi-note-item'
          const titleEl = document.createElement('div')
          titleEl.className = 'qi-note-title'
          titleEl.textContent = note.title
          const previewEl = document.createElement('div')
          previewEl.className = 'qi-note-preview'
          previewEl.textContent = note.preview
          item.append(titleEl, previewEl)
          receiptNotesPanelEl.append(item)
        }
      }
      if (receiptToggleBtn) {
        receiptToggleBtn.hidden = receipt.steps.length === 0
        receiptToggleBtn.textContent = receiptExpanded ? copy.hideDetails : copy.details
      }
      receiptStepsEl.hidden = !receiptExpanded || receipt.steps.length === 0
      receiptStepsEl.innerHTML = ''
      for (const step of receipt.steps.slice(-6)) {
        const row = document.createElement('div')
        row.className = 'qi-receipt-step'
        const left = document.createElement('span')
        left.textContent = step.targetSummary ? `${step.toolName} · ${step.targetSummary}` : step.toolName
        const right = document.createElement('span')
        right.textContent = `${step.durationMs}ms`
        row.append(left, right)
        receiptStepsEl.append(row)
      }
      if (!wasVisible) {
        syncWindowGeometry()
        scheduleReceiptAutoDismiss()
        if (shouldSpeakBrowserTtsSummary({
          ttsEnabled: companionState.companionTtsSummary === true,
          hasSummary: Boolean(receipt.summaryText),
          isRealtimeActive: isRealtimeActive(),
        }) && receiptKey !== spokenReceiptKey && typeof window !== 'undefined' && 'speechSynthesis' in window) {
          spokenReceiptKey = receiptKey
          try {
            window.speechSynthesis.cancel()
            const utter = new SpeechSynthesisUtterance((receipt.summaryText ?? '').slice(0, 140))
            utter.lang = lang === 'zh' ? 'zh-CN' : 'en-US'
            utter.rate = 1.08
            window.speechSynthesis.speak(utter)
          } catch { /* best-effort optional TTS */ }
        }
        // In Tier 2 continuous fallback (no realtime source), automatically re-arm
        // listening after completion so multi-turn voice stays hands-free.
        scheduleTier2Relisten()
      }
    } else {
      receiptEl.hidden = true
      receiptStepsEl.hidden = true
      if (receiptAnswerEl) receiptAnswerEl.hidden = true
      if (receiptNotesPanelEl) receiptNotesPanelEl.hidden = true
      if (wasVisible) syncWindowGeometry()
    }
  }
  // In Tier 2 continuous fallback (no realtime source), also re-arm listening when
  // a companion turn finishes without producing a receipt card (e.g. pure Q&A turns).
  const transitionedToIdle = previousCompanionMode === 'control-companion' && !active
  previousCompanionMode = companionState.mode
  if (transitionedToIdle && !showReceipt) {
    scheduleTier2Relisten()
  }
  if (!active) return
  if (statusPill) statusPill.dataset.status = status
  if (statusText) {
    if (status === 'paused') {
      statusText.textContent = copy.statusPaused
    } else if (companionState.activeStepLabel) {
      statusText.textContent = companionState.activeStepLabel
    } else {
      const base = status === 'guiding' ? copy.statusGuiding : copy.statusControlling
      statusText.textContent = companionState.appName ? `${base} · ${companionState.appName}` : base
    }
  }
  if (btnSpeed) {
    const sp = companionState.pointerSpeed ?? 'fast'
    btnSpeed.textContent = sp === 'slow' ? copy.speedSlow : sp === 'medium' ? copy.speedMedium : copy.speedFast
  }
  if (btnPauseResume) {
    btnPauseResume.hidden = status === 'guiding'
    btnPauseResume.textContent = status === 'paused' ? copy.resume : copy.pause
  }
  if (btnClearGuides) {
    btnClearGuides.hidden = companionState.guideCount <= 0
    btnClearGuides.textContent = copy.clearGuides
  }
  if (btnStop) {
    btnStop.textContent = `${copy.stop} ${stopBadge}`
  }
}

async function refreshCompanionState() {
  try {
    const next = await api?.controlState?.(companionState.sessionId)
    if (next && typeof next === 'object') {
      companionState = {
        mode: next.mode === 'control-companion' ? 'control-companion' : 'new-conversation',
        sessionId: typeof next.sessionId === 'string' ? next.sessionId : undefined,
        status: next.status === 'paused' || next.status === 'guiding' || next.status === 'controlling' ? next.status : undefined,
        guideCount: typeof next.guideCount === 'number' ? next.guideCount : 0,
        appName: typeof next.appName === 'string' ? next.appName : undefined,
        activeStepLabel: typeof next.activeStepLabel === 'string' ? next.activeStepLabel : undefined,
        pointerSpeed: next.pointerSpeed === 'slow' || next.pointerSpeed === 'medium' || next.pointerSpeed === 'fast' ? next.pointerSpeed : companionState.pointerSpeed,
        keepActiveOnHide: typeof next.keepActiveOnHide === 'boolean' ? next.keepActiveOnHide : companionState.keepActiveOnHide,
        companionEnabled: typeof next.companionEnabled === 'boolean' ? next.companionEnabled : companionState.companionEnabled,
        companionModelSpeed: next.companionModelSpeed ?? companionState.companionModelSpeed,
        companionDefaultInput: next.companionDefaultInput ?? companionState.companionDefaultInput,
        companionAutoVoice: typeof next.companionAutoVoice === 'boolean' ? next.companionAutoVoice : companionState.companionAutoVoice,
        companionSoundCue: typeof next.companionSoundCue === 'boolean' ? next.companionSoundCue : companionState.companionSoundCue,
        companionTtsSummary: typeof next.companionTtsSummary === 'boolean' ? next.companionTtsSummary : companionState.companionTtsSummary,
        companionFocusLock: typeof next.companionFocusLock === 'boolean' ? next.companionFocusLock : companionState.companionFocusLock,
        companionWaveformPreset: next.companionWaveformPreset ?? companionState.companionWaveformPreset,
        companionHaloBrightenMs: typeof next.companionHaloBrightenMs === 'number' ? next.companionHaloBrightenMs : companionState.companionHaloBrightenMs,
        companionHaloDimMs: typeof next.companionHaloDimMs === 'number' ? next.companionHaloDimMs : companionState.companionHaloDimMs,
        companionWaveformFallSpeed: typeof next.companionWaveformFallSpeed === 'number' ? next.companionWaveformFallSpeed : companionState.companionWaveformFallSpeed,
        notes: Array.isArray(next.notes) ? next.notes : companionState.notes,
        lastReceipt: next.lastReceipt && typeof next.lastReceipt === 'object' ? next.lastReceipt : companionState.lastReceipt,
      }
      renderCompanion()
    }
  } catch { /* ignore transient refresh errors */ }
}

function applyLanguage(next: unknown) {
  lang = next === 'zh' ? 'zh' : 'en'
  renderCompanion()
}
api?.getLanguage?.().then((value: unknown) => { if (!focusedOnce) applyLanguage(value) }).catch(() => {})

type VoiceState = 'idle' | 'starting' | 'recording' | 'transcribing'
interface Capture {
  id: string
  source: VoiceInputSource
  streaming?: boolean
  pcm?: PcmCaptureHandle
  pipeline?: DictationPipeline
  sequence: number
  startedAt: number
  cancelled: boolean
  inputWasEmptyAtStart: boolean
  autoStarted: boolean
  lastPartial?: string
  stream?: MediaStream
  timer?: ReturnType<typeof setTimeout>
  waveformStop?: () => void
}
let state: VoiceState = 'idle', capture: Capture | undefined
const VOICE_MAX_MS = VOICE_AUDIO_MAX_MS

function startWaveform(
  stream: MediaStream,
  options?: {
    hasTranscript?: () => boolean
    noSpeechTimeoutMs?: number
    onEndpoint?: (decision: Exclude<VoiceEndpointDecision, 'continue'>) => void
  },
): () => void {
  if (waveformEl) waveformEl.hidden = false
  let stopped = false
  let rafId = 0
  let ctx: AudioContext | undefined
  const vad = new VoiceEndpointDetector({
    silenceStopMs: tier2ContinuousActive ? TIER2_CONTINUOUS_SILENCE_MS : 1100,
    noSpeechTimeoutMs: options?.noSpeechTimeoutMs ?? 5500,
  })
  vad.reset(performance.now())
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (AudioCtx) {
      ctx = new AudioCtx()
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 128
      source.connect(analyser)
      const samples = new Uint8Array(analyser.frequencyBinCount)
      const tick = () => {
        if (stopped) return
        analyser.getByteTimeDomainData(samples)
        if (waveBars.length) {
          const bars = computeWaveformBars(samples, waveBars.length)
          let energySum = 0
          for (let i = 0; i < waveBars.length; i++) {
            const pct = bars[i] ?? 0.15
            energySum += pct
            waveBars[i]!.style.height = `${Math.max(3, Math.round(pct * 18))}px`
          }
          orbAudioEnergy = energySum / waveBars.length
          updateLiveWaveforms()
        }
        const decision = vad.sample(samples, performance.now(), options?.hasTranscript?.() === true)
        if (decision !== 'continue') {
          stopped = true
          options?.onEndpoint?.(decision)
          return
        }
        rafId = requestAnimationFrame(tick)
      }
      rafId = requestAnimationFrame(tick)
    }
  } catch { /* fallback to static minimal bars */ }
  return () => {
    stopped = true
    if (rafId) cancelAnimationFrame(rafId)
    if (ctx) void ctx.close().catch(() => {})
    if (waveformEl) waveformEl.hidden = true
    orbAudioEnergy = 0
    for (const bar of waveBars) bar.style.height = '4px'
  }
}

function setVoiceState(next: VoiceState) {
  state = next
  if (micBtn) {
    micBtn.dataset.voiceState = next
    micBtn.disabled = next === 'transcribing' || next === 'starting'
  }
  if (orbBtn) orbBtn.dataset.voice = next
  if (muteCueBtn) muteCueBtn.hidden = next !== 'recording'
  renderCompanion()
}

function current(value: Capture) { return capture === value && !value.cancelled }

function release(value: Capture) {
  if (value.timer) clearTimeout(value.timer)
  value.timer = undefined
  try { value.waveformStop?.() } catch {}
  value.waveformStop = undefined
  try { value.stream?.getTracks().forEach(track => track.stop()) } catch {}
  value.stream = undefined
}

function cancelVoice() {
  const value = capture
  capture = undefined
  if (value) {
    value.cancelled = true
    void value.pcm?.close()
    void value.pipeline?.cancel()
    void api?.sessionCancel?.(value.id).catch(() => {})
    release(value)
  }
  if (liveText) { liveText.hidden = true; liveText.textContent = '' }
  setVoiceState('idle')
}

function scheduleTier2Relisten(): void {
  if (tier2RelistenTimer) {
    clearTimeout(tier2RelistenTimer)
    tier2RelistenTimer = undefined
  }
  if (isRealtimeActive()) return
  if (!shouldAutoRelistenTier2({
    tier2ContinuousActive,
    preferTextMode,
    autoVoiceSuppressed,
    islandVisible,
  })) return
  tier2RelistenTimer = setTimeout(() => {
    tier2RelistenTimer = undefined
    if (isRealtimeActive() || state !== 'idle' || input.value.trim().length > 0) return
    if (!shouldAutoRelistenTier2({
      tier2ContinuousActive,
      preferTextMode,
      autoVoiceSuppressed,
      islandVisible,
    })) return
    void startRecording({ auto: true })
  }, 450)
}

function stopRealtimeVoice(): void {
  if (isRealtimeActive()) {
    void realtimeClient?.stop().catch(() => {})
  }
}

function cancelAllVoice(options?: { dispose?: boolean }): void {
  tier2ContinuousActive = false
  if (tier2RelistenTimer) {
    clearTimeout(tier2RelistenTimer)
    tier2RelistenTimer = undefined
  }
  if (options?.dispose) {
    void realtimeClient?.dispose().catch(() => {})
  } else {
    stopRealtimeVoice()
  }
  cancelVoice()
  renderCompanion()
}

async function startContinuousVoice(options?: { auto?: boolean }): Promise<void> {
  const auto = options?.auto === true
  if (isRealtimeActive()) {
    if (realtimeState.microphoneMuted) {
      await realtimeClient?.microphone(false).catch(() => {})
    }
    return
  }
  if (realtimeClient) {
    const canReusePreflight = realtimeState.available
      && realtimeState.phase === 'inactive'
      && realtimeStateSyncedAtMs > 0
      && Date.now() - realtimeStateSyncedAtMs <= REALTIME_PREFLIGHT_REUSE_TTL_MS
      && (!companionState.sessionId || !realtimeState.targetSessionId || realtimeState.targetSessionId === companionState.sessionId)
    try {
      const preflight = canReusePreflight ? realtimeState : await realtimeClient.refresh()
      if (!canReusePreflight) realtimeStateSyncedAtMs = Date.now()
      if (preflight.available) {
        // Tier 1: Full-duplex realtime voice (zero standalone STT calls!).
        tier2ContinuousActive = false
        await realtimeClient.start(companionState.sessionId, preflight)
        return
      }
    } catch (error: any) {
      realtimeStateSyncedAtMs = 0
      if (!auto) {
        showNotice(String(error?.message || error), 'warn', 3500)
      }
      // If realtime negotiation failed (e.g. VOICE_BUSY or transient network), fall through cleanly to Tier 2.
    }
  }
  // Tier 2: Continuous hands-free fallback (700ms silence endpointing + streaming captions + auto-relisten).
  tier2ContinuousActive = true
  await startRecording({ auto })
}

function hide() {
  pageGeneration++
  islandVisible = false
  cancelAllVoice()
  clearNotice()
  void api?.hide?.(activationId).catch(() => {})
}

function applyCompanionPayload(next: CompanionState | undefined) {
  companionState = next
    ? {
        mode: next.mode === 'control-companion' ? 'control-companion' : 'new-conversation',
        sessionId: next.sessionId,
        status: next.status,
        guideCount: next.guideCount ?? 0,
        appName: next.appName,
        activeStepLabel: next.activeStepLabel,
        pointerSpeed: next.pointerSpeed,
        keepActiveOnHide: next.keepActiveOnHide,
        companionEnabled: next.companionEnabled,
        companionModelSpeed: next.companionModelSpeed,
        companionDefaultInput: next.companionDefaultInput,
        companionAutoVoice: next.companionAutoVoice,
        companionSoundCue: next.companionSoundCue,
        companionTtsSummary: next.companionTtsSummary,
        companionFocusLock: next.companionFocusLock,
        companionWaveformPreset: next.companionWaveformPreset,
        companionHaloBrightenMs: next.companionHaloBrightenMs,
        companionHaloDimMs: next.companionHaloDimMs,
        companionWaveformFallSpeed: next.companionWaveformFallSpeed,
        summonShortcut: next.summonShortcut,
        stopShortcut: next.stopShortcut,
        preferredForm: next.preferredForm,
        notes: next.notes,
        lastReceipt: next.lastReceipt,
      }
    : { mode: 'new-conversation', guideCount: 0 }
  if (typeof companionState.companionSoundCue === 'boolean') {
    cueMuted = !companionState.companionSoundCue
  }
  if (companionState.mode === 'control-companion') {
    lastSubmittedSummary = ''
    if (companionState.status === 'controlling') {
      companionState.lastReceipt = undefined
      startDeadAirAmbient(cueMuted)
    } else {
      stopDeadAirAmbient()
    }
  } else {
    stopDeadAirAmbient()
  }
  syncHaloShaderState()
  if (companionState.preferredForm && companionState.preferredForm !== islandForm) {
    setIslandForm(companionState.preferredForm, { focusInput: false })
  }
  renderCompanion()
  ensureOrbAnimation()
}

function ensureOrbAnimation() {
  if (!orbController) return
  if (islandForm === 'orb') {
    orbController.start()
  } else {
    orbController.stop()
  }
}

api?.onState?.((statePayload: CompanionState) => {
  applyCompanionPayload(statePayload)
})

api?.onFocus?.((payload: { language?: unknown; preserveDraft?: boolean; activationId?: string; companion?: CompanionState }) => {
  focusedOnce = true; pageGeneration++
  islandVisible = true
  activationId = payload?.activationId
  doubleEscape.reset()
  applyCompanionPayload(payload?.companion)
  applyLanguage(payload?.language)
  // Keep an already-active full-duplex realtime session alive across island re-focus;
  // only cancel any stale one-shot capture.
  cancelVoice()
  clearNotice()
  if (!payload?.preserveDraft) input.value = ''
  submitting = false
  setIslandForm(payload?.companion?.preferredForm ?? 'expanded', { focusInput: true })
  const focusGeneration = pageGeneration
  requestAnimationFrame(() => {
    if (focusGeneration !== pageGeneration) return
    if (islandForm === 'expanded') {
      input.focus()
      if (!isRealtimeActive() && shouldAutoStartCompanionVoice({
        companionEnabled: companionState.companionEnabled !== false && companionState.companionAutoVoice !== false && companionState.companionDefaultInput !== 'text',
        preferTextMode,
        hasDraftText: input.value.trim().length > 0,
        voiceState: state,
        autoVoiceSuppressed,
      })) {
        void startContinuousVoice({ auto: true })
      }
    }
  })
})

async function submitText(raw: string): Promise<void> {
  const text = raw.trim()
  const generation = pageGeneration
  if (!text || submitting) return
  submitting = true
  clearNotice()
  const cardEl = document.querySelector<HTMLElement>('.qi-card')
  if (cardEl) {
    cardEl.classList.add('is-submitting-ink')
    setTimeout(() => cardEl.classList.remove('is-submitting-ink'), 220)
  }
  // Immediately clear any prior turn receipt when starting a new turn so active state & old receipt never overlap.
  if (companionState.lastReceipt) {
    dismissedReceiptKey = `${companionState.lastReceipt.sessionId}:${companionState.lastReceipt.completedAt}`
    companionState.lastReceipt = undefined
    receiptExpanded = false
    receiptNotesOpen = false
    if (receiptEl) receiptEl.hidden = true
  }
  try {
    const result = await api?.submit?.(text)
    if (generation !== pageGeneration) return
    if (result?.ok) {
      inputHistory.record(text)
      input.value = ''
      if (result.handledFastCommand || result.steered || result.backgroundLaunched) {
        lastSubmittedSummary = text.length > 26 ? `${text.slice(0, 26)}…` : text
        if (result.backgroundLaunched || result.steered) {
          // Morph cleanly in-place into the top activity capsule while running in background.
          setIslandForm('collapsed', { focusInput: false })
        }
        renderCompanion()
        showNotice(result.feedback, 'info')
        void refreshCompanionState()
      }
    } else {
      const errorText = formatQuickInputSubmitError(result?.error, lang, {
        submitFailed: COPY[lang].submitFailed,
        unconfirmed: COPY[lang].unconfirmed,
      })
      showNotice(errorText, 'error', 5500)
    }
  } catch (error: any) {
    if (generation === pageGeneration) {
      const errorText = formatQuickInputSubmitError(
        typeof error?.message === 'string' ? error.message : String(error ?? ''),
        lang,
        { submitFailed: COPY[lang].submitFailed, unconfirmed: COPY[lang].unconfirmed },
      )
      showNotice(errorText, 'error', 5500)
    }
  } finally {
    if (generation === pageGeneration) {
      submitting = false
      if (islandForm === 'expanded') input.focus()
    }
  }
}

async function startRecording(options?: { auto?: boolean }) {
  if (capture) return
  const autoStarted = options?.auto === true
  if (!autoStarted) clearNotice()
  const value: Capture = {
    id: crypto.randomUUID(),
    source: 'custom',
    sequence: 0,
    startedAt: 0,
    cancelled: false,
    inputWasEmptyAtStart: input.value.trim().length === 0,
    autoStarted,
  }
  capture = value; setVoiceState('starting')
  try {
    const config = await api?.voiceConfig?.(value.id)
    if (!current(value)) return
    if (config?.ok === false || !isVoiceInputSource(config?.source) || config.sourceAvailable === false) throw new Error('voice-source-unavailable')
    value.source = config.source
    value.streaming = config.source === 'system' || config.streaming === true
    const permission = await api?.micPermission?.(value.id)
    if (!current(value)) return
    if (!permission?.ok) throw new Error(COPY[lang].micDenied)
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
    if (!current(value)) { stream.getTracks().forEach(track => track.stop()); return }
    value.stream = stream
    const handleEndpoint = (decision: Exclude<VoiceEndpointDecision, 'continue'>) => {
      if (!current(value) || state !== 'recording') return
      if (decision === 'stop-speech') {
        stopRecording()
      } else {
        const recovered = value.lastPartial?.trim()
        if (recovered) {
          stopRecording()
        } else {
          cancelVoice()
          if (!value.autoStarted) {
            showNotice(COPY[lang].noSpeech, 'warn')
          }
          input.focus()
        }
      }
    }
    const noSpeechTimeoutMs = autoStarted ? 7500 : 5500
    if (value.streaming) {
      value.pcm = new VoiceSessionCapture(stream, {
        transport: api,
        operationId: value.id,
        source: value.source,
        context: input.value.slice(-4000),
        ready: id => { if (current(value)) value.id = id },
        failed: error => {
          if (current(value)) {
            const wasAuto = value.autoStarted
            cancelVoice()
            const fallback = resolveAutoVoiceFallback({ autoStarted: wasAuto, alreadyNotified: autoVoiceNoticeShown })
            if (fallback.suppressFutureAutoStart) autoVoiceSuppressed = true
            if (fallback.showNotice) {
              if (wasAuto) autoVoiceNoticeShown = true
              showNotice(wasAuto ? COPY[lang].autoVoiceFallback : `${COPY[lang].failed}: ${error.message}`, fallback.tone)
            }
          }
        },
      })
      await value.pcm.start()
      if (!current(value)) { await value.pcm.close(); return }
      if (liveText) { liveText.hidden = true; liveText.textContent = '' }
      value.waveformStop = startWaveform(stream, {
        hasTranscript: () => Boolean(value.lastPartial?.trim()),
        noSpeechTimeoutMs,
        onEndpoint: handleEndpoint,
      })
      playVoiceCue('start', cueMuted)
      value.startedAt = Date.now(); setVoiceState('recording'); value.timer = setTimeout(stopRecording, VOICE_MAX_MS)
      return
    }
    // Cloud sources stream through the shared pipeline. This popup inserts
    // only final text, so rolling partials stay disabled and one dictation
    // remains a single provider transcription call.
    const pipeline = new DictationPipeline({
      transport: {
        transcribe: (data, mimeType, operationId, options) => api.transcribe(data, mimeType, operationId, options),
        cancel: operationId => api.sessionCancel?.(operationId) ?? Promise.resolve(null),
      },
      source: value.source, operationId: value.id, context: input.value.slice(-4000),
      livePartials: tier2ContinuousActive,
      hooks: {
        partial: text => {
          if (!current(value)) return
          const trimmed = (text || '').trim()
          if (trimmed) value.lastPartial = trimmed
          if (liveText) {
            liveText.hidden = !trimmed
            liveText.textContent = trimmed
            liveText.scrollTop = liveText.scrollHeight
          }
        },
        final: result => finishRecording(value, result.text),
        empty: () => {
          if (!current(value)) return
          const wasAuto = value.autoStarted
          cancelVoice()
          if (!wasAuto) showNotice(COPY[lang].noSpeech, 'warn')
          input.focus()
        },
        error: code => {
          if (!current(value)) return
          const wasAuto = value.autoStarted
          cancelVoice()
          if (code === 'empty-transcript' || code === 'no-final-result') {
            if (!wasAuto) showNotice(COPY[lang].noSpeech, 'warn')
            input.focus()
            return
          }
          showNotice(code === 'no-credentials' ? COPY[lang].noCreds : code === 'audio-too-large' ? COPY[lang].tooLarge : voiceFailure(code), 'error')
        },
      },
    })
    value.pipeline = pipeline
    await pipeline.start(stream)
    if (!current(value)) { await pipeline.cancel(); return }
    if (liveText) { liveText.hidden = true; liveText.textContent = '' }
    value.waveformStop = startWaveform(stream, {
      hasTranscript: () => false,
      noSpeechTimeoutMs,
      onEndpoint: handleEndpoint,
    })
    playVoiceCue('start', cueMuted)
    value.startedAt = Date.now(); setVoiceState('recording')
    value.timer = setTimeout(stopRecording, VOICE_MAX_MS)
  } catch (error: any) {
    if (current(value)) {
      const wasAuto = value.autoStarted
      cancelVoice()
      const fallback = resolveAutoVoiceFallback({ autoStarted: wasAuto, alreadyNotified: autoVoiceNoticeShown })
      if (fallback.suppressFutureAutoStart) autoVoiceSuppressed = true
      if (fallback.showNotice) {
        if (wasAuto) {
          autoVoiceNoticeShown = true
          showNotice(COPY[lang].autoVoiceFallback, 'warn', 3500)
        } else {
          const msg = String(error?.message || error)
          showNotice(msg === COPY[lang].micDenied ? msg : voiceFailure(msg), 'error')
        }
      }
      input.focus()
    } else {
      release(value)
    }
  }
}

function stopRecording() {
  const value = capture
  if (!value || state !== 'recording') return
  if (value.timer) clearTimeout(value.timer)
  value.timer = undefined
  try { value.waveformStop?.() } catch {}
  value.waveformStop = undefined
  playVoiceCue('end', cueMuted)
  if (value.streaming) {
    setVoiceState('transcribing')
    void (async () => {
      await value.pcm?.stop()
    })().catch(error => {
      if (current(value)) {
        cancelVoice()
        showNotice(`${COPY[lang].failed}: ${String(error?.message || error)}`, 'error')
      }
    })
  } else {
    setVoiceState('transcribing')
    void value.pipeline?.stop()
  }
}

function applyVoiceTranscript(trimmed: string, inputWasEmptyAtStart: boolean) {
  if (!trimmed) return
  const autoSubmit = shouldAutoSubmitVoiceTranscript({
    inputWasEmptyAtStart,
    currentInputText: input.value,
  })
  if (companionState.mode === 'control-companion' && !input.value.trim() && api?.fastCommand) {
    const generation = pageGeneration
    void api.fastCommand(trimmed, companionState.sessionId).then((res: { handled?: boolean; action?: string; feedback?: string } | undefined) => {
      if (generation !== pageGeneration) return
      if (res?.handled) {
        showNotice(res.feedback, 'info')
        if (res.action === 'stop') hide()
        else void refreshCompanionState()
        return
      }
      if (autoSubmit) {
        void submitText(trimmed)
        return
      }
      input.value = trimmed
      input.focus()
    }).catch(() => {
      if (generation !== pageGeneration) return
      if (autoSubmit) {
        void submitText(trimmed)
        return
      }
      input.value = trimmed
      input.focus()
    })
    return
  }
  if (autoSubmit) {
    void submitText(trimmed)
    return
  }
  const existing = input.value
  input.value = existing + (existing && !/\s$/.test(existing) ? ' ' : '') + trimmed
  input.focus()
}

function finishRecording(value: Capture, text: string | undefined) {
  const inputWasEmptyAtStart = value.inputWasEmptyAtStart
  const wasAuto = value.autoStarted
  release(value)
  if (!current(value)) return
  capture = undefined
  const trimmed = (text || value.lastPartial || '').trim()
  setVoiceState('idle')
  if (liveText) { liveText.hidden = true; liveText.textContent = '' }
  if (trimmed) {
    applyVoiceTranscript(trimmed, inputWasEmptyAtStart)
  } else {
    if (!wasAuto) showNotice(COPY[lang].noSpeech, 'warn')
    if (tier2ContinuousActive) {
      scheduleTier2Relisten()
    } else {
      input.focus()
    }
  }
}

api?.onSessionEvent?.((event: { sessionId?: string; seq?: number; type?: string; text?: string; code?: string }) => {
  const value = capture
  if (!value || !current(value) || !value.streaming || event.sessionId !== value.id) return
  if (event.seq !== undefined) {
    if (event.seq <= value.sequence) return
    if (event.seq !== value.sequence + 1) {
      cancelVoice()
      showNotice(`${COPY[lang].failed}: speech-event-sequence`, 'error')
      return
    }
    value.sequence = event.seq
  }
  if (event.type === 'partial') {
    const partial = (event.text || '').trim()
    if (partial) value.lastPartial = partial
    if (liveText) { liveText.hidden = !partial; liveText.textContent = partial; liveText.scrollTop = liveText.scrollHeight }
    return
  }
  if (event.type === 'error') {
    const code = event.code || 'speech-failed'
    const recovered = value.lastPartial?.trim()
    const inputWasEmptyAtStart = value.inputWasEmptyAtStart
    const wasAuto = value.autoStarted
    cancelVoice()
    if (code === 'empty-transcript' || code === 'no-final-result') {
      if (recovered) {
        applyVoiceTranscript(recovered, inputWasEmptyAtStart)
      } else {
        if (!wasAuto) showNotice(COPY[lang].noSpeech, 'warn')
        input.focus()
      }
      return
    }
    const fallback = resolveAutoVoiceFallback({ autoStarted: wasAuto, alreadyNotified: autoVoiceNoticeShown })
    if (fallback.suppressFutureAutoStart) autoVoiceSuppressed = true
    if (fallback.showNotice) {
      if (wasAuto) autoVoiceNoticeShown = true
      showNotice(wasAuto ? COPY[lang].autoVoiceFallback : voiceFailure(code), fallback.tone)
    }
    input.focus()
    return
  }
  if (event.type === 'final') {
    const text = (event.text || value.lastPartial || '').trim()
    const inputWasEmptyAtStart = value.inputWasEmptyAtStart
    const wasAuto = value.autoStarted
    cancelVoice()
    if (text) {
      applyVoiceTranscript(text, inputWasEmptyAtStart)
    } else {
      if (!wasAuto) showNotice(COPY[lang].noSpeech, 'warn')
      input.focus()
    }
  }
})

btnSpeed?.addEventListener('click', () => {
  const order: Array<'slow' | 'medium' | 'fast'> = ['slow', 'medium', 'fast']
  const currentSpeed = companionState.pointerSpeed ?? 'fast'
  const nextSpeed = order[(order.indexOf(currentSpeed) + 1) % order.length]!
  companionState.pointerSpeed = nextSpeed
  renderCompanion()
  void api?.setPointerSpeed?.(nextSpeed).catch(() => {})
})

muteCueBtn?.addEventListener('click', () => {
  cueMuted = !cueMuted
  writeSoundMuted(cueMuted, storage)
  renderCompanion()
})

orbBtn?.addEventListener('click', () => {
  setIslandForm('expanded', { focusInput: true })
})
pillExpandBtn?.addEventListener('click', () => {
  setIslandForm('expanded', { focusInput: true })
})
pillOrbBtn?.addEventListener('click', () => {
  setIslandForm('orb', { focusInput: false })
})
btnCollapse?.addEventListener('click', () => {
  if (!isRealtimeActive()) cancelVoice()
  setIslandForm('collapsed', { focusInput: false })
})
btnOrb?.addEventListener('click', () => {
  if (!isRealtimeActive()) cancelVoice()
  setIslandForm('orb', { focusInput: false })
})
pillMuteBtn?.addEventListener('click', () => {
  if (!isRealtimeActive()) return
  void realtimeClient?.microphone(!realtimeState.microphoneMuted).catch(() => {})
})
pillHangupBtn?.addEventListener('click', () => {
  realtimeUserEnded = true
  reconnectController.cancel()
  preferTextMode = true
  inputMode = 'text'
  writeCompanionInputMode(inputMode, storage)
  cancelAllVoice()
})
btnHangup?.addEventListener('click', () => {
  realtimeUserEnded = true
  reconnectController.cancel()
  preferTextMode = true
  inputMode = 'text'
  writeCompanionInputMode(inputMode, storage)
  cancelAllVoice()
})
btnClose?.addEventListener('click', () => hide())
pillCloseBtn?.addEventListener('click', () => hide())
pillStopBtn?.addEventListener('click', () => {
  if (companionState.mode !== 'control-companion') return
  void Promise.resolve(api?.stopTurn?.(companionState.sessionId)).then((res: { feedback?: string } | undefined) => {
    showNotice(res?.feedback, 'info')
    void refreshCompanionState()
  }).catch(() => {})
})
receiptEl?.addEventListener('mouseenter', () => {
  receiptHovered = true
  if (receiptFadeTimer) { clearTimeout(receiptFadeTimer); receiptFadeTimer = undefined }
})
receiptEl?.addEventListener('mouseleave', () => {
  receiptHovered = false
  scheduleReceiptAutoDismiss()
})
receiptFollowupBtn?.addEventListener('click', () => {
  dismissReceipt()
  setIslandForm('expanded', { focusInput: true })
})
receiptUndoBtn?.addEventListener('click', () => {
  const sid = companionState.lastReceipt?.sessionId ?? companionState.sessionId
  void Promise.resolve(api?.fastCommand?.('__receipt_undo__', sid)).then((res: { feedback?: string } | undefined) => {
    showNotice(res?.feedback, 'info')
    void refreshCompanionState()
  }).catch(() => {})
})
receiptNotesBtn?.addEventListener('click', () => {
  receiptNotesOpen = !receiptNotesOpen
  if (receiptNotesPanelEl) receiptNotesPanelEl.hidden = !receiptNotesOpen
  pushUserBusyState({ menuOpen: receiptNotesOpen })
  syncWindowGeometry()
})
receiptToggleBtn?.addEventListener('click', () => {
  receiptExpanded = !receiptExpanded
  if (receiptStepsEl) receiptStepsEl.hidden = !receiptExpanded
  if (receiptToggleBtn) receiptToggleBtn.textContent = receiptExpanded ? COPY[lang].hideDetails : COPY[lang].details
  syncWindowGeometry()
})
receiptDismissBtn?.addEventListener('click', () => dismissReceipt())

btnPauseResume?.addEventListener('click', () => {
  if (companionState.mode !== 'control-companion') return
  const pausing = companionState.status !== 'paused'
  playVoiceCue(pausing ? 'pause' : 'confirm', cueMuted)
  if (pausing) stopDeadAirAmbient()
  const work = companionState.status === 'paused'
    ? api?.resumeTurn?.(companionState.sessionId)
    : api?.fastCommand?.('pause', companionState.sessionId)
  void Promise.resolve(work).then((res: { feedback?: string } | undefined) => {
    showNotice(res?.feedback, 'info')
    void refreshCompanionState()
  }).catch(() => {})
})

btnClearGuides?.addEventListener('click', () => {
  if (companionState.mode !== 'control-companion') return
  void Promise.resolve(api?.fastCommand?.('clear guides', companionState.sessionId)).then((res: { feedback?: string } | undefined) => {
    showNotice(res?.feedback, 'info')
    void refreshCompanionState()
  }).catch(() => {})
})

btnStop?.addEventListener('click', () => {
  if (companionState.mode !== 'control-companion') return
  void Promise.resolve(api?.stopTurn?.(companionState.sessionId)).then((res: { feedback?: string } | undefined) => {
    showNotice(res?.feedback, 'info')
    hide()
  }).catch(() => {})
})

micBtn?.addEventListener('click', () => {
  if (isRealtimeActive()) {
    if (realtimeState.activity === 'speaking') {
      void realtimeClient?.interrupt().catch(() => {})
    } else {
      void realtimeClient?.microphone(!realtimeState.microphoneMuted).catch(() => {})
    }
    return
  }
  if (state === 'recording') {
    stopRecording()
  } else if (state === 'idle') {
    inputMode = 'voiceWithEditor'
    preferTextMode = false
    writeCompanionInputMode(inputMode, storage)
    autoVoiceSuppressed = false
    void startContinuousVoice({ auto: false })
  }
})

function handleEscapeKey() {
  if (reconnectController.active) {
    reconnectController.cancel()
    realtimeUserEnded = true
    showNotice(lang === 'zh' ? '已取消语音自动重连' : 'Auto-reconnect cancelled', 'info', 1800)
    return
  }
  const escKind = doubleEscape.press(performance.now())
  if (companionState.mode === 'control-companion') {
    if (escKind === 'double') {
      cancelAllVoice()
      void Promise.resolve(api?.stopTurn?.(companionState.sessionId)).then((res: { feedback?: string } | undefined) => {
        showNotice(res?.feedback, 'info')
        void refreshCompanionState()
      }).catch(() => {})
      return
    }
    if (state === 'recording' || state === 'starting') {
      cancelVoice()
      showNotice(COPY[lang].doubleEscHint, 'info', 1800)
      return
    }
    if (islandForm === 'expanded') {
      setIslandForm('collapsed', { focusInput: false })
      showNotice(COPY[lang].doubleEscHint, 'info', 1800)
      return
    }
    hide()
    return
  }
  if (isRealtimeActive()) {
    if (escKind === 'double') {
      hide()
      return
    }
    if (islandForm === 'expanded') {
      setIslandForm('collapsed', { focusInput: false })
      return
    }
    hide()
    return
  }
  if (state === 'recording' || state === 'starting') {
    cancelVoice()
  } else {
    hide()
  }
}

// Cmd+D (macOS) / Ctrl+D (Windows/Linux) toggles remembered voice/typing mode anywhere inside the island.
window.addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'd') {
    event.preventDefault()
    if (isRealtimeActive() || state === 'recording' || state === 'starting' || tier2ContinuousActive) {
      inputMode = 'text'
      preferTextMode = true
      writeCompanionInputMode(inputMode, storage)
      cancelAllVoice()
      input.focus()
    } else if (state === 'idle') {
      inputMode = 'voiceWithEditor'
      preferTextMode = false
      writeCompanionInputMode(inputMode, storage)
      autoVoiceSuppressed = false
      if (islandForm !== 'expanded') setIslandForm('expanded', { focusInput: true })
      void startContinuousVoice({ auto: false })
    }
    return
  }
  if (event.key === 'Escape' && document.activeElement !== input) {
    event.preventDefault()
    handleEscapeKey()
  }
})

let userBusyComposing = false
let userBusyMenuOpen = false
function pushUserBusyState(next?: { composing?: boolean; menuOpen?: boolean }): void {
  const nextComposing = next?.composing ?? userBusyComposing
  const nextMenuOpen = next?.menuOpen ?? userBusyMenuOpen
  if (nextComposing === userBusyComposing && nextMenuOpen === userBusyMenuOpen) return
  userBusyComposing = nextComposing
  userBusyMenuOpen = nextMenuOpen
  void api?.setUserBusy?.({ composing: userBusyComposing, menuOpen: userBusyMenuOpen })?.catch?.(() => {})
}

// Seamless typing handoff: starting an IME composition or typing directly into
// the box immediately cancels active auto-listening without dropping characters.
input.addEventListener('compositionstart', () => {
  pushUserBusyState({ composing: true })
  if (state === 'recording' || state === 'starting') cancelVoice()
})

input.addEventListener('compositionend', () => {
  pushUserBusyState({ composing: document.activeElement === input && input.value.length > 0 })
})

input.addEventListener('focus', () => {
  pushUserBusyState({ composing: input.value.length > 0 })
})

input.addEventListener('blur', () => {
  pushUserBusyState({ composing: false })
})

input.addEventListener('input', () => {
  pushUserBusyState({ composing: input.value.length > 0 })
  if ((state === 'recording' || state === 'starting') && input.value.length > 0) {
    cancelVoice()
  } else if (isRealtimeActive() && realtimeState.activity === 'speaking' && input.value.length > 0) {
    void realtimeClient?.interrupt().catch(() => {})
  }
})

// Receive focus-locked background physical keystrokes routed by the native VirtualInputRouter
// so users can blind-type live steering instructions without stealing target app focus.
api?.onVirtualKey?.((ev: { keyCode: number; text: string; modifiers: string[]; isRepeat: boolean; atMs: number }) => {
  if (!ev || typeof ev !== 'object') return
  if (islandForm !== 'expanded') {
    setIslandForm('expanded', { focusInput: false })
  }
  if (ev.keyCode === 51) {
    // Backspace / Delete
    if (input.value.length > 0) {
      input.value = input.value.slice(0, -1)
    }
    pushUserBusyState({ composing: input.value.length > 0 })
    return
  }
  if (ev.keyCode === 36 || ev.keyCode === 76) {
    // Return / Keypad Enter: submit live steer instruction immediately
    const text = input.value.trim()
    pushUserBusyState({ composing: false })
    if (text) {
      input.value = ''
      void submitText(text)
    }
    return
  }
  if (ev.text && ev.text.length > 0 && !ev.modifiers.includes('cmd') && !ev.modifiers.includes('ctrl')) {
    input.value += ev.text
    pushUserBusyState({ composing: true })
    if (isRealtimeActive() && realtimeState.activity === 'speaking') {
      void realtimeClient?.interrupt().catch(() => {})
    }
  }
})

// Live session.update hot-push from host when workspace options (speed, language, prompt) change mid-call.
api?.onRealtimeSessionUpdate?.((payload: { session?: Record<string, unknown> } | Record<string, unknown>) => {
  if (!payload || typeof payload !== 'object') return
  const patch = 'session' in payload && payload.session && typeof payload.session === 'object'
    ? (payload.session as Record<string, unknown>)
    : (payload as Record<string, unknown>)
  if (Object.keys(patch).length > 0) {
    realtimeClient?.sendSessionUpdate(patch)
  }
})

// Native hotkey PTT hold & double-tap gestures from the resident helper CGEventTap.
api?.onCompanionGesture?.((ev: { gesture: 'ptt-start' | 'ptt-end' | 'double-tap'; atMs: number }) => {
  if (!ev || typeof ev !== 'object') return
  if (ev.gesture === 'ptt-start') {
    preferTextMode = false
    setIslandForm('expanded', { focusInput: false })
    if (isRealtimeActive()) {
      void realtimeClient?.microphone(false).catch(() => {})
    } else {
      void startContinuousVoice({ auto: false })
    }
  } else if (ev.gesture === 'ptt-end') {
    if (isRealtimeActive() && !realtimeState.microphoneMuted) {
      void realtimeClient?.microphone(true).catch(() => {})
    }
  } else if (ev.gesture === 'double-tap') {
    if (islandForm === 'expanded' && !isRealtimeActive()) {
      setIslandForm('collapsed', { focusInput: false })
    } else {
      setIslandForm('expanded', { focusInput: true })
    }
  }
})

// Real GPU WebGL ambient halo + submitted-ink fragment shader (with 2D fallback)
// parametrized by companionHaloBrightenMs and companionHaloDimMs.
const haloCanvas = document.getElementById('qi-halo-canvas') as HTMLCanvasElement | null
let haloIntensity = 0.28
let haloTargetIntensity = 0.28
let haloSubmitPulse = 0
let haloLastMs = performance.now()
let haloRaf: number | undefined

function haloPhaseRgb(): [number, number, number] {
  if (companionState.mode === 'control-companion') {
    if (companionState.status === 'paused') return [0.96, 0.62, 0.04]
    return [0.06, 0.72, 0.51]
  }
  if (isRealtimeActive() || state === 'recording') return [0.02, 0.71, 0.83]
  return [0.23, 0.51, 0.96]
}

function syncHaloShaderState() {
  const active = companionState.mode === 'control-companion' || isRealtimeActive() || state === 'recording'
  haloTargetIntensity = active ? 1.0 : 0.32
  const cardEl = document.querySelector<HTMLElement>('.qi-card')
  if (cardEl) {
    cardEl.dataset.companionActive = active ? 'true' : 'false'
    cardEl.dataset.companionPhase = companionState.status === 'paused' ? 'paused' : (active ? 'active' : 'idle')
  }
}

function triggerSubmittedInkPulse() {
  haloSubmitPulse = 1.0
  playVoiceCue('confirm', cueMuted)
}

function initHaloShader() {
  if (!haloCanvas) return
  const gl = haloCanvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true })
    ?? haloCanvas.getContext('webgl', { alpha: true, premultipliedAlpha: true })
  if (gl) {
    const vsSrc = `attribute vec2 aPos; varying vec2 vUv; void main(){ vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`
    const fsSrc = `precision mediump float;
      varying vec2 vUv;
      uniform float uTime;
      uniform float uIntensity;
      uniform float uSubmit;
      uniform vec3 uColor;
      void main() {
        vec2 p = vUv - vec2(0.5);
        float wave = 0.5 + 0.5 * sin(p.x * 5.2 + uTime * 1.6) * cos(p.y * 4.4 - uTime * 1.2);
        float sweep = 0.5 + 0.5 * sin((vUv.x * 4.2 - uTime * 2.4) + vUv.y * 1.8);
        float edge = smoothstep(0.14, 0.68, length(p * vec2(1.12, 1.68)));
        float ripple = uSubmit * smoothstep(0.32, 0.0, abs(length(p) - (1.0 - uSubmit) * 0.85));
        vec3 col = mix(uColor, vec3(0.38, 0.86, 1.0), wave * 0.38 + sweep * 0.18) + vec3(0.65, 0.92, 1.0) * ripple;
        float alpha = (0.07 + edge * 0.34 * uIntensity + sweep * edge * 0.16 * uIntensity + ripple * 0.34);
        gl_FragColor = vec4(col * alpha, alpha);
      }`
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)
      if (!sh) return null
      gl.shaderSource(sh, src)
      gl.compileShader(sh)
      return gl.getShaderParameter(sh, gl.COMPILE_STATUS) ? sh : null
    }
    const vs = compile(gl.VERTEX_SHADER, vsSrc)
    const fs = compile(gl.FRAGMENT_SHADER, fsSrc)
    const prog = vs && fs ? gl.createProgram() : null
    if (prog && vs && fs) {
      gl.attachShader(prog, vs)
      gl.attachShader(prog, fs)
      gl.linkProgram(prog)
      if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        const buf = gl.createBuffer()
        gl.bindBuffer(gl.ARRAY_BUFFER, buf)
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
        const locPos = gl.getAttribLocation(prog, 'aPos')
        const locTime = gl.getUniformLocation(prog, 'uTime')
        const locInt = gl.getUniformLocation(prog, 'uIntensity')
        const locSub = gl.getUniformLocation(prog, 'uSubmit')
        const locCol = gl.getUniformLocation(prog, 'uColor')
        haloCanvas.dataset.renderer = 'webgl'
        const renderWebGl = (now: number) => {
          const dt = Math.max(1, Math.min(100, now - haloLastMs))
          haloLastMs = now
          const rampMs = haloTargetIntensity > haloIntensity
            ? (companionState.companionHaloBrightenMs ?? 220)
            : (companionState.companionHaloDimMs ?? 480)
          const step = Math.min(1, dt / Math.max(50, rampMs))
          haloIntensity += (haloTargetIntensity - haloIntensity) * step
          haloSubmitPulse = Math.max(0, haloSubmitPulse - dt / 420)
          const [r, g, b] = haloPhaseRgb()
          gl.viewport(0, 0, haloCanvas.width, haloCanvas.height)
          gl.clearColor(0, 0, 0, 0)
          gl.clear(gl.COLOR_BUFFER_BIT)
          gl.useProgram(prog)
          gl.bindBuffer(gl.ARRAY_BUFFER, buf)
          gl.enableVertexAttribArray(locPos)
          gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0)
          gl.uniform1f(locTime, now * 0.001)
          gl.uniform1f(locInt, haloIntensity)
          gl.uniform1f(locSub, haloSubmitPulse)
          gl.uniform3f(locCol, r, g, b)
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
          haloRaf = requestAnimationFrame(renderWebGl)
        }
        haloRaf = requestAnimationFrame(renderWebGl)
        return
      }
    }
  }
  const ctx2d = haloCanvas.getContext('2d')
  if (!ctx2d) return
  haloCanvas.dataset.renderer = '2d'
  const render2d = (now: number) => {
    const dt = Math.max(1, Math.min(100, now - haloLastMs))
    haloLastMs = now
    const [r, g, b] = haloPhaseRgb()
    const w = haloCanvas.width
    const h = haloCanvas.height
    ctx2d.clearRect(0, 0, w, h)
    const grad = ctx2d.createRadialGradient(w * (0.5 + 0.14 * Math.sin(now * 0.0012)), h * 0.5, 10, w * 0.5, h * 0.5, w * 0.6)
    grad.addColorStop(0, `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${(0.14 * haloIntensity).toFixed(3)})`)
    grad.addColorStop(1, 'rgba(0,0,0,0)')
    ctx2d.fillStyle = grad
    ctx2d.fillRect(0, 0, w, h)
    haloSubmitPulse = Math.max(0, haloSubmitPulse - dt / 420)
    haloRaf = requestAnimationFrame(render2d)
  }
  haloRaf = requestAnimationFrame(render2d)
}

initHaloShader()
input.addEventListener('keydown', ev => {
  if (ev.key === 'Enter' && !ev.shiftKey && input.value.trim()) {
    triggerSubmittedInkPulse()
  }
})
window.addEventListener('beforeunload', () => {
  if (haloRaf !== undefined) cancelAnimationFrame(haloRaf)
  stopDeadAirAmbient()
})
;(window as unknown as Record<string, unknown>).__klausTestApplyQuickInputState = (payload: {
  language?: 'zh' | 'en'
  form?: IslandGlassForm
  companion?: CompanionState
  voiceRecording?: boolean
  bands12?: number[]
  draftText?: string
}) => {
  if (payload.language) applyLanguage(payload.language)
  if (payload.companion) applyCompanionPayload(payload.companion)
  if (payload.form) setIslandForm(payload.form, { focusInput: false })
  if (typeof payload.draftText === 'string') input.value = payload.draftText
  if (payload.voiceRecording && waveformEl) {
    waveformEl.hidden = false
    waveformEl.dataset.voice = 'recording'
    const bars = payload.bands12 ?? [0.28, 0.46, 0.72, 0.91, 0.84, 0.65, 0.78, 0.94, 0.68, 0.52, 0.40, 0.26]
    waveBars.forEach((bar, i) => {
      const h = bars[i % bars.length] ?? 0.3
      bar.style.transform = `scaleY(${h.toFixed(2)})`
    })
  }
  syncHaloShaderState()
}

input.addEventListener('keydown', event => {
  if ((state === 'recording' || state === 'starting') && shouldCancelVoiceOnKeydown(event)) {
    cancelVoice()
    return
  }
  if (event.key === 'ArrowUp' && !event.altKey && !event.ctrlKey && !event.metaKey) {
    const prev = inputHistory.previous(input.value)
    if (prev !== null) {
      event.preventDefault()
      input.value = prev
      input.setSelectionRange(prev.length, prev.length)
    }
    return
  }
  if (event.key === 'ArrowDown' && !event.altKey && !event.ctrlKey && !event.metaKey) {
    const next = inputHistory.next()
    if (next !== null) {
      event.preventDefault()
      input.value = next
      input.setSelectionRange(next.length, next.length)
    }
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    handleEscapeKey()
    return
  }
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  void submitText(input.value)
})

window.addEventListener('focus', () => {
  if (islandForm === 'expanded') input.focus()
})
window.addEventListener('blur', () => {
  if (document.hasFocus()) return
  const isCompanionActive = companionState.mode === 'control-companion'
  const receiptVisible = hasVisibleReceipt()
  const realtimeLive = isRealtimeActive()
  if (shouldHideOnBlur({ form: islandForm, isCompanionActive, hasReceipt: receiptVisible, isRealtimeActive: realtimeLive })) {
    hide()
  } else if (islandForm === 'expanded' && (isCompanionActive || receiptVisible || realtimeLive)) {
    if (!realtimeLive) cancelVoice()
    setIslandForm('collapsed', { focusInput: false })
  }
})
window.addEventListener('pagehide', () => {
  pageGeneration++;
  islandVisible = false;
  cancelAllVoice({ dispose: true });
  orbController?.dispose();
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden && shouldHideOnBlur({
    form: islandForm,
    isCompanionActive: companionState.mode === 'control-companion',
    hasReceipt: hasVisibleReceipt(),
    isRealtimeActive: isRealtimeActive(),
  })) {
    hide()
  }
})
export {}
