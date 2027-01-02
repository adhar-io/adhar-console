import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import {
  catalogInfoPathIn,
  conventionalSpecPaths,
  declaredApiSpecs,
  operationsByTag,
  parseApiSpecText,
  resolveRepoPath,
  specCandidates,
  specFormatLabel,
  swaggerUiPath,
} from './catalog-api-spec.ts'

const OPENAPI = `openapi: 3.1.0
info:
  title: Orders
  version: 1.4.0
  description: Orders of the shop.
servers:
  - url: https://orders.hub.example/api
tags:
  - name: orders
    description: Placing and reading orders
  - name: admin
security:
  - bearer: []
paths:
  /orders/{id}:
    parameters:
      - $ref: '#/components/parameters/OrderId'
    get:
      operationId: getOrder
      summary: Read an order
      tags: [orders]
      responses:
        '200':
          $ref: '#/components/responses/Order'
        '404':
          description: No such order
    delete:
      tags: [admin]
      deprecated: true
      security: []
      parameters:
        - name: id
          in: path
          schema: { type: integer, format: int64 }
      responses:
        '204': { description: Gone }
  /orders:
    post:
      tags: [orders]
      requestBody:
        content:
          application/json:
            schema: { $ref: '#/components/schemas/NewOrder' }
      parameters:
        - name: dryRun
          in: query
          schema: { type: array, items: { $ref: '#/components/schemas/Flag' } }
      responses:
        '201': { description: Created }
  /health:
    get:
      responses:
        '200': { description: ok }
components:
  parameters:
    OrderId:
      name: id
      in: path
      description: The order
      schema: { type: string }
  responses:
    Order:
      description: The order
  schemas:
    NewOrder: { type: object }
    Flag: { type: string }
  securitySchemes:
    bearer: { type: http, scheme: bearer }
`

Deno.test('an OpenAPI 3 document: operations with inherited and overridden parameters, $refs, bodies, responses and security', () => {
  const doc = parseApiSpecText(OPENAPI)!
  assertEquals(doc.format, 'openapi')
  assertEquals(doc.specVersion, '3.1.0')
  assertEquals([doc.title, doc.version, doc.description], ['Orders', '1.4.0', 'Orders of the shop.'])
  assertEquals(doc.servers, ['https://orders.hub.example/api'])
  assertEquals(doc.schemas, ['NewOrder', 'Flag'])
  assertEquals(doc.securitySchemes, [{ name: 'bearer', type: 'bearer' }])
  assertEquals(doc.operations.map((o) => `${o.method} ${o.path}`), ['GET /orders/{id}', 'DELETE /orders/{id}', 'POST /orders', 'GET /health'])
  const [get, del, post, health] = doc.operations
  assertEquals(get.parameters, [{ name: 'id', in: 'path', required: true, type: 'string', description: 'The order' }], 'path-level $ref parameter inherited')
  assertEquals(get.responses, [{ code: '200', description: 'The order' }, { code: '404', description: 'No such order' }], 'response $ref resolved')
  assertEquals(get.security, ['bearer'], 'document security applies')
  assertEquals([get.operationId, get.summary], ['getOrder', 'Read an order'])
  assertEquals(del.parameters, [{ name: 'id', in: 'path', required: true, type: 'integer (int64)' }], 'the operation redefines the path parameter')
  assert(del.deprecated)
  assertEquals(del.security, [], 'an explicit empty security list opts out')
  assertEquals(post.requestBody, ['application/json'])
  assertEquals(post.parameters, [{ name: 'dryRun', in: 'query', required: false, type: 'Flag[]' }])
  assertEquals(health.tags, [])
  assertEquals(specFormatLabel(doc), 'OpenAPI 3.1')
})

