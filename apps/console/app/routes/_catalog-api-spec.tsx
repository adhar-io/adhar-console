import { useState } from 'react'
import { Badge, Card, CardBody, CardHeader, EmptyState, Skeleton } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { type ApiSpecDoc, type ApiSpecOperation, operationsByTag, specFormatLabel } from '~/data/catalog-api-spec.ts'
import type { RepoApiSpec } from '~/data/catalog-docs.ts'

/**
 * The service catalog's API specification: a highlight on the entity's
 * Overview and the API tab, drawn from the OpenAPI / Swagger document the
 * service's repository ships (`loadRepoApiSpec`) or, for an API entity, the
 * definition it carries. Rendered by the console itself — most services serve
 * no Swagger UI of their own — with a link to the live one where the framework
 * serves it (springdoc, Quarkus, FastAPI).
 */

const METHOD_TONE: Record<string, string> = {
  GET: 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  POST: 'bg-brand-500/10 text-brand-700 dark:text-brand-300',
  PUT: 'bg-amber-50 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300',
  PATCH: 'bg-violet-50 dark:bg-violet-500/10 text-violet-700 dark:text-violet-300',
  DELETE: 'bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300',
}

function MethodChip({ method }: { method: string }) {
  return (
    <span className={cn('inline-flex w-16 shrink-0 justify-center rounded px-1 py-0.5 font-mono text-[10px] font-bold', METHOD_TONE[method] ?? 'bg-surface-sunken text-content-muted')}>
      {method}
    </span>
  )
}

/** Where a person can act on the spec: live Swagger UI, the file, the raw download, the designer. */
export interface ApiSpecLinks {
  /** The running service's own Swagger UI, when its framework serves one and it has a public route. */
  swaggerUi?: string
  fileUrl?: string
  rawUrl?: string
}

function LinkRow({ links, compact = false }: { links: ApiSpecLinks; compact?: boolean }) {
  const cls = 'inline-flex min-h-8 items-center gap-1 rounded-md border border-edge-default bg-surface-raised px-2.5 text-[12px] font-medium text-content hover:border-edge-strong hover:bg-surface-sunken'
  return (
    <div className="flex flex-wrap items-center gap-2">
      {links.swaggerUi ? <a className={cn(cls, 'border-brand-300 text-brand-700 dark:border-brand-500/40 dark:text-brand-300')} href={links.swaggerUi} target="_blank" rel="noreferrer">Try it in Swagger UI ↗</a> : null}
      {links.fileUrl ? <a className={cls} href={links.fileUrl} target="_blank" rel="noreferrer">Open spec file ↗</a> : null}
      {links.rawUrl && !compact ? <a className={cls} href={links.rawUrl} target="_blank" rel="noreferrer" download>Download</a> : null}
      {!compact ? <a className={cls} href="/design?section=api-schemas">Design → API &amp; Schemas</a> : null}
    </div>
  )
}

/**
 * The Overview's highlight: that the service HAS a contract, what it is, and
 * the way into it — above the fold, because it is the first thing a consumer
 * of a service wants.
 */
export function ApiSpecHighlight({ spec, doc, links, onOpen }: { spec?: RepoApiSpec; doc: ApiSpecDoc; links: ApiSpecLinks; onOpen(): void }) {
  const deprecated = doc.operations.filter((o) => o.deprecated).length
  return (
    <section aria-label="API specification" className="rounded-xl border border-brand-200 bg-gradient-to-br from-brand-50/70 to-surface-raised px-5 py-4 dark:border-brand-500/30 dark:from-brand-500/10">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[10px] font-semibold uppercase tracking-[0.12em] text-content-subtle">API specification</h3>
            <Badge tone="brand">{specFormatLabel(doc)}</Badge>
            {spec && !spec.declared ? <Badge tone="amber">not declared in catalog-info</Badge> : null}
          </div>
          <div className="truncate text-sm font-semibold text-content">
            {doc.title ?? spec?.apiName ?? 'API'}
            {doc.version ? <span className="ml-1.5 font-mono text-[12px] font-normal text-content-muted">v{doc.version}</span> : null}
          </div>
          <div className="text-[12px] text-content-muted">
            {doc.operations.length} {doc.operations.length === 1 ? 'operation' : 'operations'}
            {doc.schemas.length ? ` · ${doc.schemas.length} schemas` : ''}
            {deprecated ? ` · ${deprecated} deprecated` : ''}
            {spec?.path ? <> · <span className="font-mono">{spec.path}</span></> : null}
          </div>
        </div>
        <button type="button" onClick={onOpen} className="inline-flex min-h-8 items-center rounded-md bg-brand-600 px-3 text-[12px] font-semibold text-white hover:bg-brand-700">
          View API →
        </button>
      </div>
      {doc.operations.length ? (
        <ul className="mt-3 flex flex-wrap gap-1.5">
          {doc.operations.slice(0, 6).map((op) => (
            <li key={`${op.method} ${op.path}`} className="inline-flex items-center gap-1.5 rounded-md bg-surface-raised px-1.5 py-1 ring-1 ring-edge-subtle">
              <MethodChip method={op.method} />
              <code className="font-mono text-[11px] text-content">{op.path}</code>
            </li>
          ))}
          {doc.operations.length > 6 ? <li className="self-center text-[11px] text-content-subtle">+{doc.operations.length - 6} more</li> : null}
        </ul>
      ) : null}
      {links.swaggerUi || links.fileUrl ? <div className="mt-3"><LinkRow links={links} compact /></div> : null}
    </section>
  )
}

