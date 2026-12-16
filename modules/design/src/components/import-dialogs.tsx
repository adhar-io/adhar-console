/**
 * Import by pasting or choosing a file — the one dialog every Design page
 * uses for text it can take in (Mermaid, Markdown, a JSON bundle, a spec).
 */

import { useEffect, useState, type ReactNode } from 'react'
import { Button, Modal } from '@adhar/shell-ui'
import { pickTextFile } from './export.ts'
import { Icon } from './ui-bits.tsx'

export function ImportTextModal({
  open,
  onClose,
  title,
  description,
  accept,
  placeholder,
  importLabel = 'Import',
  busy,
  check,
  onImport,
}: {
  open: boolean
  onClose(): void
  title: string
  description?: ReactNode
  /** File picker filter, e.g. `.mmd,.md`. */
  accept: string
  placeholder?: string
  importLabel?: string
  busy?: boolean
  /** What the text would import ("2 diagrams"), or why it cannot be read. */
  check(text: string, fileName: string): { ok: true; summary: string } | { ok: false; error: string }
  onImport(text: string, fileName: string): void
}) {
  const [text, setText] = useState('')
  const [fileName, setFileName] = useState('')
  useEffect(() => {
    if (open) {
      setText('')
      setFileName('')
    }
  }, [open])
  const verdict = text.trim() ? check(text, fileName) : null

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      width="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!verdict?.ok} loading={busy} onClick={() => onImport(text, fileName)}>{importLabel}</Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            leading={<Icon name="upload" />}
            onClick={async () => {
              const f = await pickTextFile(accept)
              if (!f) return
              setText(f.text)
              setFileName(f.name)
            }}
          >
            Choose file
          </Button>
          <span className="min-w-0 truncate text-xs text-content-muted">{fileName || `or paste below · ${accept.replace(/,/g, ' ')}`}</span>
        </div>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={12}
          spellCheck={false}
          placeholder={placeholder}
          aria-label="Content to import"
          className="block w-full resize-y rounded-md border border-edge-default bg-surface-raised px-3 py-2 font-mono text-[12.5px] leading-5 text-content placeholder:text-content-subtle focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/25"
        />
        {verdict ? (
          <p role="status" className={verdict.ok ? 'text-xs text-content-muted' : 'text-xs text-rose-700 dark:text-rose-300'}>
            {verdict.ok ? `Ready to import: ${verdict.summary}` : verdict.error}
          </p>
        ) : null}
      </div>
    </Modal>
  )
}

/* ───────────────────────── JSON bundle menu ───────────────────────── */

import { useToast } from '@adhar/shell-ui'
import { BUNDLE_LABEL, type BundleKind, bundleSummary, parseBundle } from '../data/interchange.ts'
import { exportBundle, useImportBundle } from '../data/bundle-store.ts'
import { downloadText } from './export.ts'
import { Menu, type MenuItem } from './ui-bits.tsx'

/**
 * A page's "Import / export" menu: the portable JSON file for its artefact
 * types (so a journey travels with its personas), plus the page's own formats.
 */
export function TransferMenu({
  kinds,
  importOnly,
  fileName,
  scope,
  exportItems = [],
  importItems = [],
  size = 'md',
}: {
  /** Types written to the export file. */
  kinds: BundleKind[]
  /** Narrow an import to one type; omit to take every type in the file. */
  importOnly?: BundleKind
  /** Export file name, without extension. */
  fileName: string
  /** Project / team the imported items are filed under. */
  scope?: { project?: string; team?: string }
  /** The page's other export formats (Markdown, SVG…). */
  exportItems?: MenuItem[]
  /** The page's other import sources. */
  importItems?: MenuItem[]
  size?: 'sm' | 'md'
}) {
  const toast = useToast()
  const importer = useImportBundle()
  const [open, setOpen] = useState(false)
  const what = importOnly ? BUNDLE_LABEL[importOnly][1] : 'design artefacts'

  const doExport = async () => {
    try {
      const { text, total } = await exportBundle(kinds)
      if (!total) return toast.info('Nothing to export yet')
      downloadText(text, `${fileName}.design.json`, 'application/json')
      toast.success(`Exported ${total} item${total === 1 ? '' : 's'}`)
    } catch (e) {
      toast.error('Could not export', { description: (e as Error).message })
    }
  }

  return (
    <>
      <Menu
        label="Import / export"
        size={size}
        icon={<Icon name="upload" />}
        items={[
          { label: 'Import JSON…', hint: '.design.json', onSelect: () => setOpen(true) },
          ...importItems,
          'separator',
          { label: 'Export JSON', hint: kinds.map((k) => BUNDLE_LABEL[k][1]).join(' + '), onSelect: () => void doExport() },
          ...exportItems,
        ]}
      />
      <ImportTextModal
        open={open}
        onClose={() => setOpen(false)}
        title={`Import ${what}`}
        description="A file exported from Adhar Design. Everything is added as new — nothing you have is overwritten."
        accept=".json"
        placeholder='{ "format": "adhar.design/v1", … }'
        busy={importer.busy}
        check={(text) => {
          const r = parseBundle(text, importOnly)
          return r.ok ? { ok: true, summary: bundleSummary(r.parts) } : r
        }}
        onImport={async (text) => {
          const r = parseBundle(text, importOnly)
          if (!r.ok) return
          const done = await importer.run(r.parts, scope)
          if (done.created) toast.success(`Imported ${done.created} item${done.created === 1 ? '' : 's'}`, done.failed ? { description: `${done.failed} could not be saved: ${done.error}` } : undefined)
          else toast.error('Nothing was imported', { description: done.error })
          if (done.created) setOpen(false)
        }}
      />
    </>
  )
}
