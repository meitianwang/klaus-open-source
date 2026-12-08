/** Keep protocol diagnostics available while presenting actionable device guidance. */
export function transportErrorMessage(raw: any, translate?: (key: string) => string): string {
  const code = raw?.error?.code || raw?.code
  if (code === 'remote_control_update_required' || code === 'controller_update_required') {
    const message = translate?.('device_control_update')
    return message && message !== 'device_control_update' ? message : 'Update Klaus on the selected computer before changing its conversation or settings.'
  }
  if (code === 'remote_execution_disabled') {
    const message = translate?.('device_remote_disabled')
    return message && message !== 'device_remote_disabled' ? message : 'Remote execution is turned off on the selected computer. Enable it in Settings → Remote Control there.'
  }
  const wireMessage = raw?.error?.message || raw?.message
  if (
    String(wireMessage || '').includes('Invalid remote desktop invocation')
    || String(raw?.details || '').includes('Invalid remote desktop invocation')
  ) {
    const message = translate?.('device_action_unavailable')
    return message && message !== 'device_action_unavailable' ? message : 'This action is not supported on the selected computer. Update Klaus there and reconnect.'
  }
  return wireMessage || (typeof raw === 'string' ? raw : JSON.stringify(raw))
}
