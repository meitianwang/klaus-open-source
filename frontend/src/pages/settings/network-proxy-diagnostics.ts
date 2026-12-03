import type {
  NetworkProxySnapshot,
  NetworkProxyTestResult,
  ProxyDomainCheck,
  ProxySourceReachability,
} from '../../../../contracts/network-proxy-settings'

export type ProxyVisualTone = 'ok' | 'warn' | 'error'
export type ProxyDiagnosticTarget = 'subscription' | 'antigravity' | 'networkProxy'

export interface ProxyDiagnosticFinding {
  id: string
  tone: 'warn' | 'error'
  domain?: string
  message: string
}

export interface ProxyDiagnosticSummary {
  tone: ProxyVisualTone
  findings: ProxyDiagnosticFinding[]
  hasIssue: boolean
}

const DEFAULT_API_DOMAINS: Record<string, string> = {
  subscription: 'api.anthropic.com',
  antigravity: 'cloudcode-pa.googleapis.com',
}

function defaultApiDomain(source: string): string {
  return DEFAULT_API_DOMAINS[source] ?? source
}

export function currentUiLocale(): string {
  const raw = typeof window !== 'undefined' ? (window as { currentLang?: string }).currentLang : undefined
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (typeof document !== 'undefined' && document.documentElement?.lang) return document.documentElement.lang
  return 'en'
}

export function formatCountryLabel(country: string | undefined, locale: string): string {
  const code = country?.trim().toUpperCase()
  if (!code) return '–'
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      const normalizedLocale = locale.toLowerCase().startsWith('zh') ? 'zh-Hans' : 'en'
      const names = new Intl.DisplayNames([normalizedLocale], { type: 'region' })
      const localized = names.of(code)
      if (localized && localized.toUpperCase() !== code) {
        return `${localized} (${code})`
      }
    }
  } catch {
    // Fall back to the raw ISO region code when Intl.DisplayNames is unavailable.
  }
  return code
}

function formatDomainFinding(
  check: ProxyDomainCheck,
  t: (key: string) => string,
  locale: string,
): ProxyDiagnosticFinding | null {
  switch (check.status) {
    case 'ok':
      return null
    case 'unsupported_region': {
      const country = formatCountryLabel(check.exitCountry, locale)
      const baseline = check.baselineCountry ? formatCountryLabel(check.baselineCountry, locale) : ''
      const message =
        baseline && check.baselineCountry?.toUpperCase() !== check.exitCountry?.toUpperCase()
          ? t('proxy_finding_domain_unsupported_with_baseline')
              .replace('{domain}', check.domain)
              .replace('{country}', country)
              .replace('{baseline}', baseline)
          : t('proxy_finding_domain_unsupported')
              .replace('{domain}', check.domain)
              .replace('{country}', country)
      return {
        id: `domain-unsupported-${check.domain}`,
        tone: 'warn',
        domain: check.domain,
        message,
      }
    }
    case 'cross_region': {
      const country = formatCountryLabel(check.exitCountry, locale)
      const baseline = formatCountryLabel(check.baselineCountry, locale)
      return {
        id: `domain-cross-region-${check.domain}`,
        tone: 'warn',
        domain: check.domain,
        message: t('proxy_finding_domain_cross_region')
          .replace('{domain}', check.domain)
          .replace('{country}', country)
          .replace('{baseline}', baseline),
      }
    }
    case 'timeout':
      return {
        id: `domain-timeout-${check.domain}`,
        tone: 'error',
        domain: check.domain,
        message: t('proxy_finding_domain_timeout').replace('{domain}', check.domain),
      }
    case 'blocked':
      return {
        id: `domain-blocked-${check.domain}`,
        tone: 'error',
        domain: check.domain,
        message: t('proxy_finding_domain_blocked')
          .replace('{domain}', check.domain)
          .replace('{status}', String(check.httpStatus ?? 403)),
      }
    case 'unreachable':
      return {
        id: `domain-unreachable-${check.domain}`,
        tone: 'error',
        domain: check.domain,
        message: t('proxy_finding_domain_unreachable')
          .replace('{domain}', check.domain)
          .replace('{detail}', check.error || t('network_proxy_probe_unreachable')),
      }
  }
}

function formatSourceFinding(
  probe: ProxySourceReachability,
  t: (key: string) => string,
): ProxyDiagnosticFinding | null {
  if (probe.ok) return null
  const domain = probe.domain || defaultApiDomain(probe.source)
  if (probe.timedOut) {
    return {
      id: `source-timeout-${probe.source}`,
      tone: 'error',
      domain,
      message: t('proxy_finding_domain_timeout').replace('{domain}', domain),
    }
  }
  if (probe.status === 403 || probe.status === 503) {
    return {
      id: `source-blocked-${probe.source}`,
      tone: 'error',
      domain,
      message: t('proxy_finding_domain_blocked')
        .replace('{domain}', domain)
        .replace('{status}', String(probe.status)),
    }
  }
  return {
    id: `source-unreachable-${probe.source}`,
    tone: 'error',
    domain,
    message: t('proxy_finding_domain_unreachable')
      .replace('{domain}', domain)
      .replace('{detail}', probe.error || t('network_proxy_probe_unreachable')),
  }
}

