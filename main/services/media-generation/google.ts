import { configuredMediaModel, isGeminiSourceMediaCredential, isGoogleMediaModel, VERTEX_VEO_MODEL, supportsGoogleMediaEndpoint, validVertexProject, type GoogleMediaSource } from '../../../contracts/effective-media-models';
import { defaultUseProxyForCustomEndpoint } from '../../../contracts/network-proxy-settings';
import { object, string, type JsonObject } from '../service-types';
import { LIMITS, type GeneratedFile, type GenerationInput, type MediaKind } from './contract';
import { MediaGenerationError, MediaGenerationTimeout } from './errors';
import { base64Bytes, jsonPost, MediaHttp, mediaHttpFailure, wait } from './http';
import { audioFile, imageFile, videoFile, type ProviderOptions } from './providers';

export interface GoogleMediaSourceCredential {
  configured: boolean;
  apiKey?: string;
  baseUrl?: string;
  useProxy: boolean;
}

export interface GoogleMediaAccess {
  models(): Promise<unknown[]>;
  credential(id: string, signal: AbortSignal): Promise<string>;
  geminiSource?(signal: AbortSignal): Promise<GoogleMediaSourceCredential>;
  fetch(url: string, init: RequestInit, useProxy: boolean): Promise<Response>;
}

const studio = 'https://generativelanguage.googleapis.com';
const cloud = 'https://aiplatform.googleapis.com';
const region = 'us-central1';
const videoHost = 'https://us-central1-aiplatform.googleapis.com';
const invalid = (message: string): never => { throw new MediaGenerationError(message); };

/** The binding is explicit: changing defaults or removing a model cannot change the billable account. */
export async function googleMediaConnection(access: GoogleMediaAccess, source: GoogleMediaSource, kind: MediaKind,
  config: JsonObject, signal: AbortSignal, current: () => void, requestMs?: number) {
  const id = string(config.credentialId), project = string(config.projectId);
  const model = configuredMediaModel(kind, source, config);
  if (!isGoogleMediaModel(kind, source, model)) invalid('Choose a supported generation model in Settings → Multimodal Models.');
  const usesStandaloneGemini = source === 'gemini' && (!id || isGeminiSourceMediaCredential(source, id));
  if (source === 'vertex' && (!id || !validVertexProject(project))) invalid('Select a saved API key and enter the required cloud project in Settings → Multimodal Models.');
  if (usesStandaloneGemini) {
    const resolved = access.geminiSource
      ? await access.geminiSource(signal).catch(() => invalid('Could not read the Gemini API Key model source. Check Model Sources → Gemini API Key and system credential storage.'))
      : undefined;
    current();
    if (!resolved?.configured || !resolved.apiKey) {
      return invalid('Gemini API Key is not configured or has been signed out. Add your key in Settings → Model Sources → Gemini API Key, or select a saved API key in Settings → Multimodal Models.');
    }
    if (!supportsGoogleMediaEndpoint(source, model, resolved.baseUrl)) {
      return invalid('This generation route requires the official service endpoint. Clear any custom Base URL in Settings → Model Sources → Gemini API Key, or select a saved API key in Settings → Multimodal Models.');
    }
    const key = resolved.apiKey;
    const useProxy = resolved.useProxy;
    const http = new MediaHttp(async (url, init) => {
      current();
      return access.fetch(String(url), { ...init, headers: { ...init?.headers, 'x-goog-api-key': key } }, useProxy);
    }, requestMs ?? (kind !== 'video' ? LIMITS.audioMs : model === VERTEX_VEO_MODEL ? LIMITS.requestMs : LIMITS.videoMs));
    return { source, model, project, http };
  }
  const rows = await access.models(); current();
  const row = rows.map(object).find(entry => entry.id === id && entry.provider === source);
  if (!row) return invalid('The selected API key entry is missing or has changed provider. Select it again in Settings → Multimodal Models.');
  const base = string(row.baseUrl).trim().replace(/\/+$/u, '');
  if (!supportsGoogleMediaEndpoint(source, model, row.baseUrl)) {
    invalid('This generation route requires the official service endpoint. Check the API key entry in Model Sources.');
  }
  const useProxy = typeof row.useProxy === 'boolean' ? row.useProxy : defaultUseProxyForCustomEndpoint(base);
  const key = await access.credential(id, signal).catch(() => invalid('Could not read the selected credential. Check the system credential store and Model Sources.'));
  current();
  if (!key) invalid('The selected entry has no API key. Update it in Model Sources.');
  const http = new MediaHttp(async (url, init) => {
    current();
    return access.fetch(String(url), { ...init, headers: { ...init?.headers, 'x-goog-api-key': key } }, useProxy);
  }, requestMs ?? (kind !== 'video' ? LIMITS.audioMs : model === VERTEX_VEO_MODEL ? LIMITS.requestMs : LIMITS.videoMs));
  return { source, model, project, http };
}

