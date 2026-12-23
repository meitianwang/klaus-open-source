import { describe, expect, test } from 'bun:test'
import {
  buildCronChannelSelectState, confirmDeleteCronTask, cronExecutionMode, resolveCronChannelBindingSelection, selectedCronChannelId,
  compileSchedule, cronDeleteSucceeded, cronExecutionTarget, cronExecutionValue, cronPermissionPreset, cronRunErrorText,
  cronRunSleepPauseText, effectiveCronRunStatus, formatCronSleepDuration, navigateToCronRunSession, nextSelectedCronTaskId, parseCronExecutionValue, parseSchedule,
  resolvedCronTaskTimezone, retainedCronTaskFields,
} from './data'
import type { CronTask } from './data'
import { I18N } from '../../i18n/messages'
import statusVectors from '../../../../contracts/vectors/cron-run-status-vectors.json'

describe('scheduled-task page host contracts', () => {
  test('presents a model total timeout as localized guidance and preserves other errors', () => {
    const raw = 'stream total timeout: model response exceeded 1200000ms'
    for (const language of ['en', 'zh'] as const) {
      const translate = (key: string) => I18N[language][key]
      expect(cronRunErrorText(raw, translate)).toBe(translate('cron_run_model_timeout'))
      expect(cronRunErrorText(raw.toUpperCase(), translate)).toBe(translate('cron_run_model_timeout'))
      expect(cronRunErrorText('provider rejected the request', translate)).toBe('provider rejected the request')
    }
  })

  test('translates RPC-wrapped OAuth and startup errors into actionable localized copy', () => {
    const rawAuth = 'app-server rpc error -32000: administrator approval requirements failed: OAuth token refresh failed'
    const rawNetwork = 'app-server rpc error -32000: connection refused'
    const rawOther = 'app-server rpc error -32000: administrator approval requirements failed: custom policy blocked'
    for (const language of ['en', 'zh'] as const) {
      const translate = (key: string) => I18N[language][key]
      expect(cronRunErrorText(rawAuth, translate, { model: 'codex:gpt-6.2-sol' }))
        .toBe(translate('auth_err_source_login_expired').replace(/\{name\}/g, translate('auth_codex')))
      expect(cronRunErrorText(rawAuth, translate))
        .toBe(translate('error_auth_expired'))
      expect(cronRunErrorText(rawNetwork, translate))
        .toBe(translate('error_network_unreachable'))
      expect(cronRunErrorText(rawOther, translate))
        .toBe('custom policy blocked')
      expect(cronRunErrorText('Task is already running', translate))
        .toBe(translate('cron_run_already'))
      expect(cronRunErrorText('The bound conversation is currently busy. Try again after the active turn finishes.', translate))
        .toBe(translate('cron_run_session_busy'))
      const rawCyber = 'This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.'
      expect(cronRunErrorText(rawCyber, translate)).toBe(translate('provider_cyber_policy'))
      expect(cronRunErrorText(`app-server rpc error -32000: ${rawCyber}`, translate)).toBe(translate('provider_cyber_policy'))
    }
  })

  test('accepts the Electron and compatibility delete result shapes', () => {
    expect(cronDeleteSucceeded({ deleted: true, sessionCount: 2 })).toBe(true)
    expect(cronDeleteSucceeded({ ok: true })).toBe(true)
    expect(cronDeleteSucceeded(true)).toBe(true)
    expect(cronDeleteSucceeded({ deleted: false })).toBe(false)
    expect(cronDeleteSucceeded(null)).toBe(false)
  })

  test('opens a run through the exported Electron session navigator', async () => {
    const calls: string[] = []
    await navigateToCronRunSession({
      klausSwitchSession: async (id: string) => { calls.push(`klaus:${id}`) },
      switchSession: async (id: string) => { calls.push(`legacy:${id}`) },
    }, 'session-1')
    expect(calls).toEqual(['klaus:session-1'])
  })

  test('editing retains paused state and fields that the form does not expose', () => {
    expect(retainedCronTaskFields({
      id: 'task-1',
      enabled: false,
      description: 'context',
      thinking: 'high',
      model: 'codex:fixture',
      workdir: '/tmp/proj',
    })).toEqual({
      enabled: false, description: 'context', thinking: 'high',
      model: 'codex:fixture', workdir: '/tmp/proj', workspaceId: null, botId: null,
      executionMode: 'default', permissionPreset: 'bypassPermissions', notificationPolicy: 'failed_runs_only',
      reuseSession: false,
    })
    expect(retainedCronTaskFields({ id: 'task-1', enabled: false, description: 'context', thinking: 'high' })).toEqual({
      enabled: false, description: 'context', thinking: 'high',
      model: null, workdir: null, workspaceId: null, botId: null, executionMode: 'default', permissionPreset: 'bypassPermissions',
      notificationPolicy: 'failed_runs_only', reuseSession: false,
    })
    expect(retainedCronTaskFields({ id: 'task-reuse', reuseSession: true })).toMatchObject({ reuseSession: true })
    expect(retainedCronTaskFields({ id: 'task-bot', botId: 'bot-ops' })).toMatchObject({ botId: 'bot-ops' })
    expect(retainedCronTaskFields(null)).toEqual({
      enabled: true, executionMode: 'default', permissionPreset: 'bypassPermissions', notificationPolicy: 'failed_runs_only',
      reuseSession: false,
    })
    expect(retainedCronTaskFields({
      id: 'task-2', workspaceId: 'workspace-1', permissionPreset: 'auto',
    })).toMatchObject({ workspaceId: 'workspace-1', permissionPreset: 'auto', workdir: null })
    expect(resolvedCronTaskTimezone({ id: 'task-1', timezone: 'Asia/Shanghai' }, false, '')).toBe('Asia/Shanghai')
    expect(resolvedCronTaskTimezone(null, true, ' America/Los_Angeles ')).toBe('America/Los_Angeles')
  })

  test('keeps execution locations mutually exclusive and defaults legacy permissions open', () => {
    expect(cronExecutionTarget({ workdir: '/tmp/proj', workspaceId: null })).toEqual({ kind: 'project', root: '/tmp/proj' })
    expect(cronExecutionTarget({ workdir: '/tmp/proj', workspaceId: 'ws-1' })).toEqual({ kind: 'workspace', id: 'ws-1' })
    expect(cronExecutionTarget({ workdir: null, workspaceId: null })).toEqual({ kind: 'none' })
    expect(cronExecutionValue({ workdir: '/tmp/proj' })).toBe('project:/tmp/proj')
    expect(parseCronExecutionValue('workspace:ws-1')).toEqual({ kind: 'workspace', id: 'ws-1' })
    expect(parseCronExecutionValue('project:/tmp/proj')).toEqual({ kind: 'project', root: '/tmp/proj' })
    expect(parseCronExecutionValue('')).toEqual({ kind: 'none' })
    expect(cronPermissionPreset(undefined)).toBe('bypassPermissions')
    expect(cronPermissionPreset('bogus')).toBe('bypassPermissions')
    expect(cronPermissionPreset('default')).toBe('default')
    expect(cronPermissionPreset('auto')).toBe('auto')
  })

  test('keeps non-zero hourly cron expressions lossless and classifies soft failures', () => {
    expect(parseSchedule('0 * * * *', false)).toEqual({ freq: 'hourly' })
    expect(parseSchedule('30 * * * *', false)).toBeNull()
    expect(effectiveCronRunStatus({ status: 'success', error: 'tool failed' })).toBe('failed')
    expect(effectiveCronRunStatus({ status: 'success' })).toBe('success')
  })

  test('classifies intentional stops and execution failures using the shared status vectors', () => {
    for (const vector of statusVectors.cases) {
      expect(effectiveCronRunStatus(vector)).toBe(vector.expected)
    }
  })

  test('compiles and round-trips the weekdays preset', () => {
    expect(compileSchedule({ freq: 'weekdays', hour: 9, minute: 30 })).toBe('30 9 * * 1-5')
    expect(parseSchedule('30 9 * * 1-5', false)).toEqual({ freq: 'weekdays', hour: '9', minute: '30' })
    expect(compileSchedule({ freq: 'daily', hour: 9, minute: 0 })).toBe('0 9 * * *')
    expect(parseSchedule('0 9 * * *', false)).toEqual({ freq: 'daily', hour: '9', minute: '0' })
  })

  test('notification policy normalizes to the two retained states', () => {
    expect(retainedCronTaskFields({
      id: 't',
      // Legacy rows may carry an unknown policy value through the any-typed
      // bridge; the store-side normalizer still pins it to the default.
      notificationPolicy: 'bogus',
    } as unknown as CronTask).notificationPolicy).toBe('failed_runs_only')
    expect(retainedCronTaskFields({ id: 't', notificationPolicy: 'all_runs' }).notificationPolicy).toBe('all_runs')
    expect(retainedCronTaskFields({ id: 't' }).notificationPolicy).toBe('failed_runs_only')
  })

  test('falls back to the historical navigator and rejects a missing bridge', async () => {
    const calls: string[] = []
    await navigateToCronRunSession({ switchSession: (id: string) => { calls.push(id) } }, 'session-2')
    expect(calls).toEqual(['session-2'])
    let message = ''
    try { await navigateToCronRunSession({}, 'session-3') }
    catch (error) { message = error instanceof Error ? error.message : String(error) }
    expect(message).toBe('Session navigation is unavailable')
  })
})

