import { resolveIdentity } from '../k8s/gateway.ts'
import { adharAiDecideTask, adharAiTask, isAdharAiConfigured, TASK_ID } from './adhar-ai.ts'

/**
 * `/api/ai/tasks/:id[/approve|/decline]` — the console half of adhar-ai's
 * approval gate.
 *
 *   GET  /api/ai/tasks/:id           the task's state, plan and result (polling)
 *   POST /api/ai/tasks/:id/approve   release the plan       { note? }
 *   POST /api/ai/tasks/:id/decline   cancel it with a reason { note? }
 *
 * When the runtime runs at a stage that plans first, a streamed turn ends with
 * an interrupt naming a task waiting on a human; the browser shows the plan
 * with Approve/Decline and posts here.
 *
 * **The caller's bearer is forwarded, never a service token.** The runtime
 * releases a plan only for a write-capable principal (`platform-admin`), and
 * that check must be about the person who clicked: the console's own identity
 * would make every signed-in viewer an approver. The runtime's 403 is passed
 * through as a 403 so the card can say "you cannot approve this" rather than
 * "something went wrong".
 */
export async function handleRuntimeTask(req: Request, rest: string): Promise<Response> {
  const m = rest.match(/^([^/]+)(?:\/(approve|decline))?$/)
  if (!m || !TASK_ID.test(m[1])) return Response.json({ error: 'invalid_task_id' }, { status: 400 })
  const [, id, action] = m

  if (!isAdharAiConfigured()) {
    return Response.json({ error: 'adhar_ai_not_configured', hint: 'set ADHAR_AI_URL' }, { status: 503 })
  }
  const who = await resolveIdentity(req)
  if (!who) return Response.json({ error: 'unauthenticated' }, { status: 401 })

  if (!action) {
    if (req.method !== 'GET') return Response.json({ error: 'method_not_allowed' }, { status: 405 })
    const res = await adharAiTask(id, { bearer: who.token })
    return res.ok ? Response.json(res.data) : relay(res.status, res.error)
  }

  if (req.method !== 'POST') return Response.json({ error: 'method_not_allowed' }, { status: 405 })
  // An empty or non-JSON body is a decision without a note.
  const body = (await req.json().catch(() => null)) as { note?: unknown } | null
  const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 500) : ''
  const res = await adharAiDecideTask(id, { approve: action === 'approve', note }, { bearer: who.token })
  return res.ok ? Response.json(res.data) : relay(res.status, res.error)
}

/**
 * The runtime's refusals keep their meaning: 403 (not write-capable), 404 (no
 * such task), 409 (no longer waiting). Anything else is the runtime being
 * unavailable, which is the console's 502.
 */
function relay(status: number, detail: string): Response {
  if (status === 401 || status === 403 || status === 404 || status === 409) {
    const error = status === 403 ? 'not_allowed' : status === 404 ? 'not_found' : status === 409 ? 'not_waiting' : 'unauthenticated'
    return Response.json({ error, detail }, { status })
  }
  return Response.json({ error: 'adhar_ai_unavailable', detail }, { status: 502 })
}
