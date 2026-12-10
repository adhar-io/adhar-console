/**
 * A CEL checker for the durable designer's level A (design 0029 §7.2, §7.7):
 * `when` is CEL over a CLOSED set of variables (`inputs`, `workflow`,
 * `tasks`, `item`), an HTTP step's `successCondition` CEL over `response`.
 *
 * It parses the whole CEL grammar (cel-spec `syntax.md`: the conditional,
 * the logical, relational and arithmetic operators, member and index access,
 * calls, lists, maps, message construction and every literal form) and
 * type-checks it the way cel-go's checker does with the environment
 * `durable.whenEnv` builds — cel-go's DEFAULTS, which matter here:
 *
 *   - equality and ordering are HOMOGENEOUS: `1 == 1.0`, `1 < 2u` and
 *     `inputs.x == 1` are refused (no cross-type numeric comparison, no
 *     heterogeneous equality); `null` equals only null and dyn;
 *   - lists and maps carry element types (`[1] == ['a']` is refused), a
 *     literal of mixed elements is a list of dyn;
 *   - a reference the environment does not declare is refused (there is no
 *     `now()`: nothing non-deterministic is in scope), as is a standard
 *     function over arguments it has no overload for;
 *   - a comprehension's predicate is a bool; for `when`, so is the result.
 *
 * Where the answer depends on a `dyn` value it accepts, as cel-go does.
 * `cel_test.ts` pins it against cel-go's own verdicts (recorded by running
 * the Go `CompileWhen`/`CompileSuccessCondition` over the same expressions).
 * No dependency: this is the "small CEL parser" §7.2 asks level A for.
 */

/** A CEL type, as the checker infers it. */
export type CelType =
  | { k: 'bool' | 'int' | 'uint' | 'double' | 'string' | 'bytes' | 'null' | 'type' | 'timestamp' | 'duration' | 'dyn' }
  | { k: 'list'; elem: CelType }
  | { k: 'map'; key: CelType; val: CelType }

export type CelEnv = Readonly<Record<string, CelType>>

const prim = (k: Exclude<CelType['k'], 'list' | 'map'>): CelType => ({ k })
const BOOL = prim('bool')
const INT = prim('int')
const UINT = prim('uint')
const DOUBLE = prim('double')
const STRING = prim('string')
const BYTES = prim('bytes')
const TYPE = prim('type')
const TIMESTAMP = prim('timestamp')
const DURATION = prim('duration')
const DYN = prim('dyn')
const listOf = (elem: CelType): CelType => ({ k: 'list', elem })
const mapOf = (key: CelType, val: CelType): CelType => ({ k: 'map', key, val })

/** The `when` environment (`durable.whenEnv`). */
export const WHEN_ENV: CelEnv = {
  inputs: mapOf(STRING, STRING),
  workflow: mapOf(STRING, DYN),
  tasks: mapOf(STRING, DYN),
  item: DYN,
}

/** An HTTP step's `successCondition` (`durable.CompileSuccessCondition`). */
export const RESPONSE_ENV: CelEnv = { response: mapOf(STRING, DYN) }

/** cel-go's spelling of a type: `int`, `list(string)`, `map(string, dyn)`. */
export function showType(t: CelType): string {
  if (t.k === 'list') return `list(${showType(t.elem)})`
  if (t.k === 'map') return `map(${showType(t.key)}, ${showType(t.val)})`
  return t.k
}

/** Whether two types can be the same type parameter (dyn unifies with anything). */
function unify(a: CelType, b: CelType): boolean {
  if (a.k === 'dyn' || b.k === 'dyn') return true
  if (a.k !== b.k) return false
  if (a.k === 'list' && b.k === 'list') return unify(a.elem, b.elem)
  if (a.k === 'map' && b.k === 'map') return unify(a.key, b.key) && unify(a.val, b.val)
  return true
}

