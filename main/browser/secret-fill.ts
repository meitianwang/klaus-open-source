// Host-side coordinator and page injection engine for browser secret fill.
//
// Security invariants:
// 1. Plaintext input is never returned to the model, written to session
//    transcripts, stored in SQLite, or emitted to host logs.
// 2. Requests are one-time, bound to the owning window and conversation, and
//    atomically consumed on the first valid answer, timeout, abort, or close.
// 3. Both the top-level page origin and target frame origin are verified before
//    prompting and re-verified immediately before injecting into the DOM. Any
//    cross-origin navigation refuses injection without touching the new page.
// 4. Plaintext is passed to the target element via CDP Runtime.callFunctionOn
//    arguments rather than interpolated into evaluated JavaScript source.

import { randomUUID } from 'node:crypto';
import {
  normalizeSecretFillKind,
  parseSecretFillOrigin,
  sanitizeSecretFillDisplayUrl,
  type BrowserSecretFillAnswer,
  type BrowserSecretFillAnswerAck,
  type BrowserSecretFillCancelReason,
  type BrowserSecretFillKind,
  type BrowserSecretFillRequest,
  type BrowserSecretFillResult,
} from '../../contracts/browser-secret-fill';
import { assertBrowserActionActive } from './action-cancellation';
import { domScript, elementScript, frameCdp, namesElement, resolveElement } from './dom';
import { pressKey } from './page-input';
import type { BrowserCdp } from './page-operations';
import { BrowserError, object, type BrowserObject } from './types';

/** Bounded below BrowserMcpServer.requestTimeout (125 s) so replies flush cleanly. */
export const BROWSER_SECRET_FILL_TIMEOUT_MS = 120_000;

const MAX_SECRET_LENGTH = 65_536;
const MAX_LABEL_LENGTH = 160;
const MAX_HINT_LENGTH = 280;

export interface SecretFillInjectResult {
  ok: boolean;
  status: 'filled' | 'origin_changed' | 'invalid_target' | 'failed';
  submitted?: boolean;
  code?: string;
  sanitizedNote?: string;
}

export interface SecretFillParkOptions {
  sessionId: string;
  windowId?: number;
  origin: string;
  hostname: string;
  pageUrl: string;
  pageTitle: string;
  fieldLabel: string;
  fieldHint?: string;
  kind: BrowserSecretFillKind;
  submit?: boolean;
  clear?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  inject: (secret: string) => Promise<SecretFillInjectResult>;
}

interface ParkedSecretFill {
  request: BrowserSecretFillRequest;
  windowId?: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: BrowserSecretFillResult) => void;
  inject: (secret: string) => Promise<SecretFillInjectResult>;
  cleanupAbort?: () => void;
}

function sanitizedResult(
  request: BrowserSecretFillRequest,
  status: BrowserSecretFillResult['status'],
  note: string,
  submitted?: boolean,
): BrowserSecretFillResult {
  return {
    filled: status === 'filled',
    status,
    origin: request.origin,
    fieldLabel: request.fieldLabel,
    kind: request.kind,
    ...(submitted ? { submitted: true } : {}),
    note,
  };
}

function clampText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/gu, ' ').trim().slice(0, maxLength);
}

/**
 * Parks one-time secret-fill requests until the owning desktop window answers,
 * the request times out, the page navigates cross-origin, the tool call aborts,
 * or the host shuts down.
 */
export class PendingBrowserSecretFills {
  private readonly pending = new Map<string, ParkedSecretFill>();

  constructor(
    private readonly defaultTimeoutMs: number = BROWSER_SECRET_FILL_TIMEOUT_MS,
    private readonly onSettled?: (requestId: string, reason: BrowserSecretFillCancelReason) => void,
  ) {}

