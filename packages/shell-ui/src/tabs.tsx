import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { cn } from '@adhar/utils'
import type { StatusKind } from './status-badge.tsx'
import { tabIconsFor } from './tab-icons.tsx'

/**
 * Tabs — the console's one tab component.
 *
 * The API and behaviour follow shadcn/ui's Tabs (itself Radix's): a root that
 * owns the value, a `TabsList` of `TabsTrigger`s and `TabsContent` panels, each
 * part carrying `data-state="active|inactive"`; arrow keys move AND select
 * (automatic activation), Home/End jump to the ends, disabled tabs are skipped.
 *
 *     <Tabs value={tab} onValueChange={setTab}>
 *       <TabsList aria-label="Run">
 *         <TabsTrigger value="logs">Logs</TabsTrigger>
 *         <TabsTrigger value="yaml">YAML</TabsTrigger>
 *       </TabsList>
 *       <TabsContent value="logs">…</TabsContent>
 *     </Tabs>
 *
 * Most pages use the shorthand instead — pass `tabs` and a render function:
 *
 *     <Tabs tabs={TABS} value={tab} onChange={setTab}>{(id) => …}</Tabs>
 *
 * The look is shadcn's default, borderless: a soft grey track with the active
 * tab as a white, slightly raised pill — no rule under the row and no coloured
 * underline. One pill SLIDES between tabs instead of blinking from one to the
 * next. `segmented` is the same control a size down, for second-level tabs and
 * either/or switches.
 *
 * On top of shadcn: the row scrolls sideways with measured edge fades when it
 * is wider than its container, keeps the active tab in view, and the panel
 * eases in on a change. All motion stops under `prefers-reduced-motion`.
 */

export type TabsVariant = 'default' | 'segmented'
/** Older names, still accepted: `underline`/`line` → default, `pills` → segmented. */
type AnyVariant = TabsVariant | 'underline' | 'line' | 'pills'

function normalise(v: AnyVariant | undefined): TabsVariant {
  return v === 'pills' || v === 'segmented' ? 'segmented' : 'default'
}

export interface TabDef<T extends string = string> {
  id: T
  label: ReactNode
  description?: string
  /** Leading icon, drawn before the label. */
  icon?: ReactNode
  badge?: { kind: StatusKind; value: ReactNode } | ReactNode
  disabled?: boolean
  /** Hidden from rendering (useful for conditional tabs without index gaps). */
  hidden?: boolean
}

interface TabsContextValue {
  value: string
  select(next: string): void
  variant: TabsVariant
  uid: string
  /** True once the sliding highlight is placed: triggers then drop their own. */
  sliding: boolean
  setSliding(on: boolean): void
}

const TabsContext = createContext<TabsContextValue | null>(null)

function useTabs(part: string): TabsContextValue {
  const ctx = useContext(TabsContext)
  if (!ctx) throw new Error(`<${part}> must be rendered inside <Tabs>`)
  return ctx
}

const tabDomId = (uid: string, value: string) => `tab-${uid}-${value}`
const panelDomId = (uid: string, value: string) => `panel-${uid}-${value}`

function prefersReducedMotion(): boolean {
  return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
}

/**
 * When the last tab was chosen. The app shell eases a page in when the URL's
 * `section` changes; a tab that is bound to the URL changes it too, and the
 * panel already eases in on its own — the shell reads this to skip the second,
 * stacked animation. On `globalThis` because shell-ui is not a federation
 * singleton (each remote has its own copy of this module).
 */
const TAB_SWITCH_KEY = '__adharTabSwitchAt'
function markTabSwitch() {
  ;(globalThis as Record<string, unknown>)[TAB_SWITCH_KEY] = Date.now()
}
export function tabSwitchedWithin(ms: number): boolean {
  const at = (globalThis as Record<string, unknown>)[TAB_SWITCH_KEY]
  return typeof at === 'number' && Date.now() - at < ms
}

