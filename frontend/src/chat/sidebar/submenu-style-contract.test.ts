import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

describe('sidebar submenu and titlebar menu style contract', () => {
  const css = readFileSync(resolve(__dirname, 'sidebar.module.css'), 'utf8')
  const chatTs = readFileSync(resolve(__dirname, '../chat.ts'), 'utf8')
  const dialogsMenusTs = readFileSync(resolve(__dirname, '../chat-dialogs-menus.ts'), 'utf8')

  test('submenu panel, item, divider, and chevron classes match between chat.ts DOM builders and global CSS rules', () => {
    expect(chatTs).toContain("panel.className = 'sidebar-submenu-panel'")
    expect(chatTs).toContain("div.className = 'sidebar-menu-divider'")
    expect(chatTs).toContain("btn.className = 'sidebar-submenu-item'")
    expect(chatTs).toContain('class="sidebar-submenu-chevron"')

    expect(css).toMatch(/:global\(\.sidebar-submenu-panel\)\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/s)
    expect(css).toContain(':global(.sidebar-submenu-item)')
    expect(css).toContain(':global(.sidebar-submenu-chevron)')
    expect(css).toContain(':global(.sidebar-submenu-panel .sidebar-menu-divider)')
    expect(css).toContain(':global(.project-menu-item:disabled)')
  })

  test('session context menu attaches submenus directly to the live menu element and titlebar chevron accepts pointer events', () => {
    expect(dialogsMenusTs).toContain("attachSidebarSubmenu(menu, tt('session_menu_move_to_project')")
    expect(dialogsMenusTs).toContain("attachSidebarSubmenu(menu, tt('session_menu_move_to_section')")
    expect(dialogsMenusTs).not.toContain('attachSidebarSubmenu(tempParent,')
    expect(css).toMatch(/:global\(\.titlebar-session-menu-btn\)\s*\{[^}]*pointer-events:\s*auto;/s)
  })
})