  request(options: SecretFillParkOptions): {
    request: BrowserSecretFillRequest;
    result: Promise<BrowserSecretFillResult>;
    cancel: (reason: BrowserSecretFillCancelReason) => boolean;
  } {
    const requestId = `bsf-${randomUUID()}`;
    const rawTimeout = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? options.timeoutMs
      : this.defaultTimeoutMs;
    const timeoutMs = Math.max(50, Math.min(BROWSER_SECRET_FILL_TIMEOUT_MS, Math.round(rawTimeout)));
    const request: BrowserSecretFillRequest = {
      requestId,
      sessionId: options.sessionId,
      origin: options.origin,
      hostname: options.hostname,
      pageUrl: options.pageUrl,
      pageTitle: options.pageTitle,
      fieldLabel: options.fieldLabel,
      ...(options.fieldHint ? { fieldHint: options.fieldHint } : {}),
      kind: options.kind,
      ...(options.submit === true ? { submit: true } : {}),
      clear: options.clear !== false,
      expiresAtMs: Date.now() + timeoutMs,
    };

    let resolve!: (value: BrowserSecretFillResult) => void;
    const result = new Promise<BrowserSecretFillResult>(done => { resolve = done; });

    const timer = setTimeout(() => {
      this.cancel(requestId, 'timed_out');
    }, timeoutMs);

    const entry: ParkedSecretFill = {
      request,
      windowId: options.windowId,
      timer,
      resolve,
      inject: options.inject,
    };

    if (options.signal) {
      const onAbort = (): void => {
        this.cancel(requestId, 'aborted');
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
      entry.cleanupAbort = () => {
        options.signal?.removeEventListener('abort', onAbort);
      };
    }

    this.pending.set(requestId, entry);

    if (options.signal?.aborted) {
      this.cancel(requestId, 'aborted');
    }

    return {
      request,
      result,
      cancel: reason => this.cancel(requestId, reason),
    };
  }

  /**
   * Handle a renderer answer. Enforces owning-window & session checks and
   * consumes the request ID atomically so replays are always rejected.
   */
  async answer(senderId: number, payload: BrowserSecretFillAnswer): Promise<BrowserSecretFillAnswerAck> {
    const requestId = typeof payload?.requestId === 'string' ? payload.requestId.trim() : '';
    if (!requestId) {
      return {
        ok: false,
        settled: false,
        status: 'failed',
        code: 'invalid_request',
        error: 'Missing requestId for secure input.',
      };
    }

    const entry = this.pending.get(requestId);
    if (!entry) {
      return {
        ok: false,
        settled: false,
        status: 'expired',
        code: 'stale_request',
        error: 'This secure input request has expired or was already completed.',
      };
    }

    if (entry.windowId !== undefined && senderId !== entry.windowId) {
      return {
        ok: false,
        settled: false,
        status: 'failed',
        code: 'FORBIDDEN_CHANNEL',
        error: 'This secure input request belongs to another window.',
      };
    }

    if (payload.sessionId !== undefined && payload.sessionId !== entry.request.sessionId) {
      return {
        ok: false,
        settled: false,
        status: 'failed',
        code: 'FORBIDDEN_CHANNEL',
        error: 'This secure input request belongs to another conversation.',
      };
    }

    if (payload.action === 'cancel') {
      this.consume(requestId);
      entry.resolve(sanitizedResult(entry.request, 'cancelled', 'The user cancelled the secure input request.'));
      this.onSettled?.(requestId, 'cancelled');
      return { ok: true, settled: true, status: 'cancelled' };
    }

    if (payload.action !== 'submit') {
      return {
        ok: false,
        settled: false,
        status: 'failed',
        code: 'invalid_request',
        error: 'Action must be submit or cancel.',
      };
    }

    let secret = typeof payload.value === 'string' ? payload.value : '';
    // Clear the reference on the transient payload object immediately.
    payload.value = undefined;

    if (!secret.length) {
      return {
        ok: false,
        settled: false,
        status: 'failed',
        code: 'invalid_request',
        error: 'Please enter a value before confirming.',
      };
    }

    if (secret.length > MAX_SECRET_LENGTH) {
      secret = '';
      return {
        ok: false,
        settled: false,
        status: 'failed',
        code: 'invalid_request',
        error: 'The entered value exceeds the maximum allowed length.',
      };
    }

    // Consume atomically before awaiting injection so concurrent or repeated
    // submissions with the same requestId are rejected as expired.
    this.consume(requestId);

    let outcome: SecretFillInjectResult;
    try {
      outcome = await entry.inject(secret);
    } catch {
      // Never propagate raw error text that might carry unintended context.
      outcome = {
        ok: false,
        status: 'failed',
        code: 'inject_failed',
        sanitizedNote: 'Unable to enter the value into the target webpage field.',
      };
    } finally {
      secret = '';
    }

    if (outcome.ok && outcome.status === 'filled') {
      const note = outcome.submitted
        ? 'The sensitive value was entered directly into the webpage field and submitted. The value was never exposed to the model.'
        : 'The sensitive value was entered directly into the webpage field. The value was never exposed to the model.';
      entry.resolve(sanitizedResult(entry.request, 'filled', note, outcome.submitted));
      this.onSettled?.(requestId, 'completed');
      return { ok: true, settled: true, status: 'filled' };
    }

    if (outcome.status === 'origin_changed') {
      const note = 'Secure input was refused because the page navigated to a different origin before submission.';
      entry.resolve(sanitizedResult(entry.request, 'origin_changed', note));
      this.onSettled?.(requestId, 'origin_changed');
      return {
        ok: false,
        settled: true,
        status: 'origin_changed',
        code: 'origin_changed',
        error: note,
      };
    }

    const note = outcome.sanitizedNote || 'Unable to enter the value into the target webpage field.';
    entry.resolve(sanitizedResult(entry.request, 'failed', note));
    this.onSettled?.(requestId, 'cancelled');
    return {
      ok: false,
      settled: true,
      status: outcome.status === 'invalid_target' ? 'invalid_target' : 'failed',
      code: outcome.code || 'inject_failed',
      error: note,
    };
  }

  /** Cancel one open request from the host side (timeout, navigation, abort, shutdown). */
  cancel(requestId: string, reason: BrowserSecretFillCancelReason): boolean {
    const entry = this.consume(requestId);
    if (!entry) return false;
    const status: BrowserSecretFillResult['status'] =
      reason === 'timed_out'
        ? 'timed_out'
        : reason === 'origin_changed'
          ? 'origin_changed'
          : 'cancelled';
    const note =
      reason === 'timed_out'
        ? 'The secure input prompt timed out before the user responded.'
        : reason === 'origin_changed'
          ? 'The secure input prompt was cancelled because the page navigated to a different origin.'
          : reason === 'aborted'
            ? 'The browser operation was cancelled while waiting for secure input.'
            : 'The secure input request was cancelled.';
    entry.resolve(sanitizedResult(entry.request, status, note));
    this.onSettled?.(requestId, reason);
    return true;
  }

  size(): number {
    return this.pending.size;
  }

  clear(): void {
    for (const requestId of [...this.pending.keys()]) {
      this.cancel(requestId, 'closed');
    }
  }

  private consume(requestId: string): ParkedSecretFill | undefined {
    const entry = this.pending.get(requestId);
    if (!entry) return undefined;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    return entry;
  }
}

export interface SecretFillExecutionContext {
  cdp: BrowserCdp;
  frame?: string;
  fields: BrowserObject;
  signal?: AbortSignal;
  sessionId: string;
  getPageUrl: () => string;
  getPageTitle: () => string;
  /** Optional hook that watches top-level navigation and notifies when the page changes origin. */
  watchOriginChange?: (expectedOrigin: string, onOriginChanged: () => void) => () => void;
  requestSecretFill: (
    prompt: Omit<SecretFillParkOptions, 'inject'>,
    inject: (secret: string) => Promise<SecretFillInjectResult>,
  ) => {
    result: Promise<BrowserSecretFillResult>;
    cancel: (reason: BrowserSecretFillCancelReason) => boolean;
  };
}

const EDITABLE_INPUT_SELECTOR = 'input:not([type=button]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=reset]):not([type=file]):not([type=hidden]):not([type=image]):not([type=range]):not([type=color]),textarea';

/**
 * Function executed via CDP Runtime.callFunctionOn with `this` bound to the
 * target DOM element. Plaintext arrives only in `value` as a CDP argument and
 * is never returned or thrown.
 */
const SECRET_FILL_CALL_FN = `function(value, opts) {
  try {
    const el = this;
    if (!el || !el.isConnected) return { ok: false, why: 'gone' };
    if (opts && opts.expectedFrameOrigin && window.location.origin !== opts.expectedFrameOrigin) {
      return { ok: false, why: 'origin_changed' };
    }
    if (el.disabled || el.readOnly) return { ok: false, why: 'readonly' };
    const tag = String(el.tagName || '').toLowerCase();
    const isInput = tag === 'input' && el.matches(${JSON.stringify(EDITABLE_INPUT_SELECTOR)});
    const isTextarea = tag === 'textarea';
    const isEditable = Boolean(el.isContentEditable);
    if (!isInput && !isTextarea && !isEditable) return { ok: false, why: 'not_editable' };
    if (typeof el.focus === 'function') el.focus();
    const clear = !opts || opts.clear !== false;
    if (isInput || isTextarea) {
      const proto = isTextarea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      const next = clear ? value : String(el.value ?? '') + value;
      if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(el, next);
      else el.value = next;
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return { ok: true, kind: isTextarea ? 'textarea' : 'input' };
    }
    const next = clear ? value : String(el.textContent ?? '') + value;
    el.textContent = next;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    return { ok: true, kind: 'contenteditable' };
  } catch {
    return { ok: false, why: 'failed' };
  } finally {
    try {
      if (opts && opts.token && this && Object.getOwnPropertyDescriptor(this, '__klausSecretFillToken')?.value === opts.token) {
        Reflect.deleteProperty(this, '__klausSecretFillToken');
      }
    } catch {}
  }
}`;

function buildTargetLookupExpression(
  named: boolean,
  locatorFields: BrowserObject,
  token: string,
  expectedFrameOrigin: string,
): string {
  const selector = named ? elementScript(locatorFields) : 'active()';
  return domScript(`
    if (window.location.origin !== ${JSON.stringify(expectedFrameOrigin)}) return null;
    const byToken = () => {
      for (const root of roots()) {
        for (const candidate of root.querySelectorAll('input,textarea,[contenteditable]')) {
          if (candidate.isConnected && Object.getOwnPropertyDescriptor(candidate, '__klausSecretFillToken')?.value === ${JSON.stringify(token)}) {
            return candidate;
          }
        }
      }
      return null;
    };
    const found = byToken() || ${selector};
    if (!found || !found.isConnected) return null;
    return found;
  `);
}

function cleanupTokenScript(token: string): string {
  return domScript(`
    for (const root of roots()) {
      for (const candidate of root.querySelectorAll('input,textarea,[contenteditable]')) {
        if (Object.getOwnPropertyDescriptor(candidate, '__klausSecretFillToken')?.value === ${JSON.stringify(token)}) {
          Reflect.deleteProperty(candidate, '__klausSecretFillToken');
        }
      }
    }
    return true;
  `);
}

/**
 * End-to-end execution of the `secret_fill` browser operation:
 * validates the origin & target field, prompts the user through the masked
 * desktop form, re-validates origin at submission time, and injects directly
 * into the DOM without returning plaintext to the model.
 */
export async function runBrowserSecretFill(context: SecretFillExecutionContext): Promise<BrowserSecretFillResult> {
  assertBrowserActionActive(context.signal);

  const initialUrl = context.getPageUrl();
  const initialOrigin = parseSecretFillOrigin(initialUrl);
  if (!initialOrigin) {
    throw new BrowserError(
      'invalid_request',
      'Secret fill requires an http(s) webpage with a verifiable origin.',
    );
  }

  // Strip any accidental value/text fields before resolving the locator.
  const locatorFields: BrowserObject = { ...context.fields };
  delete locatorFields.value;
  delete locatorFields.secret;
  delete locatorFields.text;
  const named = namesElement(locatorFields);

  let targetCdp: BrowserCdp = frameCdp(context.cdp, context.frame);
  let resolvedLocator: BrowserObject = locatorFields;
  if (named) {
    const resolved = await resolveElement(
      context.cdp,
      locatorFields,
      context.frame,
      false,
      () => assertBrowserActionActive(context.signal),
    );
    assertBrowserActionActive(context.signal);
    targetCdp = resolved.cdp;
    resolvedLocator = { ...locatorFields, ref: resolved.fields.ref! };
    delete resolvedLocator.selector;
  }

  const token = randomUUID();
  const selected = named ? elementScript(resolvedLocator) : 'active()';
  const inspected = object(await targetCdp.evaluate(domScript(`
    const e = ${selected};
    if (!e || !e.isConnected) return { ok: false, why: 'not_found' };
    const editable = Boolean(e.isContentEditable) || e.matches(${JSON.stringify(EDITABLE_INPUT_SELECTOR)});
    if (!editable) return { ok: false, why: 'not_editable', tag: String(e.tagName || '').toLowerCase() };
    if (e.disabled || e.readOnly) return { ok: false, why: 'readonly' };
    Object.defineProperty(e, '__klausSecretFillToken', { value: ${JSON.stringify(token)}, configurable: true });
    const inferredLabel = norm(label(e) || e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.getAttribute('name') || '');
    const inputType = String(e.getAttribute('type') || '').toLowerCase();
    const frameOrigin = window.location.origin;
    return { ok: true, inferredLabel, inputType, frameOrigin };
  `)));

  if (inspected.ok !== true) {
    if (inspected.why === 'not_found') {
      throw new BrowserError('not_found', 'Target input element was not found on the page.');
    }
    if (inspected.why === 'readonly') {
      throw new BrowserError('invalid_request', 'Target input element is disabled or read-only.');
    }
    throw new BrowserError('invalid_request', 'Target element is not an editable input field.');
  }

  const expectedFrameOrigin = typeof inspected.frameOrigin === 'string' && inspected.frameOrigin && inspected.frameOrigin !== 'null'
    ? inspected.frameOrigin
    : initialOrigin.origin;

  const requestedLabel = clampText(context.fields.fieldLabel ?? context.fields.field ?? context.fields.promptLabel, MAX_LABEL_LENGTH);
  const inferredLabel = clampText(inspected.inferredLabel, MAX_LABEL_LENGTH);
  const kind = normalizeSecretFillKind(
    context.fields.kind ?? context.fields.secretKind ?? (inspected.inputType === 'password' ? 'password' : 'secret'),
  );
  const fieldLabel = requestedLabel || inferredLabel || (
    kind === 'otp' ? 'Verification code'
      : kind === 'pin' ? 'PIN'
        : kind === 'api_key' ? 'API key'
          : kind === 'password' ? 'Password'
            : 'Sensitive field'
  );
  const fieldHint = clampText(context.fields.fieldHint ?? context.fields.hint ?? context.fields.description, MAX_HINT_LENGTH) || undefined;
  const submit = context.fields.submit === true || context.fields.pressEnter === true;
  const clear = context.fields.clear !== false;
  const timeoutMs = typeof context.fields.timeoutMs === 'number' && Number.isFinite(context.fields.timeoutMs)
    ? context.fields.timeoutMs
    : undefined;
  const displayUrl = sanitizeSecretFillDisplayUrl(initialUrl);
  const pageTitle = clampText(context.getPageTitle(), 140);

  const inject = async (secret: string): Promise<SecretFillInjectResult> => {
    // Defense layer 1: re-verify the live top-level page origin before touching CDP.
    const liveTop = parseSecretFillOrigin(context.getPageUrl());
    if (!liveTop || liveTop.origin !== initialOrigin.origin) {
      return { ok: false, status: 'origin_changed', code: 'origin_changed' };
    }

    // Defense layer 2: verify target frame origin before locating the element.
    let liveFrameOrigin: unknown;
    try {
      liveFrameOrigin = await targetCdp.evaluate('window.location.origin');
    } catch {
      return { ok: false, status: 'origin_changed', code: 'origin_changed' };
    }
    if (liveFrameOrigin !== expectedFrameOrigin) {
      return { ok: false, status: 'origin_changed', code: 'origin_changed' };
    }

    // Locate the DOM node as a remote object handle so plaintext is passed
    // strictly through Runtime.callFunctionOn arguments.
    let objectId: string | undefined;
    try {
      const located = object(await targetCdp.command('Runtime.evaluate', {
        expression: buildTargetLookupExpression(named, resolvedLocator, token, expectedFrameOrigin),
        returnByValue: false,
        awaitPromise: false,
        userGesture: true,
      }));
      if (located.exceptionDetails) {
        return { ok: false, status: 'failed', code: 'inject_failed', sanitizedNote: 'Unable to locate the target input field.' };
      }
      const remote = object(located.result);
      objectId = typeof remote.objectId === 'string' && remote.objectId ? remote.objectId : undefined;
      if (!objectId) {
        return {
          ok: false,
          status: 'invalid_target',
          code: 'not_found',
          sanitizedNote: 'The target input field is no longer present on the page.',
        };
      }

      // Final top-level origin check immediately before injecting plaintext.
      const beforeInjectTop = parseSecretFillOrigin(context.getPageUrl());
      if (!beforeInjectTop || beforeInjectTop.origin !== initialOrigin.origin) {
        return { ok: false, status: 'origin_changed', code: 'origin_changed' };
      }

      const called = object(await targetCdp.command('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: SECRET_FILL_CALL_FN,
        arguments: [
          { value: secret },
          { value: { clear, expectedFrameOrigin, token } },
        ],
        returnByValue: true,
        awaitPromise: false,
        userGesture: true,
      }));
      if (called.exceptionDetails) {
        return { ok: false, status: 'failed', code: 'inject_failed', sanitizedNote: 'Unable to enter the value into the target input field.' };
      }
      const value = object(object(called.result).value);
      if (value.ok !== true) {
        if (value.why === 'origin_changed') {
          return { ok: false, status: 'origin_changed', code: 'origin_changed' };
        }
        if (value.why === 'gone') {
          return { ok: false, status: 'invalid_target', code: 'not_found', sanitizedNote: 'The target input field is no longer on the page.' };
        }
        if (value.why === 'readonly' || value.why === 'not_editable') {
          return { ok: false, status: 'invalid_target', code: 'invalid_request', sanitizedNote: 'The target input field is no longer editable.' };
        }
        return { ok: false, status: 'failed', code: 'inject_failed', sanitizedNote: 'Unable to enter the value into the target input field.' };
      }

      if (submit) {
        await pressKey(targetCdp, 'Enter', context.signal);
      }

      return { ok: true, status: 'filled', submitted: submit };
    } finally {
      if (objectId) {
        await targetCdp.command('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
  };

  const parked = context.requestSecretFill(
    {
      sessionId: context.sessionId,
      origin: initialOrigin.origin,
      hostname: initialOrigin.hostname,
      pageUrl: displayUrl,
      pageTitle,
      fieldLabel,
      fieldHint,
      kind,
      submit,
      clear,
      timeoutMs,
      signal: context.signal,
    },
    inject,
  );

  const stopWatching = context.watchOriginChange?.(initialOrigin.origin, () => {
    parked.cancel('origin_changed');
  });

  try {
    return await parked.result;
  } finally {
    stopWatching?.();
    await targetCdp.evaluate(cleanupTokenScript(token)).catch(() => {});
  }
}
