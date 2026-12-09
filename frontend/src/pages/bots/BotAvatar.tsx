import { useState, type CSSProperties } from 'react'
import {
  layoutBotGroupFaceCluster,
  type BotGlyph,
  type BotGroupMemberSnapshot,
  type BotTone,
} from '../../../../shared/bots'

export const BOT_TONE_COLORS: Record<BotTone, { bg: string; fg: string; ring: string }> = {
  slate: { bg: '#EEF1F5', fg: '#3E4856', ring: 'rgba(62, 72, 86, 0.16)' },
  cobalt: { bg: '#E6F0FF', fg: '#1D5BD6', ring: 'rgba(29, 91, 214, 0.18)' },
  ember: { bg: '#FDECE7', fg: '#C84B24', ring: 'rgba(200, 75, 36, 0.18)' },
  reef: { bg: '#E5F6F5', fg: '#0F766E', ring: 'rgba(15, 118, 110, 0.18)' },
  aurora: { bg: '#F1EBFE', fg: '#6D35D0', ring: 'rgba(109, 53, 208, 0.18)' },
  moss: { bg: '#EAF5EC', fg: '#256D3B', ring: 'rgba(37, 109, 59, 0.18)' },
}

export function botToneHex(tone: string | null | undefined): string {
  const key = (tone && tone in BOT_TONE_COLORS ? tone : 'cobalt') as BotTone
  return BOT_TONE_COLORS[key].fg
}

function GlyphSvg({ glyph }: { glyph: BotGlyph }) {
  switch (glyph) {
    case 'code':
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="5.25 4.75 2 8 5.25 11.25" />
          <polyline points="10.75 4.75 14 8 10.75 11.25" />
          <line x1="9" y1="3.5" x2="7" y2="12.5" />
        </svg>
      )
    case 'video':
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2" y="3.75" width="8.75" height="8.5" rx="2" />
          <polygon points="10.75 6.75 14.25 4.75 14.25 11.25 10.75 9.25" />
        </svg>
      )
    case 'ops':
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.25" y="3" width="11.5" height="4" rx="1.25" />
          <rect x="2.25" y="9" width="11.5" height="4" rx="1.25" />
          <circle cx="4.75" cy="5" r="0.7" fill="currentColor" stroke="none" />
          <circle cx="4.75" cy="11" r="0.7" fill="currentColor" stroke="none" />
        </svg>
      )
    case 'pen':
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M10.75 2.75l2.5 2.5L5.5 13H3v-2.5l7.75-7.75z" />
        </svg>
      )
    case 'radar':
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" />
          <circle cx="8" cy="8" r="2.25" />
          <line x1="8" y1="8" x2="11.9" y2="4.1" />
        </svg>
      )
    case 'sparkle':
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.25l1.45 4.05L13.5 7.75l-4.05 1.45L8 13.25 6.55 9.2 2.5 7.75l4.05-1.45L8 2.25z" />
        </svg>
      )
    case 'bot':
    default:
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <line x1="8" y1="1.8" x2="8" y2="3.75" />
          <rect x="2.75" y="3.75" width="10.5" height="9" rx="2.6" />
          <circle cx="6.1" cy="8" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="9.9" cy="8" r="0.9" fill="currentColor" stroke="none" />
          <path d="M6.4 10.45h3.2" />
        </svg>
      )
  }
}