Deno.test('a Swagger 2.0 document (JSON): servers from host/basePath/schemes, body parameters become the request body', () => {
  const doc = parseApiSpecText(JSON.stringify({
    swagger: '2.0',
    info: { title: 'Legacy', version: '2' },
    host: 'legacy.example',
    basePath: '/v2',
    schemes: ['http', 'https'],
    consumes: ['application/xml'],
    paths: {
      '/items': {
        post: { parameters: [{ name: 'body', in: 'body', schema: { $ref: '#/definitions/Item' } }, { name: 'trace', in: 'header', type: 'string', required: true }], responses: { 200: { description: 'ok' } } },
      },
    },
    definitions: { Item: { type: 'object' } },
    securityDefinitions: { key: { type: 'apiKey' } },
  }))!
  assertEquals(doc.format, 'swagger')
  assertEquals(specFormatLabel(doc), 'Swagger 2.0')
  assertEquals(doc.servers, ['http://legacy.example/v2', 'https://legacy.example/v2'])
  assertEquals(doc.operations[0].requestBody, ['application/xml'])
  assertEquals(doc.operations[0].parameters, [{ name: 'trace', in: 'header', required: true, type: 'string' }])
  assertEquals(doc.operations[0].responses, [{ code: '200', description: 'ok' }])
  assertEquals(doc.schemas, ['Item'])
  assertEquals(doc.securitySchemes, [{ name: 'key', type: 'apiKey' }])
  assertEquals(parseApiSpecText('swagger: "2.0"\nbasePath: /x\npaths: {}')!.servers, ['/x'])
  assertEquals(parseApiSpecText('swagger: "2.0"\nhost: h\npaths: {}')!.servers, ['https://h'], 'no schemes → https')
})

Deno.test('anything that is not OpenAPI or Swagger is not a spec', () => {
  assertEquals(parseApiSpecText(undefined), null)
  assertEquals(parseApiSpecText('  '), null)
  assertEquals(parseApiSpecText('asyncapi: 2.6.0\ninfo: { title: x }'), null)
  assertEquals(parseApiSpecText('{ not json'), null)
  assertEquals(parseApiSpecText('- a\n- b'), null)
})

Deno.test('operations group by first tag, in the document tag order, untagged last', () => {
  const groups = operationsByTag(parseApiSpecText(OPENAPI)!)
  assertEquals(groups.map((g) => [g.tag, g.operations.length]), [['orders', 2], ['admin', 1], ['', 1]])
  assertEquals(groups[0].description, 'Placing and reading orders')
  assertEquals(operationsByTag({ tags: [], operations: [{ tags: ['b'] }, { tags: ['a'] }] as never }).map((g) => g.tag), ['a', 'b'], 'undeclared tags alphabetical')
})

