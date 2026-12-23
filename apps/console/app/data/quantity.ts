/** Kubernetes resource quantities, parsed. No imports: safe to load in tests. */

/** Parse a Kubernetes CPU quantity to cores. */
export function parseCpu(q?: string): number {
  if (!q) return 0
  if (q.endsWith('n')) return parseInt(q, 10) / 1e9
  if (q.endsWith('u')) return parseInt(q, 10) / 1e6
  if (q.endsWith('m')) return parseInt(q, 10) / 1e3
  const n = parseFloat(q)
  return Number.isFinite(n) ? n : 0
}

const MEM_UNITS: Record<string, number> = {
  '': 1,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  Pi: 1024 ** 5,
}

/** Parse a Kubernetes memory/storage quantity to bytes. */
export function parseBytes(q?: string): number {
  if (!q) return 0
  const m = /^([0-9.]+)\s*([A-Za-z]*)$/.exec(q.trim())
  if (!m) return 0
  const n = parseFloat(m[1])
  const unit = MEM_UNITS[m[2]] ?? 1
  return Number.isFinite(n) ? n * unit : 0
}
