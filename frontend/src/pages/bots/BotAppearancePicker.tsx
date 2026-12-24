import { useEffect, useRef, useState, type DragEvent, type PointerEvent } from 'react'
import { useT } from '../../i18n'
import {
  BOT_GLYPHS,
  BOT_TONES,
  computeBotAvatarCropGeometry,
  type BotGlyph,
  type BotTone,
} from '../../../../shared/bots'
import { BotAvatar, BotGroupAvatar, BOT_TONE_COLORS, type BotGroupAvatarMember } from './BotAvatar'
import { hideGlobalDropOverlay } from '../../chat/composer/file-drop'
import styles from './bots.module.css'

const MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024
const CROP_STAGE_PX = 132
const OUTPUT_AVATAR_PX = 256
const SUPPORTED_EXT_RE = /\.(png|jpe?g|webp|gif|svg|bmp|avif)$/i

interface LoadedPhoto {
  img: HTMLImageElement
  src: string
  width: number
  height: number
}

function isLikelyImageFile(file: File): boolean {
  if (file.type && file.type.startsWith('image/')) return true
  return SUPPORTED_EXT_RE.test(file.name || '')
}

function exportCroppedAvatarDataUrl(
  photo: LoadedPhoto,
  zoom: number,
  offset: { x: number; y: number },
): { dataUrl: string; clampedOffset: { x: number; y: number } } {
  const geo = computeBotAvatarCropGeometry(photo.width, photo.height, CROP_STAGE_PX, zoom, offset)
  const canvas = document.createElement('canvas')
  canvas.width = OUTPUT_AVATAR_PX
  canvas.height = OUTPUT_AVATAR_PX
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    return { dataUrl: photo.src, clampedOffset: geo.clampedOffset }
  }
  ctx.clearRect(0, 0, OUTPUT_AVATAR_PX, OUTPUT_AVATAR_PX)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  const ratio = OUTPUT_AVATAR_PX / CROP_STAGE_PX
  ctx.drawImage(
    photo.img,
    geo.stageLeft * ratio,
    geo.stageTop * ratio,
    geo.drawWidth * ratio,
    geo.drawHeight * ratio,
  )

  let dataUrl = canvas.toDataURL('image/webp', 0.92)
  if (!dataUrl.startsWith('data:image/webp')) {
    dataUrl = canvas.toDataURL('image/png')
  }
  if (dataUrl.length > 680_000) {
    const smaller = canvas.toDataURL('image/webp', 0.78)
    dataUrl = smaller.startsWith('data:image/webp') ? smaller : canvas.toDataURL('image/jpeg', 0.85)
  }
  return { dataUrl, clampedOffset: geo.clampedOffset }
}

function decodeImageSrc(src: string): Promise<LoadedPhoto> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      const width = img.naturalWidth || img.width || OUTPUT_AVATAR_PX
      const height = img.naturalHeight || img.height || OUTPUT_AVATAR_PX
      resolve({ img, src, width, height })
    }
    img.onerror = () => reject(new Error('decode_failed'))
    img.src = src
  })
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result) {
        resolve(reader.result)
      } else {
        reject(new Error('empty_file'))
      }
    }
    reader.onerror = () => reject(new Error('read_failed'))
    reader.readAsDataURL(file)
  })
}

export interface BotAppearancePickerProps {
  tone: BotTone
  glyph: BotGlyph
  avatarDataUrl: string | null
  onToneChange: (tone: BotTone) => void
  onGlyphChange: (glyph: BotGlyph) => void
  onAvatarChange: (avatarDataUrl: string | null) => void
  compact?: boolean
  disabled?: boolean
}

