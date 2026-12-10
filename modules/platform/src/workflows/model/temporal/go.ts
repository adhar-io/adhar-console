/**
 * The few Go standard-library readers the durable validator depends on,
 * reproduced exactly (design 0029 §7.7: `validate.ts` agrees with the Go
 * `Validate` on every shared vector). They differ from JavaScript's own in
 * ways that change a verdict: `parseInt('5m')` is 5 where Go's `strconv.Atoi`
 * refuses it, `parseFloat('1x')` is 1 where `strconv.ParseFloat` refuses it,
 * and a Go duration (`1h30m`, `1.5h`, `300ms`) has no JavaScript reader at
 * all. Pure: `go_test.ts`.
 */

/** Go's `strconv.Atoi` for a 64-bit int: an optional sign and decimal digits, nothing else. */
export function atoi(s: string): number | undefined {
  if (!/^[+-]?\d+$/.test(s)) return undefined
  const n = Number(s)
  // Beyond int64 Go answers "value out of range".
  if (!Number.isSafeInteger(n) && Math.abs(n) >= 9.223372036854776e18) return undefined
  return n
}

/** Go's `strconv.ParseFloat(s, 64)` for the spellings a document uses (decimal, exponent, Inf, NaN). */
export function parseGoFloat(s: string): number | undefined {
  if (/^[+-]?(inf|infinity)$/i.test(s)) return s.startsWith('-') ? -Infinity : Infinity
  if (/^[+-]?nan$/i.test(s)) return NaN
  if (!/^[+-]?(\d+(_\d+)*\.?(\d+(_\d+)*)?|\.\d+(_\d+)*)([eE][+-]?\d+)?$/.test(s) || s.includes('_')) return undefined
  return Number(s)
}

const UNITS: Readonly<Record<string, number>> = {
  ns: 1,
  us: 1e3,
  'µs': 1e3, // U+00B5
  'μs': 1e3, // U+03BC
  ms: 1e6,
  s: 1e9,
  m: 60e9,
  h: 3600e9,
}

const MAX_DURATION = 9223372036854775807

/**
 * Go's `time.ParseDuration`: a signed sequence of decimal numbers, each with
 * an optional fraction and a unit (`300ms`, `-1.5h`, `2h45m`), or `0`.
 * Returns nanoseconds, or an error in Go's words.
 */
export function parseGoDuration(s: string): { ns: number } | { error: string } {
  const orig = s
  const bad = (why = 'invalid duration') => ({ error: `time: ${why} ${JSON.stringify(orig)}` })
  let neg = false
  if (s !== '' && (s[0] === '-' || s[0] === '+')) {
    neg = s[0] === '-'
    s = s.slice(1)
  }
  if (s === '0') return { ns: 0 }
  if (s === '') return bad()
  let total = 0
  while (s !== '') {
    const m = /^(\d*)(\.(\d*))?/.exec(s)!
    const whole = m[1]
    const frac = m[3] ?? ''
    if (whole === '' && frac === '') return bad()
    if (m[2] !== undefined && whole === '' && frac === '') return bad()
    s = s.slice(m[0].length)
    const u = /^[^\d.]*/.exec(s)![0]
    if (u === '') return bad('missing unit in duration')
    const unit = UNITS[u]
    if (unit === undefined) return { error: `time: unknown unit ${JSON.stringify(u)} in duration ${JSON.stringify(orig)}` }
    s = s.slice(u.length)
    const v = Number(whole || '0') * unit + (frac ? Number(`0.${frac}`) * unit : 0)
    total += v
    if (total > MAX_DURATION) return bad()
  }
  return { ns: neg ? -total : total }
}

/** Seconds → nanoseconds, for comparing with `parseGoDuration`. */
export const SECOND = 1e9

/**
 * An Argo duration (`durable.argoDuration`): a Go duration, or a bare number
 * of seconds (Argo's default unit); empty is zero. A bare NEGATIVE number is
 * accepted here as Go accepts it; the callers refuse what must be positive.
 */
export function argoDuration(s: string): { ns: number } | { error: string } {
  if (s === '') return { ns: 0 }
  const n = atoi(s)
  if (n !== undefined) return { ns: n * SECOND }
  const d = parseGoDuration(s)
  if ('error' in d) return { error: `${JSON.stringify(s)} is not a duration` }
  if (d.ns < 0) return { error: `${JSON.stringify(s)} is negative` }
  return d
}

/** `durable.positiveDuration`: a Go duration above zero. */
export function positiveDuration(s: string): { ns: number } | { error: string } {
  const d = parseGoDuration(s)
  if ('error' in d || d.ns <= 0) return { error: `${JSON.stringify(s)} is not a positive duration` }
  return d
}

/** Go's `%v` of a string slice: `[a b c]`. */
export const goList = (xs: readonly string[]): string => `[${xs.join(' ')}]`