/** Ease `el` in. Web Animations, so nothing is left on the element afterwards. */
function easeIn(el: HTMLElement | null) {
  if (!el || typeof el.animate !== 'function' || prefersReducedMotion()) return
  el.animate(
    [
      { opacity: 0, transform: 'translateY(4px)' },
      { opacity: 1, transform: 'none' },
    ],
    { duration: 200, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' },
  )
}

/* ───────────────────────────── compound parts ───────────────────────────── */

interface RootProps {
  /** Controlled active tab. */
  value?: string
  /** Initial active tab when uncontrolled. */
  defaultValue?: string
  onValueChange?(value: string): void
  variant?: AnyVariant
  className?: string
  children?: ReactNode
}

function TabsRoot({ value, defaultValue, onValueChange, variant, className, children }: RootProps) {
  const uid = useId()
  const [internal, setInternal] = useState(defaultValue ?? '')
  const [sliding, setSliding] = useState(false)
  const active = value ?? internal
  const select = (next: string) => {
    // Re-choosing the active tab still reports it: a URL-bound page uses that
    // to return to the tab's bare URL (dropping an open item's deep link).
    if (next !== active) markTabSwitch()
    onValueChange?.(next)
    if (value === undefined) setInternal(next)
  }
  return (
    <TabsContext.Provider value={{ value: active, select, variant: normalise(variant), uid, sliding, setSliding }}>
      <div data-slot="tabs" data-variant={normalise(variant)} className={className}>
        {children}
      </div>
    </TabsContext.Provider>
  )
}

export interface TabsListProps {
  'aria-label'?: string
  'aria-labelledby'?: string
  className?: string
  /**
   * Drawer look: the track runs edge to edge with square corners, and its
   * tabs are inset by these amounts so they still line up with the content.
   */
  inset?: { left: number; right: number }
  children?: ReactNode
}

const FADE = '1.75rem'

export function TabsList({ className, inset, children, ...aria }: TabsListProps) {
  const ctx = useTabs('TabsList')
  const { value, variant, setSliding } = ctx
  const segmented = variant === 'segmented'
  const ref = useRef<HTMLDivElement>(null)

  /** This list's own tabs — never those of a Tabs nested in a panel. */
  const ownTabs = () => {
    const el = ref.current
    if (!el) return []
    return [...el.querySelectorAll<HTMLElement>('[role="tab"]')].filter((t) => t.closest('[role="tablist"]') === el)
  }

  /*
   * The sliding highlight: one element, moved to the active tab's box. It is
   * measured (tabs are as wide as their labels), re-measured when the list or
   * a tab resizes (fonts landing, a badge appearing), and only starts to
   * transition after its first placement, so it never sweeps in from the edge
   * on load. Until it is placed — on the server, and in a test that renders to
   * a string — the active trigger paints the same highlight itself.
   */
  const [fade, setFade] = useState<{ left: boolean; right: boolean }>({ left: false, right: false })
  const measureFade = (el: HTMLElement) => {
    const max = el.scrollWidth - el.clientWidth
    // 1px of slack: fractional widths leave a sub-pixel remainder at the end.
    const left = el.scrollLeft > 1
    const right = max - el.scrollLeft > 1
    setFade((f) => (f.left === left && f.right === right ? f : { left, right }))
  }
  const [box, setBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const [animated, setAnimated] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => {
      const tab = ownTabs().find((t) => t.dataset.state === 'active')
      if (!tab || !tab.offsetWidth) {
        setBox(null)
        return
      }
      const next = { x: tab.offsetLeft, y: tab.offsetTop, w: tab.offsetWidth, h: tab.offsetHeight }
      setBox((b) => (b && b.x === next.x && b.y === next.y && b.w === next.w && b.h === next.h ? b : next))
    }
    const measureAll = () => {
      measure()
      // The edge fades too: a tab appearing or a label growing changes the
      // row's scroll width without changing the row's own size.
      measureFade(el)
    }
    measureAll()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measureAll)
    ro.observe(el)
    for (const t of ownTabs()) ro.observe(t)
    return () => ro.disconnect()
    // Re-run on every render: a tab added, hidden or relabelled moves the box.
  })
  const placed = box !== null
  useEffect(() => {
    setSliding(placed)
  }, [placed, setSliding])
  useEffect(() => {
    if (!placed || animated) return
    const id = requestAnimationFrame(() => setAnimated(true))
    return () => cancelAnimationFrame(id)
  }, [placed, animated])

  /*
   * Edge fades. A list wider than its container scrolls with the scrollbar
   * hidden, so a fade is the only hint that tabs continue past the edge. Each
   * edge is measured: it fades only while there is something to scroll to on
   * that side.
   */
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onScroll = () => measureFade(el)
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  // Keep the active tab in view: one chosen by the keyboard, a deep link or
  // the page itself may sit past the edge. The list's own `scrollLeft` moves —
  // `scrollIntoView` would also scroll the page vertically to the list.
  // Instant on first paint, eased afterwards unless motion is reduced.
  const settled = useRef(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const first = !settled.current
    settled.current = true
    const tab = ownTabs().find((t) => t.dataset.state === 'active')
    if (!tab || el.scrollWidth <= el.clientWidth) return
    const strip = el.getBoundingClientRect()
    const b = tab.getBoundingClientRect()
    // Clear of the fade, so the active label is never the dimmed one.
    const margin = 32
    let delta = 0
    if (b.left < strip.left + margin) delta = b.left - strip.left - margin
    else if (b.right > strip.right - margin) delta = b.right - strip.right + margin
    if (!delta) return
    const left = el.scrollLeft + delta
    if (typeof el.scrollTo === 'function') el.scrollTo({ left, behavior: first || prefersReducedMotion() ? 'auto' : 'smooth' })
    else el.scrollLeft = left
    // The tab's own width too: a count that arrives after the tab is chosen
    // widens it, and the end of it would sit under the scroll arrow.
  }, [value, box?.w])

  // Roving focus: ← → move between tabs (wrapping), Home/End jump to the
  // ends, and the moved-to tab is selected — the WAI-ARIA tabs pattern.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const enabled = ownTabs().filter((t) => !(t as HTMLButtonElement).disabled)
    if (!enabled.length) return
    const focused = enabled.indexOf(document.activeElement as HTMLElement)
    const i = focused >= 0 ? focused : Math.max(0, enabled.findIndex((t) => t.dataset.state === 'active'))
    let next: number | null = null
    if (e.key === 'ArrowRight') next = (i + 1) % enabled.length
    else if (e.key === 'ArrowLeft') next = (i - 1 + enabled.length) % enabled.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = enabled.length - 1
    if (next === null) return
    e.preventDefault()
    const tab = enabled[next]
    tab.focus()
    if (tab.dataset.value !== undefined) ctx.select(tab.dataset.value)
  }

  const mask = fade.left || fade.right
    ? `linear-gradient(to right, ${fade.left ? `transparent, black ${FADE}` : 'black, black'}, ${fade.right ? `black calc(100% - ${FADE}), transparent` : 'black'})`
    : undefined

  // More tabs than fit: an arrow appears on each side that has tabs out of
  // view, and moves the row most of a screenful. Pointer-only — the keyboard
  // already walks every tab with the arrow keys, and the row follows.
  const page = (dir: -1 | 1) => {
    const el = ref.current
    if (!el) return
    const left = el.scrollLeft + dir * Math.max(120, el.clientWidth * 0.7)
    if (typeof el.scrollTo === 'function') el.scrollTo({ left, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
    else el.scrollLeft = left
  }

  return (
    <div data-slot="tabs-list-wrap" className={cn('relative min-w-0 max-w-full', segmented ? 'w-fit' : 'w-full', className)}>
      {fade.left ? <ScrollArrow dir={-1} onClick={() => page(-1)} /> : null}
      {fade.right ? <ScrollArrow dir={1} onClick={() => page(1)} /> : null}
    <div
      ref={ref}
      role="tablist"
      aria-orientation="horizontal"
      data-slot="tabs-list"
      {...aria}
      onKeyDown={onKeyDown}
      data-flush={inset ? '' : undefined}
      style={{
        ...(mask ? { maskImage: mask, WebkitMaskImage: mask } : null),
        ...(inset ? { paddingLeft: Math.max(4, inset.left), paddingRight: Math.max(4, inset.right) } : null),
      }}
      className={cn(
        'relative flex min-w-0 max-w-full items-center overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        // The track: a soft grey well the white active tab sits in.
        'rounded-lg bg-surface-hover/60 dark:bg-surface-sunken',
        // A page's tab row always spans the full width, however few tabs it
        // holds; the tabs keep their own width and sit at the start. The
        // compact segmented control is only as wide as its segments.
        segmented ? 'w-fit gap-0.5 p-0.5' : 'w-full gap-1 p-1',
        inset && 'rounded-none',
      )}
    >
      {box ? (
        <span
          aria-hidden
          data-slot="tabs-indicator"
          style={{ transform: `translate(${box.x}px, ${box.y}px)`, width: box.w, height: box.h }}
          className={cn(
            'pointer-events-none absolute left-0 top-0 rounded-md',
            'bg-surface-raised shadow-sm dark:bg-surface-hover',
            animated && 'transition-[transform,width] duration-250 ease-smooth motion-reduce:transition-none',
          )}
        />
      ) : null}
      {children}
    </div>
    </div>
  )
}

/** One of the two arrows over the ends of a tab row that has scrolled-off tabs. */
function ScrollArrow({ dir, onClick }: { dir: -1 | 1; onClick(): void }) {
  return (
    <button
      type="button"
      // Not a tab stop and not announced: it only scrolls, and every tab is
      // already reachable from the keyboard.
      tabIndex={-1}
      aria-hidden
      data-slot="tabs-scroll"
      // Never focused: it would take focus from the tab row, and it unmounts
      // when the row reaches its end.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={cn(
        'absolute top-1/2 z-10 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md',
        'bg-surface-raised text-content-muted shadow-sm transition-colors duration-150 ease-smooth hover:text-content dark:bg-surface-hover',
        dir < 0 ? 'left-1' : 'right-1',
      )}
    >
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d={dir < 0 ? 'M10 3.5 5.5 8l4.5 4.5' : 'M6 3.5 10.5 8 6 12.5'} />
      </svg>
    </button>
  )
}