describe('scheduled execution mode', () => {
  test('normalizes and retains supported modes, defaulting unknown values', () => {
    for (const [value, expected] of [[null, 'default'], ['default', 'default'], ['orchestrate', 'orchestrate'], ['parallel', 'parallel'], ['invalid', 'default']] as const) {
      expect(cronExecutionMode(value)).toBe(expected)
      expect(retainedCronTaskFields({ id: 'task', executionMode: value } as CronTask).executionMode).toBe(expected)
    }
  })
})

describe('scheduled channel picker', () => {
  const labelOf = (id: string) => id.toUpperCase()
  const translate = (key: string) => key.replace('cron_form_channel_', '')
  const connected = { id: 'chat', connected: true, ownerId: 'owner' }
  const direct = { channelId: 'chat', targetId: 'owner' }
  const group = { ...direct, chatType: 'group', threadId: 'thread', accountId: 'other' }
  const build = (binding: Parameters<typeof buildCronChannelSelectState>[0], channels: Parameters<typeof buildCronChannelSelectState>[1]) =>
    buildCronChannelSelectState(binding, channels, translate, labelOf)

  test('offers a ready DM without selecting it for an unbound task', () => {
    expect(build(null, [connected])).toEqual({ options: [{ value: '', label: 'none' }, { value: 'dm:chat', label: 'CHAT · me' }], initialValue: '', pendingDmLabels: [] })
  })

  test('selects a matching DM without duplicating the option', () => {
    expect(build(direct, [connected]).initialValue).toBe('dm:chat')
    expect(build(direct, [connected]).options.map(option => option.value)).toEqual(['', 'dm:chat'])
  })

  test('preserves disconnected, group, and unloaded bindings', () => {
    expect(build(direct, []).options[1]).toEqual({ value: '__existing__', label: 'CHAT · me (disconnected)' })
    expect(build(group, [connected])).toMatchObject({ initialValue: '__existing__', options: [
      { value: '', label: 'none' }, { value: '__existing__', label: 'CHAT · groupowner' }, { value: 'dm:chat', label: 'CHAT · me' },
    ] })
    expect(build(direct, null)).toMatchObject({ initialValue: '__existing__', options: [
      { value: '', label: 'none' }, { value: '__existing__', label: 'CHAT · me' },
    ] })
  })

  test('reports connected channels pending a DM target', () => {
    expect(build(null, [{ ...connected, ownerId: ' ' }, { id: 'offline', connected: false }]).pendingDmLabels).toEqual(['CHAT'])
  })

  test('resolves clearing, copying a saved binding, and selecting a DM', () => {
    const owners = { chat: 'owner' }
    const resolve = (selection: string) => resolveCronChannelBindingSelection(selection, group, owners, labelOf)
    expect(resolve('')).toBeNull()
    expect(resolve('__existing__')).toEqual(group)
    expect(resolve('__existing__')).not.toBe(group)
    expect(resolve('dm:chat')).toEqual({ ...direct, accountId: 'default', chatType: 'direct', label: 'CHAT' })
    expect(resolve('dm:missing')).toBeNull()
    expect(selectedCronChannelId('__existing__', group)).toBe('chat')
    expect(selectedCronChannelId('__existing__', null)).toBe('')
    expect(selectedCronChannelId('dm:other', group)).toBe('other')
    expect(selectedCronChannelId('', group)).toBe('')
  })
})