type Connection = Awaited<ReturnType<typeof googleMediaConnection>>;
function dimensions(size: string | undefined, video: boolean): { ratio?: string; resolution?: string } {
  if (!size) return {};
  const match = /^(\d{1,5})([x:])(\d{1,5})$/iu.exec(size);
  if (!match || !Number(match[1]) || !Number(match[3])) return invalid('Use width x height or an aspect ratio for the output size.');
  const width = Number(match[1]), height = Number(match[3]);
  const ratios = video ? ['16:9', '9:16'] : ['1:1', '3:2', '2:3', '4:3', '3:4', '4:5', '5:4', '16:9', '9:16', '21:9', '1:4', '4:1', '1:8', '8:1'];
  const ratio = ratios.find(item => {
    const [x, y] = item.split(':').map(Number);
    return Math.abs(width * y! / (height * x!) - 1) < 0.02;
  });
  if (!ratio) invalid(video ? 'Video requires 16:9 or 9:16.' : 'This image aspect ratio is not supported.');
  if (match[2] === ':') return { ratio };
  const edge = Math.max(width, height);
  if (edge > (video ? 1920 : 4096)) invalid('This size exceeds the supported generation resolution.');
  return { ratio, resolution: video ? edge > 1280 ? '1080p' : '720p' : edge > 2048 ? '4K' : edge > 1536 ? '2K' : '1K' };
}

function output(body: JsonObject, type: string) {
  if (body.status !== 'completed') invalid('Generation did not complete. Check content restrictions and project permissions.');
  for (const step of Array.isArray(body.steps) ? body.steps.map(object) : []) {
    if (step.type !== 'model_output' || !Array.isArray(step.content)) continue;
    const part = step.content.map(object).find(item => item.type === type && item.data);
    if (part) return part.data;
  }
  return invalid('The service returned no generated file. Check content restrictions.');
}

async function veo(connection: Connection, input: GenerationInput, signal: AbortSignal, options: ProviderOptions) {
  const { http, project, model } = connection;
  const { ratio, resolution } = dimensions(input.size, true);
  const durationSeconds = input.seconds ?? 8;
  if (![4, 6, 8].includes(durationSeconds) || resolution === '1080p' && durationSeconds !== 8) invalid('Use 4, 6 or 8 seconds for video, or 8 seconds for 1080p.');
  if (input.sources.length > 1) invalid('This video route accepts only one starting frame.');
  const frame = input.sources[0];
  if (frame && !['image/png', 'image/jpeg'].includes(frame.mime)) invalid('Use a PNG or JPEG starting frame.');
  const path = 'projects/' + project + '/locations/' + region + '/publishers/google/models/' + model;
  const url = videoHost + '/v1/' + path;
  const instance: JsonObject = { prompt: input.prompt };
  if (frame) instance.image = { bytesBase64Encoded: frame.bytes.toString('base64'), mimeType: frame.mime };
  const parameters = { sampleCount: 1, generateAudio: true, durationSeconds, aspectRatio: ratio ?? '16:9', resolution: resolution ?? '720p' };
  const { body } = await http.json(url + ':predictLongRunning', jsonPost({ instances: [instance], parameters }), signal);
  const operationName = string(body.name);
  validateVeoOperationName(operationName, project, model);
  options.onTaskAccepted?.(operationName);
  return pollVeoOperation(connection, operationName, signal, options, true);
}