export interface TabsTriggerProps {
  value: string
  disabled?: boolean
  className?: string
  children?: ReactNode
}

export function TabsTrigger({ value, disabled, className, children }: TabsTriggerProps) {
  const ctx = useTabs('TabsTrigger')
  const active = ctx.value === value
  return (
    <button
      type="button"
      role="tab"
      id={tabDomId(ctx.uid, value)}
      aria-selected={active}
      aria-controls={panelDomId(ctx.uid, value)}
      tabIndex={active ? 0 : -1}
      disabled={disabled}
      data-slot="tabs-trigger"
      data-value={value}
      data-state={active ? 'active' : 'inactive'}
      onClick={() => ctx.select(value)}
      className={cn(tabTriggerClass(active, ctx.variant, ctx.sliding), className)}
    >
      {children}
    </button>
  )
}

/**
 * A trigger's classes. Every trigger is the same weight — a bolder active
 * label would be wider and nudge its neighbours on each change — so colour and
 * the highlight carry the state.
 */
function tabTriggerClass(active: boolean, variant: TabsVariant, sliding: boolean): string {
  const segmented = variant === 'segmented'
  return cn(
    // Above the sliding highlight, which is a sibling painted first.
    'relative z-[1] inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium',
    'transition-colors duration-150 ease-smooth',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500/40',
    'disabled:cursor-not-allowed disabled:opacity-50',
    '[&_svg]:shrink-0',
    segmented ? 'h-7 px-3 text-[13px] pointer-coarse:h-9' : 'h-8 px-3.5 text-sm pointer-coarse:h-9',
    active
      ? cn('text-content', !sliding && 'bg-surface-raised shadow-sm dark:bg-surface-hover')
      : 'text-content-muted hover:bg-surface-raised/60 hover:text-content dark:hover:bg-surface-hover/50',
  )
}

