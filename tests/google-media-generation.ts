import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { object } from '../main/services/service-types';
import type { GoogleMediaAccess } from '../main/services/media-generation/google';
import type { Harness } from './harness';
import { mediaFixture, mp3, mp4, png, resultText, wav } from './media-generation-fixture';

const operation = 'projects/demo-project/locations/us-central1/publishers/google/models/veo-3.1-generate-001/operations/task-1';
const inline = (file: Buffer) => ({ candidates: [{ content: { parts: [{ text: 'notice' }, { inlineData: { data: file.toString('base64') } }] } }] });
const interaction = (type: string, file: Buffer) => ({ status: 'completed', steps: [
  { type: 'user_input', content: [{ type, data: 'invalid' }] },
  { type: 'model_output', content: [{ type: 'text' }, { type, data: file.toString('base64') }] },
] });

export function registerGoogleMediaTests(h: Harness) {
  for (const source of ['gemini', 'vertex'] as const) {
    for (const kind of ['image', 'video', 'music', 'audio'] as const) {
      h.test(source + ' ' + kind + ' reuses the selected key and route and publishes actual output', async () => {
        const vertex = source === 'vertex';
        const file = { image: png, music: mp3, video: mp4, audio: wav }[kind];
        const ids: string[] = [];
        const calls: { url: string; body: any; viaProxy: boolean; headers: Headers; redirect?: string }[] = [];
        const google: GoogleMediaAccess = {
          models: async () => [{ id: 'other', provider: source }, { id: 'bound', provider: source, ...(vertex ? { useProxy: false } : {}) }],
          credential: async id => { ids.push(id); return 'fixture-key'; },
          fetch: async (url, init, viaProxy) => {
            calls.push({ url, body: JSON.parse(String(init.body)), viaProxy, headers: new Headers(init.headers), redirect: init.redirect });
            if (kind === 'video' && vertex) return Response.json(calls.length === 1 ? { name: operation } : calls.length === 2 ? { done: false }
              : { done: true, response: { videos: [{ bytesBase64Encoded: mp4.toString('base64') }] } });
            return Response.json(kind === 'music' || kind === 'video' ? interaction(kind === 'music' ? 'audio' : 'video', file) : inline(file));
          },
        };
        const f = await mediaFixture({ deps: { google } });
        try {
          const image = join(f.root, 'frame.png'); await writeFile(image, png);
          ({ image: f.select, video: f.selectVideo, music: f.selectMusic, audio: f.selectAudio })[kind](source);
          equal(object(f.features.setMedia(kind, { source, credentialId: 'bound', ...(vertex ? { projectId: 'demo-project' } : {}), ...(vertex && kind === 'video' ? { model: 'veo-3.1-generate-001' } : {}) })).ok, true);
          const result = await f.service.execute(`generate_${kind}`, kind === 'music' ? { prompt: 'piano', lyrics: 'Here are my words' }
            : kind === 'audio' ? { text: 'Hello', voice: 'Puck', emotion: 'calm' }
            : { prompt: 'Waves', source_images: [image], size: '1280x720', ...(kind === 'video' ? { seconds: 6 } : {}) }, f.context());
          equal(object(result).success, true, resultText(result));
          deepEqual(await readFile(f.generated[0]!.paths[0]!), file);
          deepEqual(ids, ['bound']);
          equal(calls.length, vertex && kind === 'video' ? 3 : 1);
          for (const call of calls) {
            equal(call.headers.get('x-goog-api-key'), 'fixture-key'); equal(call.viaProxy, !vertex);
            equal(call.redirect, 'error'); ok(!JSON.stringify([call.url, call.body, result]).includes('fixture-key'));
          }
          const { url, body } = calls[0]!;
          const root = vertex ? 'https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global' : 'https://generativelanguage.googleapis.com';
          if (kind === 'image') {
            equal(url, root + (vertex ? '/publishers/google' : '/v1') + '/models/gemini-nano-banana-3:generateContent');
            equal(body.contents[0].parts[1].inlineData.data, png.toString('base64'));
            equal(body.generationConfig.imageConfig.aspectRatio, '16:9');
          } else if (kind === 'audio') {
            equal(url, root + (vertex ? '/publishers/google' : '/v1beta') + '/models/gemini-3.8-flash-tts:generateContent');
            equal(body.generationConfig.speechConfig.voiceConfig.voice, 'Puck');
            deepEqual(body.contents[0].parts, [{ text: 'Hello', [vertex ? 'speechMetadata' : 'speech_metadata']: { style: 'calm' } }]);
          } else if (kind === 'music') {
            equal(url, root + (vertex ? '' : '/v1beta') + '/interactions');
            equal(body.model, vertex ? 'lyria-3-pro-preview' : 'lyria-4');
            match(body.input[0].content[0].text, /piano.*Here are my words/s); equal(body.store, false);
          } else if (vertex) {
            const endpoint = 'https://us-central1-aiplatform.googleapis.com/v1/' + operation.split('/operations/')[0];
            equal(url, endpoint + ':predictLongRunning');
            equal(body.instances[0].image.bytesBase64Encoded, png.toString('base64'));
            equal(body.parameters.durationSeconds, 6);
            for (const poll of calls.slice(1)) { equal(poll.url, endpoint + ':fetchPredictOperation'); deepEqual(poll.body, { operationName: operation }); }
          } else {
            equal(url, root + '/v1beta/interactions'); equal(body.model, 'gemini-omni-1.2-flash');
            equal(body.input[0].content[0].data, png.toString('base64'));
            equal(body.response_format.duration, '6s'); equal(body.store, false);
          }
        } finally { await f.close(); }
      });
    }
  }
  h.test('Vertex defaults to stateless global video with inline delivery and explicit reference or text tasks', async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const f = await mediaFixture({ deps: { google: {
      models: async () => [{ id: 'bound', provider: 'vertex' }], credential: async () => 'fixture-key',
      fetch: async (url, init) => {
        calls.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json(interaction('video', mp4));
      },
    } } });
    try {
      f.selectVideo('vertex'); f.features.setMedia('video', { source: 'vertex', credentialId: 'bound', projectId: 'demo-project' });
      const frame = join(f.root, 'frame.png'); await writeFile(frame, png);
      for (const images of [[], [frame]]) {
        const result = await f.service.execute('generate_video', { prompt: 'Waves', source_images: images, seconds: 15 }, f.context());
        equal(object(result).success, true, resultText(result));
        const { url, body } = calls.at(-1)!;
        equal(url, 'https://aiplatform.googleapis.com/v1beta1/projects/demo-project/locations/global/interactions');
        equal(body.model, 'gemini-omni-1.2-flash'); equal(body.store, false);
        deepEqual(body.response_format, [{ type: 'video', delivery: 'inline', aspect_ratio: '16:9', resolution: '720p', duration: '15s' }]);
        equal(body.generation_config.video_config.task, images.length ? 'reference_to_video' : 'text_to_video');
        if (images.length) deepEqual(body.input[0], { type: 'image', data: png.toString('base64'), mime_type: 'image/png' });
      }
      equal(calls.length, 2);
    } finally { await f.close(); }
  });
  h.test('Google rejects invalid bindings, unsupported overrides, untrusted hosts and remote errors without fallback', async () => {
    let calls = 0, reads = 0, baseUrl = 'https://example.invalid';
    const f = await mediaFixture({ deps: { google: {
      models: async () => [{ id: 'bound', provider: 'gemini', baseUrl }],
      credential: async () => { reads++; return 'fixture-key'; },
      fetch: async () => { calls++; return Response.json({ error: { message: 'fixture-key' } }, { status: 429 }); },
    } } });
    try {
      f.selectAudio('gemini');
      const speak = (speed?: number) => f.service.execute('generate_audio', { text: 'Hi', ...(speed ? { speed } : {}) }, f.context());
      match(resultText(await speak()), /saved API key/);
      f.features.setMedia('audio', { source: 'gemini', credentialId: 'bound' });
      match(resultText(await speak()), /official service/); equal(reads, 0);
      baseUrl = '';
      match(resultText(await speak(1.2)), /speaking rate/); equal(calls, 0);
      const text = resultText(await speak()); match(text, /quota/); ok(!text.includes('fixture-key'));
      equal(calls, 1); equal(f.generated.length, 0);
    } finally { await f.close(); }
  });
  h.test('Vertex video polling is bounded, surfaces a failed job, and never resubmits', async () => {
    let polls = 0, submits = 0;
    const f = await mediaFixture({ deps: { providerOptions: { pollMs: 1, videoPolls: 2 }, google: {
      models: async () => [{ id: 'bound', provider: 'vertex' }], credential: async () => 'fixture-key',
      fetch: async url => {
        if (url.endsWith(':predictLongRunning')) { submits++; return Response.json({ name: operation }); }
        return Response.json(++polls > 2 ? { done: true, error: { message: 'sensitive' } } : { done: false });
      },
    } } });
    try {
      f.selectVideo('vertex'); f.features.setMedia('video', { source: 'vertex', model: 'veo-3.1-generate-001', credentialId: 'bound', projectId: 'demo-project' });
      const video = (seconds: number) => f.service.execute('generate_video', { prompt: 'waves', seconds }, f.context());
      match(resultText(await video(7)), /4, 6 or 8/); equal(submits, 0);
      match(resultText(await video(8)), /timed out/); equal(submits, 1); equal(polls, 2);
      const text = resultText(await video(8)); match(text, /rendering failed/); ok(!text.includes('sensitive'));
      equal(submits, 2); equal(f.generated.length, 0);
    } finally { await f.close(); }
  });
  h.test('source:gemini reuses the standalone Gemini API Key and proxy toggle across all four media kinds', async () => {
    for (const kind of ['image', 'video', 'music', 'audio'] as const) {
      const file = { image: png, music: mp3, video: mp4, audio: wav }[kind];
      const useProxy = kind !== 'audio';
      let modelReads = 0, credReads = 0;
      const calls: { url: string; viaProxy: boolean; key: string | null }[] = [];
      const f = await mediaFixture({ deps: { google: {
        models: async () => { modelReads++; return []; },
        credential: async () => { credReads++; return 'never-used'; },
        geminiSource: async () => ({ configured: true, apiKey: 'standalone-gemini-key', baseUrl: 'https://generativelanguage.googleapis.com', useProxy }),
        fetch: async (url, init, viaProxy) => {
          calls.push({ url, viaProxy, key: new Headers(init.headers).get('x-goog-api-key') });
          return Response.json(kind === 'music' || kind === 'video' ? interaction(kind === 'music' ? 'audio' : 'video', file) : inline(file));
        },
      } } });
      try {
        ({ image: f.select, video: f.selectVideo, music: f.selectMusic, audio: f.selectAudio })[kind]('gemini');
        equal(object(f.features.setMedia(kind, { source: 'gemini', credentialId: 'source:gemini' })).ok, true);
        const result = await f.service.execute(`generate_${kind}`, kind === 'music' ? { prompt: 'piano' }
          : kind === 'audio' ? { text: 'Hello' }
          : { prompt: 'Waves' }, f.context());
        equal(object(result).success, true, resultText(result));
        deepEqual(await readFile(f.generated[0]!.paths[0]!), file);
        equal(modelReads, 0); equal(credReads, 0);
        equal(calls.length, 1);
        equal(calls[0]!.key, 'standalone-gemini-key');
        equal(calls[0]!.viaProxy, useProxy);
        ok(!JSON.stringify(result).includes('standalone-gemini-key'));
      } finally { await f.close(); }
    }
  });
  h.test('source:gemini surfaces clear errors when signed out or using a custom Base URL, and never binds Vertex', async () => {
    let configured = false;
    let baseUrl: string | undefined;
    let calls = 0;
    const f = await mediaFixture({ deps: { google: {
      models: async () => [],
      credential: async () => '',
      geminiSource: async () => ({ configured, ...(configured ? { apiKey: 'standalone-gemini-key' } : {}), ...(baseUrl ? { baseUrl } : {}), useProxy: true }),
      fetch: async () => { calls++; return Response.json(inline(wav)); },
    } } });
    try {
      f.selectAudio('gemini');
      f.features.setMedia('audio', { source: 'gemini', credentialId: 'source:gemini' });
      match(resultText(await f.service.execute('generate_audio', { text: 'Hi' }, f.context())), /not configured or has been signed out/i);
      configured = true;
      baseUrl = 'https://proxy.example.invalid';
      match(resultText(await f.service.execute('generate_audio', { text: 'Hi' }, f.context())), /official service endpoint/i);
      equal(calls, 0);

      // Vertex must never accept the standalone Gemini API Key virtual ID.
      f.selectAudio('vertex');
      f.features.setMedia('audio', { source: 'vertex', credentialId: 'source:gemini', projectId: 'demo-project' });
      match(resultText(await f.service.execute('generate_audio', { text: 'Hi' }, f.context())), /missing or has changed provider/i);
      equal(calls, 0);
    } finally { await f.close(); }
  });
  h.test('gemini automatically reuses standalone Gemini API Key when credentialId is unset, without falling back from a deleted custom entry', async () => {
    let calls = 0;
    const f = await mediaFixture({ deps: { google: {
      models: async () => [],
      credential: async () => '',
      geminiSource: async () => ({ configured: true, apiKey: 'standalone-gemini-key', baseUrl: 'https://generativelanguage.googleapis.com', useProxy: true }),
      fetch: async (_url, init) => {
        calls++;
        equal(new Headers(init.headers).get('x-goog-api-key'), 'standalone-gemini-key');
        return Response.json(inline(png));
      },
    } } });
    try {
      f.select('gemini');
      const okResult = await f.service.execute('generate_image', { prompt: 'Sunset' }, f.context());
      equal(object(okResult).success, true, resultText(okResult));
      equal(calls, 1);

      // Explicitly bound custom entry must fail cleanly if removed rather than switching to the standalone key.
      f.features.setMedia('image', { source: 'gemini', credentialId: 'deleted-custom-entry' });
      const missingResult = await f.service.execute('generate_image', { prompt: 'Sunset' }, f.context());
      match(resultText(missingResult), /missing or has changed provider/i);
      equal(calls, 1);
    } finally { await f.close(); }
  });
}
