import { VoiceSessionCapture, type PcmCaptureHandle } from './chat/voice-session-capture'
import { DictationPipeline } from './chat/voice-pipeline'
import { voiceErrorKey } from './chat/voice-errors'
import { VOICE_AUDIO_MAX_MS, isVoiceInputSource, type VoiceInputSource } from '../../shared/voice-input'
import { installTabFocusPolicy } from './app/tab-focus-policy'

installTabFocusPolicy()

// Vite inlines this page and its narrow bridge into quick-input.html.
const api = (window as any).klausQuickInput
const input = document.getElementById('qi-input') as HTMLInputElement
const hintSend = document.getElementById('qi-hint-send')!
const hintClose = document.getElementById('qi-hint-close')!
const micBtn = document.getElementById('qi-mic') as HTMLButtonElement | null
const liveText = document.getElementById('qi-live-text')
const companionBar = document.getElementById('qi-companion-bar') as HTMLElement | null
const statusPill = document.getElementById('qi-status-pill') as HTMLElement | null
const statusText = document.getElementById('qi-status-text') as HTMLElement | null
const btnPauseResume = document.getElementById('qi-btn-pause-resume') as HTMLButtonElement | null
const btnClearGuides = document.getElementById('qi-btn-clear-guides') as HTMLButtonElement | null
const btnStop = document.getElementById('qi-btn-stop') as HTMLButtonElement | null
let submitting = false, pageGeneration = 0, focusedOnce = false
let activationId: string | undefined
let feedbackTimer: ReturnType<typeof setTimeout> | undefined
interface CompanionState {
  mode: 'new-conversation' | 'control-companion'
  sessionId?: string
  status?: 'controlling' | 'guiding' | 'paused'
  guideCount: number
  appName?: string
}
let companionState: CompanionState = { mode: 'new-conversation', guideCount: 0 }
const COPY = {
  en: {
    placeholder: 'Ask Klaus anything…',
    companionPlaceholder: 'Say "stop", "clear guides", "scroll down", or type a follow-up…',
    send: 'Send',
    close: 'Close',
    hideKeepControl: 'Hide (keeps control)',
    statusControlling: 'Controlling screen',
    statusGuiding: 'Screen guide active',
    statusPaused: 'Paused — you have control',
    pause: 'Pause',
    resume: 'Resume',
    clearGuides: 'Clear guides',
    stop: 'Stop',
    micDenied: 'Microphone access is denied. Grant it in System Settings, then try again.',
    noCreds: 'Custom voice input needs a transcription key. Configure an OpenAI API model in Klaus Settings → Model Sources, or choose an account source in Settings → Voice.',
    failed: 'Transcription failed',
    submitFailed: 'Could not send',
    unconfirmed: 'Open the main Klaus window to check this message before sending again.',
    tooLarge: 'The recording is too large.',
    sourceUnavailable: 'The selected voice input source is unavailable. Choose a supported source in Klaus Settings → Voice.',
    sourceChanged: 'The voice input source changed. Start a new recording.',
    providerAuth: 'Sign in to the selected speech provider in Klaus Settings → Voice.',
    providerUsage: 'The selected speech provider reached a usage or billing limit. Check its account allowance before retrying.',
    providerFailed: 'The selected speech provider could not transcribe this recording. Check its account connection and try again.',
  },
  zh: {
    placeholder: '让 Klaus 帮你做点什么…',
    companionPlaceholder: '说「停」「清标注」「往下滚」，或输入新指令…',
    send: '发送',
    close: '关闭',
    hideKeepControl: '收起（不停止控屏）',
    statusControlling: '正在控屏',
    statusGuiding: '屏幕引导中',
    statusPaused: '已暂停控制',
    pause: '暂停',
    resume: '继续',
    clearGuides: '清标注',
    stop: '停止',
    micDenied: '麦克风权限被拒绝，请在系统设置中授权后重试。',
    noCreds: '自定义语音输入需要转写密钥，请在 Klaus 设置 → 模型来源中添加 OpenAI API 模型，或在设置 → 语音中选择账号来源。',
    failed: '转写失败',
    submitFailed: '发送失败',
    unconfirmed: '请先在 Klaus 主窗口检查这条消息，再决定是否重新发送。',
    tooLarge: '录音过大。',
    sourceUnavailable: '所选语音输入来源不可用，请在 Klaus 设置 → 语音中选择受支持的来源。',
    sourceChanged: '语音输入来源已更改，请重新录音。',
    providerAuth: '请在 Klaus 设置 → 语音中登录所选语音服务。',
    providerUsage: '所选语音服务已达到用量或计费限制，请检查账号额度后重试。',
    providerFailed: '所选语音服务未能转写此录音，请检查账号连接后重试。',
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
function renderCompanion() {
  const copy = COPY[lang]
  const active = companionState.mode === 'control-companion'
  if (companionBar) companionBar.hidden = !active
  input.placeholder = active ? copy.companionPlaceholder : copy.placeholder
  hintSend.textContent = copy.send
  hintClose.textContent = active ? copy.hideKeepControl : copy.close
  if (!active) return
  const status = companionState.status ?? 'controlling'
  if (statusPill) statusPill.dataset.status = status
  if (statusText) {
    const base = status === 'paused' ? copy.statusPaused : status === 'guiding' ? copy.statusGuiding : copy.statusControlling
    statusText.textContent = companionState.appName ? `${base} · ${companionState.appName}` : base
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
    btnStop.textContent = copy.stop
  }
}
function showFeedback(text: string | undefined) {
  if (!liveText || !text) return
  if (feedbackTimer) clearTimeout(feedbackTimer)
  liveText.hidden = false
  liveText.textContent = text
  feedbackTimer = setTimeout(() => {
    if (state === 'idle' && liveText) {
      liveText.hidden = true
      liveText.textContent = ''
    }
  }, 2200)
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
  stream?: MediaStream
  timer?: ReturnType<typeof setTimeout>
}
let state: VoiceState = 'idle', capture: Capture | undefined
const VOICE_MAX_MS = VOICE_AUDIO_MAX_MS
function setVoiceState(next: VoiceState) {
  state = next
  if (micBtn) { micBtn.dataset.voiceState = next; micBtn.disabled = next === 'transcribing' || next === 'starting' }
}
function current(value: Capture) { return capture === value && !value.cancelled }
function release(value: Capture) {
  if (value.timer) clearTimeout(value.timer)
  value.timer = undefined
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
function hide() {
  pageGeneration++; cancelVoice()
  void api?.hide?.(activationId).catch(() => {})
}
api?.onFocus?.((payload: { language?: unknown; preserveDraft?: boolean; activationId?: string; companion?: CompanionState }) => {
  focusedOnce = true; pageGeneration++
  activationId = payload?.activationId
  companionState = payload?.companion
    ? {
        mode: payload.companion.mode === 'control-companion' ? 'control-companion' : 'new-conversation',
        sessionId: payload.companion.sessionId,
        status: payload.companion.status,
        guideCount: payload.companion.guideCount ?? 0,
        appName: payload.companion.appName,
      }
    : { mode: 'new-conversation', guideCount: 0 }
  applyLanguage(payload?.language); cancelVoice()
  if (!payload?.preserveDraft) input.value = ''
  submitting = false
  requestAnimationFrame(() => input.focus())
})
async function startRecording() {
  if (capture) return
  const value: Capture = { id: crypto.randomUUID(), source: 'custom', sequence: 0, startedAt: 0, cancelled: false }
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
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    if (!current(value)) { stream.getTracks().forEach(track => track.stop()); return }
    value.stream = stream
    if (value.streaming) {
      value.pcm = new VoiceSessionCapture(stream, { transport: api, operationId: value.id, source: value.source, context: input.value.slice(-4000),
        ready: id => { if (current(value)) value.id = id }, failed: error => { if (current(value)) { cancelVoice(); alert(`${COPY[lang].failed}: ${error.message}`) } } })
      await value.pcm.start()
      if (!current(value)) { await value.pcm.close(); return }
      if (liveText) { liveText.hidden = false; liveText.textContent = lang === 'zh' ? '聆听中…' : 'Listening…' }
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
      livePartials: false,
      hooks: {
        final: result => finishRecording(value, result.text),
        empty: () => { if (current(value)) cancelVoice() },
        error: code => {
          if (!current(value)) return
          cancelVoice()
          alert(code === 'no-credentials' ? COPY[lang].noCreds : code === 'audio-too-large' ? COPY[lang].tooLarge : voiceFailure(code))
        },
      },
    })
    value.pipeline = pipeline
    await pipeline.start(stream)
    if (!current(value)) { await pipeline.cancel(); return }
    value.startedAt = Date.now(); setVoiceState('recording')
    value.timer = setTimeout(stopRecording, VOICE_MAX_MS)
  } catch (error: any) {
    if (current(value)) { cancelVoice(); alert(voiceFailure(String(error?.message || error))) }
    else release(value)
  }
}
function stopRecording() {
  const value = capture
  if (!value || state !== 'recording') return
  if (value.timer) clearTimeout(value.timer)
  value.timer = undefined
  if (value.streaming) {
    setVoiceState('transcribing')
    void (async () => {
      await value.pcm?.stop()
    })().catch(error => { if (current(value)) { cancelVoice(); alert(`${COPY[lang].failed}: ${String(error?.message || error)}`) } })
  } else {
    setVoiceState('transcribing')
    void value.pipeline?.stop()
  }
}
function applyVoiceTranscript(trimmed: string) {
  if (!trimmed) return
  if (companionState.mode === 'control-companion' && !input.value.trim() && api?.fastCommand) {
    const generation = pageGeneration
    void api.fastCommand(trimmed, companionState.sessionId).then((res: { handled?: boolean; action?: string; feedback?: string } | undefined) => {
      if (generation !== pageGeneration) return
      if (res?.handled) {
        showFeedback(res.feedback)
        if (res.action === 'stop') hide()
        else void refreshCompanionState()
        return
      }
      input.value = trimmed
      input.focus()
    }).catch(() => {
      if (generation !== pageGeneration) return
      input.value = trimmed
      input.focus()
    })
    return
  }
  const existing = input.value
  input.value = existing + (existing && !/\s$/.test(existing) ? ' ' : '') + trimmed
  input.focus()
}
function finishRecording(value: Capture, text: string | undefined) {
  release(value)
  if (!current(value)) return
  capture = undefined
  const trimmed = text?.trim()
  setVoiceState('idle')
  if (trimmed) applyVoiceTranscript(trimmed)
}
api?.onSessionEvent?.((event: { sessionId?: string; seq?: number; type?: string; text?: string; code?: string }) => {
  const value = capture
  if (!value || !current(value) || !value.streaming || event.sessionId !== value.id) return
  if (event.seq !== undefined) {
    if (event.seq <= value.sequence) return
    if (event.seq !== value.sequence + 1) { cancelVoice(); alert(`${COPY[lang].failed}: speech-event-sequence`); return }
    value.sequence = event.seq
  }
  if (event.type === 'partial' && liveText) { liveText.textContent = event.text || ''; liveText.scrollTop = liveText.scrollHeight }
  if (event.type === 'error') { cancelVoice(); alert(voiceFailure(event.code || 'speech-failed')); return }
  if (event.type === 'final') {
    const text = event.text?.trim()
    cancelVoice()
    if (text) applyVoiceTranscript(text)
    else input.focus()
  }
})
btnPauseResume?.addEventListener('click', () => {
  if (companionState.mode !== 'control-companion') return
  const work = companionState.status === 'paused'
    ? api?.resumeTurn?.(companionState.sessionId)
    : api?.fastCommand?.('pause', companionState.sessionId)
  void Promise.resolve(work).then((res: { feedback?: string } | undefined) => {
    showFeedback(res?.feedback)
    void refreshCompanionState()
  }).catch(() => {})
})
btnClearGuides?.addEventListener('click', () => {
  if (companionState.mode !== 'control-companion') return
  void Promise.resolve(api?.fastCommand?.('clear guides', companionState.sessionId)).then((res: { feedback?: string } | undefined) => {
    showFeedback(res?.feedback)
    void refreshCompanionState()
  }).catch(() => {})
})
btnStop?.addEventListener('click', () => {
  if (companionState.mode !== 'control-companion') return
  void Promise.resolve(api?.stopTurn?.(companionState.sessionId)).then((res: { feedback?: string } | undefined) => {
    showFeedback(res?.feedback)
    hide()
  }).catch(() => {})
})
micBtn?.addEventListener('click', () => {
  if (state === 'recording') stopRecording()
  else if (state === 'idle') void startRecording()
})
input.addEventListener('keydown', async event => {
  if (event.key === 'Escape') {
    event.preventDefault()
    // Recorded audio is still local, so the first Escape can cancel without hiding.
    if (state === 'recording') cancelVoice()
    else hide()
    return
  }
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  const text = input.value.trim(), generation = pageGeneration
  if (!text || submitting) return
  submitting = true
  try {
    const result = await api?.submit?.(text)
    if (generation !== pageGeneration) return
    if (result?.ok) {
      input.value = ''
      if (result.handledFastCommand) {
        showFeedback(result.feedback)
        void refreshCompanionState()
      }
    }
    else alert(result?.error === 'quick-input-submission-unconfirmed' ? COPY[lang].unconfirmed : `${COPY[lang].submitFailed}: ${result?.error || 'unknown'}`)
  } catch (error: any) {
    if (generation === pageGeneration) alert(`${COPY[lang].submitFailed}: ${String(error?.message || error)}`)
  } finally { if (generation === pageGeneration) submitting = false }
})
window.addEventListener('focus', () => input.focus())
window.addEventListener('blur', () => { if (!document.hasFocus()) hide() })
window.addEventListener('pagehide', () => { pageGeneration++; cancelVoice() })
document.addEventListener('visibilitychange', () => { if (document.hidden) hide() })
export {}
