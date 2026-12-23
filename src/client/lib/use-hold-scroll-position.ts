import { useLayoutEffect, type RefObject } from 'react'

/**
 * Keeps what is on screen in `scroller` where it is when `above` — a region
 * laid out above it in the same column, such as the app's banner stack —
 * changes height.
 *
 * A banner can appear at any moment: the group-keys banner does when the user
 * switches to a hub this device holds no keys in yet, after the switch. In a
 * column, a taller banner region shrinks the scroller from the top and every
 * row in it moves down under the user's pointer. Scrolling the scroller by the
 * same amount, before the browser paints, puts the rows back: the banner covers
 * the top of the content instead of pushing it, and that content stays
 * reachable by scrolling. Only a scroller with no room to scroll still moves.
 *
 * `scroller` is read when the region resizes, so a scroller that remounts (the
 * main column does on a hub switch) is followed.
 */
export function useHoldScrollPosition(
  above: RefObject<HTMLElement | null>,
  scroller: RefObject<HTMLElement | null>,
): void {
  useLayoutEffect(() => {
    const region = above.current
    if (!region) return
    let height = region.getBoundingClientRect().height
    const observer = new ResizeObserver(() => {
      const next = region.getBoundingClientRect().height
      const delta = next - height
      height = next
      if (delta !== 0 && scroller.current) scroller.current.scrollTop += delta
    })
    observer.observe(region)
    return () => observer.disconnect()
  }, [above, scroller])
}
