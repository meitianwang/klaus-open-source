type Row = Record<string, unknown>;
const historyErrors = new Set([
  'history_checkpoint_failed', 'history_writer_fenced', 'history_store_unavailable',
  'history_unavailable', 'state_resync_required',
]);
const codes = new Set([
  ...historyErrors, 'forbidden', 'input_too_large', 'rate_limit_exceeded', 'internal_error', 'model_busy',
  'task_state_conflict', 'invalid_request_error', 'invalid_request', 'server_error',
  'service_unavailable_error', 'authentication_error', 'permission_denied', 'protocol_error',
  'usage_limit_reached', 'insufficient_quota', 'rate_limit_error', 'conflict_error',
]);
const closeReasons = new Set(['client_closed', 'expired', 'protocol_error', 'server_closed']);
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const tag = (value: unknown, known = codes) => typeof value === 'string' && known.has(value) ? value : value == null ? 'missing' : 'other';

export type PeerDisposition = 'continue' | 'reject' | 'limit' | 'denied' | 'defer' | 'resync' | 'conflict' | 'reconnect' | 'protocol' | 'close';

export interface SentScreenEventMeta {
  eventType: string;
  batchSeq?: number;
  commandType?: string;
}

// 0x10036b578 / 0x10037b124: keep the optional input correlation separate
// from the error's own id. Neither ids nor model-supplied prose are log fields.
export function screenPeerEvent(
  event: Row,
  input?: { eventId: string; submissionId: string },
  lookupSentEvent?: (eventId: string) => SentScreenEventMeta | undefined,
) {
  const nested = row(event.error);
  const rawReason = event.reason ?? row(event.session).reason ?? nested.reason;
  const reason = tag(row(rawReason).code ?? row(rawReason).type ?? rawReason, closeReasons);
  const code = tag(nested.code ?? event.code);
  const errorType = tag(nested.type ?? event.error_type);
  const message = nested.message ?? event.message;
  const clientId = nested.client_event_id ?? event.client_event_id ?? nested.event_id;
  const submission = nested.submission_id ?? event.submission_id;
  const correlated = clientId != null || submission != null;
  const matches = !!input && correlated && (clientId == null || clientId === input.eventId)
    && (submission == null || submission === input.submissionId);
  const sentMeta = !matches && typeof clientId === 'string' && lookupSentEvent
    ? lookupSentEvent(clientId)
    : undefined;
  let disposition: PeerDisposition = 'continue';
  if (event.type === 'session.closed') {
    if (reason === 'client_closed') disposition = 'close';
    else if (reason === 'expired' || reason === 'server_closed') disposition = 'reconnect';
    else disposition = 'protocol';
  } else if (code === 'input_too_large') {
    // 0x10036b5d0 / 0x10036cf18: a submission id alone is not an event receipt.
    disposition = matches && clientId != null ? 'reject' : 'protocol';
  } else if (code === 'rate_limit_exceeded') {
    // 0x10036ca9c / 0x10026f16c: this transport only uses the managed
    // subscription route, without a custom endpoint or a token command.
    disposition = 'limit';
  } else if (errorType === 'service_unavailable_error' && (code === 'internal_error' || code === 'model_busy')) {
    // 0x100bbe2e0 / 0x10036e358: retain this cause until the stream ends.
    disposition = 'defer';
  } else if (code === 'forbidden') {
    // 0x10036e478 / 0x10036e4c8: the first member of the startup failure
    // set is an access refusal, not an invitation to retry the same request.
    disposition = 'denied';
  } else if (historyErrors.has(code)) {
    disposition = 'resync'; // 0x10036e3d8
  } else if (code === 'protocol_error' || errorType === 'protocol_error') {
    disposition = 'protocol';
  } else if (code === 'task_state_conflict' || matches) {
    disposition = 'conflict'; // 0x10036e6d8 / 0x10036e99c
  }
  const warn = event.type === 'error' && disposition === 'continue' && !matches;
  return {
    disposition,
    diagnostic: {
      code,
      errorType,
      reason,
      correlated,
      matches,
      disposition,
      messageBytes: typeof message === 'string' ? Buffer.byteLength(message) : 0,
      ...(sentMeta
        ? {
          correlatedEventType: sentMeta.eventType,
          ...(sentMeta.batchSeq !== undefined ? { commandSeq: sentMeta.batchSeq } : {}),
          ...(sentMeta.commandType ? { commandType: sentMeta.commandType } : {}),
        }
        : {}),
      ...(warn ? { warn: true } : {}),
    },
  };
}

// 0x1004e52d0..0x1004e545c: exponential seconds capped before jitter.
export function reconnectDelayMs(attempt: number, jitter = false): number {
  const base = Math.min(10, 2 ** Math.min(4, attempt - 1));
  return 1000 * base * (jitter ? 1 + Math.random() : 1);
}
