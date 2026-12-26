import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@adhar/utils'
import type { Wireframe, WireframeBlock, WireframeBlockType } from '../data/types.ts'
import { BlockShape, FrameCanvas, TOPBAR_H, VIEW_H, VIEW_W, Viewport } from './frame-canvas.tsx'

/**
 * Clickable prototype of one flow.
 *
 *   Play    — the screens at presentation size; buttons and links are
 *             hotspots that move between screens (clicking empty space flashes
 *             every hotspot, so people find them). ← / → step, Esc closes.
 *   Link    — every interactive block is outlined; click one to choose where it
 *             goes (next, previous, a named screen, or nowhere). Saved on the
 *             frame's blocks as `to`, so the prototype is part of the design.
 */

const INTERACTIVE: ReadonlySet<WireframeBlockType> = new Set<WireframeBlockType>([
  'button', 'link', 'dropdown', 'card', 'stat', 'list', 'tabs', 'navbar', 'sidebar', 'avatar', 'tag', 'search', 'image',
] as WireframeBlockType[])

const BACK = /\b(back|cancel|previous|prev|close)\b/i

/** Where a block goes when clicked: an explicit link, else buttons/links advance (Back/Cancel go back). */
export function hotspotTarget(b: WireframeBlock): string | null {
  if (b.to) return b.to === 'none' ? null : b.to
  if (b.type === 'button' || b.type === 'link') return BACK.test(b.label ?? '') ? 'prev' : 'next'
  return null
}

function resolve(to: string, index: number, frames: Wireframe[]): number | null {
  if (to === 'next') return index + 1 < frames.length ? index + 1 : null
  if (to === 'prev') return index > 0 ? index - 1 : null
  const i = frames.findIndex((f) => f.id === to)
  return i >= 0 ? i : null
}

