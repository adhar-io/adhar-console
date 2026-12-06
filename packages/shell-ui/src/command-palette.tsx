import { useCallback, useEffect } from 'react'
import { useItemsByAccess, useNavByAccess } from './can.tsx'
import { useNavigate } from '@tanstack/react-router'
import { assistStore } from './agui/store.ts'
import { consumePendingAsk } from './ai-assistant.tsx'
import { AssistSurface } from './assist/surface.tsx'
import type { NavSection } from './nav-tree.tsx'
import { DEFAULT_NAV } from './nav-tree.tsx'
import type { CommandItem } from './assist/nav.ts'

export type { CommandItem } from './assist/nav.ts'
export { Markdown } from './assist/markdown.tsx'

/**
 * Adhar AI — the router-aware mount.
 *
 * The surface itself (`./assist/`) is deliberately router-free so it can be
 * rendered and verified without one; what needs the router — following a
 * navigation item, and the `navigate_to` frontend tool the agent calls — is
 * supplied here. Two hosts share it:
 *
 *   • `CommandPalette` — the ⌘K overlay AppShell renders over any page;
 *   • the `/ai` route  — the same surface as a first-class page.
 *
 * The conversation runs on **AG-UI**: the BFF is an AG-UI server and the
 * surface an AG-UI client, so everything on screen is driven by protocol
 * events — text, tool calls, shared state, generative components, grounding.
 */
export interface CommandPaletteProps {
  open: boolean
  onClose(): void
  /** Sources — a set of flat commands to search through. */
  items?: CommandItem[]
  /** Falls back to DEFAULT_NAV flattened into commands. */
  sections?: NavSection[]
}

const NO_ITEMS: CommandItem[] = []

export function CommandPalette({ open, onClose, items, sections = DEFAULT_NAV }: CommandPaletteProps) {
  if (!open) return null
  return <AssistHost variant="overlay" onClose={onClose} items={items} sections={sections} />
}

export interface AssistHostProps {
  variant: 'overlay' | 'page'
  onClose?(): void
  items?: CommandItem[]
  sections?: NavSection[]
}

/** Boots config, drains a queued `ask()`, wires the frontend tools, mounts the surface. */
export function AssistHost({ variant, onClose, items, sections = DEFAULT_NAV }: AssistHostProps) {
  const navigate = useNavigate()
  // RBAC: pages the person cannot read and commands that are writes they may
  // not perform are not offered (nav-access.ts) — same rule as the sidebar.
  const visibleSections = useNavByAccess(sections)
  const visibleItems = useItemsByAccess(items ?? NO_ITEMS)

  const onNavigate = useCallback((to: string, search?: Record<string, unknown>) => {
    navigate({ to, search: search as never })
  }, [navigate])

  // Boot: config, then any ask queued from a remote (`useAi().ask`, AiButton).
  useEffect(() => {
    void assistStore.loadConfig()
    const pending = consumePendingAsk()
    if (pending) {
      if (pending.agentId) assistStore.setAgent(pending.agentId)
      if (pending.context) assistStore.setContext(pending.context)
      if (pending.prompt) assistStore.send(pending.prompt, { context: pending.context, title: pending.title })
    }
  }, [])

  /**
   * Frontend tools. Registered while a host is mounted because they need the
   * router; the store outlives the host so a run keeps going if the agent
   * navigates and the panel closes.
   */
  useEffect(() => {
    assistStore.setFrontendHandler('navigate_to', (args) => {
      const path = String(args.path ?? '')
      if (!path.startsWith('/')) return JSON.stringify({ error: 'path must be a console route starting with /' })
      const [pathname, qs] = path.split('?')
      const search = qs ? Object.fromEntries(new URLSearchParams(qs)) : undefined
      try {
        navigate({ to: pathname, search: search as never })
      } catch {
        return JSON.stringify({ error: `no such console route: ${pathname}` })
      }
      if (variant === 'overlay') onClose?.()
      return JSON.stringify({ ok: true, navigated: path, note: 'The operator is now on this page.' })
    })
    // Opens the object in Platform → Explore, which deep-links any kind
    // (`?section=explore&kind=Deployment&obj=ns/name`) and resolves a bare kind
    // name the way kubectl does. It used to fire `adhar:ai:open-resource`, which
    // nothing listened for: the agent was told "opened" and nothing opened.
    const openResource = (args: Record<string, unknown>): string => {
      const kind = String(args.kind ?? '').trim()
      const name = String(args.name ?? '').trim()
      const namespace = String(args.namespace ?? '').trim()
      if (!kind || !name) return JSON.stringify({ error: 'kind and name are required' })
      const obj = namespace ? `${namespace}/${name}` : name
      navigate({ to: '/platform', search: { section: 'explore', kind, obj } as never })
      // Explore keeps kind/obj in its own state and re-reads the URL on
      // popstate. If it is already on screen, nudge it once the router has
      // written the new URL (the router notifies before it writes).
      setTimeout(() => globalThis.dispatchEvent(new PopStateEvent('popstate', { state: globalThis.history?.state })), 0)
      if (variant === 'overlay') onClose?.()
      return JSON.stringify({ ok: true, opened: `${kind}/${obj}`, note: 'The operator now has its detail drawer open in Platform → Explore.' })
    }
    assistStore.setFrontendHandler('open_resource', openResource)
    // The same door for the "open" buttons on generative cards (agui/generative.tsx).
    const onOpenResource = (e: Event) => {
      const detail = (e as CustomEvent<Record<string, unknown>>).detail
      if (detail) openResource(detail)
    }
    globalThis.addEventListener('adhar:ai:open-resource', onOpenResource)
    return () => {
      assistStore.setFrontendHandler('navigate_to', null)
      assistStore.setFrontendHandler('open_resource', null)
      globalThis.removeEventListener('adhar:ai:open-resource', onOpenResource)
    }
  }, [navigate, onClose, variant])

  return (
    <AssistSurface
      variant={variant}
      onClose={onClose}
      onNavigate={onNavigate}
      items={items ? visibleItems : undefined}
      sections={visibleSections}
    />
  )
}