describe('scheduled task delete interaction', () => {
  test('picks the next adjacent visible task after deleting the selected task', () => {
    const tasks = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    expect(nextSelectedCronTaskId(tasks, 'a')).toBe('b')
    expect(nextSelectedCronTaskId(tasks, 'b')).toBe('c')
    expect(nextSelectedCronTaskId(tasks, 'c')).toBe('b')
    expect(nextSelectedCronTaskId([{ id: 'only' }], 'only')).toBe('')
    expect(nextSelectedCronTaskId(tasks, 'missing')).toBe('')
  })

  test('runs delete inside the confirm dialog onConfirm handler and shows success toast', async () => {
    const toasts: Array<{ message: string; opts?: Record<string, unknown> }> = []
    const events: string[] = []
    let receivedDanger = false
    const host = {
      klaus: {
        settings: {
          cron: {
            delete: async (id: string) => {
              events.push(`delete:${id}`)
              return { deleted: true, sessionCount: 3 }
            },
          },
        },
      },
      klausDialog: {
        confirm: async (opts: { danger?: boolean; onConfirm?: () => Promise<boolean> }) => {
          receivedDanger = opts.danger === true
          events.push('dialog:open')
          const ok = await opts.onConfirm?.()
          events.push(`dialog:onConfirm:${ok}`)
          return ok
        },
      },
      showToast: (message: string, opts?: Record<string, unknown>) => {
        toasts.push({ message, opts })
      },
    }
    const deleted = await confirmDeleteCronTask(
      { id: 'task-1', name: 'Hourly check' },
      {
        host,
        translate: key => I18N.zh[key] ?? key,
        begin: () => { events.push('begin'); return true },
        end: () => { events.push('end') },
        onDeleted: () => { events.push('onDeleted') },
      },
    )
    expect(deleted).toBe(true)
    expect(receivedDanger).toBe(true)
    expect(events).toEqual(['dialog:open', 'begin', 'delete:task-1', 'onDeleted', 'end', 'dialog:onConfirm:true'])
    expect(toasts).toEqual([{ message: I18N.zh.toast_deleted, opts: { tone: 'success' } }])
  })

  test('shows a danger toast and keeps dialog open (returns false) when delete fails', async () => {
    const toasts: Array<{ message: string; opts?: Record<string, unknown> }> = []
    let onConfirmResult: boolean | undefined
    const host = {
      klaus: {
        settings: {
          cron: {
            delete: async () => ({ deleted: false, error: 'disk busy' }),
          },
        },
      },
      klausDialog: {
        confirm: async (opts: { onConfirm?: () => Promise<boolean> }) => {
          onConfirmResult = await opts.onConfirm?.()
          return false
        },
      },
      showToast: (message: string, opts?: Record<string, unknown>) => {
        toasts.push({ message, opts })
      },
    }
    const deleted = await confirmDeleteCronTask(
      { id: 'task-2', name: 'Nightly sync' },
      { host, translate: key => I18N.zh[key] ?? key },
    )
    expect(deleted).toBe(false)
    expect(onConfirmResult).toBe(false)
    expect(toasts).toEqual([{ message: 'disk busy', opts: { tone: 'danger' } }])
  })
})

