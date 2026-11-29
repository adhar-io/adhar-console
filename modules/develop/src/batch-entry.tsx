import { batchViewOf } from '@adhar/shell-ui'
import { Batch } from './views/batch.tsx'

/**
 * Batch as its own federated entry.
 *
 * It sits in Platform → Batch & Workflows, beside Argo Workflows, as the batch
 * tabs of that page (`/platform?section=batch`, `batch-runs`, `batch-tonight`,
 * `batch-history`, `batch-queues`). The console's frame draws the title and
 * the tab row; this renders the active tab's body. The code stays in Develop
 * with the BatchJob data layer, the drawers and the scaffolder it is built on.
 */
export default function DevelopBatch({ section }: { section?: string } = {}) {
  return <Batch view={batchViewOf(section)} framed />
}
