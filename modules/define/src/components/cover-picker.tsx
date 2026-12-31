import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button, Field, Input, Modal, Tabs, usePlaneWorkspace, useToast, useToolPublicUrl } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { SettingsCard, SettingsIcon } from './settings-kit.tsx'
import type { plane } from '@adhar/api-clients'
import { planeError, useUpdateProject } from '../data/plane.ts'
import { coverImageUrl, type PlaneProjectVisual } from '../data/project-cover.ts'
import { COVER_H, COVER_W, coverSize, coverSource, cropRect, GALLERY, galleryUrl, linkProblem, MAX_COVER_CHARS } from '../data/cover-gallery.ts'

/**
 * The project's cover (background) picture, as in Plane: pick one from the
 * gallery, upload a picture, or link to one. The choice is written to
 * Plane's `cover_image`, so Plane shows the same cover.
 */

type Tab = 'gallery' | 'upload' | 'link'

/** Gallery swatches — also used inline by the new-project form. */
export function CoverGallery({ value, onPick, compact }: { value?: string | null; onPick(url: string): void; compact?: boolean }) {
  const list = compact ? GALLERY.slice(0, 7) : GALLERY
  return (
    <div role="radiogroup" aria-label="Cover" className={cn('grid gap-2', compact ? 'grid-cols-4 sm:grid-cols-7' : 'grid-cols-2 sm:grid-cols-4')}>
      {list.map((g) => {
        const url = galleryUrl(g)
        const on = value === url
        return (
          <button
            key={g.id}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={g.name}
            title={g.name}
            onClick={() => onPick(url)}
            className={cn('relative aspect-[16/6] overflow-hidden rounded-lg outline-none ring-2 ring-offset-2 ring-offset-surface-raised transition-shadow focus-visible:ring-brand-400', on ? 'ring-brand-500' : 'ring-transparent hover:ring-edge-strong')}
          >
            <img src={url} alt="" className="absolute inset-0 h-full w-full object-cover" />
            {compact ? null : <span className="absolute bottom-1 left-2 text-[10px] font-medium text-white/90">{g.name}</span>}
          </button>
        )
      })}
    </div>
  )
}

/** Crop to the cover shape and compress until the `data:` URL is small enough to keep in Plane. */
async function fileToCover(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('Choose a picture (PNG, JPEG, WebP or GIF).')
  const bmp = await createImageBitmap(file).catch(() => {
    throw new Error('That picture could not be read.')
  })
  const { w, h } = coverSize(bmp.width, bmp.height)
  const c = cropRect(bmp.width, bmp.height, COVER_W, COVER_H)
  const canvas = document.createElement('canvas')
  let scale = 1
  // Lower the quality first, then the size, until it fits.
  for (let step = 0; step < 8; step++) {
    canvas.width = Math.max(1, Math.round(w * scale))
    canvas.height = Math.max(1, Math.round(h * scale))
    canvas.getContext('2d')!.drawImage(bmp, c.sx, c.sy, c.sw, c.sh, 0, 0, canvas.width, canvas.height)
    for (const q of [0.82, 0.7, 0.55, 0.42]) {
      let url = canvas.toDataURL('image/webp', q)
      // Safari answers PNG when it cannot write WebP.
      if (!url.startsWith('data:image/webp')) url = canvas.toDataURL('image/jpeg', q)
      if (url.length <= MAX_COVER_CHARS) return url
    }
    scale *= 0.8
  }
  throw new Error('That picture is too detailed to shrink into a cover. Try a simpler one, or link to it instead.')
}

