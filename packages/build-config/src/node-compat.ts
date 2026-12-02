import crypto from 'node:crypto';

/**
 * `crypto.hash` for the Deno the release image builds with.
 *
 * Vite 7 hashes with `crypto.hash(algorithm, data, encoding)` (Node 21.7+ /
 * 20.12+). The container's builder stage runs `denoland/deno:2.1.4`, whose
 * `node:crypto` does not have it, and Vite reaches that call when it bundles a
 * WEB WORKER (`new Worker(new URL('./x.worker.ts', import.meta.url))`): the
 * first worker in the console — the workflow designer's tidy layout,
 * `modules/platform/src/workflows/canvas/tidy.ts` — failed every image build
 * with "[vite:worker-import-meta-url] crypto.hash is not a function", while a
 * local build on a newer Deno passed.
 *
 * Vite imports the module's default export (`import crypto from
 * "node:crypto"`), which is one shared, unfrozen object, so defining the
 * method on it here — before any build starts — is enough. The one-shot
 * `createHash` form it falls back to produces the same digest. Where the
 * runtime already has `crypto.hash`, this does nothing.
 */
type HashFn = (
  algorithm: string,
  data: string | Uint8Array,
  encoding?: 'hex' | 'base64' | 'base64url' | 'latin1',
) => string;

const c = crypto as unknown as { hash?: HashFn };
if (typeof c.hash !== 'function') {
  c.hash = (algorithm, data, encoding = 'hex') =>
    crypto.createHash(algorithm).update(data).digest(encoding);
}
