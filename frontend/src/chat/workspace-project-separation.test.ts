import { chatFunctionFixture } from './test-support/chat-function-fixture'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CHAT_TS = readFileSync(fileURLToPath(new URL('./chat.ts', import.meta.url)), 'utf8')
const PROJECT_MODALS_TS = readFileSync(fileURLToPath(new URL('./project-modals.ts', import.meta.url)), 'utf8')

describe('workspace and standalone project separation', () => {
  test('workspace folder picks never register projects', () => {
    const addHandler = PROJECT_MODALS_TS.slice(
      PROJECT_MODALS_TS.indexOf("modal.querySelector('#project-modal-add-folder')"),
      PROJECT_MODALS_TS.indexOf("const dropzone = modal.querySelector<HTMLElement>('#project-modal-dropzone')"),
    )
    expect(addHandler).toContain('await deps.pickProjectWorkdirs()')
    expect(addHandler).not.toContain('pickAndRegisterProjectWorkdir')
    expect(addHandler).not.toContain('projects?.add')
  })

  test('workspace sessions never synthesize standalone sidebar projects', () => {
    const projectRows = CHAT_TS.slice(
      CHAT_TS.indexOf('function projectRowsFromSessions()'),
      CHAT_TS.indexOf('function regularLocalSessions()'),
    )
    expect(projectRows).toContain('pushProject(sessionProjectKey(session), session)')
    expect(projectRows).not.toContain('pushProject(activeProjectWorkdir)')
  })

  test('workspace navigation clears rather than activates a bare project', () => {
    expect(CHAT_TS).not.toContain('setActiveProjectWorkdir(workspaceId ? primary : null')
    expect(CHAT_TS).not.toContain('setActiveProjectWorkdir(primary, { render: false')
    const { sessionProjectKey } = chatFunctionFixture<{ sessionProjectKey(row: object): string | null }>(['sessionProjectKey'], {})
    expect(sessionProjectKey({ workspaceId: 'workspace', workdir: '/primary', projectRoot: '/primary' })).toBeNull()
    expect(CHAT_TS).toContain('setActiveProjectWorkdir(targetSession ? sessionProjectKey(targetSession) : null')
    expect(CHAT_TS).toContain('pendingNewChatWorkdir = workspaceId ? primary : null')
    expect(CHAT_TS).toContain('if (pendingNewChatWorkspaceId) {\n    setActiveProjectWorkdir(null')
  })

  test('friend task conversations never activate their scratch home as a project', () => {
    const { sessionProjectKey } = chatFunctionFixture<{ sessionProjectKey(row: object): string | null }>(['sessionProjectKey'], {})
    expect(sessionProjectKey({ friendGroupId: 'friends', workdir: '/scratch', projectRoot: '/scratch' })).toBeNull()
  })

  test('new chat drafted from a friend conversation does not inherit its scratch home', () => {
    const { newChatTargetFromCurrentSelection } = chatFunctionFixture<{ newChatTargetFromCurrentSelection(): object }>(
      ['newChatTargetFromCurrentSelection'], {
        currentNonChatView: null, activeBotGroupRoomId: null, pendingBotHomeNavigation: false,
        window: { currentSessionId: 'friend' }, findKnownSession: () => ({ friendGroupId: 'friends', workdir: '/scratch' }),
        sessionWorkdir: () => '/scratch', isBotHomeSession: () => false,
      },
    )
    expect(newChatTargetFromCurrentSelection()).toEqual({ workdir: null })
  })
})
