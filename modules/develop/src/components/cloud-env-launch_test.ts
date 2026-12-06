import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'

/**
 * Opening a repository in a Cloud Development Environment asks the person for
 * nothing about Gitea (2026-12-05). The platform issues each person a Gitea
 * token and mounts it into their own workspaces only, where a git credential
 * helper answers with it (adhar: application/coder/manifests/git-credentials.yaml),
 * so the "Link Gitea" step — a redirect chain in the reserved code-server tab
 * and a toast button for the desktop IDEs — is gone, and must not come back:
 * a workspace opened straight from Coder never passed through it anyway.
 */

const LAUNCH = Deno.readTextFileSync(new URL('./cloud-env-launch.tsx', import.meta.url))
const CODER = Deno.readTextFileSync(new URL('../data/coder.ts', import.meta.url))

/** The source without comments, so an explanation cannot satisfy a guard. */
function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

Deno.test('opening a repository has no Gitea link step', () => {
  const src = code(LAUNCH)
  for (const needle of ['gitLink', 'external-auth', 'Link Gitea', 'Link your Gitea', 'startUrl']) {
    assert(
      !src.includes(needle),
      `cloud-env-launch.tsx still carries ${JSON.stringify(needle)}: the Gitea link step is back`,
    )
  }
})

Deno.test("the browser no longer asks Coder for the person's Gitea link", () => {
  const src = code(CODER)
  assertEquals(
    /\bgitLink\b|\/api\/coder\/external-auth/.test(src),
    false,
    'coder.ts still exposes the Gitea link check',
  )
})

Deno.test('the code-server tab is still reserved inside the click', () => {
  // Removing the link step must not move the tab reservation behind an await:
  // a tab opened after a two-minute build is a pop-up, and browsers block it.
  const src = code(LAUNCH)
  const open = src.indexOf("globalThis.open('', '_blank')")
  const firstAwait = src.indexOf('await ', src.indexOf('const launch = async'))
  assert(
    open > 0 && firstAwait > open,
    'the code-server tab must be opened before the first await in launch()',
  )
})
