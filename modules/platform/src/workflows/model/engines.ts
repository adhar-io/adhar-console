import type { WfDoc } from './doc.ts'
import type { EngineAdapter, EngineId } from './engine.ts'
import { argoAdapter } from './argo/adapter.ts'
import { temporalAdapter } from './temporal/adapter.ts'

/**
 * The engine registry (design 0029 §8.4): which adapter owns a document. The
 * specific engines are asked first; Argo is the fallback, so a document that
 * no engine recognises (an empty file, a typo in `kind`) opens exactly as it
 * did before engines existed — the Argo projection says what is wrong with it.
 */

export const ENGINES: readonly EngineAdapter[] = [temporalAdapter, argoAdapter]

export function adapterFor(doc: WfDoc): EngineAdapter {
  return ENGINES.find((a) => a !== argoAdapter && a.detect(doc)) ?? argoAdapter
}

export function adapterById(id: EngineId): EngineAdapter | undefined {
  return ENGINES.find((a) => a.id === id)
}

export { argoAdapter, temporalAdapter }
