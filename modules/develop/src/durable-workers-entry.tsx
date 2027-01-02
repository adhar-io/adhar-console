import { Workers } from './views/workers.tsx'

/**
 * Durable workers as their own federated entry.
 *
 * It sits in Platform → Batch & Workflows → Workflows → Workers
 * (`/platform?section=temporal-workers`), beside Workflows and Batch. The
 * console's frame draws the title (and a tab row only when the group has more than one page); this renders the body, and
 * "New worker" goes into the frame's header slot. The code stays in Develop
 * with the worker data layer and the scaffolder links it is built on.
 */
export default function DevelopDurableWorkers() {
  return <Workers framed />
}
