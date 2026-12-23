/**
 * A banner appearing above the main column must not move the page under the
 * user's pointer (#2961): the scroller is scrolled by the banner region's
 * height change. happy-dom does no layout, so the region's height and the
 * ResizeObserver are stood in for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { useRef } from 'react'
import { useHoldScrollPosition } from './use-hold-scroll-position'

let regionHeight = 0
let notify: (() => void) | undefined
let disconnected = 0

class FakeResizeObserver {
  constructor(callback: () => void) { notify = callback }
  observe() {}
  unobserve() {}
  disconnect() { disconnected++ }
}

function Layout({ hub }: { hub: string }) {
  const above = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLElement>(null)
  useHoldScrollPosition(above, scroller)
  return (
    <div>
      <div ref={above} data-testid="region" />
      <main ref={scroller} key={hub} data-testid="main" />
    </div>
  )
}

function resize(height: number) {
  regionHeight = height
  notify?.()
}

describe('useHoldScrollPosition', () => {
  beforeEach(() => {
    regionHeight = 0
    notify = undefined
    disconnected = 0
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const height = this.dataset.testid === 'region' ? regionHeight : 0
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: height, width: 0, height, toJSON: () => ({}) } as DOMRect
    })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('scrolls the scroller down by the height a banner adds, and back by the height it removes', () => {
    const { getByTestId } = render(<Layout hub="a" />)
    const main = getByTestId('main')
    main.scrollTop = 120

    resize(64)
    expect(main.scrollTop).toBe(184)

    resize(24)
    expect(main.scrollTop).toBe(144)
  })

  it('starts from the height the region had when mounted, not from zero', () => {
    regionHeight = 40
    const { getByTestId } = render(<Layout hub="a" />)
    const main = getByTestId('main')
    main.scrollTop = 10

    resize(40)
    expect(main.scrollTop).toBe(10)
    resize(100)
    expect(main.scrollTop).toBe(70)
  })

  it('follows a scroller that remounted, as the main column does on a hub switch', () => {
    const { getByTestId, rerender } = render(<Layout hub="a" />)
    rerender(<Layout hub="b" />)
    const remounted = getByTestId('main')
    remounted.scrollTop = 5

    resize(80)
    expect(remounted.scrollTop).toBe(85)
  })

  it('stops observing on unmount', () => {
    const { unmount } = render(<Layout hub="a" />)
    unmount()
    expect(disconnected).toBe(1)
  })
})
