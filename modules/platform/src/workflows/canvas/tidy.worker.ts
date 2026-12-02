/// <reference lib="webworker" />
import ELKModule from 'elkjs/lib/elk.bundled.js'

/** elkjs is CommonJS: its default export is the constructor, whatever its typings say about the module. */
const ELK = ELKModule as unknown as new () => { layout(g: unknown): Promise<unknown> }

/**
 * The tidy layout off the main thread (design 0029 §9 #5): ELK runs here for
 * a large canvas, so dragging and scrolling stay responsive while it works.
 * One message in (the ELK graph, `model/tidy.ts` `elkInput`), one out.
 */

const elk = new ELK()

self.onmessage = async (e: MessageEvent<unknown>) => {
  try {
    self.postMessage({ ok: true, out: await elk.layout(e.data) })
  } catch (err) {
    self.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}
