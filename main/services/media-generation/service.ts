import { MediaGenerationError, mediaGenerationErrorText, MediaGenerationTimeout } from './errors';
import { isGoogleMediaSource } from '../../../contracts/effective-media-models';
import { generateGoogle, googleMediaConnection, resumeGoogleVideo, type GoogleMediaAccess } from './google';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, realpath, rm } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import type { Json } from '../../ipc/contract';
import { providerCapabilities } from '../../../contracts/provider-capabilities';
import { inspectDynamicToolAbort, type DynamicTools } from '../../sessions/dynamic-tools';
import { toolText } from '../cron-tools';
import { AUTH_MODES } from '../model-sources';
import type { ModelFeatureSettings } from '../model-features';
import { object, string, type JsonObject } from '../service-types';
import { localScratchDirPath } from '../session-init';
import type { SubscriptionAuthService } from '../subscription-auth';
import type { WorkspaceStore } from '../workspaces';
import { generationArguments, GENERATION_TOOL_SPECS, LIMITS, type GeneratedFile, type GenerationContext, type GenerationInput, type GenerationTool, type MediaKind, type SourceImage } from './contract';
import { base64Bytes, MediaHttp, TransportFailure } from './http';
import type { ImageFailureLog } from './image-failures';
import { ImageTrace, type ImageTraceSink } from './image-trace';
import { audioFile, imageFile, videoFile, MediaProviders, type ProviderOptions } from './providers';

/** The conversation source whose media routes run on its own subscription key. */
const MINIMAX_MEDIA_SOURCE = 'minimax';
/** The conversation source whose media routes run on the Token Plan key. */
const BAILIAN_MEDIA_SOURCE = 'bailian';
/** The stored video provider value that selects the MiniMax task protocol. */
const MINIMAX_VIDEO_PROVIDER = 'minimax';
/** The stored audio provider value that selects the MiniMax speech protocol. */
const MINIMAX_AUDIO_PROVIDER = 'minimax';
const REMOTE_WORKSPACE_MEDIA_NOTE = "Note: Stored in this computer's local session scratch directory, not on the remote SSH host.";
const REMOTE_SOURCE_IMAGE_ERROR = 'Remote SSH paths (ssh://) cannot be used directly in source_images. Download the reference image from the remote SSH host to this computer first, then pass its local absolute path.';

export interface NativeMediaConnection {
  status(signal: AbortSignal): Promise<Json>; capabilities(signal: AbortSignal): Promise<Json>;
  image(params: JsonObject, signal: AbortSignal): Promise<Json>; video(params: JsonObject, signal: AbortSignal): Promise<Json>; audio(params: JsonObject, signal: AbortSignal): Promise<Json>;
}
export interface MediaGenerationDeps {
  imageFailures: Pick<ImageFailureLog, 'record'>;
  imageTrace: ImageTraceSink;
  features: Pick<ModelFeatureSettings, 'getMedia' | 'getImageSelection' | 'getVideoSelection' | 'getAudioSelection' | 'getMusicSelection'>;
  workspaces: Pick<WorkspaceStore, 'configRoot' | 'resolveSessionDirectory' | 'withDirectoryOperation'>;
  subscriptions: Pick<SubscriptionAuthService, 'codexAccessToken'>;
  /** The integration uses only qoder/status and qoder/generateImage named engine methods. */
  qoder: { status(signal: AbortSignal): Promise<Json>; generate(params: JsonObject, signal: AbortSignal): Promise<Json> };
  /** QwenWork native media uses account-owned named methods with cancellation. */
  qwenwork: NativeMediaConnection;
  /** Cursor native media operations keep their credentials inside the engine. */
  cursor?: { status(signal: AbortSignal): Promise<Json>; image(params: JsonObject, signal: AbortSignal): Promise<Json>; audio(params: JsonObject, signal: AbortSignal): Promise<Json> };
  /** WorkBuddy media operations use account-owned, cancellable named engine methods. */
  workbuddy?: NativeMediaConnection;
  /** Antigravity image generation uses account-owned named engine methods. */
  antigravity?: NativeMediaConnection;
  /** TRAE CN media operations retain the service-default model identity. */
  trae?: NativeMediaConnection;
  /** The MiniMax video route uses minimax/mediaCredential; the host runs the task protocol itself. */
  minimax?: { credential(signal: AbortSignal): Promise<{ apiKey: string; baseUrl: string; region: string } | undefined> };
  /** The Bailian audio route uses bailian/mediaCredential; the host runs the plan's speech protocol itself. */
  bailian?: { credential(signal: AbortSignal): Promise<{ apiKey: string; baseUrl: string; region: string } | undefined> };
  google?: GoogleMediaAccess;
  fetch?: typeof fetch;
  onPublished?: (sessionId: string, paths: string[]) => void;
  providerOptions?: Omit<ProviderOptions, 'onImageRequest'>;
  deadlines?: Partial<{ image: number; video: number; audio: number; request: number }>;
}
interface Operation { sessionId: string; controller: AbortController; work: Promise<Json> }