Deno.test('catalog-info declares the spec: $text relative to the descriptor, URLs and inline text; other API types are not OpenAPI', () => {
  const info = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata: { name: orders }
---
kind: API
metadata: { name: orders-api }
spec:
  type: openapi
  definition:
    $text: ./api/openapi.yaml
---
kind: API
metadata: { name: orders-events }
spec:
  type: asyncapi
  definition:
    $text: ./api/asyncapi.yaml
---
kind: API
metadata: { name: remote }
spec:
  definition: https://specs.example/orders.json
---
kind: API
metadata: { name: inline }
spec:
  type: openapi
  definition: |
    openapi: 3.0.0
---
kind: API
metadata: { name: escape }
spec:
  definition:
    $text: ../../etc/openapi.yaml
---
: : not yaml : [
`
  assertEquals(declaredApiSpecs(info, 'svc/catalog-info.yaml'), [
    { name: 'orders-api', path: 'svc/api/openapi.yaml' },
    { name: 'remote', url: 'https://specs.example/orders.json' },
    { name: 'inline', inline: 'openapi: 3.0.0' },
  ])
  assertEquals(declaredApiSpecs(info)[0], { name: 'orders-api', path: 'api/openapi.yaml' })
})

Deno.test('repository paths resolve relative to the descriptor and never climb out', () => {
  assertEquals(resolveRepoPath('catalog-info.yaml', './api/openapi.yaml'), 'api/openapi.yaml')
  assertEquals(resolveRepoPath('apps/a/catalog-info.yaml', '../shared/openapi.yaml'), 'apps/shared/openapi.yaml')
  assertEquals(resolveRepoPath('apps/a/catalog-info.yaml', '/api/openapi.yaml'), 'api/openapi.yaml', 'absolute = repository root')
  assertEquals(resolveRepoPath('catalog-info.yaml', '../x.yaml'), null)
  assertEquals(resolveRepoPath('catalog-info.yaml', './'), null)
})

Deno.test('conventional spec files: the entity folder, then an api/ folder (anywhere), then shallow, OpenAPI before Swagger; fixtures and build output never', () => {
  const paths = [
    'README.md',
    'openapi.json',
    'docs/swagger.yaml',
    'api/openapi.yaml',
    'src/test/resources/openapi.yaml',
    'node_modules/x/openapi.json',
    'target/classes/openapi.yaml',
    'svc/api/openapi.yml',
    'svc/swagger.json',
    'svc/openapi.yaml',
  ]
  assertEquals(conventionalSpecPaths(paths), ['api/openapi.yaml', 'svc/api/openapi.yml', 'openapi.json', 'svc/openapi.yaml', 'docs/swagger.yaml', 'svc/swagger.json'])
  assertEquals(conventionalSpecPaths(paths, 'svc/').slice(0, 3), ['svc/api/openapi.yml', 'svc/openapi.yaml', 'svc/swagger.json'])
  assertEquals(conventionalSpecPaths(['a/api-spec.json', 'a/apispec.yaml']), ['a/api-spec.json', 'a/apispec.yaml'])
})

Deno.test('catalog-info is read from the entity folder first, then the root', () => {
  assertEquals(catalogInfoPathIn(['catalog-info.yaml', 'svc/catalog-info.yml'], 'svc'), 'svc/catalog-info.yml')
  assertEquals(catalogInfoPathIn(['catalog-info.yaml'], 'svc'), 'catalog-info.yaml')
  assertEquals(catalogInfoPathIn(['x/catalog-info.yaml']), undefined)
})

Deno.test('the live Swagger UI path follows the framework the templates configure', () => {
  assertEquals(swaggerUiPath(['java', 'spring-boot']), '/swagger-ui.html')
  assertEquals(swaggerUiPath(['Quarkus']), '/q/swagger-ui')
  assertEquals(swaggerUiPath(['python', 'fastapi']), '/docs')
  assertEquals(swaggerUiPath(['express', 'go']), undefined)
})

Deno.test('the loader reads declared specs first (inline, then files), skips URLs, then at most max conventional files not already declared', () => {
  const declared = [
    { name: 'remote', url: 'https://specs.example/x.json' },
    { name: 'orders-api', path: 'api/openapi.yaml' },
    { name: 'inline', inline: 'openapi: 3.0.0' },
  ]
  const paths = ['api/openapi.yaml', 'openapi.json', 'docs/swagger.yaml', 'a/openapi.yaml', 'b/openapi.yaml', 'c/openapi.yaml']
  assertEquals(specCandidates(declared, paths, '', 2), [
    { kind: 'path', path: 'api/openapi.yaml', declared: true, name: 'orders-api' },
    { kind: 'inline', text: 'openapi: 3.0.0', name: 'inline' },
    { kind: 'path', path: 'openapi.json', declared: false },
    { kind: 'path', path: 'a/openapi.yaml', declared: false },
  ])
  assertEquals(specCandidates([], ['api/openapi.yaml']), [{ kind: 'path', path: 'api/openapi.yaml', declared: false }])
})

Deno.test('the entity drawer highlights the spec on Overview and gives it an API tab beside Overview', async () => {
  const drawer = await Deno.readTextFile(new URL('../routes/_catalog-browse.tsx', import.meta.url))
  assert(/useRepoApiSpec\(enriched, giteaPublic, wantsSpec\)/.test(drawer), 'the drawer reads the repository spec')
  assert(/\{ id: 'overview', label: 'Overview' \},\s*\{[^}]*?id: 'api',\s*label: 'API',\s*hidden: !specDoc/.test(drawer), 'API is the tab after Overview, shown when there is a spec')
  assert(/\{specDoc \? <ApiSpecHighlight /.test(drawer), 'Overview highlights it')
  assert(/active === 'api' \? \(\s*<ApiSpecTab /.test(drawer), 'the API tab renders it')
  const docs = await Deno.readTextFile(new URL('./catalog-docs.ts', import.meta.url))
  assert(/specCandidates\(declared, paths, src\.dir, MAX_SPEC_CANDIDATES\)/.test(docs), 'the loader reads in the tested order')
})
