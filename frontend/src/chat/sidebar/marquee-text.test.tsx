import { expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MarqueeText } from './marquee-text'

test('only the hovered row measures and motion preferences use one subscription', async () => {
  const dom = new Window()
  const previous = new Map<string, PropertyDescriptor | undefined>()
  function install(key: string, value: unknown) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  let reads = 0, observers = 0, subscriptions = 0
  const media = dom.matchMedia('(prefers-reduced-motion: reduce)')
  media.addEventListener = () => { subscriptions++ }
  media.removeEventListener = () => { subscriptions-- }
  dom.matchMedia = () => media
  install('IS_REACT_ACT_ENVIRONMENT', true)
  install('window', dom)
  install('document', dom.document)
  install('getComputedStyle', () => ({ fontSize: '13px', getPropertyValue: () => '' }))
  install('ResizeObserver', class { constructor() { observers++ } observe() {} disconnect() {} })
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    dom.HTMLElement.prototype.getBoundingClientRect = function() {
      reads++
      return new dom.DOMRect(0, 0, this.hasAttribute('data-marquee-content') ? 240 : 100, 16)
    }
    await act(async () => root.render(<>{[1, 2].map(id => <div className="kls-marquee-group" key={id}>
      <MarqueeText animateOnGroupHover>Long title {id}</MarqueeText>
    </div>)}</>))
    expect([reads, observers, subscriptions]).toEqual([0, 0, 1])
    const group = host.firstElementChild!
    await act(async () => { group.dispatchEvent(new dom.MouseEvent('mouseenter') as unknown as Event) })
    expect(reads).toBe(2)
    expect(host.querySelectorAll('[data-marquee-animatable]').length).toBe(1)
    await act(async () => { group.dispatchEvent(new dom.MouseEvent('mouseleave') as unknown as Event) })
    expect(host.querySelector('[data-marquee-animatable]')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
  expect(subscriptions).toBe(0)
})