export function evaluateNetworkProxyTest(
  result: NetworkProxyTestResult,
  target: ProxyDiagnosticTarget,
  t: (key: string) => string,
  locale = currentUiLocale(),
): ProxyDiagnosticSummary {
  const findings: ProxyDiagnosticFinding[] = []

  if (!result.ok) {
    findings.push({
      id: 'baseline-failed',
      tone: 'error',
      message: result.error
        ? t('proxy_finding_test_failed_detail').replace('{detail}', result.error)
        : t('network_proxy_test_failed'),
    })
    return { tone: 'error', findings, hasIssue: true }
  }

  if (result.regionSupported === false) {
    findings.push({
      id: 'baseline-unsupported-region',
      tone: 'warn',
      message: t('proxy_finding_region_unsupported').replace(
        '{country}',
        formatCountryLabel(result.exitCountry, locale),
      ),
    })
  }

  const hasStructuredDomainChecks = Array.isArray(result.domainChecks)
  const relevantDomainChecks = hasStructuredDomainChecks
    ? result.domainChecks!.filter(check => target === 'networkProxy' || check.source === target)
    : []

  for (const check of relevantDomainChecks) {
    const finding = formatDomainFinding(check, t, locale)
    if (finding) findings.push(finding)
  }

  // Legacy payload fallback when a caller supplies only claudeTraceMatch without domainChecks.
  if (!hasStructuredDomainChecks && target !== 'antigravity' && result.claudeTraceMatch === false) {
    const country = result.claudeExitCountry ? formatCountryLabel(result.claudeExitCountry, locale) : '–'
    const baseline = result.exitCountry ? formatCountryLabel(result.exitCountry, locale) : '–'
    findings.push({
      id: 'legacy-claude-mismatch',
      tone: 'warn',
      domain: 'claude.ai',
      message: t('proxy_finding_domain_unsupported_with_baseline')
        .replace('{domain}', 'claude.ai')
        .replace('{country}', country)
        .replace('{baseline}', baseline),
    })
  }

  const relevantSources = Array.isArray(result.sources)
    ? result.sources.filter(item => target === 'networkProxy' || item.source === target)
    : []

  for (const probe of relevantSources) {
    const finding = formatSourceFinding(probe, t)
    if (finding) findings.push(finding)
  }

  const tone: ProxyVisualTone = findings.some(item => item.tone === 'error')
    ? 'error'
    : findings.some(item => item.tone === 'warn')
      ? 'warn'
      : 'ok'

  return {
    tone,
    findings,
    hasIssue: findings.length > 0,
  }
}

export function resolveSourceStripTone(params: {
  blocked: boolean
  active: boolean
  tun: boolean
  summary: ProxyDiagnosticSummary | null
}): ProxyVisualTone {
  const { blocked, active, tun, summary } = params
  if (blocked) return 'error'
  if (summary) {
    if (summary.tone === 'error') return 'error'
    if (summary.tone === 'warn') return 'warn'
    return active || tun ? 'ok' : 'warn'
  }
  return active || tun ? 'ok' : 'warn'
}

export function formatSourceMetricLine(
  mode: 'subscription' | 'antigravity',
  result: NetworkProxyTestResult,
  t: (key: string) => string,
  locale = currentUiLocale(),
): string {
  if (!result.ok) return t('network_proxy_test_failed')
  const parts: string[] = []
  parts.push(
    t('proxy_metric_exit').replace('{country}', formatCountryLabel(result.exitCountry, locale)),
  )
  if (result.latencyMs !== undefined) {
    parts.push(`${result.latencyMs} ms`)
  }
  const probe = result.sources?.find(item => item.source === mode)
  const apiLabel = mode === 'antigravity' ? 'Antigravity API' : 'Claude API'
  if (probe) {
    if (probe.ok) {
      parts.push(t('proxy_metric_api_ok').replace('{api}', apiLabel))
    } else if (probe.timedOut) {
      parts.push(t('proxy_metric_api_timeout').replace('{api}', apiLabel))
    } else if (probe.status === 403 || probe.status === 503) {
      parts.push(
        t('proxy_metric_api_blocked')
          .replace('{api}', apiLabel)
          .replace('{status}', String(probe.status)),
      )
    } else {
      parts.push(t('proxy_metric_api_fail').replace('{api}', apiLabel))
    }
  }
  return parts.join(' · ')
}

