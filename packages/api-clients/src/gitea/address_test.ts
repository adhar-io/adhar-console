import { assertEquals, assertRejects } from 'jsr:@std/assert@^1'
import { addressed, findRepo, giteaOrgList, isRepoAddress, listReposAcross, parseRepoAddress, repoAddress, repoFullName, repoOwner, repoShortName } from './address.ts'

const row = (owner: string, name: string) => ({ name, full_name: `${owner}/${name}`, owner: { login: owner } })

Deno.test('addresses: bare at home, owner/name elsewhere, and back', () => {
  assertEquals(repoAddress('adhar', 'cart', 'adhar'), 'cart')
  assertEquals(repoAddress('Shop', 'cart', 'adhar'), 'shop/cart')
  assertEquals(repoAddress(undefined, 'cart', 'adhar'), 'cart')
  assertEquals(parseRepoAddress('cart', 'adhar'), { owner: 'adhar', name: 'cart' })
  assertEquals(parseRepoAddress('shop/cart', 'adhar'), { owner: 'shop', name: 'cart' })
  assertEquals(repoShortName('shop/cart'), 'cart')
  assertEquals(repoFullName('cart', 'adhar'), 'adhar/cart')
  assertEquals(repoFullName('shop/cart', 'adhar'), 'shop/cart')
  assertEquals([isRepoAddress('cart'), isRepoAddress('shop/cart'), isRepoAddress('')], [false, true, false])
  assertEquals(repoOwner({ name: 'cart', full_name: 'Shop/cart' }), 'shop')
  assertEquals(repoOwner({ name: 'cart' }), '')
})

Deno.test('giteaOrgList: home first, unique, nothing path-like', () => {
  assertEquals(giteaOrgList('adhar', ['shop', 'Shop', null, '../x', 'adhar', 'labs']), ['adhar', 'shop', 'labs'])
})

Deno.test('listReposAcross: merges organisations, addresses the foreign ones, tolerates a missing one', async () => {
  const data: Record<string, ReturnType<typeof row>[]> = { adhar: [row('adhar', 'cart')], shop: [row('shop', 'cart'), row('shop', 'web')] }
  const list = (o: string) => {
    if (o === 'gone') return Promise.reject(Object.assign(new Error('not found'), { status: 404 }))
    if (o === 'locked') return Promise.reject(Object.assign(new Error('forbidden'), { status: 403 }))
    return Promise.resolve(data[o] ?? [])
  }
  const all = await listReposAcross(list, ['adhar', 'shop', 'gone', 'locked'], 'adhar')
  assertEquals(all.repos.map((r) => r.name), ['cart', 'shop/cart', 'shop/web'])
  assertEquals(all.repos[1].full_name, 'shop/cart')
  assertEquals(all.unread.map((u) => [u.owner, u.status]), [['locked', 403]])
  // Nothing readable at all is an error, not an empty list.
  await assertRejects(() => listReposAcross(list, ['locked'], 'adhar'))
  // A missing HOME organisation is an error too: that is not "a project without its own org".
  await assertRejects(() => listReposAcross(list, ['gone'], 'gone'))
})

Deno.test('findRepo: exact address, written-out home repository, or a unique bare name', () => {
  const rows = [{ name: 'cart' }, { name: 'shop/cart' }, { name: 'shop/web' }]
  assertEquals(findRepo(rows, 'cart', 'adhar')?.name, 'cart')
  assertEquals(findRepo(rows, 'adhar/cart', 'adhar')?.name, 'cart')
  assertEquals(findRepo(rows, 'Shop/Cart', 'adhar')?.name, 'shop/cart')
  assertEquals(findRepo(rows, 'web', 'adhar')?.name, 'shop/web')
  assertEquals(findRepo([{ name: 'shop/api' }, { name: 'labs/api' }], 'api', 'adhar'), undefined)
  assertEquals(findRepo(rows, 'labs/cart', 'adhar'), undefined)
})

Deno.test('addressed: an owner/name second argument goes to that owner; everything else is untouched', async () => {
  const calls: unknown[][] = []
  const client = addressed({
    listBranches: (org: string, repo: string) => Promise.resolve(calls.push([org, repo])),
    getFile: (org: string, repo: string, ref: string, path: string) => Promise.resolve(calls.push([org, repo, ref, path])),
    createRepo: (org: string, body: { name: string }) => Promise.resolve(calls.push([org, body])),
    searchUsers: (q: string, limit?: number) => Promise.resolve(calls.push([q, limit])),
  })
  await client.listBranches('adhar', 'cart')
  await client.listBranches('adhar', 'shop/cart')
  await client.getFile('adhar', 'shop/cart', 'main', 'docs/a/b.md')
  await client.createRepo('adhar', { name: 'x/y' })
  await client.searchUsers('a/b', 5)
  assertEquals(calls, [['adhar', 'cart'], ['shop', 'cart'], ['shop', 'cart', 'main', 'docs/a/b.md'], ['adhar', { name: 'x/y' }], ['a/b', 5]])
})
