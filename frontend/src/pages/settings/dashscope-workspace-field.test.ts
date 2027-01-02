import { describe, expect, test } from 'bun:test'
import { coreEn } from '../../i18n/messages-en'
import { coreZh } from '../../i18n/messages-zh'
import { supportsDashScopeWorkspaceIdField } from './models-tab'

describe('DashScope optional WorkspaceId field visibility and i18n keys', () => {
  test('shows optional WorkspaceId input only for DashScope pay-as-you-go endpoints or existing values', () => {
    expect(supportsDashScopeWorkspaceIdField('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe(true)
    expect(supportsDashScopeWorkspaceIdField('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toBe(true)
    expect(supportsDashScopeWorkspaceIdField('https://ws-01.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')).toBe(true)
    expect(supportsDashScopeWorkspaceIdField('https://api.openai.com/v1', 'ws-saved-01')).toBe(true)

    expect(supportsDashScopeWorkspaceIdField('https://token-plan.dashscope.aliyuncs.com/v1')).toBe(false)
    expect(supportsDashScopeWorkspaceIdField('https://coding.dashscope.aliyuncs.com/apps/coding-plan')).toBe(false)
    expect(supportsDashScopeWorkspaceIdField('https://ap-southeast-1.maas.qwencloudapi.com/v1')).toBe(false)
    expect(supportsDashScopeWorkspaceIdField('https://api.openai.com/v1')).toBe(false)
    expect(supportsDashScopeWorkspaceIdField('')).toBe(false)
  })

  test('defines bilingual i18n strings for optional WorkspaceId field', () => {
    for (const key of [
      'model_field_workspace_id',
      'model_field_workspace_id_placeholder',
      'model_field_workspace_id_hint',
    ]) {
      expect(typeof coreEn[key]).toBe('string')
      expect(coreEn[key]!.length).toBeGreaterThan(0)
      expect(typeof coreZh[key]).toBe('string')
      expect(coreZh[key]!.length).toBeGreaterThan(0)
    }
  })
})