describe('cron sleep pause formatting and keep-awake copy', () => {
  test('formats sleep duration and pause hint in zh and en while staying empty below 1s', () => {
    const zh = (key: string) => I18N.zh[key] ?? key
    const en = (key: string) => I18N.en[key] ?? key
    expect(formatCronSleepDuration(0, zh)).toBe('')
    expect(formatCronSleepDuration(999, en)).toBe('')
    expect(cronRunSleepPauseText({ sleepMs: 0 }, zh)).toBe('')
    expect(cronRunSleepPauseText({ sleepMs: 45_000 }, zh)).toBe('含电脑休眠暂停 45 秒')
    expect(cronRunSleepPauseText({ sleepMs: 6 * 3_600_000 + 30 * 60_000 }, zh)).toBe('含电脑休眠暂停 6 小时 30 分钟')
    expect(cronRunSleepPauseText({ sleepMs: 2 * 3_600_000 }, en)).toBe('Paused 2h while computer slept')
    expect(cronRunSleepPauseText({ sleepMs: 3_900_000 }, en)).toBe('Paused 1h 5m while computer slept')
  })

  test('keep-awake setting copy documents lid-close battery sleep boundary in zh and en', () => {
    expect(I18N.zh.pref_keep_awake_desc).toContain('合盖睡眠')
    expect(I18N.zh.pref_keep_awake_desc).toContain('电池模式')
    expect(I18N.en.pref_keep_awake_desc).toContain('lid is closed on battery')
    expect(I18N.en.cron_keep_awake).toBeTruthy()
    expect(I18N.zh.cron_keep_awake).toBeTruthy()
  })
})
