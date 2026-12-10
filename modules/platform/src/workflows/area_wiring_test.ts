import { assertMatch } from 'jsr:@std/assert@^1.0.0'

/**
 * A durable test run started from the designer (views/test-run-dialog.tsx,
 * durableTestRun) hands its run to `onOpenTemporalRun`; without the area passing
 * that prop the run is created and nothing opens. React cannot render under
 * `deno test`, so the wiring is held in the source, as live_test.ts does.
 */
Deno.test('the designer opens a durable test run in the run view', async () => {
  const src = await Deno.readTextFile(new URL('area.tsx', import.meta.url))
  const at = src.indexOf('<DesignerView')
  const designer = src.slice(at, src.indexOf('/>', at))
  assertMatch(designer, /onOpenTemporalRun=\{\(r\) => setParams\(\{ run: formatTemporalRef\(r\)/, 'area.tsx does not pass onOpenTemporalRun to <DesignerView>')
})