function escapeAttr(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function glyphSvgHtml(glyph: BotGlyph): string {
  switch (glyph) {
    case 'code':
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="5.25 4.75 2 8 5.25 11.25"/><polyline points="10.75 4.75 14 8 10.75 11.25"/><line x1="9" y1="3.5" x2="7" y2="12.5"/></svg>'
    case 'video':
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3.75" width="8.75" height="8.5" rx="2"/><polygon points="10.75 6.75 14.25 4.75 14.25 11.25 10.75 9.25"/></svg>'
    case 'ops':
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.25" y="3" width="11.5" height="4" rx="1.25"/><rect x="2.25" y="9" width="11.5" height="4" rx="1.25"/><circle cx="4.75" cy="5" r="0.7" fill="currentColor" stroke="none"/><circle cx="4.75" cy="11" r="0.7" fill="currentColor" stroke="none"/></svg>'
    case 'pen':
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.75 2.75l2.5 2.5L5.5 13H3v-2.5l7.75-7.75z"/></svg>'
    case 'radar':
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="2.25"/><line x1="8" y1="8" x2="11.9" y2="4.1"/></svg>'
    case 'sparkle':
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.25l1.45 4.05L13.5 7.75l-4.05 1.45L8 13.25 6.55 9.2 2.5 7.75l4.05-1.45L8 2.25z"/></svg>'
    case 'bot':
    default:
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="8" y1="1.8" x2="8" y2="3.75"/><rect x="2.75" y="3.75" width="10.5" height="9" rx="2.6"/><circle cx="6.1" cy="8" r="0.9" fill="currentColor" stroke="none"/><circle cx="9.9" cy="8" r="0.9" fill="currentColor" stroke="none"/><path d="M6.4 10.45h3.2"/></svg>'
  }
}

export function renderBotAvatarHtml({
  tone = 'slate',
  glyph = 'bot',
  avatarUrl,
  size = 28,
}: {
  tone?: BotTone
  glyph?: BotGlyph
  avatarUrl?: string | null
  size?: number
}): string {
  const palette = BOT_TONE_COLORS[tone] ?? BOT_TONE_COLORS.slate
  const radius = Math.max(4, Math.round(size * 0.28))
  const iconSize = Math.max(11, Math.round(size * 0.6))
  const cleanUrl = typeof avatarUrl === 'string' && avatarUrl.trim() ? avatarUrl.trim() : null
  const outline = cleanUrl ? 'outline:1px solid rgba(15,23,42,0.1);outline-offset:-1px;' : ''
  const style = `width:${size}px;height:${size}px;border-radius:${radius}px;background:${palette.bg};color:${palette.fg};box-shadow:inset 0 0 0 1px ${palette.ring};${outline}display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;overflow:hidden;`
  const inner = cleanUrl
    ? `<img src="${escapeAttr(cleanUrl)}" alt="" draggable="false" style="width:100%;height:100%;object-fit:cover;display:block;border-radius:inherit;">`
    : `<span style="width:${iconSize}px;height:${iconSize}px;display:inline-flex;">${glyphSvgHtml(glyph)}</span>`
  return `<span style="${style}" aria-hidden="true"${cleanUrl ? ' data-bot-avatar-custom="true"' : ''}>${inner}</span>`
}

export function BotAvatar({
  tone = 'slate',
  glyph = 'bot',
  avatarUrl,
  size = 22,
  className,
}: {
  tone?: BotTone
  glyph?: BotGlyph
  avatarUrl?: string | null
  size?: number
  className?: string
}) {
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null)
  const palette = BOT_TONE_COLORS[tone] ?? BOT_TONE_COLORS.slate
  const radius = Math.max(4, Math.round(size * 0.28))
  const iconSize = Math.max(11, Math.round(size * 0.6))
  const cleanUrl = typeof avatarUrl === 'string' && avatarUrl.trim() ? avatarUrl.trim() : null
  const showCustom = Boolean(cleanUrl && brokenUrl !== cleanUrl)
  const style: CSSProperties = {
    width: `${size}px`,
    height: `${size}px`,
    borderRadius: `${radius}px`,
    background: palette.bg,
    color: palette.fg,
    boxShadow: `inset 0 0 0 1px ${palette.ring}`,
    outline: showCustom ? '1px solid rgba(15, 23, 42, 0.1)' : undefined,
    outlineOffset: showCustom ? '-1px' : undefined,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    overflow: 'hidden',
  }
  return (
    <span className={className} style={style} aria-hidden="true" data-bot-avatar-custom={showCustom ? 'true' : undefined}>
      {showCustom ? (
        <img
          src={cleanUrl!}
          alt=""
          draggable={false}
          onError={() => setBrokenUrl(cleanUrl)}
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            display: 'block',
            borderRadius: 'inherit',
          }}
        />
      ) : (
        <span style={{ width: `${iconSize}px`, height: `${iconSize}px`, display: 'inline-flex' }}>
          <GlyphSvg glyph={glyph} />
        </span>
      )}
    </span>
  )
}

export function BotNeutralOptionAvatar({ size = 18 }: { size?: number }) {
  const radius = Math.max(4, Math.round(size * 0.28))
  const iconSize = Math.max(11, Math.round(size * 0.6))
  return (
    <span
      aria-hidden="true"
      style={{
        width: `${size}px`,
        height: `${size}px`,
        borderRadius: `${radius}px`,
        background: 'color-mix(in srgb, var(--fg) 7%, transparent)',
        color: 'var(--fg-secondary)',
        boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--fg) 11%, transparent)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      <span style={{ width: `${iconSize}px`, height: `${iconSize}px`, display: 'inline-flex' }}>
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 3.5h10a1.5 1.5 0 0 1 1.5 1.5v5.25a1.5 1.5 0 0 1-1.5 1.5H6.6L3.4 14v-2.25H3A1.5 1.5 0 0 1 1.5 10.25V5A1.5 1.5 0 0 1 3 3.5z" />
        </svg>
      </span>
    </span>
  )
}

