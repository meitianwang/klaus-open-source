export type MediaModelKind = 'image' | 'video' | 'audio' | 'music';
export interface EffectiveMediaModel { source: string; modelId: string }
export interface EffectiveMediaModelOption extends EffectiveMediaModel { label?: string; available: boolean; selectable?: boolean; connected?: boolean }
export interface EffectiveMediaModelCatalog {
  ok: boolean;
  selection: string;
  current: EffectiveMediaModel;
  currentBySource: Record<string, EffectiveMediaModel>;
  options: EffectiveMediaModelOption[];
}

export const GOOGLE_MEDIA_SOURCES = ['gemini', 'vertex'] as const;
export type GoogleMediaSource = typeof GOOGLE_MEDIA_SOURCES[number];
export function isGoogleMediaSource(source: unknown): source is GoogleMediaSource {
  return source === 'gemini' || source === 'vertex';
}
/** Virtual credentialId that binds Gemini media generation to the standalone Gemini API Key model source. */
export const GEMINI_SOURCE_MEDIA_CREDENTIAL_ID = 'source:gemini';
export function isGeminiSourceMediaCredential(source: GoogleMediaSource, credentialId: unknown): boolean {
  return source === 'gemini' && credentialId === GEMINI_SOURCE_MEDIA_CREDENTIAL_ID;
}
export const VERTEX_VEO_MODEL = 'veo-3.1-generate-001';
export const GOOGLE_MEDIA_MODELS = {
  image: { gemini: ['gemini-nano-banana-3'], vertex: ['gemini-nano-banana-3'] },
  video: { gemini: ['gemini-omni-1.2-flash'], vertex: ['gemini-omni-1.2-flash', VERTEX_VEO_MODEL] },
  audio: { gemini: ['gemini-3.8-flash-tts'], vertex: ['gemini-3.8-flash-tts'] },
  music: { gemini: ['lyria-4'], vertex: ['lyria-3-pro-preview'] },
} as const;
export function isGoogleMediaModel(kind: MediaModelKind, source: GoogleMediaSource, model: unknown): boolean {
  return GOOGLE_MEDIA_MODELS[kind][source].some(id => id === model);
}
/** A gateway key must never be forwarded to a different origin. */
export function supportsGoogleMediaEndpoint(source: GoogleMediaSource, model: string, baseUrl: unknown): boolean {
  if (baseUrl == null || baseUrl === '') return true;
  if (typeof baseUrl !== 'string') return false;
  const base = baseUrl.trim().replace(/\/+$/u, '');
  const origins = source === 'gemini' ? ['https://generativelanguage.googleapis.com']
    : ['https://aiplatform.googleapis.com', ...(model === VERTEX_VEO_MODEL ? ['https://us-central1-aiplatform.googleapis.com'] : [])];
  return origins.some(origin => base === origin || base === origin + '/v1' || base === origin + '/v1beta');
}
export function validVertexProject(id: string): boolean {
  return /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{6,20})$/u.test(id);
}

export const CODEX_IMAGE_MODEL = 'gpt-image-2.6-sunburst';

export const SUBSCRIPTION_MEDIA_MODELS = {
  image: {
    codex: [CODEX_IMAGE_MODEL], cursor: [''], qoder: [''],
    qwenwork: ['open-image-2', 'banana-image-2'],
    workbuddy: ['gpt-image-2.5-sunburst'], antigravity: [''], trae: [''],
    bailian: ['qwen-image-3.0-pro'], minimax: ['MiniMax-H3-Image', 'MiniMax-H3-Image-Highspeed', 'image-01'],
  },
  video: { minimax: ['MiniMax-H3', 'MiniMax-H3-Max'], workbuddy: ['kling-v3-t2v', 'kling-v3-i2v', 'kling-video-v3', 'seedance-2.5'], qwenwork: ['seedance-2.0', 'happy-horse-1.0'], trae: [''], bailian: ['wan3.0-video'] },
  audio: { minimax: ['speech-2.8-turbo', 'speech-2.8-hd', 'speech-2.6-turbo', 'speech-2.6-hd', 'speech-02-hd', 'speech-02-turbo'], bailian: ['qwen-audio-3.0-tts-plus'] },
  music: { qwenwork: ['minimax-music-2.5'] },
} as const;

/** Verified product routes stay selectable independently of account connection. */
export const SUBSCRIPTION_IMAGE_SOURCES = ['codex', 'cursor', 'qoder', 'qwenwork', 'workbuddy', 'antigravity', 'trae', 'bailian', 'minimax'] as const;

/** Verified subscription video routes stay selectable independently of account connection. */
export const SUBSCRIPTION_VIDEO_SOURCES = ['minimax', 'workbuddy', 'qwenwork', 'trae', 'bailian'] as const;

/** Verified subscription music routes are independent of local account setup. */
export const SUBSCRIPTION_MUSIC_SOURCES = ['qwenwork'] as const;

/** These defaults describe the shipped generation routes, not a language model catalog. */
export function configuredMediaModel(kind: MediaModelKind, source: string, config: { model?: unknown; provider?: unknown }): string {
  if (source === 'none' || source === 'cursor' || source === 'workbuddy' || source === 'antigravity' || source === 'trae') return '';
  if (kind === 'image' && source === 'codex') return CODEX_IMAGE_MODEL;
  // These account services own their image model and do not accept a model argument.
  if (kind === 'image' && source === 'qoder') return '';
  const saved = typeof config.model === 'string' ? config.model.trim() : '';
  if (saved) return saved;
  if (isGoogleMediaSource(source)) return GOOGLE_MEDIA_MODELS[kind][source][0];
  if (source === 'minimax') return kind === 'image' ? 'MiniMax-H3-Image' : kind === 'video' ? 'MiniMax-H3' : 'speech-2.8-turbo';
  if (source === 'bailian') return kind === 'image' ? 'qwen-image-3.0-pro' : kind === 'video' ? 'wan3.0-video' : 'qwen-audio-3.0-tts-plus';
  if (kind === 'image') return config.provider === 'google' ? 'gemini-2.5-flash-image' : config.provider === 'doubao-ark' ? '' : CODEX_IMAGE_MODEL;
  if (kind === 'audio') return config.provider === 'minimax' ? 'speech-2.8-turbo' : config.provider === 'dashscope' ? 'qwen3-tts-flash' : config.provider === 'zhipu' ? 'glm-tts' : 'gpt-4o-mini-tts';
  return '';
}

/** Preference fields never include account credentials or a service endpoint. */
export function mediaPreferenceFields(kind: MediaModelKind, source: string): string[] | null {
  if (isGoogleMediaSource(source)) return source === 'vertex' ? ['model', 'credentialId', 'projectId'] : ['model', 'credentialId'];
  if (source === 'trae') return kind === 'image' || kind === 'video' ? [] : null;
  if (source === 'antigravity') return kind === 'image' ? ['model'] : null;
  if (source === 'qwenwork') return kind === 'image' ? ['model'] : kind === 'video' || kind === 'music' ? ['model'] : null;
  if (source === 'workbuddy') return kind === 'image' ? ['model'] : kind === 'video' ? ['model'] : kind === 'audio' ? [] : null;
  if (source === 'minimax') return kind === 'image' || kind === 'video' || kind === 'audio' ? ['model'] : null;
  if (source === 'bailian') return kind === 'image' || kind === 'video' || kind === 'audio' ? ['model'] : null;
  return null;
}