/** The more specific of two unifying types. */
function join(a: CelType, b: CelType): CelType {
  if (a.k === 'dyn') return b
  if (b.k === 'dyn') return a
  if (a.k === 'list' && b.k === 'list') return listOf(join(a.elem, b.elem))
  if (a.k === 'map' && b.k === 'map') return mapOf(join(a.key, b.key), join(a.val, b.val))
  return a
}

/** The element type of a literal's items: their common type, or dyn when they differ. */
function common(ts: CelType[]): CelType {
  if (ts.length === 0) return DYN
  let out = ts[0]
  for (const t of ts.slice(1)) {
    if (!unify(out, t)) return DYN
    out = join(out, t)
  }
  return out
}

export class CelError extends Error {
  constructor(message: string, readonly offset: number) {
    super(message)
    this.name = 'CelError'
  }
}

/* ─────────────────────────── the lexer ─────────────────────────── */

type Tok =
  | { k: 'num'; t: 'int' | 'uint' | 'double'; at: number; text: string }
  | { k: 'str'; t: 'string' | 'bytes'; at: number; text: string }
  | { k: 'id'; v: string; at: number }
  | { k: 'op'; v: string; at: number }
  | { k: 'eof'; at: number }

const RESERVED = new Set(['as', 'break', 'const', 'continue', 'else', 'for', 'function', 'if', 'import', 'let', 'loop', 'package', 'namespace', 'return', 'var', 'void', 'while'])
const OPS = ['&&', '||', '==', '!=', '<=', '>=', '<', '>', '+', '-', '*', '/', '%', '!', '?', ':', '.', ',', '(', ')', '[', ']', '{', '}']

