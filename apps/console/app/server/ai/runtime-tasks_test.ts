import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { handleRuntimeTask } from './runtime-tasks.ts'
import { TASK_ID } from './adhar-ai.ts'

/**
 * The approval routes refuse what never needs to reach the runtime: a path
 * that is not a task id (it is interpolated into the runtime's URL), and any
 * request while the runtime is not configured. Who may approve is the
 * runtime's decision, made on the caller's own bearer.
 */

Deno.test('only task ids reach the runtime', async () => {
  for (const bad of ['../config', 'task-abc/../../x', 'TASK-1', 'task-', '', 'task-abc/merge']) {
    const res = await handleRuntimeTask(new Request('http://c/api/ai/tasks/x', { method: 'POST' }), bad)
    assertEquals(res.status, 400, bad)
  }
  assertEquals(TASK_ID.test('task-3f9a0c1d2e4b'), true)
})

Deno.test('without ADHAR_AI_URL the routes say the runtime is not configured', async () => {
  const prev = Deno.env.get('ADHAR_AI_URL')
  Deno.env.delete('ADHAR_AI_URL')
  try {
    const res = await handleRuntimeTask(new Request('http://c/api/ai/tasks/task-abc123/approve', { method: 'POST' }), 'task-abc123/approve')
    assertEquals(res.status, 503)
    await res.body?.cancel()
  } finally {
    if (prev !== undefined) Deno.env.set('ADHAR_AI_URL', prev)
  }
})
