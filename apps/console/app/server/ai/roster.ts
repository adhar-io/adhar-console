import { AGENTS } from './agui/agents.ts'
import { giteaConn } from '../gitea-auth.ts'
import { isAdharAiConfigured } from './adhar-ai.ts'

/*
 * The console's agent roster, shared by the chat (`GET /api/ai/agents`) and the
 * Insights page's "Models & agents" area, so both list exactly the same agents.
 */

export function publicAgent(a: (typeof AGENTS)[number]) {
  return {
    id: a.id,
    name: a.name,
    description: a.description,
    accent: a.accent,
    icon: a.icon,
    starters: a.starters,
    tools: a.tools.length,
    /** True for agents handled by an external runtime rather than this loop. */
    delegated: Boolean(a.delegateTo),
  }
}

/**
 * The roster the UI may offer.
 *
 * An agent is listed only when the thing it reads actually exists, because a
 * choice in the switcher whose every message fails is worse than no choice:
 *
 *   • delegated agents ("Adhar AI") need `ADHAR_AI_URL`;
 *   • Review and Design read source, so they need Gitea — without it every
 *     one of their tools returns "not configured" and the agent can only
 *     apologise. The rest read the cluster with the caller's identity, so they
 *     need no gate here.
 *
 * Whether AI itself is configured (the model gateway) is NOT checked here: a
 * caller that offers a way to start a run must check `aiNotConfiguredReason()`
 * itself (the Insights page hides its Chat buttons when it is set).
 */
export function availableAgents() {
  const adharAi = isAdharAiConfigured()
  const source = giteaConn() !== null
  return AGENTS.filter((a) => {
    if (a.delegateTo === 'adhar-ai') return adharAi
    if (a.id === 'review' || a.id === 'design') return source
    return true
  })
}