export function PrototypePlayer({
  title,
  frames,
  startId,
  onClose,
  onSaveBlocks,
  onEdit,
}: {
  title: string
  frames: Wireframe[]
  startId?: string
  onClose(): void
  /** Persist a frame's blocks after its hotspot links change. */
  onSaveBlocks(frame: Wireframe, blocks: WireframeBlock[]): Promise<unknown>
  onEdit?(frame: Wireframe): void
}) {
  const [index, setIndex] = useState(() => Math.max(0, frames.findIndex((f) => f.id === startId)))
  const [mode, setMode] = useState<'play' | 'link'>('play')
  const [flash, setFlash] = useState(false)
  const [picking, setPicking] = useState<number | null>(null)
  // Local copy so a link change shows at once, before the store answers.
  const [local, setLocal] = useState<Record<string, WireframeBlock[]>>({})
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const frame = frames[Math.min(index, frames.length - 1)]
  const blocks = (frame && local[frame.id]) ?? frame?.blocks ?? []
  const go = useCallback((i: number | null) => {
    if (i === null || i < 0 || i >= frames.length) return
    setPicking(null)
    setIndex(i)
  }, [frames.length])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        if (picking !== null) setPicking(null)
        else onClose()
      } else if (e.key === 'ArrowRight') go(index + 1)
      else if (e.key === 'ArrowLeft') go(index - 1)
    }
    globalThis.addEventListener('keydown', onKey, true)
    return () => globalThis.removeEventListener('keydown', onKey, true)
  }, [go, index, onClose, picking])

  useEffect(() => () => globalThis.clearTimeout(flashTimer.current), [])

  const hotspots = useMemo(
    () => blocks.map((b, i) => ({ b, i, to: hotspotTarget(b) })).filter((h) => INTERACTIVE.has(h.b.type) && (mode === 'link' || h.to)),
    [blocks, mode],
  )

  if (!frame) return null

  const flashHotspots = () => {
    if (mode !== 'play') return
    setFlash(true)
    globalThis.clearTimeout(flashTimer.current)
    flashTimer.current = globalThis.setTimeout(() => setFlash(false), 700)
  }

  const setLink = (blockIndex: number, to: string | undefined) => {
    const next = blocks.map((b, i) => (i === blockIndex ? { ...b, to } : b))
    setLocal((m) => ({ ...m, [frame.id]: next }))
    setPicking(null)
    void onSaveBlocks(frame, next)
  }

  const label = (to: string | null) => {
    if (!to) return 'No link'
    if (to === 'next') return index + 1 < frames.length ? `Next · ${frames[index + 1].name}` : 'Next (end of flow)'
    if (to === 'prev') return index > 0 ? `Back · ${frames[index - 1].name}` : 'Back (start of flow)'
    return frames.find((f) => f.id === to)?.name ?? 'Missing screen'
  }

  const pct = (v: number, of: number) => `${(v / of) * 100}%`

  return createPortal(
    <div className="fixed inset-0 z-[60] flex flex-col bg-slate-950/90 text-white backdrop-blur-sm" role="dialog" aria-modal="true" aria-label={`Prototype: ${title}`}>
      {/* top bar */}
      <div className="flex flex-wrap items-center gap-3 border-b border-white/10 px-5 py-3">
        <div className="min-w-0">
          <div className="text-[11px] uppercase tracking-[0.08em] text-white/50">Prototype</div>
          <div className="truncate text-sm font-semibold">{title}</div>
        </div>
        <div className="mx-auto flex items-center rounded-lg bg-white/10 p-0.5 text-[12px]" role="tablist" aria-label="Mode">
          {(['play', 'link'] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              onClick={() => {
                setMode(m)
                setPicking(null)
              }}
              className={cn('inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition-colors', mode === m ? 'bg-white text-slate-900' : 'text-white/70 hover:text-white')}
            >
              {m === 'play' ? <PlayGlyph /> : <LinkGlyph />}
              {m === 'play' ? 'Play' : 'Link hotspots'}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          {onEdit ? (
            <button type="button" onClick={() => onEdit(frame)} className="rounded-lg px-3 py-1.5 text-[12px] font-medium text-white/80 hover:bg-white/10 hover:text-white">
              Edit this screen
            </button>
          ) : null}
          <button type="button" onClick={onClose} aria-label="Close prototype" title="Close (Esc)" className="flex h-8 w-8 items-center justify-center rounded-lg text-white/70 hover:bg-white/10 hover:text-white">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>
      </div>

      {/* stage */}
      <div className="flex min-h-0 flex-1 items-center justify-center gap-4 px-4 py-6">
        <NavButton dir="prev" disabled={index === 0} onClick={() => go(index - 1)} />
        <div className="relative w-full max-w-[min(1100px,calc((100dvh-15rem)*1.636))]">
          <div className="relative overflow-hidden rounded-xl bg-white shadow-2xl ring-1 ring-white/10" style={{ paddingBottom: pct(VIEW_H, VIEW_W) }} onClick={flashHotspots}>
            <svg key={frame.id} viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} preserveAspectRatio="xMidYMid meet" className="absolute inset-0 h-full w-full animate-[proto-in_180ms_ease-out]">
              <Viewport />
              {blocks.map((b, i) => <BlockShape key={i} block={b} />)}
            </svg>
            {hotspots.map(({ b, i, to }) => {
              const style = { left: pct(b.x, VIEW_W), top: pct(b.y + TOPBAR_H, VIEW_H), width: pct(b.w, VIEW_W), height: pct(b.h, VIEW_H) }
              const linked = !!to
              return (
                <button
                  key={i}
                  type="button"
                  title={mode === 'link' ? `${b.label || b.type} → ${label(to)}` : label(to)}
                  onClick={(e) => {
                    e.stopPropagation()
                    if (mode === 'link') setPicking(picking === i ? null : i)
                    else if (to) go(resolve(to, index, frames))
                  }}
                  className={cn(
                    'absolute rounded-md transition-all',
                    mode === 'link'
                      ? cn('ring-2 ring-inset', linked ? 'bg-brand-500/15 ring-brand-500' : 'bg-amber-400/10 ring-amber-400/80', picking === i && 'bg-brand-500/25')
                      : cn('cursor-pointer hover:bg-brand-500/10 hover:ring-2 hover:ring-inset hover:ring-brand-500/60', flash && 'bg-brand-500/20 ring-2 ring-inset ring-brand-500'),
                  )}
                  style={style}
                />
              )
            })}
            {mode === 'link' && picking !== null && blocks[picking] ? (
              <LinkPicker
                anchor={blocks[picking]}
                current={blocks[picking].to}
                frames={frames}
                index={index}
                onPick={(to) => setLink(picking, to)}
                onClose={() => setPicking(null)}
              />
            ) : null}
          </div>
          <div className="mt-3 flex items-center justify-between text-[12px] text-white/60">
            <span>
              <span className="font-semibold text-white">{frame.name}</span> · step {index + 1} of {frames.length}
            </span>
            <span>
              {mode === 'play'
                ? hotspots.length ? `${hotspots.length} hotspot${hotspots.length === 1 ? '' : 's'} · click empty space to reveal them` : 'No hotspots on this screen — add links in Link hotspots'
                : 'Click an outlined block to choose where it goes'}
            </span>
          </div>
        </div>
        <NavButton dir="next" disabled={index >= frames.length - 1} onClick={() => go(index + 1)} />
      </div>

      {/* filmstrip */}
      <div className="flex gap-3 overflow-x-auto border-t border-white/10 px-5 py-3">
        {frames.map((f, i) => (
          <button
            key={f.id}
            type="button"
            onClick={() => go(i)}
            aria-current={i === index ? 'step' : undefined}
            className={cn('w-40 shrink-0 rounded-lg p-1.5 text-left transition-colors', i === index ? 'bg-white/15 ring-2 ring-brand-400' : 'hover:bg-white/10')}
          >
            <div className="pointer-events-none overflow-hidden rounded-md bg-white">
              <FrameCanvas blocks={local[f.id] ?? f.blocks} />
            </div>
            <div className="mt-1 truncate text-[11px] text-white/80">
              <span className="text-white/50">{i + 1}.</span> {f.name}
            </div>
          </button>
        ))}
      </div>
      <style>{'@keyframes proto-in{from{opacity:.4;transform:translateX(8px)}to{opacity:1;transform:none}}'}</style>
    </div>,
    document.body,
  )
}