/** The API tab: the whole contract, Swagger-UI style, grouped by tag. */
export function ApiSpecTab({ spec, doc, links, loading, error }: { spec?: RepoApiSpec; doc?: ApiSpecDoc | null; links: ApiSpecLinks; loading?: boolean; error?: unknown }) {
  const [q, setQ] = useState('')
  if (loading && !doc) {
    return (
      <div className="space-y-2" aria-busy="true">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    )
  }
  if (!doc) {
    return (
      <EmptyState
        title={error ? 'Could not read the API specification' : 'No API specification found'}
        description={error
          ? (error instanceof Error ? error.message : String(error))
          : 'Commit the contract as api/openapi.yaml and declare it in catalog-info.yaml as a kind: API whose spec.definition is { $text: ./api/openapi.yaml } — every Adhar service template does. The catalog reads it from the repository.'}
      />
    )
  }
  const needle = q.trim().toLowerCase()
  const match = (o: ApiSpecOperation) =>
    !needle || `${o.method} ${o.path} ${o.summary ?? ''} ${o.operationId ?? ''} ${o.tags.join(' ')}`.toLowerCase().includes(needle)
  const groups = operationsByTag({ tags: doc.tags, operations: doc.operations.filter(match) })
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-semibold text-content">{doc.title ?? spec?.apiName ?? 'API'}</h3>
                {doc.version ? <span className="font-mono text-[12px] text-content-muted">v{doc.version}</span> : null}
                <Badge tone="brand">{specFormatLabel(doc)}</Badge>
              </div>
              {spec?.path
                ? <div className="text-[11px] text-content-subtle">From <span className="font-mono">{spec.path}</span> on <span className="font-mono">{spec.ref}</span>{spec.declared ? ', declared in catalog-info.yaml' : ', found by its file name (declare it in catalog-info.yaml)'}</div>
                : spec ? <div className="text-[11px] text-content-subtle">Inline in catalog-info.yaml</div> : null}
            </div>
            <LinkRow links={links} />
          </div>
        </CardHeader>
        <CardBody className="space-y-3">
          {doc.description ? <p className="whitespace-pre-line text-[13px] text-content-muted">{doc.description}</p> : null}
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-[12px] sm:grid-cols-2">
            <div>
              <dt className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Servers</dt>
              <dd className="mt-1 flex flex-wrap gap-1">
                {doc.servers.length ? doc.servers.map((s) => <code key={s} className="rounded bg-surface-sunken px-1.5 py-0.5 text-[11px] text-content-muted">{s}</code>) : <span className="text-content-subtle">none declared</span>}
              </dd>
            </div>
            <div>
              <dt className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Security</dt>
              <dd className="mt-1 flex flex-wrap gap-1">
                {doc.securitySchemes.length ? doc.securitySchemes.map((s) => <Badge key={s.name} tone="slate">{s.name} · {s.type}</Badge>) : <span className="text-content-subtle">none declared</span>}
              </dd>
            </div>
          </dl>
        </CardBody>
      </Card>

      <div className="flex items-center justify-between gap-3">
        <h4 className="text-sm font-semibold text-content">
          Operations <span className="font-normal text-content-muted">· {doc.operations.length}</span>
        </h4>
        <input
          aria-label="Filter operations"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Filter by path, method, tag…"
          className="h-8 w-56 rounded-md border border-edge-default bg-surface-raised px-2.5 text-[12px] focus:outline-none"
        />
      </div>
      {groups.length === 0
        ? <p className="text-[12px] text-content-muted">{doc.operations.length ? 'Nothing matches the filter.' : 'The document declares no operations.'}</p>
        : groups.map((g) => (
          <section key={g.tag || '(untagged)'} className="space-y-1.5" aria-label={g.tag || 'Untagged operations'}>
            <div className="flex items-baseline gap-2">
              <h5 className="text-[12px] font-semibold text-content">{g.tag || 'Untagged'}</h5>
              {g.description ? <span className="truncate text-[11px] text-content-subtle">{g.description}</span> : null}
            </div>
            <ul className="divide-y divide-edge-subtle overflow-hidden rounded-lg border border-edge-subtle bg-surface-raised">
              {g.operations.map((op) => <OperationRow key={`${op.method} ${op.path}`} op={op} />)}
            </ul>
          </section>
        ))}

      {doc.schemas.length ? (
        <div>
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Schemas · {doc.schemas.length}</div>
          <div className="flex flex-wrap gap-1">
            {doc.schemas.map((s) => <span key={s} className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[10px] text-content-muted">{s}</span>)}
          </div>
        </div>
      ) : null}
    </div>
  )
}

function OperationRow({ op }: { op: ApiSpecOperation }) {
  return (
    <li>
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center gap-2 px-2.5 py-1.5 hover:bg-surface-sunken">
          <MethodChip method={op.method} />
          <code className={cn('truncate font-mono text-[12px] text-content', op.deprecated && 'line-through opacity-70')}>{op.path}</code>
          {op.deprecated ? <Badge tone="amber">deprecated</Badge> : null}
          {op.security.length ? <span title={`Requires ${op.security.join(', ')}`} className="text-[11px] text-content-subtle">🔒</span> : null}
          {op.summary ? <span className="ml-auto hidden truncate text-[11px] text-content-muted sm:inline">{op.summary}</span> : null}
        </summary>
        <div className="space-y-3 border-t border-edge-subtle bg-surface-canvas px-3 py-2.5 text-[12px]">
          {op.description ? <p className="whitespace-pre-line text-content-muted">{op.description}</p> : null}
          {op.operationId ? <div className="text-content-subtle">operationId <code className="font-mono text-content">{op.operationId}</code></div> : null}
          {op.parameters.length ? (
            <table className="w-full text-left">
              <thead>
                <tr className="text-[10px] uppercase tracking-wider text-content-subtle">
                  <th className="py-1 pr-3 font-semibold">Parameter</th>
                  <th className="py-1 pr-3 font-semibold">In</th>
                  <th className="py-1 pr-3 font-semibold">Type</th>
                  <th className="py-1 font-semibold">Description</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-edge-subtle">
                {op.parameters.map((p) => (
                  <tr key={`${p.in}:${p.name}`}>
                    <td className="py-1 pr-3 font-mono text-content">{p.name}{p.required ? <span className="text-rose-600"> *</span> : null}</td>
                    <td className="py-1 pr-3 text-content-muted">{p.in}</td>
                    <td className="py-1 pr-3 font-mono text-content-muted">{p.type ?? '—'}</td>
                    <td className="py-1 text-content-muted">{p.description ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          {op.requestBody.length ? (
            <div className="text-content-muted">Request body: {op.requestBody.map((m) => <code key={m} className="mr-1 rounded bg-surface-sunken px-1 font-mono text-[11px]">{m}</code>)}</div>
          ) : null}
          {op.responses.length ? (
            <ul className="space-y-0.5">
              {op.responses.map((r) => (
                <li key={r.code} className="flex gap-2">
                  <code className={cn('w-12 shrink-0 font-mono font-semibold', /^2/.test(r.code) ? 'text-emerald-700 dark:text-emerald-300' : /^[45]/.test(r.code) ? 'text-rose-700 dark:text-rose-300' : 'text-content-muted')}>{r.code}</code>
                  <span className="text-content-muted">{r.description ?? ''}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </details>
    </li>
  )
}
