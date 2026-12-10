/**
 * Console ↔ CLI parity (design 0026 §15.2, G3 acceptance): the console's
 * ChaosEngine builder must produce BYTE-IDENTICAL JSON to the platform's
 * `platform/gameday/engine.go` for the shared fixtures, vendored in both
 * repositories as `testdata/gameday-engines/*.json`.
 *
 * Fixture format (one case per file):
 *   { "name": "...", "input": <NewChaosEngine>, "engine": <the expected ChaosEngine> }
 *
 * The fixtures are produced by the platform repository
 * (`platform/gameday/testdata/gameday-engines/`, regenerated there with
 * ADHAR_UPDATE_GOLDEN=1) and vendored here byte for byte. An empty directory
 * FAILS — the parity test never passes vacuously — and, where a checkout of
 * the platform repository is found, the vendored copies must equal its own.
 */
import { assertEquals } from 'jsr:@std/assert@1'
import { engineManifest, type NewChaosEngine } from '../../data/chaos.ts'

const DIR = new URL('./testdata/gameday-engines/', import.meta.url)

function fixtures(): Array<{ file: string; name: string; input: NewChaosEngine; engine: unknown; raw: string }> {
  const out = []
  try {
    for (const e of Deno.readDirSync(DIR)) {
      if (!e.isFile || !e.name.endsWith('.json')) continue
      const text = Deno.readTextFileSync(new URL(e.name, DIR))
      const f = JSON.parse(text) as { name?: string; input: NewChaosEngine; engine: unknown }
      out.push({ file: e.name, name: f.name ?? e.name, input: f.input, engine: f.engine, raw: JSON.stringify(f.engine) })
    }
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e
  }
  return out.sort((a, b) => a.file.localeCompare(b.file))
}

const cases = fixtures()

Deno.test({
  name: `the console's ChaosEngine builder is byte-identical to platform/gameday/engine.go (${cases.length} shared fixtures)`,
  fn() {
    if (cases.length === 0) throw new Error('no fixtures in ./testdata/gameday-engines/ — vendor them from the platform repository')
    for (const c of cases) {
      const built = engineManifest(c.input)
      assertEquals(built, c.engine, c.name)
      assertEquals(JSON.stringify(built), c.raw, `${c.name}: same object, different key order or formatting`)
    }
  },
})

/**
 * The platform repository's fixture directory: $ADHAR_PLATFORM_DIR, else the
 * workspace layout the two repos are developed in (as xr-registry_test.ts).
 */
function platformFixtureDir(): string | undefined {
  const candidates: string[] = []
  try {
    const env = Deno.env.get('ADHAR_PLATFORM_DIR')
    if (env) candidates.push(`${env.replace(/\/$/, '')}/platform/gameday/testdata/gameday-engines`)
  } catch { /* no --allow-env */ }
  candidates.push(new URL('../../../../../../../../Adhar/adhar/platform/gameday/testdata/gameday-engines', import.meta.url).pathname)
  for (const c of candidates) {
    try {
      if (Deno.statSync(c).isDirectory) return c
    } catch { /* absent */ }
  }
  return undefined
}

const platformDir = platformFixtureDir()

Deno.test({
  name: 'the vendored game-day engine fixtures are the platform repository\'s, byte for byte',
  ignore: platformDir === undefined,
  fn() {
    const read = (dir: string) => {
      const out = new Map<string, string>()
      for (const e of Deno.readDirSync(dir)) {
        if (e.isFile && e.name.endsWith('.json')) out.set(e.name, Deno.readTextFileSync(`${dir}/${e.name}`))
      }
      return out
    }
    const theirs = read(platformDir!)
    if (theirs.size === 0) throw new Error(`no fixtures in ${platformDir}`)
    const ours = read(DIR.pathname)
    assertEquals([...ours.keys()].sort(), [...theirs.keys()].sort(), 'the fixture sets differ: copy platform/gameday/testdata/gameday-engines/*.json here')
    for (const [name, text] of theirs) assertEquals(ours.get(name), text, `${name} differs from the platform repository's copy`)
  },
})
