import { useEffect, useRef } from 'react'
import type { FrontendTool } from './client.ts'

/**
 * What the page in front of the operator tells Adhar AI, and what it lets it do.
 *
 * A page registers two kinds of things while it is mounted:
 *   • a READABLE — a fact about what is on screen (the workload in the open
 *     drawer, its replica counts), sent to the agent as AG-UI `context` on
 *     every turn, so "scale this up" needs no explaining;
 *   • an ACTION — something the page can already do (scale, restart, pause),
 *     declared to the agent as an AG-UI frontend tool. When the model calls
 *     one, the server pauses the run, the store executes the page's own
 *     handler and resumes (agui/store.ts).
 *
 * Every action that changes anything (`risk` other than `read`) stops at an
 * approval card in the conversation and runs only after the operator approves
 * that exact call; a decline is reported back to the agent. Handlers are the
 * page's own mutations, so they run as the signed-in user with the page's RBAC
 * checks, toasts and cache updates — the assistant gets no power the page did
 * not already give the operator.
 *
 * The registry lives on `globalThis`, not in module state: `@adhar/shell-ui` is
 * not a Module Federation singleton, so each remote has its own copy of this
 * module, and the ⌘K host must still see what a remote's page registered.
 */

export type ActionRisk = 'read' | 'write' | 'destructive'

/** A fact about what is on screen. `value` is sent as JSON (or as-is when a string). */
export interface AssistReadable {
  description: string
  value: unknown
}

export interface AssistAction<A extends Record<string, unknown> = Record<string, unknown>> {
  /** snake_case tool name the model calls, e.g. `scale_workload`. */
  name: string
  /** What it does and to WHAT — name the object, the model sees nothing else. */
  description: string
  /** JSON Schema of the arguments (an object schema). */
  parameters?: FrontendTool['parameters']
  /** `read` runs at once; `write` and `destructive` wait for the operator's approval. */
  risk: ActionRisk
  /** Raise the risk for particular arguments (scaling to 0 is an outage, not a tweak). */
  riskFor?: (args: A) => ActionRisk
  /** Short label for the approval card's heading, e.g. "Scale workload". */
  title?: string
  /** One line for the approval card: exactly what will happen with these arguments. */
  summarize?: (args: A) => string
  /** The page's own implementation. Its return value (JSON) is what the agent sees. */
  handler: (args: A) => unknown | Promise<unknown>
}

/** Frontend tools the store owns; a page may not shadow them. */
export const RESERVED_ACTION_NAMES: ReadonlySet<string> = new Set(['navigate_to', 'open_resource', 'ask_operator'])

/** What a tool name must look like (OpenAI function names; kept conservative). */
const NAME = /^[a-z][a-z0-9_]{2,47}$/

/** One readable's value is capped — every byte is re-sent on each tool round. */
export const MAX_READABLE_CHARS = 4000

interface Registry {
  readables: Map<symbol, AssistReadable>
  actions: Map<symbol, AssistAction>
}

const KEY = '__adharAssistPage__'

function registry(): Registry {
  const g = globalThis as unknown as Record<string, Registry | undefined>
  return (g[KEY] ??= { readables: new Map(), actions: new Map() })
}

/** Register a readable; returns its unregister. The entry is read live, so mutate it to update. */
export function registerReadable(entry: AssistReadable): () => void {
  const token = Symbol('readable')
  registry().readables.set(token, entry)
  return () => void registry().readables.delete(token)
}

/**
 * Register an action; returns its unregister. Invalid or reserved names are
 * refused (and logged) rather than thrown — a page must never break over this.
 */
export function registerAction(entry: AssistAction): () => void {
  if (!NAME.test(entry.name) || RESERVED_ACTION_NAMES.has(entry.name)) {
    console.warn(`[adhar-ai] ignoring page action "${entry.name}": names are snake_case, 3–48 chars, and not ${[...RESERVED_ACTION_NAMES].join('/')}`)
    return () => {}
  }
  const token = Symbol(entry.name)
  registry().actions.set(token, entry as AssistAction)
  return () => void registry().actions.delete(token)
}

/** Every action on screen, one per name — the most recently mounted wins. */
export function pageActions(): AssistAction[] {
  const byName = new Map<string, AssistAction>()
  for (const a of registry().actions.values()) byName.set(a.name, a)
  return [...byName.values()]
}

export function findPageAction(name: string): AssistAction | undefined {
  return pageActions().find((a) => a.name === name)
}

/** The actions as AG-UI tools, at most `limit`. */
export function pageActionTools(limit: number): FrontendTool[] {
  return pageActions()
    .slice(0, Math.max(0, limit))
    .map((a) => ({
      name: a.name,
      description: a.risk === 'read'
        ? a.description
        : `${a.description} The operator must approve each call in the console before it runs; if they decline, do not retry unless asked.`,
      parameters: a.parameters ?? { type: 'object', properties: {} },
    }))
}

function render(value: unknown): string {
  const s = typeof value === 'string' ? value : JSON.stringify(value)
  return s.length > MAX_READABLE_CHARS ? `${s.slice(0, MAX_READABLE_CHARS)}…` : s
}

/** The readables as AG-UI context items (empty values skipped), at most `limit`. */
export function pageContext(limit: number): Array<{ description: string; value: string }> {
  const out: Array<{ description: string; value: string }> = []
  for (const r of registry().readables.values()) {
    if (out.length >= limit) break
    if (r.value === undefined || r.value === null || r.value === '') continue
    try {
      out.push({ description: r.description, value: render(r.value) })
    } catch {
      // A value that cannot be serialised (a cycle) is dropped, not fatal.
    }
  }
  return out
}

/**
 * Tell Adhar AI what this page is showing. Registered while mounted; the value
 * is re-read on every turn, so pass the live object — no memoising needed.
 * `undefined` (still loading) sends nothing.
 */
export function useAssistReadable(description: string, value: unknown): void {
  const entry = useRef<AssistReadable>({ description, value })
  entry.current.description = description
  entry.current.value = value
  useEffect(() => registerReadable(entry.current), [])
}

/**
 * Let Adhar AI run one of this page's actions. Registered while mounted and
 * `enabled` (pass the page's own permission check). The latest render's
 * handler and description are always the ones used, so closures stay fresh.
 */
export function useAssistAction<A extends Record<string, unknown>>(action: AssistAction<A>, enabled = true): void {
  const entry = useRef<AssistAction>(action as unknown as AssistAction)
  Object.assign(entry.current, action)
  useEffect(() => (enabled ? registerAction(entry.current) : undefined), [enabled, action.name])
}