function LinkPicker({
  anchor,
  current,
  frames,
  index,
  onPick,
  onClose,
}: {
  anchor: WireframeBlock
  current?: string
  frames: Wireframe[]
  index: number
  onPick(to: string | undefined): void
  onClose(): void
}) {
  const left = Math.min(((anchor.x) / VIEW_W) * 100, 62)
  const top = ((anchor.y + TOPBAR_H + anchor.h) / VIEW_H) * 100
  const opt = (value: string | undefined, text: string, hint?: string) => {
    const on = (current ?? undefined) === value
    return (
      <button
        key={value ?? 'auto'}
        type="button"
        onClick={() => onPick(value)}
        className={cn('flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12.5px] hover:bg-slate-100', on ? 'font-semibold text-brand-700' : 'text-slate-800')}
      >
        <span className="w-3">{on ? '✓' : ''}</span>
        <span className="min-w-0 flex-1 truncate">{text}</span>
        {hint ? <span className="shrink-0 text-[10.5px] text-slate-400">{hint}</span> : null}
      </button>
    )
  }
  return (
    <div
      className="absolute z-10 w-64 rounded-lg border border-slate-200 bg-white p-1 text-slate-900 shadow-xl"
      style={{ left: `${left}%`, top: `min(${top}%, calc(100% - 15rem))` }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center px-2.5 pb-1 pt-1.5 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-slate-400">
        On click, go to
        <button type="button" onClick={onClose} className="ml-auto text-slate-400 hover:text-slate-700" aria-label="Close">✕</button>
      </div>
      {opt(undefined, 'Automatic', anchor.type === 'button' || anchor.type === 'link' ? (BACK.test(anchor.label ?? '') ? 'back' : 'next') : 'none')}
      {opt('next', 'Next screen', index + 1 < frames.length ? frames[index + 1].name : 'end')}
      {opt('prev', 'Previous screen', index > 0 ? frames[index - 1].name : 'start')}
      <div className="my-1 border-t border-slate-100" />
      <div className="max-h-40 overflow-y-auto">
        {frames.map((f, i) => (i === index ? null : opt(f.id, f.name, `step ${i + 1}`)))}
      </div>
      <div className="my-1 border-t border-slate-100" />
      {opt('none', 'No link')}
    </div>
  )
}

function NavButton({ dir, disabled, onClick }: { dir: 'prev' | 'next'; disabled: boolean; onClick(): void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={dir === 'prev' ? 'Previous screen' : 'Next screen'}
      title={dir === 'prev' ? 'Previous (←)' : 'Next (→)'}
      className="hidden h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 disabled:opacity-25 sm:flex"
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d={dir === 'prev' ? 'm15 18-6-6 6-6' : 'm9 18 6-6-6-6'} />
      </svg>
    </button>
  )
}

export function PlayGlyph({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="M7 5v14l11-7z" /></svg>
  )
}

function LinkGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
      <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
    </svg>
  )
}