export function CoverPickerModal({ current, onClose, onSave, saving }: { current?: string | null; onClose(): void; onSave(url: string): void; saving?: boolean }) {
  const toast = useToast()
  const start = coverSource(current)
  const [tab, setTab] = useState<Tab>(start.source === 'link' ? 'link' : start.source === 'upload' ? 'upload' : 'gallery')
  const [picked, setPicked] = useState<string>(current ?? '')
  const [link, setLink] = useState(start.source === 'link' ? current ?? '' : '')
  const [linkOk, setLinkOk] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const problem = link.trim() ? linkProblem(link) : null
  useEffect(() => setLinkOk(null), [link])

  const choose = async (f: File | undefined) => {
    if (!f) return
    setBusy(true)
    try {
      setPicked(await fileToCover(f))
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const value = tab === 'link' ? (problem || !link.trim() || linkOk === false ? '' : link.trim()) : picked
  const uploaded = picked.startsWith('data:image/') && coverSource(picked).source === 'upload'

  return (
    <Modal
      open
      onClose={saving ? () => {} : onClose}
      width="lg"
      title="Project cover"
      description="Shown on the project's card and in Plane."
      footer={
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="primary" loading={saving} disabled={!value || value === (current ?? '')} onClick={() => onSave(value)}>Use this cover</Button>
        </div>
      }
    >
      <Tabs
        ariaLabel="Cover source"
        value={tab}
        onChange={(t) => setTab(t as Tab)}
        tabs={[{ id: 'gallery', label: 'Gallery' }, { id: 'upload', label: 'Upload' }, { id: 'link', label: 'Link' }]}
      >
        {(id) =>
          id === 'gallery'
            ? <CoverGallery value={picked} onPick={setPicked} />
            : id === 'upload'
            ? (
              <div className="space-y-3">
                <div
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault()
                    void choose(e.dataTransfer.files?.[0])
                  }}
                  className="relative flex aspect-[16/6] items-center justify-center overflow-hidden rounded-xl border border-dashed border-edge-strong bg-surface-sunken"
                >
                  {uploaded
                    ? <img src={picked} alt="Chosen cover" className="absolute inset-0 h-full w-full object-cover" />
                    : <p className="px-6 text-center text-[13px] text-content-muted">Drop a picture here, or choose a file. It is cropped to the cover's shape.</p>}
                </div>
                <input ref={file} type="file" accept="image/*" hidden onChange={(e) => void choose(e.target.files?.[0])} />
                <div className="flex flex-wrap items-center gap-3">
                  <Button size="sm" loading={busy} onClick={() => file.current?.click()}>{uploaded ? 'Choose another picture' : 'Choose a picture'}</Button>
                  <p className="text-[12px] text-content-subtle">The picture is shrunk in your browser and kept in Plane with the project — wide photos work best.</p>
                </div>
              </div>
            )
            : (
              <div className="space-y-3">
                <Field label="Image address" error={problem ?? (linkOk === false ? 'No picture could be loaded from that address.' : undefined)}>
                  <Input value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://…" autoComplete="off" spellCheck={false} />
                </Field>
                {link.trim() && !problem
                  ? (
                    <div className="relative aspect-[16/6] overflow-hidden rounded-xl bg-surface-sunken">
                      <img key={link} src={link.trim()} alt="Cover preview" referrerPolicy="no-referrer" onLoad={() => setLinkOk(true)} onError={() => setLinkOk(false)} className={cn('absolute inset-0 h-full w-full object-cover', linkOk === false && 'hidden')} />
                    </div>
                  )
                  : null}
                <p className="text-[12px] text-content-subtle">The picture stays where it is hosted; if it moves, the cover falls back to the project's colour.</p>
              </div>
            )}
      </Tabs>
    </Modal>
  )
}

/** The cover block of the project's settings: preview, change, remove. */
export function ProjectCoverSection({ project }: { project: plane.Project }) {
  const update = useUpdateProject()
  const qc = useQueryClient()
  const slug = usePlaneWorkspace()
  const toast = useToast()
  const planeBase = useToolPublicUrl('plane')
  const [open, setOpen] = useState(false)
  const src = coverImageUrl(project, planeBase)
  const asset = !!(project as PlaneProjectVisual).cover_image_asset
  const where = coverSource(project.cover_image, asset)

  const save = (url: string | null, done: string) =>
    update.mutate({ id: project.id, patch: { cover_image: url } }, {
      onSuccess: (saved) => {
        qc.invalidateQueries({ queryKey: ['plane', 'project', slug, project.id] })
        setOpen(false)
        // Plane answers with the project it kept; an uploaded Plane asset outranks `cover_image`.
        const kept = (saved as plane.Project | undefined)?.cover_image ?? null
        if (saved && (kept ?? '') !== (url ?? '')) toast.error("Plane didn't keep the cover", { description: 'This Plane version does not accept a cover through its API. Set it in Plane instead.' })
        else if (url && (saved as PlaneProjectVisual | undefined)?.cover_image_asset) toast.info('Saved — but this project has a cover uploaded in Plane, which Plane shows first. Remove that one in Plane to see the new cover.')
        else toast.success(done)
      },
      onError: (e) => toast.error(planeError(e, "Couldn't save the cover.")),
    })

  return (
    <SettingsCard
      icon={<SettingsIcon.image />}
      title="Cover"
      description={`The picture across the top of the project's card. ${where.source === 'none' ? "There is none yet, so the card uses the project's colour." : where.source === 'gallery' ? `Now from the gallery: ${GALLERY.find((g) => g.id === where.galleryId)?.name}.` : where.source === 'upload' ? 'Now an uploaded picture.' : where.source === 'link' ? 'Now a linked picture.' : 'Now a picture uploaded in Plane.'}`}
      source="plane"
      footer={
        <>
          {where.source !== 'none' && where.source !== 'plane' ? <Button size="sm" variant="ghost" loading={update.isPending && !open} onClick={() => save(null, 'Cover removed')}>Remove</Button> : null}
          <Button size="sm" variant={where.source === 'none' ? 'primary' : 'secondary'} onClick={() => setOpen(true)}>{where.source === 'none' ? 'Choose a cover' : 'Change cover'}</Button>
        </>
      }
    >
      <div className={cn('relative overflow-hidden rounded-xl bg-surface-sunken', src ? 'aspect-[16/5]' : 'h-32')}>
        {src
          ? <img src={src} alt="" referrerPolicy="no-referrer" className="absolute inset-0 h-full w-full object-cover" />
          : (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-content-subtle">
              <SettingsIcon.image />
              <span className="text-[12.5px]">No cover yet</span>
            </div>
          )}
      </div>
      {open ? <CoverPickerModal current={project.cover_image} saving={update.isPending} onClose={() => setOpen(false)} onSave={(url) => save(url, 'Cover saved')} /> : null}
    </SettingsCard>
  )
}
