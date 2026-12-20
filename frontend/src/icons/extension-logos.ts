const PLUGIN_LOGOS = new Map<string, string>([
  ['model3d@klaus-official', 'extension-logos/plugins/model3d.png'],
  ['prototype-studio@klaus-official', 'extension-logos/plugins/prototype-studio.png'],
  ['browser@builtin', 'extension-logos/plugins/browser.png'],
  ['digram@klaus-official', 'extension-logos/plugins/digram.png'],
  ['latex@klaus-official', 'extension-logos/plugins/latex.png'],
  ['office-bridge@klaus-official', 'extension-logos/plugins/office-bridge.png'],
  ['design@klaus-official', 'extension-logos/plugins/design.png'],
  ['photo-editing@klaus-official', 'extension-logos/plugins/photo-editing.png'],
  ['motion-graphics@klaus-official', 'extension-logos/plugins/motion-graphics.png'],
  ['equity-research@klaus-official', 'extension-logos/plugins/equity-research.png'],
  ['novel-studio@klaus-official', 'extension-logos/plugins/novel-studio.png'],
  ['iphoneuse@klaus-official', 'extension-logos/plugins/iphoneuse.png'],
])

const AGENT_LOGOS = new Map<string, string>([
  ['explore', 'extension-logos/agents/explore.png'],
  ['general-purpose', 'extension-logos/agents/general-purpose.png'],
  ['plan', 'extension-logos/agents/plan.png'],
  ['researcher', 'extension-logos/agents/researcher.png'],
])

const CONNECTOR_LOGOS = new Map<string, string>([
  ['computeruse', 'skill-logos/computer-use.png'],
  ['computer-use', 'skill-logos/computer-use.png'],
  ['airtable', 'extension-logos/connectors/airtable.png'],
  ['amap', 'extension-logos/connectors/amap.png'],
  ['arxiv', 'extension-logos/connectors/arxiv.png'],
  ['atlassian', 'extension-logos/connectors/atlassian.png'],
  ['baidu-map', 'extension-logos/connectors/baidu-map.png'],
  ['cloudflare', 'extension-logos/connectors/cloudflare.png'],
  ['context7', 'extension-logos/connectors/context7.png'],
  ['deepwiki', 'extension-logos/connectors/deepwiki.png'],
  ['feishu', 'extension-logos/connectors/feishu.png'],
  ['github', 'extension-logos/connectors/github.png'],
  ['gitlab', 'extension-logos/connectors/gitlab.png'],
  ['gmaps', 'extension-logos/connectors/gmaps.png'],
  ['google-calendar', 'extension-logos/connectors/google-calendar.png'],
  ['google-drive', 'extension-logos/connectors/google-drive.png'],
  ['google-gmail', 'extension-logos/connectors/google-gmail.png'],
  ['huggingface', 'extension-logos/connectors/huggingface.png'],
  ['linear', 'extension-logos/connectors/linear.png'],
  ['neon', 'extension-logos/connectors/neon.png'],
  ['notion', 'extension-logos/connectors/notion.png'],
  ['sentry', 'extension-logos/connectors/sentry.png'],
  ['slack', 'extension-logos/connectors/slack.png'],
  ['supabase', 'extension-logos/connectors/supabase.png'],
  ['vercel', 'extension-logos/connectors/vercel.png'],
  ['group:macos', 'extension-logos/connectors/macos.png'],
  ['connectors:macos', 'extension-logos/connectors/macos.png'],
])

const key = (value: unknown): string => String(value ?? '').trim().toLowerCase()

/** Package artwork updates with its marketplace; older packages keep shipped fallbacks. */
export function getPluginLogoSrc(plugin: { id?: unknown; iconUrl?: unknown; iconDataUrl?: unknown } | null | undefined): string {
  const icon = plugin?.iconDataUrl;
  if (typeof icon === 'string' && icon.length <= 4 * Math.ceil(64 * 1024 / 3) + 32
    && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(icon)) {
    try {
      const [header, encoded] = icon.split(','), bytes = atob(encoded!);
      const mime = bytes.startsWith('\x89PNG\r\n\x1a\n') ? 'image/png'
        : bytes.startsWith('\xff\xd8\xff') ? 'image/jpeg'
        : bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP' ? 'image/webp'
        : bytes.startsWith('GIF87a') || bytes.startsWith('GIF89a') ? 'image/gif' : '';
      if (bytes.length <= 64 * 1024 && btoa(bytes) === encoded && header === `data:${mime};base64`) return icon;
    } catch { /* Malformed artwork uses the ordinary plugin fallback. */ }
  }
  const iconUrl = plugin?.iconUrl;
  if (typeof iconUrl === 'string' && iconUrl.length > 0 && iconUrl.length <= 2048 && !/[\s<>"'\\]/.test(iconUrl)) {
    try {
      const parsed = new URL(iconUrl);
      if (parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password && !parsed.hash) return parsed.href;
    } catch { /* Non-HTTPS artwork falls through to shipped fallbacks. */ }
  }
  return PLUGIN_LOGOS.get(key(plugin?.id)) || ''
}

export function getAgentLogoSrc(agentType: unknown): string {
  return AGENT_LOGOS.get(key(agentType)) || ''
}

/** Group artwork never replaces the individual native application icons. */
export function getConnectorLogoSrc(connectorId: unknown): string {
  return CONNECTOR_LOGOS.get(key(connectorId)) || ''
}
