import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { draftPolishSettingsText } from './draft-polish-settings-copy'
import { VOICE_REFINEMENT_FEATURE_MODEL_ROW } from './feature-models-state'

const dir = dirname(fileURLToPath(import.meta.url))

describe('shared draft & voice polish model settings', () => {
  test('provides concise zh and en copy for both editor and voice surfaces', () => {
    expect(draftPolishSettingsText('editorPolishModelLabel', 'zh')).toBe('草稿与语音润色模型')
    expect(draftPolishSettingsText('editorPolishModelDesc', 'zh')).toContain('与语音转写润色共用')
    expect(draftPolishSettingsText('editorPolishModelDesc', 'zh')).toContain('跟随当前对话主模型')
    expect(draftPolishSettingsText('voicePolishSharedDesc', 'zh')).toContain('一键润色草稿')

    expect(draftPolishSettingsText('editorPolishModelLabel', 'en')).toBe('Draft & voice polish model')
    expect(draftPolishSettingsText('editorPolishModelDesc', 'en')).toContain('Shared with speech transcript refinement')
    expect(draftPolishSettingsText('editorPolishModelDesc', 'en')).toContain('follow the current chat model')
    expect(draftPolishSettingsText('voicePolishSharedDesc', 'en')).toContain('draft polishing')
  })

  test('both Editor preferences and Voice settings bind the exact same voice_refinement slot and shared snapshot', () => {
    expect(VOICE_REFINEMENT_FEATURE_MODEL_ROW).toEqual({
      slot: 'voice_refinement',
      field: 'voiceRefinement',
      labelKey: 'feature_model_voice_refinement',
    })

    const prefsSource = readFileSync(resolve(dir, 'prefs-tabs.tsx'), 'utf8')
    const voiceSource = readFileSync(resolve(dir, 'voice-tab.tsx'), 'utf8')
    const hookSource = readFileSync(resolve(dir, 'feature-models.tsx'), 'utf8')

    // Editor tab places the shared row directly below the message prediction row.
    const predictionIndex = prefsSource.indexOf('<FeatureModelRow row={PREDICTION_FEATURE_MODEL_ROW} model={featureModels} />')
    const polishIndex = prefsSource.indexOf('row={VOICE_REFINEMENT_FEATURE_MODEL_ROW}', predictionIndex)
    expect(predictionIndex).toBeGreaterThan(-1)
    expect(polishIndex).toBeGreaterThan(predictionIndex)
    expect(polishIndex - predictionIndex).toBeLessThan(260)
    expect(prefsSource).toContain('editorPolishModelLabel')
    expect(prefsSource).toContain('editorPolishModelDesc')
    expect(prefsSource).toContain('idPrefix="feature-model-draft-polish"')
    expect(prefsSource).toContain('useFeatureModelSettings()')

    // Voice tab retains the same row binding and adds the shared-usage note.
    expect(voiceSource).toContain('row={VOICE_REFINEMENT_FEATURE_MODEL_ROW}')
    expect(voiceSource).toContain('voicePolishSharedDesc')
    expect(voiceSource).toContain('useFeatureModelSettings()')

    // Both hooks subscribe to the same reactive snapshot key and write through featureModels.set.
    expect(hookSource).toContain("useSettingsSnapshot<FeatureModelsSnapshot | null>('model-defaults:feature-models', null)")
    expect(hookSource).toContain('w().klaus.settings.featureModels.set({ [field]: value })')
    expect(hookSource).toContain("window.dispatchEvent(new Event('klaus:models-changed'))")
  })
})
