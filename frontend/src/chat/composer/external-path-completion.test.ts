import { describe, expect, test } from 'bun:test'
import {
  isExternalPathMentionQuery,
  isRootlessExternalPathMentionQuery,
  splitExternalPathQuery,
} from '../../../../contracts/external-path-completion'
import { contextMenuSections } from './context-menu-model'
import { createEditorDiscovery, type EditorDiscoveryContext } from './editor-discovery'
import { projectFileRows } from './mention-queries'
import { workspaceReference } from './workspace-reference'
import type { ComposerTextControl } from './contenteditable-control'
import type { ComposerQuery } from './composer-query'

describe('external @-path completion contract and composer drill-down', () => {
  test('distinguishes explicit path navigation prefixes from ordinary workspace fuzzy queries', () => {
    for (const valid of ['~', '~/', '~/Desktop/', '~\\Documents\\', './', './src', '..', '../', '../sibling/pkg', '/', '/usr/local/', 'C:', 'C:/', 'C:\\Users\\me']) {
      expect(isExternalPathMentionQuery(valid)).toBe(true)
    }
    for (const ordinary of ['', 'README.md', 'src/components/Button.tsx', '.gitignore', '.klaus/skills', 'package']) {
      expect(isExternalPathMentionQuery(ordinary)).toBe(false)
    }
    expect(isRootlessExternalPathMentionQuery('~/Desktop')).toBe(true)
    expect(isRootlessExternalPathMentionQuery('/etc/hosts')).toBe(true)
    expect(isRootlessExternalPathMentionQuery('C:/Users')).toBe(true)
    expect(isRootlessExternalPathMentionQuery('../sibling')).toBe(false)
    expect(isRootlessExternalPathMentionQuery('./local')).toBe(false)
  })

  test('splits ~/ ../ /abs and Windows drive queries into parent directory, unfinished prefix and display prefix', () => {
    expect(splitExternalPathQuery('~')).toEqual({ kind: 'home', dirPart: '', namePrefix: '', displayPrefix: '~/' })
    expect(splitExternalPathQuery('~/De')).toEqual({ kind: 'home', dirPart: '', namePrefix: 'De', displayPrefix: '~/' })
    expect(splitExternalPathQuery('~/Desktop/.gi')).toEqual({ kind: 'home', dirPart: 'Desktop', namePrefix: '.gi', displayPrefix: '~/Desktop/' })
    expect(splitExternalPathQuery('..')).toEqual({ kind: 'relative', dirPart: '..', namePrefix: '', displayPrefix: '../' })
    expect(splitExternalPathQuery('../sibling/pa')).toEqual({ kind: 'relative', dirPart: '../sibling/', namePrefix: 'pa', displayPrefix: '../sibling/' })
    expect(splitExternalPathQuery('/usr/lo')).toEqual({ kind: 'posix-abs', dirPart: '/usr/', namePrefix: 'lo', displayPrefix: '/usr/' })
    expect(splitExternalPathQuery('C:\\Users\\al')).toEqual({
      kind: 'windows-drive',
      driveLetter: 'C',
      dirPart: 'C:\\Users\\',
      namePrefix: 'al',
      displayPrefix: 'C:\\Users\\',
    })
  })

  test('projects external directories with trailing slash and preserves directory-first order up to 40 items in contextMenuSections', () => {
    const projected = projectFileRows([
      { name: 'Desktop', rel: '~/Desktop', path: '/Users/me/Desktop', isDir: true, externalPath: true },
      { name: 'Documents', rel: '~/Documents', path: '/Users/me/Documents', isDir: true, externalPath: true },
      { name: 'notes.md', rel: '~/notes.md', path: '/Users/me/notes.md', isDir: false, externalPath: true },
    ])
    expect(projected.map(row => row.name)).toEqual(['Desktop/', 'Documents/', 'notes.md'])
    expect(projected[0]?.path).toBe('/Users/me/Desktop')
    expect(projected[2]?.path).toBe('/Users/me/notes.md')

    const manyRows = Array.from({ length: 20 }, (_, index) => ({
      name: index < 5 ? `dir-${index}/` : `file-${index}.txt`,
      rel: `~/item-${index}`,
      path: `/Users/me/item-${index}`,
      isDir: index < 5,
      externalPath: true,
    }))
    const sections = contextMenuSections([
      { key: 'bots', labelKey: 'mention_group_bots', rows: [{ name: '~/bot', path: 'bot:1', rel: '', isDir: false, kind: 'bot' }] },
      { key: 'files', labelKey: 'mention_group_files', rows: manyRows },
    ], '~/')
    expect(sections).toHaveLength(1)
    expect(sections[0]?.key).toBe('files')
    expect(sections[0]?.rows).toHaveLength(20)
    expect(sections[0]?.rows[0]?.name).toBe('dir-0/')
  })

  test('selecting an external directory completes trailing slash and refreshes next level; selecting a file inserts a reference token', async () => {
    let text = '@~/De'
    let activeQuery: ComposerQuery | null = { prefix: '@', start: 0, end: 5, query: '~/De' }
    const shownQueries: string[] = []
    const inserted: Array<{ token: unknown; query: ComposerQuery }> = []
    const input = {
      get value() { return text },
      get selectionStart() { return text.length },
      get selectionEnd() { return text.length },
      ownerDocument: {} as { activeElement: unknown },
      focus() { input.ownerDocument.activeElement = input },
    }
    input.focus()
    const control = {
      composing: false,
      revision: 1,
      queryAtCaret: () => activeQuery,
      dismissQuery() {},
      continueQuery() {},
      replaceRange(start: number, end: number, replacement: string) {
        text = text.slice(0, start) + replacement + text.slice(end)
        activeQuery = { prefix: '@', start: 0, end: text.length, query: text.slice(1) }
        control.revision += 1
      },
    }
    let menuOpen = false
    const menu = {
      showSlash() {},
      showMention(req: { query: string }) { menuOpen = true; shownQueries.push(req.query) },
      hide() { menuOpen = false },
      navigate() {},
      clickActive() { return true },
      isOpen: () => menuOpen,
      activeIndex: () => 0,
    }
    const ctx: EditorDiscoveryContext = { owner: 'main:1', sessionId: 'sess-1' }
    const discovery = createEditorDiscovery({
      input: input as unknown as HTMLTextAreaElement,
      control: control as unknown as ComposerTextControl,
      menu: menu as any,
      context: () => ctx,
      load: async () => [],
      matches: () => true,
      command() {},
      reference: async entry => workspaceReference({ rel: entry.rel, path: entry.path, name: entry.name, isDir: entry.isDir }),
      insert(reference, query) { inserted.push({ token: reference, query }) },
      failure() {},
    })

    await discovery.refresh()
    expect(shownQueries).toEqual(['~/De'])

    // Pressing Enter (default 'insert' intent) on an external directory drills down instead of closing!
    await discovery.selectMention({
      name: 'Desktop/',
      rel: '~/Desktop',
      path: '/Users/me/Desktop',
      isDir: true,
      externalPath: true,
    }, 'insert')
    expect(text).toBe('@~/Desktop/')
    expect(menuOpen).toBe(true)
    expect(shownQueries).toEqual(['~/De', '~/Desktop/'])
    expect(inserted).toHaveLength(0)

    // Selecting a concrete file under ~/Desktop/ closes the menu and inserts the file reference token.
    await discovery.selectMention({
      name: 'notes.md',
      rel: '~/Desktop/notes.md',
      path: '/Users/me/Desktop/notes.md',
      isDir: false,
      externalPath: true,
    }, 'insert')
    expect(menuOpen).toBe(false)
    expect(inserted).toHaveLength(1)
    expect(inserted[0]?.token).toEqual({
      kind: 'file',
      name: 'notes.md',
      value: '@"~/Desktop/notes.md"',
      id: '/Users/me/Desktop/notes.md',
      rel: '~/Desktop/notes.md',
      path: '/Users/me/Desktop/notes.md',
    })
  })
})