type RecoverableMediaTask =
  | {
      id: string;
      sessionId: string;
      tool: GenerationTool;
      kind: 'video';
      createdAt: number;
      route: 'minimax' | 'bailian';
      remoteTaskId: string;
    }
  | {
      id: string;
      sessionId: string;
      tool: GenerationTool;
      kind: 'video';
      createdAt: number;
      route: 'google-veo';
      remoteTaskId: string;
      googleConfig: JsonObject;
    };

const MAX_FAILED_TURN_ENTRIES = 512;
const MAX_RECOVERABLE_TASKS = 256;
const RECOVERABLE_TASK_TTL_MS = 24 * 60 * 60 * 1000;

/** Each media kind runs on the global backend selected in default model settings,
 *  independently of the conversation's language source. */
export class MediaGenerationService {
  private readonly operations = new Set<Operation>();
  private readonly failedTurnTools = new Map<string, string>();
  private readonly recoverableTasks = new Map<string, RecoverableMediaTask>();
  private readonly lifetime = new AbortController();
  private closing?: Promise<void>;
  constructor(private readonly deps: MediaGenerationDeps) {}
  execute(name: GenerationTool, input: Json, context: GenerationContext): Promise<Json> {
    if (this.lifetime.signal.aborted) return Promise.resolve(toolText('Media generation is closed.', false));
    if (this.operations.size >= 4) return Promise.resolve(toolText('Four media requests are already pending. Wait for one to finish.', false));
    const controller = new AbortController(), signal = AbortSignal.any([context.signal, this.lifetime.signal, controller.signal]);
    const check = (): void => {
      signal.throwIfAborted();
      try { context.assertCurrent(); } catch (error) { controller.abort(error); throw error; }
    };
    const operation: Operation = { sessionId: context.sessionId, controller, work: Promise.resolve(null) };
    operation.work = this.run(name, input, context, signal, check).finally(() => this.operations.delete(operation));
    this.operations.add(operation); return operation.work;
  }
  private async run(name: GenerationTool, raw: Json, context: GenerationContext, signal: AbortSignal, check: () => void): Promise<Json> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new AbortController(), combined = AbortSignal.any([signal, deadline.signal]);
    const current = (): void => { combined.throwIfAborted(); check(); };
    const secrets: string[] = [];
    const trace = name === 'generate_image' ? new ImageTrace(this.deps.imageTrace) : undefined;
    const onImageRequest = (model?: string): void => trace?.start(context, model, secrets);
    const turnId = context.turnId?.trim();
    const turnKey = turnId ? `${context.sessionId}\0${turnId}\0${name}` : undefined;
    let activeTaskId: string | undefined;
    try {
      current();
      if (!context.sessionId || !AUTH_MODES.some(source => source === context.source)) throw new MediaGenerationError('The conversation has no valid model source.');
      const priorFailure = turnKey ? this.failedTurnTools.get(turnKey) : undefined;
      if (priorFailure) {
        return toolText(
          `${name} already failed earlier in this turn (${priorFailure}). Do not retry ${name} in this turn; report the failure to the user and wait for their next message.`,
          false,
        );
      }
      const kind: MediaKind = name === 'generate_image' ? 'image' : name === 'generate_video' ? 'video' : name === 'generate_music' ? 'music' : 'audio', args = generationArguments(name, raw);
      const milliseconds = kind === 'image' ? this.deps.deadlines?.image ?? LIMITS.imageMs
        : kind === 'video' ? this.deps.deadlines?.video ?? LIMITS.videoMs
        : this.deps.deadlines?.audio ?? LIMITS.audioMs;
      if (args.taskId) {
        const entry = this.lookupRecoverableTask(args.taskId, context.sessionId, name);
        activeTaskId = entry.id;
        timer = setTimeout(() => deadline.abort(new MediaGenerationTimeout()), milliseconds);
        const files = await this.resumeRecoverableTask(entry, combined, current, secrets);
        current();
        const published = await this.publish(files, kind, context.sessionId, current, paths => {
          trace?.published(paths);
          context.onPublished?.(paths);
        });
        this.recoverableTasks.delete(entry.id);
        return published;
      }
      // Every media kind reads its own global backend selection: which route runs is
      // a settings choice, independent of the conversation's language source.
      const selection = kind === 'image'
        ? string(object(this.deps.features.getImageSelection()).selection) || 'none'
        : kind === 'video'
          ? string(object(this.deps.features.getVideoSelection()).selection) || 'none'
          : kind === 'music' ? string(object(this.deps.features.getMusicSelection()).selection) || 'none'
          : string(object(this.deps.features.getAudioSelection()).selection) || 'none';
      if (selection === 'none') throw new MediaGenerationError(`${kind === 'image' ? 'Image' : kind === 'music' ? 'Music' : kind === 'video' ? 'Video' : 'Speech'} generation is disabled. Select a source in Settings → Multimodal Models.`);
      if (kind === 'video' && selection === 'custom') throw new MediaGenerationError('Video generation requires a supported source. Open Settings → Multimodal Models and select one.');
      if (kind === 'audio' && selection === 'custom') throw new MediaGenerationError('Speech generation requires a supported source. Open Settings → Multimodal Models and select one.');
      if (kind === 'audio' && selection === 'qwenwork') throw new MediaGenerationError('This source generates music. Select a speech source in Settings → Multimodal Models.');
      const googleSource = isGoogleMediaSource(selection) ? selection : undefined;
      if (kind === 'music' && selection !== 'qwenwork' && !googleSource) throw new MediaGenerationError('The selected music source is unavailable. Select a supported source in Settings → Multimodal Models.');
      if (selection === 'antigravity' && kind !== 'image') throw new MediaGenerationError('This media operation is unavailable. Check Settings → Multimodal Models.');
      if (selection === 'trae' && kind !== 'image' && kind !== 'video') throw new MediaGenerationError('This media operation is unavailable. Check Settings → Multimodal Models.');
      const cursor = selection === 'cursor', nativeSource = selection === 'workbuddy' || selection === 'qwenwork' || selection === 'antigravity' || selection === 'trae' ? selection : undefined;
      const native = nativeSource ? this.deps[nativeSource] : undefined;
      if (kind === 'video' && args.seconds !== undefined) {
        if (nativeSource === 'qwenwork' && (args.seconds < 4 || args.seconds > 15)) throw new MediaGenerationError('Video duration must be between 4 and 15 seconds.');
      }
      if (cursor && kind === 'video') throw new MediaGenerationError('Video generation is unavailable. Check Settings → Multimodal Models.');
      if (cursor && args.emotion !== undefined) throw new MediaGenerationError('Speech does not support the emotion override. Omit emotion.');
      if (cursor && args.speed !== undefined && args.speed < 0.75) throw new MediaGenerationError('Speech speed must be between 0.75 and 2.');
      // A subscription selection (image or MiniMax audio/video) owns its credentials,
      // so a saved custom endpoint must never redirect or block it; only the `custom`
      // selection reads the stored endpoint row.
      let config: JsonObject = cursor || nativeSource || !googleSource && kind === 'image' && selection !== 'custom' && selection !== MINIMAX_MEDIA_SOURCE && selection !== BAILIAN_MEDIA_SOURCE ? {} : object(this.deps.features.getMedia(kind, { source: selection })); current();
      if (string(config.apiKey)) secrets.push(string(config.apiKey));
      timer = setTimeout(() => deadline.abort(new MediaGenerationTimeout()), milliseconds);
      const onTaskAccepted = (remoteTaskId: string): void => {
        if (kind !== 'video' || !remoteTaskId) return;
        const id = `media-task-${randomUUID()}`;
        if (google && google.source === 'vertex') {
          this.registerRecoverableTask({
            id, sessionId: context.sessionId, tool: name, kind: 'video', createdAt: Date.now(),
            route: 'google-veo', remoteTaskId,
            googleConfig: { source: 'vertex', credentialId: string(config.credentialId), projectId: google.project, model: google.model },
          });
          activeTaskId = id;
        } else if (string(config.provider) === 'bailian') {
          this.registerRecoverableTask({
            id, sessionId: context.sessionId, tool: name, kind: 'video', createdAt: Date.now(),
            route: 'bailian', remoteTaskId,
          });
          activeTaskId = id;
        } else if (string(config.provider) === MINIMAX_VIDEO_PROVIDER) {
          this.registerRecoverableTask({
            id, sessionId: context.sessionId, tool: name, kind: 'video', createdAt: Date.now(),
            route: 'minimax', remoteTaskId,
          });
          activeTaskId = id;
        }
      };
      const providers = new MediaProviders(new MediaHttp(async (url, init) => { current(); return (this.deps.fetch ?? fetch)(url, init); }, this.deps.deadlines?.request),
        { ...this.deps.providerOptions, onImageRequest, onTaskAccepted });
      const input: GenerationInput = { prompt: args.prompt, sources: [], ...(args.size ? { size: args.size } : {}), ...(args.seconds ? { seconds: args.seconds } : {}), ...(args.voice ? { voice: args.voice } : {}), ...(args.emotion ? { emotion: args.emotion } : {}), ...(args.speed !== undefined ? { speed: args.speed } : {}) };
      // Reject an unavailable backend before reading source bytes. The image
      // backend is the global selection; a subscription choice must still be
      // signed in at call time.
      let codex: { accessToken: string; accountId: string } | undefined, qoder = false;
      if (googleSource && !this.deps.google) throw new MediaGenerationError('Generation connection unavailable. Check Settings → Multimodal Models.');
      const google = googleSource ? await googleMediaConnection(this.deps.google!, googleSource, kind, config, combined, current, this.deps.deadlines?.request) : undefined;
      if (nativeSource) {
        if (!native) throw new MediaGenerationError(`The media generation connection is unavailable.`);
        const status = object(await native.status(combined)); current();
        if (status.loggedIn !== true || status.needsLogin === true || status.needsReimport === true) throw new MediaGenerationError(`Reconnect the generation account in Settings before generating media.`);
        const capabilities = providerCapabilities(await native.capabilities(combined)); current();
        const operation = kind === 'image' && args.paths.length ? 'imageEdit' : kind;
        const capability = capabilities[operation];
        if (!capability.available) throw new MediaGenerationError(`This media operation is currently unavailable.`);
        if (args.paths.length && capability.referenceImages !== true) throw new MediaGenerationError(`Reference images are not supported for this operation.`);
        if (args.emotion !== undefined || args.voice !== undefined && capability.voice !== true || args.speed !== undefined && capability.speed !== true) throw new MediaGenerationError(`The requested voice, speed or emotion override is not supported. Omit unsupported overrides.`);
        if (nativeSource === 'qwenwork' && kind === 'image' && args.prompt.length > 2500) throw new MediaGenerationError('Image prompts must contain at most 2500 characters.');
        config = object(this.deps.features.getMedia(kind, { source: nativeSource })); current();
        const model = string(config.model) || (kind === 'image' ? capabilities.image.defaultModel || capabilities.image.models?.[0]?.id : capability.defaultModel);
        if (kind === 'image' && !model && nativeSource !== 'trae' || model && !capability.models?.some(row => row.id === model)) throw new MediaGenerationError(operation === 'imageEdit'
          ? `Image editing is unavailable with the current settings. Choose an editing-capable configuration in Settings.`
          : `The current media configuration is no longer available. Update it in Settings.`);
        config = model ? { model } : {};
      }
      if (cursor) {
        if (!this.deps.cursor) throw new MediaGenerationError('The media generation connection is unavailable.');
        const status = object(await this.deps.cursor.status(combined)); current();
        if (status.loggedIn !== true || status.needsLogin === true || status.needsReimport === true) throw new MediaGenerationError('Reconnect the generation account in Settings before generating media.');
      }
      if (kind === 'image' && selection === 'codex') {
        codex = await this.deps.subscriptions.codexAccessToken(combined); current();
        if (codex?.accessToken) secrets.push(codex.accessToken);
      } else if (kind === 'image' && selection === 'qoder') {
        try { qoder = object(await this.deps.qoder.status(combined)).loggedIn === true; } catch { current(); }
        current();
      }
      if (kind === 'image' && !cursor && !google && !nativeSource && selection !== MINIMAX_MEDIA_SOURCE && selection !== BAILIAN_MEDIA_SOURCE && !string(config.provider) && !codex?.accessToken && !qoder) throw new MediaGenerationError(`Image generation is not configured. Open Settings → Multimodal Models and check the image settings.`);
      // The MiniMax audio and video routes spend the plan's own subscription, so their
      // credential comes from the engine rather than from any stored endpoint row. The
      // global selection IS the explicit choice here — the user picked the MiniMax
      // source in settings — so a stored endpoint row cannot override it; that row
      // belongs to the custom selection instead.
      let minimax: { apiKey: string; baseUrl: string; region: string } | undefined;
      if (selection === MINIMAX_MEDIA_SOURCE) {
        minimax = await (this.deps.minimax?.credential(combined) ?? Promise.resolve(undefined)); current();
        if (!minimax) throw new MediaGenerationError(kind === 'video'
          ? `Video generation needs an eligible subscription credential. Open Settings → Multimodal Models and check the generation account.`
          : kind === 'image'
            ? `Image generation needs an eligible subscription credential. Open Settings → Multimodal Models and check the generation account.`
            : `Audio generation needs a subscription credential. Open Settings → Multimodal Models and check the generation account.`);
        if (string(minimax.apiKey)) secrets.push(string(minimax.apiKey));
        // The stored model and voice are the knobs that matter on this route: they pick
        // the model against the default and name its timbre. Base URL and key stay the
        // ones the engine resolved, so a stale saved endpoint cannot point a
        // subscription key at another host.
        config = { provider: kind === 'video' ? MINIMAX_VIDEO_PROVIDER : kind === 'image' ? MINIMAX_MEDIA_SOURCE : MINIMAX_AUDIO_PROVIDER, baseUrl: minimax.baseUrl, apiKey: minimax.apiKey,
          ...(string(config.model) ? { model: string(config.model) } : {}), ...(string(config.voice) ? { voice: string(config.voice) } : {}) };
      }
      // Bailian image, video and speech routes spend the Token Plan's own allowance,
      // so their credential comes from the engine exactly like MiniMax's does.
      let bailian: { apiKey: string; baseUrl: string; region: string } | undefined;
      if ((kind === 'audio' || kind === 'image' || kind === 'video') && selection === BAILIAN_MEDIA_SOURCE) {
        bailian = await (this.deps.bailian?.credential(combined) ?? Promise.resolve(undefined)); current();
        if (!bailian) throw new MediaGenerationError(kind === 'image'
          ? 'Image generation needs a subscription credential. Open Settings → Multimodal Models and check the generation account.'
          : kind === 'video'
            ? 'Video generation needs a subscription credential. Open Settings → Multimodal Models and check the generation account.'
            : 'Audio generation needs a subscription credential. Open Settings → Multimodal Models and check the generation account.');
        if (string(bailian.apiKey)) secrets.push(string(bailian.apiKey));
        config = { provider: 'bailian', baseUrl: bailian.baseUrl, apiKey: bailian.apiKey,
          ...(string(config.model) ? { model: string(config.model) } : {}), ...(string(config.voice) ? { voice: string(config.voice) } : {}) };
      }
      if (kind === 'audio' && !cursor && !google && !nativeSource && !string(config.provider)) throw new MediaGenerationError(`Audio generation is not configured. Open Settings → Multimodal Models and check the speech settings.`);
      const minimaxLegacyImage = selection === MINIMAX_MEDIA_SOURCE && (string(config.model) === 'image-01' || string(config.model) === 'image-01-live');
      if (args.paths.length && (qoder || kind === 'image' && (selection === BAILIAN_MEDIA_SOURCE || minimaxLegacyImage))) throw new MediaGenerationError('This provider is text-to-image only; source images are not supported.');
      if (kind === 'video' && args.paths.length && !google && !nativeSource && selection !== BAILIAN_MEDIA_SOURCE) throw new MediaGenerationError('The selected video backend does not support reference images.');
      input.sources = await this.sources(args.paths, current); current();
      if ((cursor || nativeSource === 'qwenwork') && (input.sources.some(source => source.bytes.length > 4 * 1024 * 1024) || input.sources.reduce((total, source) => total + source.bytes.length, 0) > 8 * 1024 * 1024)) {
        throw new MediaGenerationError(`Reference images must be no larger than 4 MiB each and 8 MiB combined.`);
      }
      let files: GeneratedFile[];
      if (google) {
        files = [await generateGoogle(google, kind, input, args.lyrics, combined, { ...this.deps.providerOptions, onImageRequest, onTaskAccepted })];
      } else if (nativeSource) {
        const references: JsonObject = input.sources.length ? { referenceImages: input.sources.map(source => ({ dataBase64: source.bytes.toString('base64'), mimeType: source.mime })) } : {};
        const session: JsonObject = nativeSource === 'workbuddy' || /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(context.sessionId) ? { sessionId: context.sessionId } : {};
        const model: JsonObject = string(config.model) ? { model: string(config.model) } : {};
        const params: JsonObject = { prompt: input.prompt, ...session, ...(input.size ? { size: input.size } : {}), ...model, ...references };
        if (kind === 'image') onImageRequest(string(params.model));
        const reply = object(kind === 'image' ? await native!.image(params, combined)
          : kind === 'video' ? await native!.video({ ...params, ...(input.seconds !== undefined ? { seconds: input.seconds } : {}) }, combined)
          : await native!.audio(nativeSource === 'qwenwork' ? { prompt: input.prompt, ...session, ...model, ...(args.lyrics !== undefined ? { lyrics: args.lyrics } : {}) }
            : { text: input.prompt, ...(input.voice ? { voice: input.voice } : {}), ...(input.speed !== undefined ? { speed: input.speed } : {}) }, combined));
        current();
        if (kind === 'image' && (nativeSource === 'antigravity' || nativeSource === 'trae')) {
          const images = reply.images === undefined ? [reply] : reply.images;
          if (!Array.isArray(images) || !images.length || images.length > 8) throw new MediaGenerationError('The generation service returned an invalid image collection.');
          files = images.map(value => {
            const image = object(value), file = imageFile(base64Bytes(image.imageBase64, LIMITS.imageBytes));
            if (image.mimeType !== file.mime) throw new MediaGenerationError('The returned media type does not match its generated file.');
            return file;
          });
        } else {
          files = [kind === 'image' ? imageFile(base64Bytes(reply.imageBase64, LIMITS.imageBytes))
            : kind === 'video' ? videoFile(base64Bytes(reply.videoBase64, LIMITS.videoBytes), 'mp4')
            : audioFile(base64Bytes(reply.audioBase64, LIMITS.audioBytes))];
          if (typeof reply.mimeType !== 'string' || reply.mimeType !== files[0]!.mime) throw new MediaGenerationError(`The returned media type does not match its generated file.`);
        }
      } else if (cursor) {
        if (kind === 'image') onImageRequest();
        const reply = object(kind === 'image'
          ? await this.deps.cursor!.image({ prompt: input.prompt,
            ...(input.size ? { size: input.size } : {}),
            ...(context.source === 'cursor' && context.modelSelection ? { modelSelection: context.modelSelection } : {}),
            ...(input.sources.length ? { referenceImages: input.sources.map(source => ({ dataBase64: source.bytes.toString('base64'), mimeType: source.mime })) } : {}),
          }, combined)
          : await this.deps.cursor!.audio({ text: input.prompt,
            ...(input.voice ? { voice: input.voice } : {}), ...(input.speed !== undefined ? { speed: input.speed } : {}),
          }, combined));
        current();
        files = [kind === 'image' ? imageFile(base64Bytes(reply.imageBase64, LIMITS.imageBytes)) : audioFile(base64Bytes(reply.audioBase64, LIMITS.audioBytes))];
        if (typeof reply.mimeType !== 'string' || reply.mimeType !== files[0]!.mime) throw new MediaGenerationError('The returned media type does not match its generated file.');
      } else if (kind === 'audio') {
        // Five speech protocols, dispatched on the stored provider: MiniMax's own
        // hex-inlined one, the Token Plan gateway's SpeechSynthesizer route, the
        // public DashScope route, and the two backends that speak the
        // OpenAI-compatible shape but insist on their own containers and limits.
        const provider = string(config.provider);
        if (provider !== 'minimax' && provider !== 'dashscope' && provider !== 'bailian' && provider !== 'openai-compatible' && provider !== 'zhipu') throw new MediaGenerationError('Unknown audio generation provider.');
        const result = provider === 'minimax' ? await providers.minimaxSpeech(config, input, combined)
          : provider === 'dashscope' ? await providers.dashscopeSpeech(config, input, combined)
          : provider === 'bailian' ? await providers.bailianSpeech(config, input, combined)
          : provider === 'zhipu' ? await providers.zhipuSpeech(config, input, combined)
          : await providers.openaiSpeech(config, input, combined);
        files = [result.file];
      } else if (kind === 'video') {
        const result = string(config.provider) === 'bailian'
          ? await providers.bailianVideo(config, input, combined)
          : await providers.minimaxVideo(config, input, combined);
        files = [result.file];
      } else if (codex?.accessToken) {
        files = await providers.codexImage(input, codex, combined);
      } else if (qoder) {
        files = await providers.qoderImage(input, context.sessionId, combined, async (params, callSignal) => {
          current();
          try { const result = await this.deps.qoder.generate(params, callSignal); current(); return result; }
          catch (error) { current(); if (error instanceof MediaGenerationTimeout) throw error; throw new MediaGenerationError('Image generation failed.'); }
        });
      } else if (string(config.provider) === 'bailian') files = await providers.bailianImage(config, input, combined);
      else if (string(config.provider) === 'minimax') files = await providers.minimaxImage(config, input, combined);
      else throw new MediaGenerationError('Unknown image generation provider.');
      current();
      const published = await this.publish(files, kind, context.sessionId, current, paths => {
        trace?.published(paths);
        context.onPublished?.(paths);
      });
      if (activeTaskId) this.recoverableTasks.delete(activeTaskId);
      return published;
    } catch (error) {
      if (timer) clearTimeout(timer);
      // Record only settled failures, not user cancellation, session teardown or a retried poll.
      const failure = deadline.signal.aborted ? deadline.signal.reason : error;
      trace?.failed(signal.aborted, failure instanceof MediaGenerationError ? failure.diagnostic?.code : undefined);
      if (name === 'generate_image' && !signal.aborted && failure instanceof MediaGenerationError && failure.diagnostic) {
        await this.deps.imageFailures.record(context.sessionId, failure.diagnostic);
      }
      const timedOutOrAborted = combined.aborted || error instanceof MediaGenerationTimeout || failure instanceof MediaGenerationTimeout;
      const shouldTripTurnBreaker = !this.lifetime.signal.aborted && (!signal.aborted || inspectDynamicToolAbort(signal)?.kind === 'timeout');
      if (timedOutOrAborted && activeTaskId && !this.lifetime.signal.aborted) {
        if (shouldTripTurnBreaker) this.recordTurnFailure(turnKey, 'timed out waiting for remote task');
        return toolText(
          `Media generation was cancelled or timed out; an accepted remote job may still complete at the provider. Retrieve it later without resubmitting by calling ${name} with task_id: ${activeTaskId}`,
          false,
        );
      }
      if (!timedOutOrAborted && activeTaskId && !(error instanceof TransportFailure)) {
        this.recoverableTasks.delete(activeTaskId);
      }
      if (combined.aborted) {
        if (shouldTripTurnBreaker) this.recordTurnFailure(turnKey, 'timed out');
        return toolText('Media generation was cancelled or timed out. An accepted remote job may still finish at the provider; no later result will be saved by this request.', false);
      }
      let message = mediaGenerationErrorText(error);
      if (name === 'generate_image' && error instanceof TransportFailure && error.diagnostic && error.diagnostic.code !== 'NETWORK_ERROR') {
        message += ` Network code: ${error.diagnostic.code}.`;
      }
      for (const secret of secrets) if (secret) message = message.split(secret).join('[redacted]');
      const clipped = message.slice(0, 2000);
      if (shouldTripTurnBreaker) this.recordTurnFailure(turnKey, clipped.slice(0, 240));
      return toolText(clipped, false);
    } finally { if (timer) clearTimeout(timer); }
  }
  private recordTurnFailure(turnKey: string | undefined, summary: string): void {
    if (!turnKey) return;
    if (!this.failedTurnTools.has(turnKey) && this.failedTurnTools.size >= MAX_FAILED_TURN_ENTRIES) {
      const oldest = this.failedTurnTools.keys().next().value;
      if (oldest !== undefined) this.failedTurnTools.delete(oldest);
    }
    this.failedTurnTools.set(turnKey, summary);
  }
  private registerRecoverableTask(entry: RecoverableMediaTask): void {
    const now = Date.now();
    for (const [key, item] of this.recoverableTasks) {
      if (now - item.createdAt > RECOVERABLE_TASK_TTL_MS) this.recoverableTasks.delete(key);
    }
    if (!this.recoverableTasks.has(entry.id) && this.recoverableTasks.size >= MAX_RECOVERABLE_TASKS) {
      const oldest = this.recoverableTasks.keys().next().value;
      if (oldest !== undefined) this.recoverableTasks.delete(oldest);
    }
    this.recoverableTasks.set(entry.id, entry);
  }
  private lookupRecoverableTask(taskId: string, sessionId: string, tool: GenerationTool): RecoverableMediaTask {
    const entry = this.recoverableTasks.get(taskId);
    if (!entry || Date.now() - entry.createdAt > RECOVERABLE_TASK_TTL_MS) {
      if (entry) this.recoverableTasks.delete(taskId);
      throw new MediaGenerationError('Unknown or expired media task_id. Report this to the user instead of starting a duplicate generation.');
    }
    if (entry.sessionId !== sessionId || entry.tool !== tool) {
      throw new MediaGenerationError('Unknown or expired media task_id. Report this to the user instead of starting a duplicate generation.');
    }
    return entry;
  }
  private async resumeRecoverableTask(entry: RecoverableMediaTask, combined: AbortSignal, current: () => void, secrets: string[]): Promise<GeneratedFile[]> {
    const providers = new MediaProviders(new MediaHttp(async (url, init) => { current(); return (this.deps.fetch ?? fetch)(url, init); }, this.deps.deadlines?.request),
      { ...this.deps.providerOptions });
    if (entry.route === 'google-veo') {
      if (!this.deps.google) throw new MediaGenerationError('Generation connection unavailable. Check Settings → Multimodal Models.');
      const google = await googleMediaConnection(this.deps.google, 'vertex', 'video', entry.googleConfig, combined, current, this.deps.deadlines?.request);
      return [await resumeGoogleVideo(google, entry.remoteTaskId, combined, this.deps.providerOptions)];
    }
    if (entry.route === 'bailian') {
      const bailian = await (this.deps.bailian?.credential(combined) ?? Promise.resolve(undefined)); current();
      if (!bailian) throw new MediaGenerationError('Video generation needs a subscription credential. Open Settings → Multimodal Models and check the generation account.');
      if (string(bailian.apiKey)) secrets.push(string(bailian.apiKey));
      const result = await providers.resumeBailianVideo({ provider: 'bailian', baseUrl: bailian.baseUrl, apiKey: bailian.apiKey }, entry.remoteTaskId, combined);
      return [result.file];
    }
    const minimax = await (this.deps.minimax?.credential(combined) ?? Promise.resolve(undefined)); current();
    if (!minimax) throw new MediaGenerationError('Video generation needs an eligible subscription credential. Open Settings → Multimodal Models and check the generation account.');
    if (string(minimax.apiKey)) secrets.push(string(minimax.apiKey));
    const result = await providers.resumeMinimaxVideo({ provider: MINIMAX_VIDEO_PROVIDER, baseUrl: minimax.baseUrl, apiKey: minimax.apiKey }, entry.remoteTaskId, combined);
    return [result.file];
  }
  private resolvePublishDirectory(sessionId: string): { path: string; isRemoteWorkspace: boolean } {
    const bound = this.deps.workspaces.resolveSessionDirectory(sessionId);
    return bound.startsWith('ssh://')
      ? { path: localScratchDirPath(sessionId, this.deps.workspaces.configRoot), isRemoteWorkspace: true }
      : { path: bound, isRemoteWorkspace: false };
  }
  private async sources(paths: string[], check: () => void): Promise<SourceImage[]> {
    const images: SourceImage[] = [];
    for (const path of paths) {
      check();
      if (/^ssh:\/\//iu.test(path.trim())) throw new MediaGenerationError(REMOTE_SOURCE_IMAGE_ERROR);
      if (!isAbsolute(path)) throw new MediaGenerationError('Source image paths must be absolute.');
      const canonical = await realpath(path); check();
      const file = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const info = await file.stat(); check();
        if (!info.isFile() || info.size > LIMITS.sourceBytes) throw new MediaGenerationError('A source image must be a regular file no larger than 20 MiB.');
        const bytes = Buffer.alloc(info.size); let offset = 0;
        while (offset < bytes.length) { check(); const read = await file.read(bytes, offset, bytes.length - offset, offset); if (!read.bytesRead) throw new MediaGenerationError('The source image changed while it was being read.'); offset += read.bytesRead; }
        check(); const image = imageFile(bytes); images.push({ bytes, mime: image.mime, name: basename(path) });
      } finally { await file.close(); }
    }
    return images;
  }
  private publish(files: GeneratedFile[], kind: MediaKind, sessionId: string, check: () => void, onPublished?: (paths: string[]) => void): Promise<Json> {
    const workspace = this.deps.workspaces;
    return workspace.withDirectoryOperation(async () => { check(); return [this.resolvePublishDirectory(sessionId).path]; }, async () => {
      check(); const { path, isRemoteWorkspace } = this.resolvePublishDirectory(sessionId); await mkdir(path, { recursive: true }); check();
      const root = await realpath(path); check();
      const temporary: string[] = [], saved: string[] = [], visible: string[] = [];
      let committed = false;
      try {
        for (const [index, generated] of files.entries()) {
          check(); const id = randomUUID(), name = `${kind}-${Date.now()}-${index}-${id}.${generated.extension}`, finalPath = join(root, name), tempPath = join(root, `.klaus-media-${id}.part`);
          const file = await open(tempPath, 'wx', 0o600); temporary.push(tempPath);
          try { check(); await file.writeFile(generated.bytes); await file.sync(); check(); } finally { await file.close(); }
          // A hard link publishes complete bytes without replacing any existing file.
          check(); await link(tempPath, finalPath); saved.push(finalPath); visible.push(join(path, name)); check();
        }
        // The engine's tool content items carry text and images only, so audio and
        // video both answer with the saved path as text rather than inline bytes; the
        // workspace file panel previews the resulting mp3/wav/mp4. Keep `Saved: <path>`
        // isolated on the first line because transcript and history parsers read the
        // whole line after that prefix.
        const locationNote = isRemoteWorkspace ? `\n${REMOTE_WORKSPACE_MEDIA_NOTE}` : '';
        const result = kind === 'image' ? { success: true, contentItems: [
          ...files.map(file => ({ type: 'inputImage', imageUrl: `data:${file.mime};base64,${file.bytes.toString('base64')}` })),
          { type: 'inputText', text: `Saved: ${visible.join(', ')}${locationNote}` },
        ] } : toolText(`${kind === 'video' ? 'Video' : kind === 'music' ? 'Music' : 'Audio'} saved to ${visible[0]} (${files[0]!.bytes.length} bytes).${locationNote}`);
        await Promise.all(temporary.map(path => rm(path, { force: true }))); temporary.length = 0;
        check(); committed = true;
        try { onPublished?.(visible); } catch { /* A callback failure does not undo complete user files. */ }
        try { this.deps.onPublished?.(sessionId, visible); } catch { /* A notification failure does not undo complete user files. */ }
        return result;
      } finally {
        if (temporary.length) await Promise.all(temporary.map(path => rm(path, { force: true })));
        if (!committed && saved.length) await Promise.all(saved.map(path => rm(path, { force: true })));
      }
    });
  }
  async releaseSession(sessionId: string, options?: { deleted?: boolean }): Promise<void> {
    const operations = [...this.operations].filter(operation => operation.sessionId === sessionId);
    for (const operation of operations) operation.controller.abort();
    await Promise.all(operations.map(operation => operation.work));
    const prefix = `${sessionId}\0`;
    for (const key of this.failedTurnTools.keys()) {
      if (key.startsWith(prefix)) this.failedTurnTools.delete(key);
    }
    if (options?.deleted) {
      for (const [taskId, entry] of this.recoverableTasks) {
        if (entry.sessionId === sessionId) this.recoverableTasks.delete(taskId);
      }
    }
  }
  close(): Promise<void> {
    if (!this.closing) {
      this.lifetime.abort();
      this.closing = Promise.all([...this.operations].map(operation => operation.work)).then(() => {
        this.failedTurnTools.clear();
        this.recoverableTasks.clear();
      });
    }
    return this.closing;
  }
}

const MEDIA_GENERATION_NAMESPACE = {
  name: 'media',
  description: 'Generate or edit images, videos, spoken audio, and music with the configured multimodal backends.',
} as const;

export function registerMediaGenerationTools(dynamic: DynamicTools, service: MediaGenerationService,
  context: (name: GenerationTool, engineSessionId: string, signal: AbortSignal) => GenerationContext | Promise<GenerationContext>): void {
  // Fixed declarations keep an existing writer usable after an in-place model
  // source switch. The handler resolves availability and routing on every call.
  for (const spec of GENERATION_TOOL_SPECS) dynamic.register(spec, async (input, sessionId, signal, callId, turnId) => {
    try {
      const owner = await context(spec.name as GenerationTool, sessionId, signal);
      return await service.execute(spec.name as GenerationTool, input, { ...owner, callId, turnId });
    }
    catch (error) { return toolText(mediaGenerationErrorText(error), false); }
  }, { timeoutMs: LIMITS.videoMs + 30_000, namespace: MEDIA_GENERATION_NAMESPACE, deferLoading: true });
}
