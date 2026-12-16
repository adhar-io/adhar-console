import { assert } from 'jsr:@std/assert@1'

// Whether a caller is platform staff is read LIVE from Keycloak, so a demoted
// admin loses the platform-wide scope at once. When Keycloak cannot be asked
// the answer is "not staff" (2026-12-16): the session's groups are exactly what
// a demoted admin still carries until the token expires, and "not staff" only
// narrows the caller to their own organisation. Several staff checks fell back
// to the session's groups, among them app deletion and teardown.
const dir = new URL('.', import.meta.url).pathname

async function* serverSources(path: string): AsyncGenerator<[string, string]> {
  for await (const e of Deno.readDir(path)) {
    const p = `${path}/${e.name}`
    if (e.isDirectory) yield* serverSources(p)
    else if (e.name.endsWith('.ts') && !e.name.endsWith('_test.ts') && !e.name.includes('test_util')) {
      yield [p, await Deno.readTextFile(p)]
    }
  }
}

Deno.test('no staff decision falls back to the session groups when Keycloak cannot answer', async () => {
  const offenders: string[] = []
  let checked = 0
  for await (const [p, src] of serverSources(dir.replace(/\/$/, ''))) {
    for (const m of src.matchAll(/isPlatformAdmin\(\s*live\w*\s*\?\?/g)) {
      offenders.push(`${p.slice(dir.length)}: ${m[0]}`)
    }
    checked += (src.match(/live \? isPlatformAdmin\(live\) : false/g) ?? []).length
  }
  assert(offenders.length === 0, `staff falls back to the session's groups in:\n${offenders.join('\n')}`)
  assert(checked >= 7, `expected the seven live staff checks, found ${checked}`)
})
