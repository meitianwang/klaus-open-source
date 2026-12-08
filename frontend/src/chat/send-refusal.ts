/**
 * Host refusals that are routing instructions, not provider failures.
 *
 * A send that reaches the host while a turn still owns the conversation is
 * refused with TURN_IN_PROGRESS and the wording "use a follow-up": the payload
 * belongs to the follow-up channel (steer or queue), and the refusal itself is
 * internal coordination the transcript must never surface as a row.
 */
function extractRefusalCode(error: unknown): string {
  const err = error as {
    code?: unknown
    data?: { code?: unknown; error?: { code?: unknown } } | null
    error?: { code?: unknown } | null
  } | null | undefined
  if (!err || typeof err !== 'object') return ''
  if (typeof err.code === 'string') return err.code
  if (err.data && typeof err.data === 'object') {
    if (typeof err.data.code === 'string') return err.data.code
    if (err.data.error && typeof err.data.error === 'object' && typeof err.data.error.code === 'string') {
      return err.data.error.code
    }
  }
  if (err.error && typeof err.error === 'object' && typeof err.error.code === 'string') {
    return err.error.code
  }
  return ''
}

export function isTurnInProgressRefusal(error: unknown): boolean {
  if (extractRefusalCode(error) === 'TURN_IN_PROGRESS') return true
  const err = error as { message?: unknown } | null | undefined
  const message = typeof error === 'string'
    ? error
    : (err && typeof err === 'object' && typeof err.message === 'string' ? err.message : '')
  if (!message) return false
  if (
    message.includes('Use a follow-up while a turn is running')
    || message.includes('The conversation already has a turn')
    || message.includes('A messaging turn still owns this conversation')
    || message.includes('A messaging turn already owns this conversation')
    || message.includes('Another messaging source is using this conversation')
  ) {
    return true
  }
  return /TURN_IN_PROGRESS|turn(?:\s+is)?\s+(?:already\s+)?(?:in\s+progress|running)|active\s+turn/i.test(message)
}