function lex(src: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  const err = (m: string, at = i): never => {
    throw new CelError(m, at)
  }
  while (i < src.length) {
    const c = src[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f') {
      i++
      continue
    }
    if (src.startsWith('//', i)) {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    const at = i
    // Strings and bytes, with the raw and triple-quoted forms.
    const sm = /^([bB]?[rR]?)('''|"""|'|")/.exec(src.slice(i))
    if (sm && (sm[1] !== '' || c === '"' || c === "'")) {
      const prefix = sm[1].toLowerCase()
      const q = sm[2]
      const raw = prefix.includes('r')
      let j = i + sm[0].length
      for (;;) {
        if (j >= src.length) err(`Syntax error: token recognition error at: '${src.slice(at)}'`, at)
        if (src.startsWith(q, j)) break
        if (q.length === 1 && (src[j] === '\n' || src[j] === '\r')) err(`Syntax error: token recognition error at: '${src.slice(at, j + 1)}'`, at)
        if (src[j] === '\\' && !raw) {
          const e = src[j + 1]
          if (e === undefined) err(`Syntax error: token recognition error at: '${src.slice(at)}'`, at)
          if ('abfnrtv\\?"\'`'.includes(e)) j += 2
          else if (e === 'x' && /^[0-9a-fA-F]{2}$/.test(src.slice(j + 2, j + 4))) j += 4
          else if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(j + 2, j + 6))) j += 6
          else if (e === 'U' && /^[0-9a-fA-F]{8}$/.test(src.slice(j + 2, j + 10))) j += 10
          else if (/^[0-3][0-7]{2}$/.test(src.slice(j + 1, j + 4))) j += 4
          else err(`Syntax error: token recognition error at: '${src.slice(at, j + 2)}'`, at)
          continue
        }
        j++
      }
      out.push({ k: 'str', t: prefix.includes('b') ? 'bytes' : 'string', at, text: src.slice(at, j + q.length) })
      i = j + q.length
      continue
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const rest = src.slice(i)
      const hex = /^0[xX][0-9a-fA-F]+[uU]?/.exec(rest)
      const dbl = /^(\d+\.\d+([eE][+-]?\d+)?|\d+[eE][+-]?\d+|\.\d+([eE][+-]?\d+)?)/.exec(rest)
      const int = /^\d+[uU]?/.exec(rest)
      const m = hex ?? dbl ?? int!
      const text = m[0]
      out.push({ k: 'num', t: /[uU]$/.test(text) ? 'uint' : dbl && !hex ? 'double' : 'int', at, text })
      // `1.0u`, `1e`, `0x`: the rest lexes as a name, which the parser reports.
      i += text.length
      continue
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!
      out.push({ k: 'id', v: m[0], at })
      i += m[0].length
      continue
    }
    const op = OPS.find((o) => src.startsWith(o, i))
    if (!op) err(`Syntax error: token recognition error at: '${c}'`)
    out.push({ k: 'op', v: op!, at })
    i += op!.length
  }
  out.push({ k: 'eof', at: src.length })
  return out
}

/* ─────────────────────────── the AST ─────────────────────────── */

type Node =
  | { e: 'lit'; t: 'bool' | 'int' | 'uint' | 'double' | 'string' | 'bytes' | 'null'; at: number }
  | { e: 'ident'; name: string; at: number; absolute?: boolean }
  | { e: 'select'; of: Node; field: string; at: number }
  | { e: 'index'; of: Node; key: Node; at: number }
  | { e: 'call'; fn: string; target?: Node; args: Node[]; at: number }
  | { e: 'list'; items: Node[]; at: number }
  | { e: 'map'; entries: Array<[Node, Node]>; at: number }
  | { e: 'struct'; type: string; fields: Array<[string, Node]>; at: number }
  | { e: 'op'; op: string; args: Node[]; at: number }

/* ─────────────────────────── the parser ─────────────────────────── */

/** What cel-go's grammar expects where an operand is missing. */
const OPERANDS = "{'[', '{', '(', '.', '-', '!', 'true', 'false', 'null', NUM_FLOAT, NUM_INT, NUM_UINT, STRING, BYTES, IDENTIFIER}"
const RELOPS = new Set(['<', '<=', '>=', '>', '==', '!=', 'in'])
const MAX_DEPTH = 250

class Parser {
  #i = 0
  #depth = 0
  constructor(readonly toks: Tok[]) {}
  get tok(): Tok {
    return this.toks[this.#i]
  }
  #err(m: string, at = this.tok.at): never {
    throw new CelError(m, at)
  }
  #isOp(v: string): boolean {
    return this.tok.k === 'op' && this.tok.v === v
  }
  #take(v: string): boolean {
    if (!this.#isOp(v)) return false
    this.#i++
    return true
  }
  #expect(v: string): void {
    if (this.#take(v)) return
    if (v === ')' && this.tok.k === 'eof') this.#err(`Syntax error: missing ')' at '<EOF>'`)
    this.#err(`Syntax error: mismatched input '${this.#show()}' expecting '${v}'`)
  }
  /** A token as ANTLR names it in cel-go's messages. */
  #show(): string {
    const t = this.tok
    return t.k === 'eof' ? '<EOF>' : t.k === 'op' || t.k === 'id' ? t.v : t.text
  }
  #operandExpected(): never {
    return this.#err(`Syntax error: mismatched input '${this.#show()}' expecting ${OPERANDS}`)
  }

  parse(): Node {
    const n = this.expr()
    if (this.tok.k !== 'eof') this.#err(`Syntax error: extraneous input '${this.#show()}' expecting <EOF>`)
    return n
  }

  expr(): Node {
    if (++this.#depth > MAX_DEPTH) this.#err('Syntax error: expression recursion limit exceeded')
    try {
      const at = this.tok.at
      const c = this.or()
      if (this.#take('?')) {
        const a = this.or()
        this.#expect(':')
        const b = this.expr()
        return { e: 'op', op: '?:', args: [c, a, b], at }
      }
      return c
    } finally {
      this.#depth--
    }
  }

  or(): Node {
    let l = this.and()
    while (this.#isOp('||')) {
      const at = this.tok.at
      this.#i++
      l = { e: 'op', op: '||', args: [l, this.and()], at }
    }
    return l
  }

  and(): Node {
    let l = this.relation()
    while (this.#isOp('&&')) {
      const at = this.tok.at
      this.#i++
      l = { e: 'op', op: '&&', args: [l, this.relation()], at }
    }
    return l
  }

  relation(): Node {
    let l = this.addition()
    for (;;) {
      const t = this.tok
      const op = t.k === 'op' && RELOPS.has(t.v) ? t.v : t.k === 'id' && t.v === 'in' ? 'in' : undefined
      if (!op) return l
      this.#i++
      l = { e: 'op', op, args: [l, this.addition()], at: t.at }
    }
  }

  addition(): Node {
    let l = this.multiplication()
    while (this.#isOp('+') || this.#isOp('-')) {
      const t = this.tok as { v: string; at: number }
      this.#i++
      l = { e: 'op', op: t.v, args: [l, this.multiplication()], at: t.at }
    }
    return l
  }

  multiplication(): Node {
    let l = this.unary()
    while (this.#isOp('*') || this.#isOp('/') || this.#isOp('%')) {
      const t = this.tok as { v: string; at: number }
      this.#i++
      l = { e: 'op', op: t.v, args: [l, this.unary()], at: t.at }
    }
    return l
  }

  unary(): Node {
    const at = this.tok.at
    if (this.#isOp('!') || this.#isOp('-')) {
      const op = (this.tok as { v: string }).v
      this.#i++
      if (++this.#depth > MAX_DEPTH) this.#err('Syntax error: expression recursion limit exceeded')
      try {
        // `-1` is a literal, not negation of one (so -9223372036854775808 is an int).
        const inner = this.unary()
        return { e: 'op', op: op === '!' ? '!_' : '-_', args: [inner], at }
      } finally {
        this.#depth--
      }
    }
    return this.member()
  }

  member(): Node {
    let n = this.primary()
    for (;;) {
      const at = this.tok.at
      if (this.#take('.')) {
        const t = this.tok
        if (t.k !== 'id') this.#err(`Syntax error: mismatched input '${this.#show()}' expecting IDENTIFIER`)
        this.#i++
        if (this.#isOp('(')) {
          // cel-go places a call at its parenthesis.
          const paren = this.tok.at
          this.#i++
          n = { e: 'call', fn: t.v, target: n, args: this.exprList(')'), at: paren }
        } else n = { e: 'select', of: n, field: t.v, at }
      } else if (this.#take('[')) {
        const key = this.expr()
        this.#expect(']')
        n = { e: 'index', of: n, key, at }
      } else return n
    }
  }

  exprList(close: string): Node[] {
    const out: Node[] = []
    if (this.#take(close)) return out
    for (;;) {
      out.push(this.expr())
      if (this.#take(close)) return out
      this.#expect(',')
      // A trailing comma is allowed in list and map literals only.
      if (close !== ')' && this.#take(close)) return out
    }
  }

  primary(): Node {
    const t = this.tok
    const at = t.at
    if (t.k === 'num') {
      this.#i++
      return { e: 'lit', t: t.t, at }
    }
    if (t.k === 'str') {
      this.#i++
      return { e: 'lit', t: t.t, at }
    }
    if (t.k === 'op' && t.v === '(') {
      this.#i++
      const n = this.expr()
      this.#expect(')')
      return n
    }
    if (t.k === 'op' && t.v === '[') {
      this.#i++
      return { e: 'list', items: this.exprList(']'), at }
    }
    if (t.k === 'op' && t.v === '{') {
      this.#i++
      const entries: Array<[Node, Node]> = []
      if (!this.#take('}')) {
        for (;;) {
          const k = this.expr()
          this.#expect(':')
          entries.push([k, this.expr()])
          if (this.#take('}')) break
          this.#expect(',')
          if (this.#take('}')) break
        }
      }
      return { e: 'map', entries, at }
    }
    const absolute = t.k === 'op' && t.v === '.'
    if (absolute) this.#i++
    const id = this.tok
    if (id.k !== 'id' || id.v === 'in') this.#operandExpected()
    this.#i++
    const name = (id as { v: string }).v
    if (name === 'true' || name === 'false') return { e: 'lit', t: 'bool', at }
    if (name === 'null') return { e: 'lit', t: 'null', at }
    if (RESERVED.has(name)) this.#err(`reserved identifier: ${name}`, at)
    if (this.#isOp('(')) {
      const paren = this.tok.at
      this.#i++
      return { e: 'call', fn: name, args: this.exprList(')'), at: paren }
    }
    // A qualified message name followed by `{` is message construction: `a.b.Msg{f: 1}`.
    let qualified = name
    let j = this.#i
    while (this.toks[j]?.k === 'op' && (this.toks[j] as { v: string }).v === '.' && this.toks[j + 1]?.k === 'id') j += 2
    if (this.toks[j]?.k === 'op' && (this.toks[j] as { v: string }).v === '{') {
      while (this.#i < j) {
        this.#i++
        qualified += `.${(this.tok as { v: string }).v}`
        this.#i++
      }
      const brace = this.tok.at
      this.#i++ // {
      const fields: Array<[string, Node]> = []
      if (!this.#take('}')) {
        for (;;) {
          const f = this.tok
          if (f.k !== 'id') this.#err(`Syntax error: mismatched input '${this.#show()}' expecting IDENTIFIER`)
          this.#i++
          this.#expect(':')
          fields.push([(f as { v: string }).v, this.expr()])
          if (this.#take('}')) break
          this.#expect(',')
          if (this.#take('}')) break
        }
      }
      return { e: 'struct', type: `${absolute ? '.' : ''}${qualified}`, fields, at: brace }
    }
    return { e: 'ident', name, at, absolute }
  }
}

/* ─────────────────────────── the checker ─────────────────────────── */

const TYPE_NAMES = new Set(['bool', 'int', 'uint', 'double', 'string', 'bytes', 'list', 'map', 'type', 'null_type', 'dyn'])
const MACROS = new Set(['all', 'exists', 'exists_one', 'map', 'filter'])
const ORDERED = new Set(['int', 'uint', 'double', 'string', 'bytes', 'bool', 'timestamp', 'duration'])
const TIMESTAMP_GETTERS = new Set(['getDate', 'getDayOfMonth', 'getDayOfWeek', 'getDayOfYear', 'getFullYear', 'getHours', 'getMilliseconds', 'getMinutes', 'getMonth', 'getSeconds'])
const DURATION_GETTERS = new Set(['getHours', 'getMilliseconds', 'getMinutes', 'getSeconds'])

/** Overloads of the standard library: argument kinds → result. A `*` matches any type. */
type Sig = { args: string[]; result: CelType }
const sig = (args: string[], result: CelType): Sig => ({ args, result })
const GLOBAL: Readonly<Record<string, Sig[]>> = {
  size: ['string', 'bytes', 'list', 'map'].map((a) => sig([a], INT)),
  int: ['int', 'uint', 'double', 'string', 'timestamp'].map((a) => sig([a], INT)),
  uint: ['int', 'uint', 'double', 'string'].map((a) => sig([a], UINT)),
  double: ['int', 'uint', 'double', 'string'].map((a) => sig([a], DOUBLE)),
  string: ['int', 'uint', 'double', 'string', 'bytes', 'bool', 'timestamp', 'duration'].map((a) => sig([a], STRING)),
  bytes: ['string', 'bytes'].map((a) => sig([a], BYTES)),
  bool: ['bool', 'string'].map((a) => sig([a], BOOL)),
  dyn: [sig(['*'], DYN)],
  type: [sig(['*'], TYPE)],
  duration: [sig(['string'], DURATION), sig(['duration'], DURATION)],
  timestamp: [sig(['string'], TIMESTAMP), sig(['int'], TIMESTAMP), sig(['timestamp'], TIMESTAMP)],
  matches: [sig(['string', 'string'], BOOL)],
}
const MEMBER: Readonly<Record<string, Sig[]>> = {
  size: ['string', 'bytes', 'list', 'map'].map((a) => sig([a], INT)),
  contains: [sig(['string', 'string'], BOOL)],
  startsWith: [sig(['string', 'string'], BOOL)],
  endsWith: [sig(['string', 'string'], BOOL)],
  matches: [sig(['string', 'string'], BOOL)],
}

const fitsKind = (t: CelType, kind: string) => kind === '*' || t.k === 'dyn' || t.k === kind

class Checker {
  constructor(readonly env: CelEnv) {}
  #err(m: string, at: number): never {
    throw new CelError(m, at)
  }

  /** A qualified name (`google.protobuf.Int32Value`) spelled as a select chain, or undefined. */
  #qualified(n: Node): string | undefined {
    if (n.e === 'ident') return n.name
    if (n.e === 'select') {
      const of = this.#qualified(n.of)
      return of === undefined ? undefined : `${of}.${n.field}`
    }
    return undefined
  }

  check(n: Node, scope: ReadonlyMap<string, CelType>): CelType {
    switch (n.e) {
      case 'lit':
        return prim(n.t)
      case 'ident': {
        if (!n.absolute && scope.has(n.name)) return scope.get(n.name)!
        const v = this.env[n.name]
        if (v) return v
        if (TYPE_NAMES.has(n.name)) return TYPE
        return this.#err(`undeclared reference to '${n.name}'`, n.at)
      }
      case 'select': {
        // The well-known protobuf types are declared, as cel-go declares them.
        const q = this.#qualified(n)
        if (q?.startsWith('google.protobuf.') && !(q.split('.')[0] in this.env) && !scope.has(q.split('.')[0])) return TYPE
        const of = this.check(n.of, scope)
        if (of.k === 'map') return of.val
        if (of.k === 'dyn') return DYN
        return this.#err(`type '${showType(of)}' does not support field selection`, n.at)
      }
      case 'index': {
        const of = this.check(n.of, scope)
        const key = this.check(n.key, scope)
        const no = () => this.#err(`found no matching overload for '_[_]' applied to '(${showType(of)}, ${showType(key)})'`, n.at)
        if (of.k === 'map') return unify(of.key, key) ? of.val : no()
        if (of.k === 'list') return key.k === 'int' || key.k === 'dyn' ? of.elem : no()
        if (of.k === 'dyn') return DYN
        return no()
      }
      case 'list':
        return listOf(common(n.items.map((i) => this.check(i, scope))))
      case 'map':
        return mapOf(common(n.entries.map(([k]) => this.check(k, scope))), common(n.entries.map(([, v]) => this.check(v, scope))))
      case 'struct':
        if (n.type.replace(/^\./, '').startsWith('google.protobuf.')) {
          for (const [, v] of n.fields) this.check(v, scope)
          return DYN
        }
        return this.#err(`undeclared reference to '${n.type}'`, n.at)
      case 'call':
        return this.call(n, scope)
      case 'op':
        return this.op(n, scope)
    }
  }

  call(n: Extract<Node, { e: 'call' }>, scope: ReadonlyMap<string, CelType>): CelType {
    if (n.target && MACROS.has(n.fn) && (n.args.length === 2 || (n.fn === 'map' && n.args.length === 3))) {
      const range = this.check(n.target, scope)
      if (range.k !== 'list' && range.k !== 'map' && range.k !== 'dyn') {
        this.#err(`expression of type '${showType(range)}' cannot be range of a comprehension (must be list, map, or dynamic)`, n.target.at)
      }
      const v = n.args[0]
      if (v.e !== 'ident' || v.absolute) return this.#err('argument must be a simple name', v.at)
      const inner = new Map(scope)
      inner.set(v.name, range.k === 'list' ? range.elem : range.k === 'map' ? range.key : DYN)
      const pred = (x: Node) => {
        const t = this.check(x, inner)
        if (t.k !== 'bool' && t.k !== 'dyn') this.#err(`expected type 'bool' but found '${showType(t)}'`, x.at)
      }
      if (n.fn === 'all' || n.fn === 'exists' || n.fn === 'exists_one') {
        pred(n.args[1])
        return BOOL
      }
      if (n.fn === 'filter') {
        pred(n.args[1])
        return listOf(range.k === 'list' ? range.elem : range.k === 'map' ? range.key : DYN)
      }
      if (n.args.length === 3) pred(n.args[1])
      return listOf(this.check(n.args[n.args.length - 1], inner))
    }
    if (!n.target && n.fn === 'has') {
      if (n.args.length !== 1 || n.args[0].e !== 'select') return this.#err('invalid argument to has() macro', n.args[0]?.at ?? n.at)
      this.check(n.args[0], scope)
      return BOOL
    }
    const target = n.target ? this.check(n.target, scope) : undefined
    const args = n.args.map((a) => this.check(a, scope))
    const all = target ? [target, ...args] : args
    let sigs = (target ? MEMBER : GLOBAL)[n.fn]
    if (target && (TIMESTAMP_GETTERS.has(n.fn) || DURATION_GETTERS.has(n.fn))) {
      sigs = [
        ...(TIMESTAMP_GETTERS.has(n.fn) ? [sig(['timestamp'], INT), sig(['timestamp', 'string'], INT)] : []),
        ...(DURATION_GETTERS.has(n.fn) ? [sig(['duration'], INT)] : []),
      ]
    }
    if (!sigs) {
      // A function cel-go does not know, in either style, is an undeclared reference.
      if (!(n.fn in GLOBAL) && !(n.fn in MEMBER) && !TIMESTAMP_GETTERS.has(n.fn)) {
        return this.#err(`undeclared reference to '${n.fn}'`, n.at)
      }
      sigs = []
    }
    const matching = sigs.filter((s) => s.args.length === all.length && s.args.every((k, i) => fitsKind(all[i], k)))
    if (matching.length === 0) {
      const shown = target ? `${showType(target)}.(${args.map(showType).join(', ')})` : `(${args.map(showType).join(', ')})`
      return this.#err(`found no matching overload for '${n.fn}' applied to '${shown}'`, n.at)
    }
    const results = matching.map((s) => s.result)
    return results.every((r) => showType(r) === showType(results[0])) ? results[0] : DYN
  }

  op(n: Extract<Node, { e: 'op' }>, scope: ReadonlyMap<string, CelType>): CelType {
    const a = n.args.map((x) => this.check(x, scope))
    const fname = n.op === '!_' || n.op === '-_' ? n.op : n.op === '?:' ? '_?_:_' : n.op === 'in' ? '@in' : `_${n.op}_`
    const no = (): never => this.#err(`found no matching overload for '${fname}' applied to '(${a.map(showType).join(', ')})'`, n.at)
    const [x, y] = a
    switch (n.op) {
      case '!_':
        return x.k === 'bool' || x.k === 'dyn' ? BOOL : no()
      case '-_':
        return x.k === 'int' || x.k === 'double' ? x : x.k === 'dyn' ? DYN : no()
      case '&&':
      case '||':
        a.forEach((t, i) => {
          if (t.k !== 'bool' && t.k !== 'dyn') this.#err(`expected type 'bool' but found '${showType(t)}'`, n.args[i].at)
        })
        return BOOL
      case '?:':
        if (x.k !== 'bool' && x.k !== 'dyn') no()
        return unify(a[1], a[2]) ? join(a[1], a[2]) : no()
      case '==':
      case '!=':
        return unify(x, y) || (x.k === 'null' && y.k === 'null') ? BOOL : no()
      case '<':
      case '<=':
      case '>':
      case '>=': {
        if (x.k === 'dyn' && y.k === 'dyn') return BOOL
        if (x.k === 'dyn') return ORDERED.has(y.k) ? BOOL : no()
        if (y.k === 'dyn') return ORDERED.has(x.k) ? BOOL : no()
        return x.k === y.k && ORDERED.has(x.k) ? BOOL : no()
      }
      case 'in':
        if (y.k === 'list') return unify(x, y.elem) ? BOOL : no()
        if (y.k === 'map') return unify(x, y.key) ? BOOL : no()
        return y.k === 'dyn' ? BOOL : no()
      case '+': {
        if (x.k === 'dyn' || y.k === 'dyn') {
          const known = x.k === 'dyn' ? y : x
          if (known.k === 'dyn') return DYN
          if (!['int', 'uint', 'double', 'string', 'bytes', 'list', 'duration', 'timestamp'].includes(known.k)) no()
          return known.k === 'timestamp' || known.k === 'duration' ? DYN : known
        }
        if (x.k === 'list' && y.k === 'list') return unify(x.elem, y.elem) ? listOf(join(x.elem, y.elem)) : no()
        if (x.k === y.k && ['int', 'uint', 'double', 'string', 'bytes', 'duration'].includes(x.k)) return x
        if ((x.k === 'timestamp' && y.k === 'duration') || (x.k === 'duration' && y.k === 'timestamp')) return TIMESTAMP
        return no()
      }
      case '-': {
        if (x.k === 'dyn' || y.k === 'dyn') {
          const known = x.k === 'dyn' ? y : x
          if (known.k === 'dyn') return DYN
          if (!['int', 'uint', 'double', 'timestamp', 'duration'].includes(known.k)) no()
          return known.k === 'timestamp' || known.k === 'duration' ? DYN : known
        }
        if (x.k === y.k && ['int', 'uint', 'double', 'duration'].includes(x.k)) return x
        if (x.k === 'timestamp' && y.k === 'timestamp') return DURATION
        if (x.k === 'timestamp' && y.k === 'duration') return TIMESTAMP
        return no()
      }
      default: { // * / %
        const allowed = n.op === '%' ? ['int', 'uint'] : ['int', 'uint', 'double']
        if (x.k === 'dyn' || y.k === 'dyn') {
          const known = x.k === 'dyn' ? y : x
          if (known.k === 'dyn') return DYN
          return allowed.includes(known.k) ? known : no()
        }
        return x.k === y.k && allowed.includes(x.k) ? x : no()
      }
    }
  }
}

/** cel-go's report of an error: `ERROR: <input>:line:col: message`, then the line and a caret. */
function report(src: string, offset: number, message: string): string {
  // cel-go puts an error at the end of an EMPTY input at column 0, and shows no line.
  if (src === '') return `ERROR: <input>:1:0: ${message}`
  const before = src.slice(0, offset)
  const line = before.split('\n').length
  const lineStart = before.lastIndexOf('\n') + 1
  const col = offset - lineStart + 1
  const text = src.slice(lineStart).split('\n')[0]
  return `ERROR: <input>:${line}:${col}: ${message}\n | ${text}\n | ${'.'.repeat(col - 1)}^`
}

/**
 * Check an expression against an environment. Returns its result type, or
 * the first error cel-go reports (cel-go may report more than one).
 */
export function checkCel(src: string, env: CelEnv): { type: CelType } | { error: string } {
  try {
    const ast = new Parser(lex(src)).parse()
    return { type: new Checker(env).check(ast, new Map()) }
  } catch (e) {
    if (e instanceof CelError) return { error: report(src, e.offset, e.message) }
    throw e
  }
}

/**
 * A `when` (`durable.CompileWhen`): not `{{…}}` tokens, CEL that checks, and
 * a result that can be a bool. The message is the Go one's.
 */
export function checkWhen(expr: string): string | null {
  if (expr.includes('{{')) {
    return `when ${JSON.stringify(expr)}: \`when\` is CEL over inputs, workflow.parameters, tasks and item, not {{…}} tokens (write tasks['a'].outputs.result == 'ok')`
  }
  const r = checkCel(expr, WHEN_ENV)
  if ('error' in r) return `when ${JSON.stringify(expr)}: ${r.error}`
  if (r.type.k !== 'bool' && r.type.k !== 'dyn') return `when ${JSON.stringify(expr)}: yields ${r.type.k === 'null' ? 'null_type' : showType(r.type)}, not a bool`
  return null
}

/** An HTTP step's `successCondition` (`durable.CompileSuccessCondition`). */
export function checkSuccessCondition(expr: string): string | null {
  const r = checkCel(expr, RESPONSE_ENV)
  return 'error' in r ? `successCondition ${JSON.stringify(expr)}: ${r.error}` : null
}
