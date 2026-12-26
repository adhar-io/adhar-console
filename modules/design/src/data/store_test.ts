import { assertEquals, assertMatch } from 'jsr:@std/assert@1'
import { TOKEN_SET_ID, tokenSetId } from './store.ts'

// The id rule of /api/store (apps/console/app/server/api-handlers.ts, ID_RE).
const STORE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

Deno.test('token-set ids are ids the store accepts, for the workspace and for a project', () => {
  assertEquals(tokenSetId(), TOKEN_SET_ID)
  assertEquals(tokenSetId('pariksha'), 'project.pariksha')
  for (const id of [tokenSetId(), tokenSetId('pariksha'), tokenSetId('payments-api')]) assertMatch(id, STORE_ID)
})