export function BotAppearancePicker({
  tone,
  glyph,
  avatarDataUrl,
  onToneChange,
  onGlyphChange,
  onAvatarChange,
  compact = false,
  disabled = false,
}: BotAppearancePickerProps) {
  const t = useT()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const aliveRef = useRef(true)
  const loadGenRef = useRef(0)
  const dragSessionRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
  } | null>(null)

  const [sourcePhoto, setSourcePhoto] = useState<LoadedPhoto | null>(null)
  const [stashedCustomUrl, setStashedCustomUrl] = useState<string | null>(avatarDataUrl)
  const [cropping, setCropping] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [draggingCrop, setDraggingCrop] = useState(false)
  const [fileDragOver, setFileDragOver] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  useEffect(() => {
    if (avatarDataUrl) {
      setStashedCustomUrl(avatarDataUrl)
    }
  }, [avatarDataUrl])

  const triggerFileDialog = () => {
    if (disabled) return
    fileInputRef.current?.click()
  }

  const ingestImageFile = async (file: File | undefined | null) => {
    if (!file || disabled) return
    if (!isLikelyImageFile(file)) {
      setError(t('bots_avatar_error_type'))
      return
    }
    if (file.size > MAX_SOURCE_IMAGE_BYTES) {
      setError(t('bots_avatar_error_size'))
      return
    }
    setError('')
    const gen = ++loadGenRef.current
    try {
      const rawUrl = await readFileAsDataUrl(file)
      if (!aliveRef.current || gen !== loadGenRef.current) return
      const loaded = await decodeImageSrc(rawUrl)
      if (!aliveRef.current || gen !== loadGenRef.current) return
      const initialZoom = 1
      const initialOffset = { x: 0, y: 0 }
      const rendered = exportCroppedAvatarDataUrl(loaded, initialZoom, initialOffset)
      setSourcePhoto(loaded)
      setZoom(initialZoom)
      setOffset(rendered.clampedOffset)
      setStashedCustomUrl(rendered.dataUrl)
      onAvatarChange(rendered.dataUrl)
      const ratio = loaded.width / loaded.height
      setCropping(Math.abs(ratio - 1) > 0.1)
    } catch {
      if (aliveRef.current && gen === loadGenRef.current) {
        setError(t('bots_avatar_error_decode'))
      }
    }
  }

  const handleToggleAdjust = async () => {
    if (disabled) return
    if (cropping) {
      setCropping(false)
      return
    }
    if (sourcePhoto) {
      setCropping(true)
      return
    }
    if (!avatarDataUrl) return
    const gen = ++loadGenRef.current
    try {
      const loaded = await decodeImageSrc(avatarDataUrl)
      if (!aliveRef.current || gen !== loadGenRef.current) return
      setSourcePhoto(loaded)
      setZoom(1)
      setOffset({ x: 0, y: 0 })
      setCropping(true)
    } catch {
      if (aliveRef.current && gen === loadGenRef.current) {
        setError(t('bots_avatar_error_decode'))
      }
    }
  }

  const handleZoomChange = (nextZoomRaw: number) => {
    const clampedZoom = Math.min(3, Math.max(1, nextZoomRaw))
    setZoom(clampedZoom)
    if (!sourcePhoto) return
    const rendered = exportCroppedAvatarDataUrl(sourcePhoto, clampedZoom, offset)
    setOffset(rendered.clampedOffset)
    setStashedCustomUrl(rendered.dataUrl)
    onAvatarChange(rendered.dataUrl)
  }

  const handleResetCrop = () => {
    if (!sourcePhoto) return
    const rendered = exportCroppedAvatarDataUrl(sourcePhoto, 1, { x: 0, y: 0 })
    setZoom(1)
    setOffset(rendered.clampedOffset)
    setStashedCustomUrl(rendered.dataUrl)
    onAvatarChange(rendered.dataUrl)
  }

  const handleClearAvatar = () => {
    loadGenRef.current += 1
    setError('')
    setCropping(false)
    setSourcePhoto(null)
    setStashedCustomUrl(null)
    setZoom(1)
    setOffset({ x: 0, y: 0 })
    onAvatarChange(null)
  }

  const handleSelectPresetGlyph = (nextGlyph: BotGlyph) => {
    setError('')
    setCropping(false)
    onGlyphChange(nextGlyph)
    if (avatarDataUrl) {
      onAvatarChange(null)
    }
  }

  const handleRestoreStashedAvatar = () => {
    if (!stashedCustomUrl) return
    setError('')
    onAvatarChange(stashedCustomUrl)
  }

  const handleStagePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!sourcePhoto || disabled) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    dragSessionRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: offset.x,
      originY: offset.y,
    }
    setDraggingCrop(true)
  }

  const handleStagePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const sess = dragSessionRef.current
    if (!sess || sess.pointerId !== e.pointerId || !sourcePhoto) return
    const rawNext = {
      x: sess.originX + (e.clientX - sess.startX),
      y: sess.originY + (e.clientY - sess.startY),
    }
    const geo = computeBotAvatarCropGeometry(sourcePhoto.width, sourcePhoto.height, CROP_STAGE_PX, zoom, rawNext)
    setOffset(geo.clampedOffset)
  }

  const finishStagePointerDrag = (e: PointerEvent<HTMLDivElement>) => {
    const sess = dragSessionRef.current
    if (!sess || sess.pointerId !== e.pointerId) return
    dragSessionRef.current = null
    setDraggingCrop(false)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    if (!sourcePhoto) return
    const rawNext = {
      x: sess.originX + (e.clientX - sess.startX),
      y: sess.originY + (e.clientY - sess.startY),
    }
    const rendered = exportCroppedAvatarDataUrl(sourcePhoto, zoom, rawNext)
    setOffset(rendered.clampedOffset)
    setStashedCustomUrl(rendered.dataUrl)
    onAvatarChange(rendered.dataUrl)
  }

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (disabled) return
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault()
      e.stopPropagation()
      hideGlobalDropOverlay()
      e.dataTransfer.dropEffect = 'copy'
      if (!fileDragOver) setFileDragOver(true)
    }
  }

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
    setFileDragOver(false)
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    setFileDragOver(false)
    hideGlobalDropOverlay()
    if (disabled) return
    const file = e.dataTransfer?.files?.[0]
    if (!file) return
    e.preventDefault()
    e.stopPropagation()
    void ingestImageFile(file)
  }

  const hasActiveCustom = Boolean(avatarDataUrl)
  const previewPx = compact ? 42 : 48
  const glyphIconPx = compact ? 18 : 20
  const cropGeo = sourcePhoto
    ? computeBotAvatarCropGeometry(sourcePhoto.width, sourcePhoto.height, CROP_STAGE_PX, zoom, offset)
    : null
  const stageRadius = Math.round(CROP_STAGE_PX * 0.28)
  const tonePalette = BOT_TONE_COLORS[tone] ?? BOT_TONE_COLORS.slate

  return (
    <div
      className={`${styles.appearanceBox}${fileDragOver ? ` ${styles.appearanceBoxDragOver}` : ''}${compact ? ` ${styles.appearanceBoxCompact}` : ''}`}
      data-bot-appearance-picker="true"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/*"
        className={styles.hiddenFileInput}
        data-bot-avatar-file-input="true"
        disabled={disabled}
        onChange={e => {
          const picked = e.target.files?.[0]
          e.target.value = ''
          void ingestImageFile(picked)
        }}
      />

      <div className={styles.appearanceMainRow}>
        <button
          type="button"
          className={styles.avatarPreviewTrigger}
          aria-label={hasActiveCustom ? t('bots_avatar_change') : t('bots_avatar_upload')}
          disabled={disabled}
          onClick={triggerFileDialog}
        >
          <BotAvatar tone={tone} glyph={glyph} avatarUrl={avatarDataUrl} size={previewPx} />
          <span className={styles.avatarPreviewCorner} aria-hidden="true">
            <svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2.5 5.5A1.5 1.5 0 0 1 4 4h1.3l1-1.3h3.4l1 1.3H12a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 12 13H4a1.5 1.5 0 0 1-1.5-1.5v-6z" />
              <circle cx="8" cy="8.4" r="2.1" />
            </svg>
          </span>
        </button>

        <div className={styles.appearanceControlsCol}>
          <div className={styles.avatarActionBar}>
            <button
              type="button"
              className={styles.avatarUploadBtn}
              data-bot-avatar-upload-btn="true"
              disabled={disabled}
              onClick={triggerFileDialog}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 10.5V3.25" />
                <polyline points="5.25 6 8 3.25 10.75 6" />
                <path d="M2.75 10.5v1.75A1.25 1.25 0 0 0 4 13.5h8a1.25 1.25 0 0 0 1.25-1.25V10.5" />
              </svg>
              <span>{hasActiveCustom ? t('bots_avatar_change') : t('bots_avatar_upload')}</span>
            </button>

            {hasActiveCustom && !cropping && (
              <button
                type="button"
                className={styles.avatarSubtleBtn}
                data-bot-avatar-adjust-btn="true"
                disabled={disabled}
                onClick={() => void handleToggleAdjust()}
              >
                {t('bots_avatar_adjust')}
              </button>
            )}

            {hasActiveCustom && (
              <button
                type="button"
                className={styles.avatarSubtleBtn}
                data-bot-avatar-clear-btn="true"
                disabled={disabled}
                onClick={handleClearAvatar}
              >
                {t('bots_avatar_remove')}
              </button>
            )}

            {!hasActiveCustom && !compact && (
              <span className={styles.avatarDropHint}>{t('bots_avatar_drop_hint')}</span>
            )}
          </div>

          <div className={styles.paletteBar}>
            {BOT_TONES.map(item => (
              <button
                key={item}
                type="button"
                className={`${styles.swatchBtn}${tone === item ? ` ${styles.swatchBtnActive}` : ''}`}
                style={{ background: BOT_TONE_COLORS[item].bg, color: BOT_TONE_COLORS[item].fg }}
                aria-label={item}
                disabled={disabled}
                onClick={() => onToneChange(item)}
              >
                <span style={{ width: 10, height: 10, borderRadius: 99, background: BOT_TONE_COLORS[item].fg }} />
              </button>
            ))}

            <span className={styles.paletteDivider} aria-hidden="true" />

            {stashedCustomUrl && (
              <button
                type="button"
                className={`${styles.glyphBtn}${hasActiveCustom ? ` ${styles.glyphBtnActive}` : ''}`}
                aria-label={t('bots_avatar_custom_badge')}
                data-bot-avatar-custom-slot="true"
                disabled={disabled}
                onClick={handleRestoreStashedAvatar}
              >
                <BotAvatar tone={tone} glyph={glyph} avatarUrl={stashedCustomUrl} size={glyphIconPx} />
              </button>
            )}

            {BOT_GLYPHS.map(item => (
              <button
                key={item}
                type="button"
                className={`${styles.glyphBtn}${!hasActiveCustom && glyph === item ? ` ${styles.glyphBtnActive}` : ''}`}
                aria-label={item}
                disabled={disabled}
                onClick={() => handleSelectPresetGlyph(item)}
              >
                <BotAvatar tone={tone} glyph={item} size={glyphIconPx} />
              </button>
            ))}
          </div>
        </div>
      </div>

      {cropping && sourcePhoto && cropGeo && (
        <div className={styles.avatarCropperStrip} data-bot-avatar-cropper="true">
          <div
            className={`${styles.avatarCropStage}${draggingCrop ? ` ${styles.avatarCropStageDragging}` : ''}`}
            data-bot-avatar-crop-stage="true"
            style={{
              width: `${CROP_STAGE_PX}px`,
              height: `${CROP_STAGE_PX}px`,
              borderRadius: `${stageRadius}px`,
              background: tonePalette.bg,
            }}
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={finishStagePointerDrag}
            onPointerCancel={finishStagePointerDrag}
          >
            <img
              src={sourcePhoto.src}
              alt=""
              draggable={false}
              className={styles.avatarCropImg}
              style={{
                width: `${cropGeo.drawWidth}px`,
                height: `${cropGeo.drawHeight}px`,
                left: `${cropGeo.stageLeft}px`,
                top: `${cropGeo.stageTop}px`,
              }}
            />
            <span className={styles.avatarCropGridOverlay} aria-hidden="true" />
          </div>

          <div className={styles.avatarCropSide}>
            <div className={styles.avatarCropHint}>{t('bots_avatar_crop_hint')}</div>
            <div className={styles.avatarZoomRow}>
              <span className={styles.avatarZoomScaleLabel}>1×</span>
              <input
                type="range"
                min="1"
                max="3"
                step="0.02"
                value={zoom}
                aria-label={t('bots_avatar_zoom_label')}
                data-bot-avatar-zoom-slider="true"
                className={styles.avatarZoomSlider}
                onChange={e => handleZoomChange(parseFloat(e.target.value) || 1)}
              />
              <span className={styles.avatarZoomScaleLabel}>{zoom.toFixed(1)}×</span>
            </div>
            <div className={styles.avatarCropButtons}>
              <button
                type="button"
                className={styles.avatarSubtleBtn}
                onClick={handleResetCrop}
              >
                {t('bots_avatar_reset_crop')}
              </button>
              <button
                type="button"
                className={styles.avatarDoneBtn}
                onClick={() => setCropping(false)}
              >
                {t('bots_avatar_adjust_done')}
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className={styles.avatarErrorMsg} role="alert">
          {error}
        </div>
      )}
    </div>
  )
}

export interface BotGroupAvatarPickerProps {
  members: ReadonlyArray<BotGroupAvatarMember>
  avatarDataUrl: string | null
  onAvatarChange: (avatarDataUrl: string | null) => void
  compact?: boolean
  disabled?: boolean
}

export function BotGroupAvatarPicker({
  members,
  avatarDataUrl,
  onAvatarChange,
  compact = false,
  disabled = false,
}: BotGroupAvatarPickerProps) {
  const t = useT()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const aliveRef = useRef(true)
  const loadGenRef = useRef(0)
  const dragSessionRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
  } | null>(null)

  const [sourcePhoto, setSourcePhoto] = useState<LoadedPhoto | null>(null)
  const [stashedCustomUrl, setStashedCustomUrl] = useState<string | null>(avatarDataUrl)
  const [cropping, setCropping] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [draggingCrop, setDraggingCrop] = useState(false)
  const [fileDragOver, setFileDragOver] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  useEffect(() => {
    if (avatarDataUrl) {
      setStashedCustomUrl(avatarDataUrl)
    }
  }, [avatarDataUrl])

  const triggerFileDialog = () => {
    if (disabled) return
    fileInputRef.current?.click()
  }

  const ingestImageFile = async (file: File | undefined | null) => {
    if (!file || disabled) return
    if (!isLikelyImageFile(file)) {
      setError(t('bots_avatar_error_type'))
      return
    }
    if (file.size > MAX_SOURCE_IMAGE_BYTES) {
      setError(t('bots_avatar_error_size'))
      return
    }
    setError('')
    const gen = ++loadGenRef.current
    try {
      const rawUrl = await readFileAsDataUrl(file)
      if (!aliveRef.current || gen !== loadGenRef.current) return
      const loaded = await decodeImageSrc(rawUrl)
      if (!aliveRef.current || gen !== loadGenRef.current) return
      const rendered = exportCroppedAvatarDataUrl(loaded, 1, { x: 0, y: 0 })
      setSourcePhoto(loaded)
      setZoom(1)
      setOffset(rendered.clampedOffset)
      setStashedCustomUrl(rendered.dataUrl)
      onAvatarChange(rendered.dataUrl)
      const ratio = loaded.width / loaded.height
      setCropping(Math.abs(ratio - 1) > 0.1)
    } catch {
      if (aliveRef.current && gen === loadGenRef.current) {
        setError(t('bots_avatar_error_decode'))
      }
    }
  }

  const handleToggleAdjust = async () => {
    if (disabled) return
    if (cropping) {
      setCropping(false)
      return
    }
    if (sourcePhoto) {
      setCropping(true)
      return
    }
    if (!avatarDataUrl) return
    const gen = ++loadGenRef.current
    try {
      const loaded = await decodeImageSrc(avatarDataUrl)
      if (!aliveRef.current || gen !== loadGenRef.current) return
      setSourcePhoto(loaded)
      setZoom(1)
      setOffset({ x: 0, y: 0 })
      setCropping(true)
    } catch {
      if (aliveRef.current && gen === loadGenRef.current) {
        setError(t('bots_avatar_error_decode'))
      }
    }
  }

  const handleZoomChange = (nextZoomRaw: number) => {
    const clampedZoom = Math.min(3, Math.max(1, nextZoomRaw))
    setZoom(clampedZoom)
    if (!sourcePhoto) return
    const rendered = exportCroppedAvatarDataUrl(sourcePhoto, clampedZoom, offset)
    setOffset(rendered.clampedOffset)
    setStashedCustomUrl(rendered.dataUrl)
    onAvatarChange(rendered.dataUrl)
  }

  const handleResetCrop = () => {
    if (!sourcePhoto) return
    const rendered = exportCroppedAvatarDataUrl(sourcePhoto, 1, { x: 0, y: 0 })
    setZoom(1)
    setOffset(rendered.clampedOffset)
    setStashedCustomUrl(rendered.dataUrl)
    onAvatarChange(rendered.dataUrl)
  }

  const handleClearAvatar = () => {
    loadGenRef.current += 1
    setError('')
    setCropping(false)
    setSourcePhoto(null)
    setStashedCustomUrl(null)
    setZoom(1)
    setOffset({ x: 0, y: 0 })
    onAvatarChange(null)
  }

  const handleStagePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!sourcePhoto || disabled) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    dragSessionRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: offset.x,
      originY: offset.y,
    }
    setDraggingCrop(true)
  }

  const handleStagePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const sess = dragSessionRef.current
    if (!sess || sess.pointerId !== e.pointerId || !sourcePhoto) return
    const rawNext = {
      x: sess.originX + (e.clientX - sess.startX),
      y: sess.originY + (e.clientY - sess.startY),
    }
    const geo = computeBotAvatarCropGeometry(sourcePhoto.width, sourcePhoto.height, CROP_STAGE_PX, zoom, rawNext)
    setOffset(geo.clampedOffset)
  }

  const finishStagePointerDrag = (e: PointerEvent<HTMLDivElement>) => {
    const sess = dragSessionRef.current
    if (!sess || sess.pointerId !== e.pointerId) return
    dragSessionRef.current = null
    setDraggingCrop(false)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    if (!sourcePhoto) return
    const rawNext = {
      x: sess.originX + (e.clientX - sess.startX),
      y: sess.originY + (e.clientY - sess.startY),
    }
    const rendered = exportCroppedAvatarDataUrl(sourcePhoto, zoom, rawNext)
    setOffset(rendered.clampedOffset)
    setStashedCustomUrl(rendered.dataUrl)
    onAvatarChange(rendered.dataUrl)
  }

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (disabled) return
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault()
      e.stopPropagation()
      hideGlobalDropOverlay()
      e.dataTransfer.dropEffect = 'copy'
      if (!fileDragOver) setFileDragOver(true)
    }
  }

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
    setFileDragOver(false)
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    setFileDragOver(false)
    hideGlobalDropOverlay()
    if (disabled) return
    const file = e.dataTransfer?.files?.[0]
    if (!file) return
    e.preventDefault()
    e.stopPropagation()
    void ingestImageFile(file)
  }

  const hasActiveCustom = Boolean(avatarDataUrl)
  const previewPx = compact ? 42 : 48
  const cropGeo = sourcePhoto
    ? computeBotAvatarCropGeometry(sourcePhoto.width, sourcePhoto.height, CROP_STAGE_PX, zoom, offset)
    : null
  const stageRadius = Math.round(CROP_STAGE_PX * 0.28)

  return (
    <div
      className={`${styles.appearanceBox}${fileDragOver ? ` ${styles.appearanceBoxDragOver}` : ''}${compact ? ` ${styles.appearanceBoxCompact}` : ''}`}
      data-bot-group-avatar-picker="true"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/*"
        className={styles.hiddenFileInput}
        data-bot-group-avatar-file-input="true"
        disabled={disabled}
        onChange={e => {
          const picked = e.target.files?.[0]
          e.target.value = ''
          void ingestImageFile(picked)
        }}
      />

      <div className={styles.appearanceMainRow}>
        <button
          type="button"
          className={styles.avatarPreviewTrigger}
          aria-label={hasActiveCustom ? t('bots_avatar_change') : t('bots_avatar_upload')}
          disabled={disabled}
          onClick={triggerFileDialog}
        >
          <BotGroupAvatar members={members} avatarUrl={avatarDataUrl} size={previewPx} />
          <span className={styles.avatarPreviewCorner} aria-hidden="true">
            <svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2.5 5.5A1.5 1.5 0 0 1 4 4h1.3l1-1.3h3.4l1 1.3H12a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 12 13H4a1.5 1.5 0 0 1-1.5-1.5v-6z" />
              <circle cx="8" cy="8.4" r="2.1" />
            </svg>
          </span>
        </button>

        <div className={styles.appearanceControlsCol}>
          <div className={styles.avatarActionBar}>
            <button
              type="button"
              className={styles.avatarUploadBtn}
              data-bot-group-avatar-upload-btn="true"
              disabled={disabled}
              onClick={triggerFileDialog}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 10.5V3.25" />
                <polyline points="5.25 6 8 3.25 10.75 6" />
                <path d="M2.75 10.5v1.75A1.25 1.25 0 0 0 4 13.5h8a1.25 1.25 0 0 0 1.25-1.25V10.5" />
              </svg>
              <span>{hasActiveCustom ? t('bots_avatar_change') : t('bots_avatar_upload')}</span>
            </button>

            {hasActiveCustom && !cropping && (
              <button
                type="button"
                className={styles.avatarSubtleBtn}
                data-bot-group-avatar-adjust-btn="true"
                disabled={disabled}
                onClick={() => void handleToggleAdjust()}
              >
                {t('bots_avatar_adjust')}
              </button>
            )}

            {hasActiveCustom && (
              <button
                type="button"
                className={styles.avatarSubtleBtn}
                data-bot-group-avatar-clear-btn="true"
                disabled={disabled}
                onClick={handleClearAvatar}
              >
                {t('bots_group_avatar_remove')}
              </button>
            )}

            {!hasActiveCustom && stashedCustomUrl && (
              <button
                type="button"
                className={styles.avatarSubtleBtn}
                disabled={disabled}
                onClick={() => {
                  setError('')
                  onAvatarChange(stashedCustomUrl)
                }}
              >
                {t('bots_avatar_custom_badge')}
              </button>
            )}
          </div>

          <span className={styles.avatarDropHint}>{t('bots_avatar_drop_hint')}</span>
        </div>
      </div>

      {cropping && sourcePhoto && cropGeo && (
        <div className={styles.avatarCropperStrip} data-bot-group-avatar-cropper="true">
          <div
            className={`${styles.avatarCropStage}${draggingCrop ? ` ${styles.avatarCropStageDragging}` : ''}`}
            data-bot-group-avatar-crop-stage="true"
            style={{
              width: `${CROP_STAGE_PX}px`,
              height: `${CROP_STAGE_PX}px`,
              borderRadius: `${stageRadius}px`,
              background: 'color-mix(in srgb, var(--fg) 6%, transparent)',
            }}
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={finishStagePointerDrag}
            onPointerCancel={finishStagePointerDrag}
          >
            <img
              src={sourcePhoto.src}
              alt=""
              draggable={false}
              className={styles.avatarCropImg}
              style={{
                width: `${cropGeo.drawWidth}px`,
                height: `${cropGeo.drawHeight}px`,
                left: `${cropGeo.stageLeft}px`,
                top: `${cropGeo.stageTop}px`,
              }}
            />
            <span className={styles.avatarCropGridOverlay} aria-hidden="true" />
          </div>

          <div className={styles.avatarCropSide}>
            <div className={styles.avatarCropHint}>{t('bots_avatar_crop_hint')}</div>
            <div className={styles.avatarZoomRow}>
              <span className={styles.avatarZoomScaleLabel}>1×</span>
              <input
                type="range"
                min="1"
                max="3"
                step="0.02"
                value={zoom}
                aria-label={t('bots_avatar_zoom_label')}
                data-bot-group-avatar-zoom-slider="true"
                className={styles.avatarZoomSlider}
                onChange={e => handleZoomChange(parseFloat(e.target.value) || 1)}
              />
              <span className={styles.avatarZoomScaleLabel}>{zoom.toFixed(1)}×</span>
            </div>
            <div className={styles.avatarCropButtons}>
              <button
                type="button"
                className={styles.avatarSubtleBtn}
                onClick={handleResetCrop}
              >
                {t('bots_avatar_reset_crop')}
              </button>
              <button
                type="button"
                className={styles.avatarDoneBtn}
                onClick={() => setCropping(false)}
              >
                {t('bots_avatar_adjust_done')}
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className={styles.avatarErrorMsg} role="alert">
          {error}
        </div>
      )}
    </div>
  )
}
