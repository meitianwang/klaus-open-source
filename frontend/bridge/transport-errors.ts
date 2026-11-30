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
  return raw?.error?.message || raw?.message || (typeof raw === 'string' ? raw : JSON.stringify(raw))
}
