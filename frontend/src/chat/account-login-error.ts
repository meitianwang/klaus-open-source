import { desktopDistribution } from '../app/distribution'
import { isServerRegion, regionFromServerUrl, type ServerRegion } from '../../../shared/cloud-region'

export type TranslateAccountLoginError = (key: string) => string

export function accountRegionDisplayName(
  t: TranslateAccountLoginError,
  regionOrServerUrl?: ServerRegion | string | null,
): string {
  const resolved: ServerRegion = isServerRegion(regionOrServerUrl)
    ? regionOrServerUrl
    : regionFromServerUrl(regionOrServerUrl ?? desktopDistribution().serverUrl) ?? 'domestic'
  const key = resolved === 'international' ? 'cloud_region_international' : 'cloud_region_domestic'
  const translated = t(key)
  if (translated && translated !== key) return translated
  return resolved === 'international' ? 'International' : 'China'
}

/** Turn host error codes into user-facing copy without exposing gateway response bodies or service domains. */
export function accountLoginErrorText(
  error: string | undefined,
  t: TranslateAccountLoginError,
  regionOrServerUrl: ServerRegion | string = desktopDistribution().serverUrl,
): string {
  if (!error) return t('login_unknown_error')
  if (error === 'proxy_guard_blocked') return t('proxy_guard_blocked')
  if (error === 'login_service_unavailable') return t('login_service_unavailable')
  if (error === 'login_server_unreachable') return t('login_server_unreachable')
  if (error === 'login_timed_out') return t('login_timed_out')
  if (error === 'login_invalid_payload') return t('login_invalid_payload')
  if (error.startsWith('login_poll_rejected:')) {
    // A 403 here is not the server refusing the login: it is a proxy or
    // firewall on the user's network answering the poll, so the copy points at
    // the network and names the selected service region rather than a raw host.
    return error.split(':')[1] === '403'
      ? t('login_poll_forbidden').replace('{region}', accountRegionDisplayName(t, regionOrServerUrl))
      : t('login_poll_rejected')
  }
  return t('login_unknown_error')
}