function validateVeoOperationName(operationName: string, project: string, model: string): void {
  // The service may canonicalize a project ID to its numeric project number. Never follow an arbitrary URL.
  const fields = operationName.split('/');
  if (fields.length !== 10 || fields[0] !== 'projects' || fields[1] !== project && !/^\d+$/u.test(fields[1]!)
    || fields.slice(2, 7).join('/') !== 'locations/' + region + '/publishers/google/models' || fields[7] !== model || fields[8] !== 'operations' || !/^[A-Za-z0-9_-]+$/u.test(fields[9]!)) invalid('Invalid video operation.');
}

async function pollVeoOperation(connection: Connection, operationName: string, signal: AbortSignal,
  options: ProviderOptions, waitBeforeFirst: boolean): Promise<GeneratedFile> {
  const { http, project, model } = connection;
  validateVeoOperationName(operationName, project, model);
  const url = videoHost + '/v1/projects/' + project + '/locations/' + region + '/publishers/google/models/' + model;
  const maxPolls = options.videoPolls ?? LIMITS.videoPolls;
  for (let i = 0; i < maxPolls; i++) {
    if (waitBeforeFirst || i > 0) await wait(options.pollMs ?? LIMITS.pollMs, signal);
    const poll = await http.json(url + ':fetchPredictOperation', jsonPost({ operationName }), signal, LIMITS.videoBytes * 1.4, true);
    if (poll.status !== 200) throw mediaHttpFailure(poll.status, poll.body);
    if (poll.body.error) invalid('Video rendering failed. Check region, quota, permissions and content restrictions.');
    if (poll.body.done !== true) continue;
    const result = object(poll.body.response);
    const video = object(Array.isArray(result.videos) ? result.videos[0] : null);
    if (!video.bytesBase64Encoded) invalid('No inline video was returned. Check safety filters and output settings.');
    return videoFile(base64Bytes(video.bytesBase64Encoded, LIMITS.videoBytes), 'mp4');
  }
  throw new MediaGenerationTimeout();
}

export async function resumeGoogleVideo(connection: Connection, operationName: string,
  signal: AbortSignal, options: ProviderOptions = {}): Promise<GeneratedFile> {
  try {
    return await pollVeoOperation(connection, operationName, signal, options, false);
  } catch (error) {
    if (!(error instanceof MediaGenerationError)) throw error;
    const status = error.diagnostic?.httpStatus;
    if (status === 403 || status === 401) throw new MediaGenerationError('Access denied. Check key restrictions, billing, project permissions and region.', error.diagnostic);
    if (status === 429) throw new MediaGenerationError('Generation quota or rate limit reached. Check project quotas or try later.', error.diagnostic);
    throw error;
  }
}