export type BotGroupAvatarMember = Pick<BotGroupMemberSnapshot, 'tone' | 'glyph'> & {
  avatarDataUrl?: string | null
  avatarUrl?: string | null
}

export function BotGroupAvatar({
  members,
  avatarUrl,
  size = 22,
  className,
}: {
  members: ReadonlyArray<BotGroupAvatarMember>
  avatarUrl?: string | null
  size?: number
  className?: string
}) {
  const [brokenCustomUrl, setBrokenCustomUrl] = useState<string | null>(null)
  const [brokenSlots, setBrokenSlots] = useState<Record<string, boolean>>({})
  const containerRadius = Math.max(5, Math.round(size * 0.28))
  const cleanGroupUrl = typeof avatarUrl === 'string' && avatarUrl.trim() ? avatarUrl.trim() : null
  if (cleanGroupUrl && brokenCustomUrl !== cleanGroupUrl) {
    return (
      <span
        className={className}
        data-group-custom-avatar="true"
        aria-hidden="true"
        style={{
          position: 'relative',
          width: `${size}px`,
          height: `${size}px`,
          borderRadius: `${containerRadius}px`,
          background: 'color-mix(in srgb, var(--fg) 5%, transparent)',
          boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--fg) 10%, transparent)',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
          overflow: 'hidden',
        }}
      >
        <img
          src={cleanGroupUrl}
          alt=""
          draggable={false}
          onError={() => setBrokenCustomUrl(cleanGroupUrl)}
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            display: 'block',
            borderRadius: 'inherit',
          }}
        />
      </span>
    )
  }
  const count = members.length
  if (count === 0) {
    return <BotAvatar tone="slate" glyph="bot" size={size} className={className} />
  }
  const { slots, overflowCount } = layoutBotGroupFaceCluster(count)
  const containerStyle: CSSProperties = {
    position: 'relative',
    width: `${size}px`,
    height: `${size}px`,
    borderRadius: `${containerRadius}px`,
    background: 'color-mix(in srgb, var(--fg) 5%, transparent)',
    boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--fg) 9%, transparent)',
    display: 'inline-block',
    flexShrink: 0,
    overflow: 'hidden',
  }
  return (
    <span className={className} style={containerStyle} aria-hidden="true">
      {slots.map((slot, idx) => {
        const member = members[idx]
        if (!member) return null
        const palette = BOT_TONE_COLORS[member.tone] ?? BOT_TONE_COLORS.slate
        const tilePx = Math.max(9, Math.round((size * slot.sizePct) / 100))
        const iconPx = Math.max(7, Math.round(tilePx * 0.64))
        const rawUrl = member.avatarDataUrl ?? member.avatarUrl
        const cleanUrl = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : null
        const brokenKey = `${idx}:${cleanUrl ?? ''}`
        const showCustom = Boolean(cleanUrl && !brokenSlots[brokenKey])
        const tileStyle: CSSProperties = {
          position: 'absolute',
          left: `${slot.leftPct}%`,
          top: `${slot.topPct}%`,
          width: `${slot.sizePct}%`,
          height: `${slot.sizePct}%`,
          borderRadius: `${Math.max(3, Math.round(tilePx * 0.32))}px`,
          background: palette.bg,
          color: palette.fg,
          boxShadow: `0 0 0 1px var(--bg-surface), inset 0 0 0 1px ${palette.ring}`,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
        }
        return (
          <span key={idx} style={tileStyle} data-group-slot-custom={showCustom ? 'true' : undefined}>
            {showCustom ? (
              <img
                src={cleanUrl!}
                alt=""
                draggable={false}
                onError={() => setBrokenSlots(prev => ({ ...prev, [brokenKey]: true }))}
                style={{
                  width: '100%',
                  height: '100%',
                  objectFit: 'cover',
                  display: 'block',
                  borderRadius: 'inherit',
                }}
              />
            ) : (
              <span style={{ width: `${iconPx}px`, height: `${iconPx}px`, display: 'inline-flex' }}>
                <GlyphSvg glyph={member.glyph} />
              </span>
            )}
          </span>
        )
      })}
      {overflowCount > 0 && (
        <span
          style={{
            position: 'absolute',
            left: '52%',
            top: '52%',
            width: '46%',
            height: '46%',
            borderRadius: `${Math.max(3, Math.round(size * 0.14))}px`,
            background: 'color-mix(in srgb, var(--fg) 12%, var(--bg))',
            color: 'var(--fg-secondary)',
            fontSize: `${Math.max(8, Math.round(size * 0.34))}px`,
            fontWeight: 600,
            lineHeight: 1,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          +{overflowCount}
        </span>
      )}
    </span>
  )
}
