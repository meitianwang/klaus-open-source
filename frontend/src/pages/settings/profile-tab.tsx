// Shared profile presentation synchronization for the sidebar and transcript.
import { t as tGlobal } from '../../i18n'
import { privacyText } from '../../i18n/privacy-mode-messages'
import { PRIVACY_AVATAR_SVG, getPrivacyMode } from '../../chat/sidebar/privacy-mode'

const w = () => window as any

// Apply avatar image or initials to every sidebar avatar slot while honoring
// presentation-only Privacy Mode without modifying stored profile data.
export function applyAvatar(dataUrl: string | undefined, displayName: string | undefined): void {
  const privacyActive = getPrivacyMode()
  if (privacyActive) {
    const demoName = privacyText('privacy_mode_demo_name', tGlobal)
    ;(window as any).__klausProfileAvatar = { url: '', name: demoName, privacyMasked: true }
    document.querySelectorAll('.sidebar-avatar').forEach(el => {
      const node = el as HTMLElement
      node.style.backgroundImage = ''
      node.style.backgroundSize = ''
      node.style.backgroundPosition = ''
      node.style.color = ''
      node.classList.add('is-privacy-avatar')
      node.dataset.privacyMasked = 'true'
      Array.from(node.childNodes).forEach(n => {
        if (n.nodeType === 3 || (n.nodeType === 1 && (n as Element).classList.contains('privacy-avatar-glyph'))) {
          n.remove()
        }
      })
      node.insertAdjacentHTML('afterbegin', PRIVACY_AVATAR_SVG)
    })
    return
  }

  const initial = (displayName || 'U').charAt(0).toUpperCase()
  // The transcript's sender columns read the stored profile identity through
  // this published value: string-HTML builders cannot subscribe to the kv
  // store. The owner column and the agent column share it — the profile avatar
  // is the owner's own face, and the agent's official face is set through the
  // same profile upload.
  ;(window as any).__klausProfileAvatar = { url: dataUrl || '', name: displayName || '', privacyMasked: false }
  document.querySelectorAll('.sidebar-avatar').forEach(el => {
    const node = el as HTMLElement
    node.classList.remove('is-privacy-avatar')
    delete node.dataset.privacyMasked
    Array.from(node.childNodes).forEach(n => {
      if (n.nodeType === 1 && (n as Element).classList.contains('privacy-avatar-glyph')) {
        n.remove()
      }
    })
    if (dataUrl) {
      node.style.backgroundImage = `url("${dataUrl}")`
      node.style.backgroundSize = 'cover'
      node.style.backgroundPosition = 'center'
      node.style.color = 'transparent'
      // Keep child elements such as hidden file inputs; clear text nodes only.
      Array.from(node.childNodes).forEach(n => { if (n.nodeType === 3) n.remove() })
    } else {
      node.style.backgroundImage = ''
      node.style.color = ''
      Array.from(node.childNodes).forEach(n => { if (n.nodeType === 3) n.remove() })
      node.insertBefore(document.createTextNode(initial), node.firstChild)
    }
  })
}

// Hydrate stored display_name / avatar into the sidebar while respecting Privacy Mode.
export async function bootstrapProfile(): Promise<void> {
  try {
    const privacyActive = getPrivacyMode()
    const name = (await w().settingsApi.kv.get('display_name')) || tGlobal('user_default_name')
    const dataUrl = await w().settingsApi.kv.get('avatar_data_url')
    const sidebarName = document.querySelector('.sidebar-username') as HTMLElement | null
    if (sidebarName) {
      if (privacyActive) {
        sidebarName.textContent = privacyText('privacy_mode_demo_name', tGlobal)
        sidebarName.dataset.privacyMasked = 'true'
      } else {
        sidebarName.textContent = name
        delete sidebarName.dataset.privacyMasked
      }
    }
    applyAvatar(dataUrl, name)
  } catch {}
}

// 姓名是动态内容(不带 data-i18n,applyI18n 不再冲掉真实值);切语言后重跑一次,
// 让没存过资料的用户拿到新语言的默认文案,存过的重填同值等于无操作
window.addEventListener('klaus:lang-change', () => { void bootstrapProfile() })