export async function generateGoogle(connection: Connection, kind: MediaKind, input: GenerationInput, lyrics: string | undefined,
  signal: AbortSignal, options: ProviderOptions = {}): Promise<GeneratedFile> {
  const { http, source, model, project } = connection;
  const vertex = source === 'vertex';
  const root = cloud + '/v1/projects/' + project + '/locations/global';
  if (input.sources.some(image => !['image/jpeg', 'image/png', 'image/webp'].includes(image.mime))) invalid('Use PNG, JPEG or WebP reference images.');
  if (input.speed !== undefined) invalid('This speech route cannot set an exact speaking rate. Omit speed.');
  try {
    if (kind === 'video' && vertex && model === VERTEX_VEO_MODEL) return await veo(connection, input, signal, options);
    if (kind === 'music' || kind === 'video') {
      const text = { type: 'text', text: lyrics ? input.prompt + '\n\nLyrics:\n' + lyrics : input.prompt };
      const content = [...input.sources.map(file => ({ type: 'image', data: file.bytes.toString('base64'), mime_type: file.mime })), text];
      const cloudVideo = vertex && kind === 'video';
      const request: JsonObject = { model, store: false, input: cloudVideo ? content : [{ type: 'user_input', content }] };
      if (kind === 'video') {
        const { ratio, resolution } = dimensions(input.size, true);
        const seconds = input.seconds ?? 10;
        if (seconds < 3 || seconds > 15) invalid('Video duration must be between 3 and 15 seconds.');
        const format = { type: 'video', duration: seconds + 's', aspect_ratio: ratio ?? '16:9', resolution: resolution ?? '720p' };
        request.response_format = cloudVideo ? [{ ...format, delivery: 'inline' }] : format;
        if (cloudVideo) request.generation_config = { video_config: { task: input.sources.length ? 'reference_to_video' : 'text_to_video' } };
      }
      const url = cloudVideo ? cloud + '/v1beta1/projects/' + project + '/locations/global/interactions'
        : (vertex ? root : studio + '/v1beta') + '/interactions';
      const { body } = await http.json(url, jsonPost(request, vertex ? {} : { 'Api-Revision': '2026-05-20' }), signal,
        (kind === 'video' ? LIMITS.videoBytes : LIMITS.audioBytes) * 1.4);
      return kind === 'video' ? videoFile(base64Bytes(output(body, 'video'), LIMITS.videoBytes), 'mp4')
        : audioFile(base64Bytes(output(body, 'audio'), LIMITS.audioBytes));
    }
    const parts: JsonObject[] = [{ text: input.prompt, ...(input.emotion ? { [vertex ? 'speechMetadata' : 'speech_metadata']: { style: input.emotion } } : {}) }];
    const generationConfig: JsonObject = {};
    if (kind === 'image') {
      const { ratio, resolution } = dimensions(input.size, false);
      for (const file of input.sources) parts.push({ inlineData: { mimeType: file.mime, data: file.bytes.toString('base64') } });
      generationConfig.responseModalities = ['TEXT', 'IMAGE'];
      if (ratio) generationConfig.imageConfig = { aspectRatio: ratio, imageSize: resolution ?? '1K' };
      options.onImageRequest?.(model);
    } else {
      generationConfig.responseModalities = ['AUDIO'];
      generationConfig.speechConfig = { voiceConfig: { voice: input.voice ?? 'Kore' } };
    }
    const prefix = vertex ? root + '/publishers/google' : studio + (kind === 'audio' ? '/v1beta' : '/v1');
    const { body } = await http.json(prefix + '/models/' + model + ':generateContent', jsonPost({ contents: [{ role: 'user', parts }], generationConfig }), signal,
      (kind === 'audio' ? LIMITS.audioBytes : LIMITS.imageBytes) * 1.4);
    const candidate = object(Array.isArray(body.candidates) ? body.candidates[0] : null);
    const result = object(candidate.content).parts;
    const media = Array.isArray(result) && result.map(object).find(part => !part.thought && part.inlineData);
    if (!media) return invalid('No media returned. Check content restrictions and the requested output.');
    const data = object(media.inlineData).data;
    return kind === 'image' ? imageFile(base64Bytes(data, LIMITS.imageBytes)) : audioFile(base64Bytes(data, LIMITS.audioBytes));
  } catch (error) {
    if (!(error instanceof MediaGenerationError)) throw error;
    const status = error.diagnostic?.httpStatus;
    if (status === 403 || status === 401) throw new MediaGenerationError('Access denied. Check key restrictions, billing, project permissions and region.', error.diagnostic);
    if (status === 429) throw new MediaGenerationError('Generation quota or rate limit reached. Check project quotas or try later.', error.diagnostic);
    throw error;
  }
}