export function buildProxyFixPrompt(params: {
  target: ProxyDiagnosticTarget
  snapshot: NetworkProxySnapshot | null
  result: NetworkProxyTestResult | null
  locale?: string
}): string {
  const { target, snapshot, result } = params
  const locale = params.locale ?? currentUiLocale()
  const zh = locale.toLowerCase().startsWith('zh')

  const targetName =
    target === 'subscription'
      ? 'Claude Code'
      : target === 'antigravity'
        ? 'Antigravity'
        : zh
          ? '全局网络代理'
          : 'Network proxy'

  const configLines: string[] = []
  if (snapshot) {
    const { config, system, protection } = snapshot
    const modeLabel = zh
      ? config.mode === 'manual'
        ? '手动指定代理'
        : config.mode === 'system'
          ? '自动跟随系统代理'
          : '直连（未开启内置代理）'
      : config.mode === 'manual'
        ? 'Manual proxy'
        : config.mode === 'system'
          ? 'System proxy (auto-detect)'
          : 'Direct (built-in proxy off)'
    const endpoint =
      config.mode === 'manual' && config.host && config.port
        ? `${config.protocol.toUpperCase()} ${config.host}:${config.port}`
        : config.mode === 'system' && system.detected && system.host && system.port
          ? `${(system.protocol ?? 'http').toUpperCase()} ${system.host}:${system.port}`
          : zh
            ? '无有效代理端口'
            : 'none detected'
    const tunText = system.tunActive
      ? zh
        ? `已开启${system.tunInterfaces.length ? ` (${system.tunInterfaces.join(', ')})` : ''}`
        : `active${system.tunInterfaces.length ? ` (${system.tunInterfaces.join(', ')})` : ''}`
      : zh
        ? '未开启'
        : 'off'
    const guardText = !config.failClosed
      ? zh
        ? '已关闭'
        : 'off'
      : protection?.blocked
        ? zh
          ? `已开启（当前拦截中：${protection.reason ?? 'proxy_disconnected'}${protection.unreachableProxyUrl ? `，不可达地址 ${protection.unreachableProxyUrl}` : ''}）`
          : `on (currently blocking: ${protection.reason ?? 'proxy_disconnected'}${protection.unreachableProxyUrl ? `, unreachable ${protection.unreachableProxyUrl}` : ''})`
        : zh
          ? '已开启'
          : 'on'

    if (zh) {
      configLines.push(`模式：${modeLabel}；代理地址：${endpoint}；系统 TUN：${tunText}；断线保护：${guardText}`)
    } else {
      configLines.push(`Mode: ${modeLabel}; Endpoint: ${endpoint}; System TUN: ${tunText}; Disconnect protection: ${guardText}`)
    }
  } else {
    configLines.push(zh ? '未获取到当前代理配置快照' : 'Current proxy configuration snapshot unavailable')
  }

  const factLines: string[] = []
  if (result) {
    if (!result.ok) {
      factLines.push(
        zh
          ? `基准连通性检测失败：${result.error || '连接失败'}`
          : `Baseline connectivity check failed: ${result.error || 'connection failed'}`,
      )
    } else {
      const countryText = result.exitCountry ? formatCountryLabel(result.exitCountry, locale) : zh ? '未知' : 'unknown'
      const regionNote =
        result.regionSupported === false
          ? zh
            ? '（不在官方支持范围内）'
            : ' (unsupported region)'
          : ''
      factLines.push(
        zh
          ? `基准出口：${countryText}${regionNote}${result.exitIp ? `，IP ${result.exitIp}` : ''}${result.latencyMs !== undefined ? `，延迟 ${result.latencyMs} ms` : ''}`
          : `Baseline exit: ${countryText}${regionNote}${result.exitIp ? `, IP ${result.exitIp}` : ''}${result.latencyMs !== undefined ? `, latency ${result.latencyMs} ms` : ''}`,
      )

      const relevantDomainChecks = (result.domainChecks ?? []).filter(
        check => target === 'networkProxy' || check.source === target,
      )
      for (const check of relevantDomainChecks) {
        if (check.status === 'ok') {
          factLines.push(
            zh
              ? `域名 ${check.domain}：正常${check.exitCountry ? `（出口 ${check.exitCountry}）` : ''}`
              : `Domain ${check.domain}: OK${check.exitCountry ? ` (exit ${check.exitCountry})` : ''}`,
          )
        } else if (check.status === 'unsupported_region') {
          factLines.push(
            zh
              ? `域名 ${check.domain}：出口为 ${check.exitCountry ?? '未知'}（不受支持地区，基准出口为 ${check.baselineCountry ?? result.exitCountry ?? '未知'}）`
              : `Domain ${check.domain}: exited via ${check.exitCountry ?? 'unknown'} (unsupported region; baseline exit: ${check.baselineCountry ?? result.exitCountry ?? 'unknown'})`,
          )
        } else if (check.status === 'cross_region') {
          factLines.push(
            zh
              ? `域名 ${check.domain}：出口为 ${check.exitCountry ?? '未知'}，与基准出口 ${check.baselineCountry ?? result.exitCountry ?? '未知'} 不一致（均为受支持地区）`
              : `Domain ${check.domain}: exited via ${check.exitCountry ?? 'unknown'} while baseline exited via ${check.baselineCountry ?? result.exitCountry ?? 'unknown'} (both supported regions)`,
          )
        } else if (check.status === 'timeout') {
          factLines.push(
            zh
              ? `域名 ${check.domain}：请求超时${check.error ? `（${check.error}）` : ''}`
              : `Domain ${check.domain}: timed out${check.error ? ` (${check.error})` : ''}`,
          )
        } else if (check.status === 'blocked') {
          factLines.push(
            zh
              ? `域名 ${check.domain}：被拦截（HTTP ${check.httpStatus ?? 403}）`
              : `Domain ${check.domain}: blocked (HTTP ${check.httpStatus ?? 403})`,
          )
        } else {
          factLines.push(
            zh
              ? `域名 ${check.domain}：无法连接（${check.error || '不可达'}）`
              : `Domain ${check.domain}: unreachable (${check.error || 'unreachable'})`,
          )
        }
      }

      const relevantSources = (result.sources ?? []).filter(
        item => target === 'networkProxy' || item.source === target,
      )
      for (const item of relevantSources) {
        const domain = item.domain || defaultApiDomain(item.source)
        if (!item.ok) {
          factLines.push(
            zh
              ? `API ${domain}（${item.source}）：异常（${item.timedOut ? '超时' : item.status ? `HTTP ${item.status}` : item.error || '不可达'}）`
              : `API ${domain} (${item.source}): failed (${item.timedOut ? 'timeout' : item.status ? `HTTP ${item.status}` : item.error || 'unreachable'})`,
          )
        } else {
          factLines.push(
            zh
              ? `API ${domain}（${item.source}）：正常（${item.latencyMs ?? 0} ms）`
              : `API ${domain} (${item.source}): OK (${item.latencyMs ?? 0} ms)`,
          )
        }
      }
    }
  } else if (snapshot?.protection?.blocked) {
    factLines.push(
      zh
        ? `断线保护已拦截请求（原因：${snapshot.protection.reason ?? 'proxy_disconnected'}）`
        : `Disconnect protection blocked requests (reason: ${snapshot.protection.reason ?? 'proxy_disconnected'})`,
    )
  }

  if (zh) {
    const factsSection = factLines.length
      ? factLines.map(line => `  - ${line}`).join('\n')
      : '  - 尚未完成连通性检测'
    return [
      '请帮我排查并解决以下网络代理环境问题：',
      `- 目标范围：${targetName}`,
      `- 当前代理配置：${configLines.join('；')}`,
      '- 现场检测事实：',
      factsSection,
      '',
      '请先识别我本机正在使用的代理软件（如 Clash / Mihomo / Surge / Shadowrocket 等）以及当前节点与分流规则状态，帮我直接调整或给出针对当前环境的准确操作步骤；处理完成后，请调用网络代理检测工具复测，直到环境检测全部通过。',
    ].join('\n')
  }

  const factsSection = factLines.length
    ? factLines.map(line => `  - ${line}`).join('\n')
    : '  - Connectivity test has not completed yet'
  return [
    'Please help me diagnose and fix this network proxy environment issue:',
    `- Target: ${targetName}`,
    `- Current proxy configuration: ${configLines.join('; ')}`,
    '- Measured findings:',
    factsSection,
    '',
    'Please identify the proxy client running on this computer (such as Clash, Mihomo, Surge, or Shadowrocket) and check its active node and routing rules, help adjust it or give direct steps tailored to this setup, and re-run the network proxy test tool until all environment checks pass.',
  ].join('\n')
}

export function handoffProxyIssueToKlaus(params: {
  target: ProxyDiagnosticTarget
  snapshot: NetworkProxySnapshot | null
  result: NetworkProxyTestResult | null
  t: (key: string) => string
  locale?: string
}): boolean {
  const win = typeof window !== 'undefined' ? (window as any) : null
  const composer = win?.klausComposer
  if (!composer?.startNewChat || !composer?.submit) {
    win?.showToast?.(params.t('proxy_fix_unavailable'))
    return false
  }
  const prompt = buildProxyFixPrompt({
    target: params.target,
    snapshot: params.snapshot,
    result: params.result,
    locale: params.locale,
  })
  win?.closeSettings?.()
  composer.startNewChat()
  void composer.submit(prompt)
  return true
}