export interface TabsContentProps {
  value: string
  /** Keep the panel mounted (hidden) while inactive, to preserve its state. */
  forceMount?: boolean
  className?: string
  children?: ReactNode
}

export function TabsContent({ value, forceMount, className, children }: TabsContentProps) {
  const ctx = useTabs('TabsContent')
  const active = ctx.value === value
  const ref = useRef<HTMLDivElement>(null)
  const seen = useRef(active)
  useEffect(() => {
    if (active && !seen.current) easeIn(ref.current)
    seen.current = active
  }, [active])
  if (!active && !forceMount) return null
  return (
    <div
      ref={ref}
      role="tabpanel"
      id={panelDomId(ctx.uid, value)}
      aria-labelledby={tabDomId(ctx.uid, value)}
      data-slot="tabs-content"
      data-variant={ctx.variant}
      data-state={active ? 'active' : 'inactive'}
      hidden={!active}
      className={className}
    >
      {children}
    </div>
  )
}

/**
 * Wrapper for a page's tab content when the page draws the tab row and the
 * content separately (`<Tabs tabs={…} />` with no render function, or a
 * hand-built row). It has no surface of its own: tab content sits directly on
 * the page, and the cards inside it are the white surfaces. It only marks the
 * content `data-slot="tabs-content"`, like `Tabs` and `TabsContent` do.
 */
