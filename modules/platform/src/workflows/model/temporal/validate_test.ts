import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { canonicalJson, specHash } from './spec.ts'
import { validateRaw, verdictError } from './validate.ts'

/**
 * The shared vectors (design 0029 §7.7, D-48): the console's level-A
 * validator agrees with the Go `durable.Validate` on EVERY document of
 * adhar `platform/workflows/durable/testdata/validate-v1.json` — the same
 * verdict and every error substring the vector pins — and the spec hash
 * agrees byte for byte. The Go side reads the same file
 * (`TestValidateMatchesTheSharedVectors`); this copy is vendored, and pinned
 * to adhar's by the test below whenever that checkout is beside this one.
 */

const VECTORS = new URL('./testdata/validate-v1.json', import.meta.url)

interface Vectors {
  ruleSet: number
  validate: Array<{ name: string; spec: unknown; ok: boolean; errors?: string[] }>
  specHash: Array<{ spec: unknown; canonical: string; hash: string }>
}

const vectors: Vectors = JSON.parse(Deno.readTextFileSync(VECTORS))

Deno.test('every shared vector gets the Go verdict and names what Go names', () => {
  assert(vectors.validate.length >= 126, `only ${vectors.validate.length} vectors`)
  const wrong: string[] = []
  for (const v of vectors.validate) {
    const verdict = validateRaw(v.spec)
    const text = verdictError(verdict)
    if ((verdict.errors.length === 0) !== v.ok) wrong.push(`${v.name}: ok=${verdict.errors.length === 0}, want ${v.ok} (${text})`)
    for (const want of v.errors ?? []) {
      if (!text.includes(want)) wrong.push(`${v.name}: no error mentioning ${JSON.stringify(want)} in ${JSON.stringify(text)}`)
    }
  }
  assertEquals(wrong, [])
})

Deno.test('the spec hash is the Go one on the shared vectors', async () => {
  assert(vectors.specHash.length >= 2)
  for (const h of vectors.specHash) {
    assertEquals(canonicalJson(h.spec), h.canonical)
    assertEquals(await specHash(h.spec), h.hash)
  }
})

function adharVectors(): string | undefined {
  const candidates: string[] = []
  try {
    const env = Deno.env.get('ADHAR_DIR')
    if (env) candidates.push(`${env.replace(/\/$/, '')}/platform/workflows/durable/testdata/validate-v1.json`)
  } catch { /* no --allow-env */ }
  candidates.push(new URL('../../../../../../../../../Adhar/adhar/platform/workflows/durable/testdata/validate-v1.json', import.meta.url).pathname)
  for (const c of candidates) {
    try {
      if (Deno.statSync(c).isFile) return c
    } catch { /* absent */ }
  }
  return undefined
}

const theirs = adharVectors()

Deno.test({
  name: "the vendored vectors are adhar's, byte for byte",
  ignore: theirs === undefined,
  fn() {
    assertEquals(
      Deno.readTextFileSync(VECTORS),
      Deno.readTextFileSync(theirs!),
      'copy adhar platform/workflows/durable/testdata/validate-v1.json to model/temporal/testdata/',
    )
  },
})