export function TabPanel({ className, children }: { className?: string; children?: ReactNode }) {
  return (
    <div data-slot="tabs-content" data-variant="default" className={cn('min-w-0', className)}>
      {children}
    </div>
  )
}

/* ─────────────────────────── the `tabs` shorthand ─────────────────────────── */

interface ListProps<T extends string> {
  tabs: ReadonlyArray<TabDef<T>>
  /** Controlled active tab. If omitted, the Tabs component manages state itself. */
  value?: T
  onChange?(id: T): void
  /** Initial active tab when uncontrolled. Defaults to first non-disabled/hidden tab. */
  defaultValue?: T
  /** Layout — horizontal (default) or vertical. */
  orientation?: 'horizontal' | 'vertical'
  ariaLabel?: string
  className?: string
  /**
   * Extra classes for the panel. A drawer whose tab row stays put passes
   * `h-full` on the root and a `min-h-0 flex-1 overflow-y-auto` panel here.
   */
  panelClassName?: string
  /** Right-side actions, only shown in horizontal mode. */
  actions?: ReactNode
  /**
   * Horizontal look. `default` is a page's main tab row; `segmented` is a
   * compact track for a second level of tabs inside a tabbed page, so the two
   * rows never read as the same control. (`underline` and `pills` are the
   * older names for the two and still work.)
   */
  variant?: AnyVariant
  children?(activeId: T): ReactNode
}

/**
 * `<Tabs tabs={…}>` renders a whole tabbed area from a list. Without `tabs` it
 * is the root of the compound form (`TabsList` / `TabsTrigger` / `TabsContent`).
 */
export function Tabs<T extends string = string>(props: ListProps<T> | (RootProps & { tabs?: undefined })): ReactNode {
  // One signature over a union, not overloads: an overloaded component loses
  // the contextual type of its callbacks (`onChange={(id) => …}`).
  if (props.tabs) return <TabsFromList {...(props as ListProps<T>)} />
  return <TabsRoot {...(props as RootProps)} />
}

function TabsFromList<T extends string>({
  tabs,
  value,
  onChange,
  defaultValue,
  orientation = 'horizontal',
  ariaLabel,
  className,
  panelClassName,
  actions,
  variant,
  children,
}: ListProps<T>) {
  const visibleTabs = tabs.filter((t) => !t.hidden)
  const firstEnabled = visibleTabs.find((t) => !t.disabled)
  const [internal, setInternal] = useState<T>(defaultValue ?? (firstEnabled?.id as T))
  const active = (value ?? internal) as T
  const setActive = (next: string) => {
    if (onChange) onChange(next as T)
    if (value === undefined) setInternal(next as T)
  }

  // Hooks first: the count must not depend on `orientation`.
  const rowRef = useRef<HTMLDivElement>(null)
  // A row with actions is not pulled to the drawer's edges: its buttons would touch them.
  const inset = useDrawerFlush(rowRef, orientation !== 'vertical' && normalise(variant) === 'default' && !actions)

  // Each tab's own icon, else the one its label suggests (tab-icons.tsx).
  const icons = tabIconsFor(visibleTabs)

  if (orientation === 'vertical') {
    return <VerticalTabs tabs={visibleTabs} icons={icons} active={active} setActive={setActive} ariaLabel={ariaLabel} className={className}>{children}</VerticalTabs>
  }

  return (
    <TabsRoot value={active} onValueChange={setActive} variant={variant} className={cn('space-y-4', className)}>
      {/* With actions, a phone stacks them above the tab list (which keeps
          the full width to scroll) instead of squeezing both into one row. */}
      <div ref={rowRef} className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <TabsList aria-label={ariaLabel} inset={inset ?? undefined} className={actions && normalise(variant) !== 'segmented' ? 'sm:w-auto sm:flex-1' : undefined}>
          {visibleTabs.map((t) => (
            <TabsTrigger key={t.id} value={t.id} disabled={t.disabled}>
              {icons.get(t.id)}
              {t.label}
              {renderBadge(t.badge)}
            </TabsTrigger>
          ))}
        </TabsList>
        {actions ? <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">{actions}</div> : null}
      </div>
      {/* No render function, no panel: the page draws the content itself. */}
      {children ? <ActivePanel active={active} className={panelClassName}>{children(active)}</ActivePanel> : null}
    </TabsRoot>
  )
}

/**
 * A drawer's main tab row is part of the drawer's frame, not of its content:
 * it sits directly under the header, runs edge to edge and has square corners.
 * Drawers are hand-built with different paddings, so the row measures how far
 * it sits from the edges of the drawer's scrolling body and pulls itself out
 * by exactly that much. The content below keeps its spacing.
 *
 * Applies only to a first-level row inside a drawer (`role="dialog"` docked
 * with `justify-end`); returns the side insets for the tabs, or null.
 */
function useDrawerFlush(rowRef: { current: HTMLDivElement | null }, enabled: boolean): { left: number; right: number } | null {
  const [inset, setInset] = useState<{ left: number; right: number } | null>(null)
  useLayoutEffect(() => {
    const row = rowRef.current
    if (!enabled || !row || typeof getComputedStyle !== 'function') return
    const dialog = row.closest('[role="dialog"]')
    if (!dialog || !dialog.classList.contains('justify-end')) return
    // A tab set inside another tab's content is second-level: left alone.
    if (row.parentElement?.closest('[data-slot="tabs-content"]')) return
    let body: HTMLElement | null = row.parentElement
    while (body && body !== dialog && !/(auto|scroll)/.test(getComputedStyle(body).overflowY)) body = body.parentElement
    if (!body || body === dialog) return
    const scroller = body
    const measure = () => {
      row.style.marginLeft = row.style.marginRight = row.style.marginTop = ''
      const b = scroller.getBoundingClientRect()
      const r = row.getBoundingClientRect()
      const edge = b.left + scroller.clientLeft
      const left = Math.max(0, r.left - edge)
      const right = Math.max(0, edge + scroller.clientWidth - r.right)
      const top = r.top - b.top - scroller.clientTop + scroller.scrollTop
      row.style.marginLeft = `${-left}px`
      row.style.marginRight = `${-right}px`
      // Only the body's own top padding is closed; anything drawn above the
      // tabs (a notice, a summary) keeps its place.
      if (top > 0 && top <= parseFloat(getComputedStyle(scroller).paddingTop) + 0.5) row.style.marginTop = `${-top}px`
      setInset((cur) => (cur && cur.left === left && cur.right === right ? cur : { left, right }))
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(measure)
    ro.observe(scroller)
    return () => ro.disconnect()
  }, [enabled, rowRef])
  return inset
}

/** The shorthand's single panel: its content swaps, and eases in when it does. */
function ActivePanel({ active, className, children }: { active: string; className?: string; children: ReactNode }) {
  const ctx = useTabs('Tabs')
  const ref = useRef<HTMLDivElement>(null)
  const prev = useRef(active)
  useEffect(() => {
    if (prev.current !== active) {
      // One element serves every tab: a panel that scrolls must not open the
      // next tab halfway down.
      if (ref.current) ref.current.scrollTop = 0
      easeIn(ref.current)
    }
    prev.current = active
  }, [active])
  return (
    <div
      ref={ref}
      role="tabpanel"
      id={panelDomId(ctx.uid, active)}
      aria-labelledby={tabDomId(ctx.uid, active)}
      data-slot="tabs-content"
      data-variant={ctx.variant}
      data-state="active"
      className={className}
    >
      {children}
    </div>
  )
}

function VerticalTabs<T extends string>({
  tabs,
  icons,
  active,
  setActive,
  ariaLabel,
  className,
  children,
}: {
  tabs: ReadonlyArray<TabDef<T>>
  icons: ReadonlyMap<string, ReactNode>
  active: T
  setActive(next: string): void
  ariaLabel?: string
  className?: string
  children?(activeId: T): ReactNode
}) {
  // Element ids are scoped per strip: a page's tabs and a nested strip inside
  // one of its panels can share a tab id ("quotas"), and ids must be unique.
  const uid = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const prev = useRef(active)
  useEffect(() => {
    if (prev.current !== active) easeIn(panelRef.current)
    prev.current = active
  }, [active])
  return (
    <div className={cn('grid grid-cols-1 gap-4 lg:grid-cols-[220px_1fr] lg:gap-6', className)}>
      {/* Below lg the rail is one scrolling row of chips: stacked full-width
          rows pushed the panel itself off the first screen of a phone. */}
      <aside
        role="tablist"
        aria-label={ariaLabel}
        aria-orientation="vertical"
        className="flex w-full gap-1 self-start overflow-x-auto rounded-lg bg-surface-hover/60 p-1 [scrollbar-width:none] lg:block lg:space-y-0.5 dark:bg-surface-sunken [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((t) => {
          const isActive = t.id === active
          return (
            <button
              key={t.id}
              role="tab"
              type="button"
              // The panel's `aria-labelledby` points here.
              id={tabDomId(uid, t.id)}
              aria-selected={isActive}
              aria-controls={panelDomId(uid, t.id)}
              data-state={isActive ? 'active' : 'inactive'}
              disabled={t.disabled}
              onClick={() => {
                if (!isActive) markTabSwitch()
                setActive(t.id)
              }}
              className={cn(
                'block shrink-0 whitespace-nowrap rounded-md px-3 py-2 text-left text-sm font-medium transition-colors duration-150 ease-smooth lg:w-full lg:whitespace-normal',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500/40',
                // Active: the same soft fill the horizontal tabs use.
                isActive ? 'bg-surface-raised text-content shadow-sm dark:bg-surface-hover' : 'text-content-muted hover:bg-surface-raised/60 hover:text-content dark:hover:bg-surface-hover/50',
                t.disabled && 'cursor-not-allowed opacity-50',
              )}
            >
              <div className="flex items-center gap-1.5">
                {icons.get(t.id)}
                {t.label}
              </div>
              {t.description ? (
                <div className="hidden text-[11px] font-normal text-content-subtle lg:block">{t.description}</div>
              ) : null}
            </button>
          )
        })}
      </aside>
      <div ref={panelRef} role="tabpanel" id={panelDomId(uid, active)} aria-labelledby={tabDomId(uid, active)} data-slot="tabs-content" data-variant="default" className="min-w-0">
        {children?.(active)}
      </div>
    </div>
  )
}

function renderBadge(badge?: TabDef['badge']) {
  if (!badge) return null
  if (typeof badge === 'object' && 'kind' in badge) {
    const tone: Record<StatusKind, string> = {
      healthy: 'bg-emerald-100 dark:bg-emerald-500/15 text-emerald-800 dark:text-emerald-300',
      degraded: 'bg-rose-100 dark:bg-rose-500/15 text-rose-800 dark:text-rose-300',
      progressing: 'bg-indigo-100 dark:bg-indigo-500/15 text-indigo-800 dark:text-indigo-300',
      paused: 'bg-amber-100 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300',
      failed: 'bg-rose-200 dark:bg-rose-500/25 text-rose-900 dark:text-rose-200',
      unknown: 'bg-surface-sunken text-content-muted',
      info: 'bg-sky-100 dark:bg-sky-500/15 text-sky-800 dark:text-sky-300',
    }
    return (
      <span
        className={cn(
          'rounded-full px-1.5 py-0.5 text-[10px] font-medium',
          tone[badge.kind],
        )}
      >
        {badge.value}
      </span>
    )
  }
  return <span className="rounded-full bg-surface-sunken px-1.5 py-0.5 text-[10px] font-medium text-content-muted">{badge}</span>
}
