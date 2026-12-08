/**
 * `browser_eval` guardrail (v4 §7.3-9): `browser_eval` accepts exactly ONE
 * expression, validated as an AST on the host side before execution.
 *
 * IMPORTANT (2026-09-08 product decision): this validator is a **heuristic
 * misuse guardrail, NOT a security boundary**. The AI is allowed to operate
 * every part of the browser (fetch/XHR/WebSocket and arbitrary JS included);
 * the rules below only keep a single call legible and refuse obvious
 * hand-fumble side effects. They are bypassable by design (e.g. `.constructor`)
 * and no isolation guarantee rests on them.
 *
 * Validation rules:
 * - the expression must parse as `Expression` (no statements, declarations,
 *   assignments — program rejected);
 * - forbidden node kinds: Assignment/Update, Variable/Function/Class
 *   declarations, `new`, `await`/`yield`, `Function`/`eval` calls,
 *   `with`, Super, TaggedTemplate, Import/Export;
 * - forbidden writes/side-effect APIs (called or member-accessed):
 *   setItem (storage), document.write, form submit, window.open, alerts,
 *   print, history/replaceState, location assignment, cookie assignment,
 *   DOM mutation, page-state mutation, media/presentation side effects.
 *   Network-outbound APIs (fetch/XMLHttpRequest/WebSocket/EventSource/
 *   sendBeacon) are NOT forbidden (2026-09-08 product decision).
 * - the matched NAME alone is not the verdict for a handful of names whose
 *   meaning depends on the RECEIVER (2026-09-15 audit, both directions):
 *   `String.prototype.replace` is a pure function while `location.replace` is a
 *   navigation, and `Array.prototype.sort/fill/push/…` only mutate page state
 *   when the receiver is page state rather than a value this expression built.
 *   Pure receivers are allowed; everything unprovable stays refused.
 * - reflection is checked as well (2026-09-15 audit): `Reflect.construct` is the
 *   `new` operator under another name (always refused) and `Reflect.apply` is
 *   judged against the function object it is handed, so a write API reached
 *   through it is refused exactly like a direct call. Computed member names made
 *   of concatenated string literals (`localStorage['set'+'Item']`) are folded
 *   before that judgement instead of reading as "dynamic, therefore data".
 * - a whitelist of read helper globals is injected into the executed
 *   expression (readText/readAttr/readJson/readVar) and must not be shadowed.
 *
 * Result post-processing (execution side): JSON-serialize with size/depth
 * caps only. Values are never masked (2026-12-08 owner decision: the agent is
 * the employee's avatar and may see whatever the employee sees).
 * @module @zeokeel/dsh-browser
 */

import acorn from './vendor/acorn.cjs'
import { browserError } from './errors.ts'

/** Max program length accepted by `browser_eval` (host-side bound). */
export const MAX_EVAL_PROGRAM = 65_536

/** Program bound, kept under the old name for import compatibility. */
export const MAX_EVAL_EXPRESSION = MAX_EVAL_PROGRAM

/** Max serialized result length (2026-10-23 capability unlock: was 8 KiB). */
export const MAX_EVAL_RESULT_BYTES = 64 * 1024

/** Max result JSON depth (was 6). */
const MAX_EVAL_RESULT_DEPTH = 12

/** Max array items serialized from one result (was 64). */
const MAX_RESULT_ARRAY_ITEMS = 512

/** Max object keys serialized from one result (was 128). */
const MAX_RESULT_OBJECT_KEYS = 512

/** Per-string cap inside a result, applied before the total cap (was 4 KiB). */
const MAX_RESULT_STRING_CHARS = 32 * 1024

/** Read-only helper globals injected into the eval scope. */
export const EVAL_HELPERS = ['readText', 'readAttr', 'readJson', 'readVar'] as const

/**
 * Destructive surfaces `browser_eval` still refuses (2026-10-23 capability unlock).
 *
 * The previous policy banned ~62 API names plus every statement, assignment,
 * declaration and `new` — it refused ordinary work (`sort`, `new Date()`,
 * `el.focus()`, multi-statement data shaping) while a page-held alias could walk
 * around it anyway. The contract now is: a page can run any JavaScript, so the
 * model may too, EXCEPT the acts that (a) navigate the tab behind the
 * tool-level navigation policy's back, (b) wipe page state the user owns, or
 * (c) re-enter code execution.
 *
 * Page-authored network calls (fetch/XHR/WebSocket/EventSource) stay allowed
 * on every tab (2026-09-08 product decision, extended 2026-12-08: the agent may
 * reach whatever the employee can, so nothing here exists to stop egress or to
 * hide page data).
 *
 * This remains a misuse heuristic, NOT a security boundary: an alias captured
 * before the call (`const w = document.write.bind(document)`) is invisible to a
 * static walk; the page-side shims in {@link wrapEvalExpression} and the
 * runtime's eval-time navigation gate cover the indirect shapes.
 */
const NAV_RECEIVERS = new Set(['location'])
const HISTORY_RECEIVERS = new Set(['history'])
const STORAGE_RECEIVERS = new Set(['localstorage', 'sessionstorage'])
const DOCUMENT_RECEIVERS = new Set(['document'])
/** Cookie Store API: `cookieStore.set/delete` writes the same state as document.cookie. */
const COOKIE_STORE_RECEIVERS = new Set(['cookiestore'])
const DOCUMENT_WRITES = new Set(['write', 'writeln', 'open', 'close'])
const NAV_CALLS = new Set(['assign', 'replace', 'reload'])
const HISTORY_CALLS = new Set(['pushstate', 'replacestate', 'go', 'back', 'forward'])
const STORAGE_CALLS = new Set(['setitem', 'removeitem', 'clear'])
const CODE_EXECUTION_NAMES = new Set(['eval', 'Function'])
/** Receivers whose `location`/`history` member is the real global (not user data). */
const GLOBAL_ROOTS = new Set(['window', 'globalthis', 'self', 'top', 'parent', 'frames', 'this', 'document', 'location', 'history', 'localstorage', 'sessionstorage'])
/** Wrapper methods whose receiver is the function they are invoked on. */
const CALL_WRAPPERS = new Set(['call', 'apply', 'bind'])
/** Object/Reflect helpers whose first argument may be a destructive host. */
const DESTRUCTIVE_TARGET_CALLS = new Set(['assign', 'defineproperty', 'defineproperties', 'setprototypeof'])
/** Global-ish roots used by `Reflect.get(globalThis, 'location')` smuggling. */
const REFLECT_GLOBAL_READS = new Set(['location', 'history', 'document', 'localstorage', 'sessionstorage', 'cookie'])

interface AnyNode {
  type: string
  [key: string]: unknown
}

/** Parse a program (statements, top-level await/return allowed). */
function parseProgram(source: string): AnyNode {
  try {
    return acorn.parse(source, {
      ecmaVersion: 2024,
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    } as never) as unknown as AnyNode
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw browserError('eval-policy', `browser_eval: program failed to parse — ${message}`)
  }
}

function isNode(value: unknown): value is AnyNode {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'
}

/** Fixed member name of a member expression; computed access is folded when it
 * is built only from string literals (`localStorage['set'+'Item']`). */
function memberName(node: AnyNode | undefined): string | null | undefined {
  if (node === undefined) return null
  if (node.type === 'Identifier') return (node as { name?: string }).name ?? null
  if (node.type === 'MemberExpression') {
    const property = (node as { property?: AnyNode }).property
    if ((node as { computed?: boolean }).computed !== true) {
      if (property !== undefined && property.type === 'Identifier') return (property as { name?: string }).name ?? null
      return null
    }
    if (property !== undefined && property.type === 'Literal' && typeof property.value === 'string') return property.value
    const folded = foldStringConcat(property)
    return folded === undefined ? undefined : folded
  }
  return null
}

/** Fold a literal-only string concatenation/template into its value. */
function foldStringConcat(node: AnyNode | undefined): string | undefined {
  if (node === undefined) return undefined
  if (node.type === 'Literal') {
    return typeof (node as { value?: unknown }).value === 'string' ? (node as unknown as { value: string }).value : undefined
  }
  if (node.type === 'TemplateLiteral') {
    const expressions = (node as { expressions?: AnyNode[] }).expressions ?? []
    if (expressions.length !== 0) return undefined
    const quasis = (node as { quasis?: Array<{ value?: { cooked?: string } }> }).quasis ?? []
    return quasis.map((quasi) => quasi.value?.cooked ?? '').join('')
  }
  if (node.type === 'ParenthesizedExpression') return foldStringConcat((node as { expression?: AnyNode }).expression)
  if (node.type === 'BinaryExpression' && (node as { operator?: string }).operator === '+') {
    const left = foldStringConcat((node as { left?: AnyNode }).left)
    const right = foldStringConcat((node as { right?: AnyNode }).right)
    if (left === undefined || right === undefined) return undefined
    return left + right
  }
  return undefined
}

/** Static dotted path of an expression (`document.body.innerText`), or
 * `undefined` when any hop is dynamic. */
function staticPath(node: AnyNode | undefined): string | undefined {
  if (node === undefined) return undefined
  if (node.type === 'Identifier') return (node as { name?: string }).name
  if (node.type === 'ThisExpression') return 'this'
  if (node.type === 'ChainExpression') return staticPath((node as { expression?: AnyNode }).expression)
  if (node.type === 'MemberExpression') {
    const base = staticPath((node as { object?: AnyNode }).object)
    const property = memberName(node)
    if (base === undefined || property === undefined || property === null) return undefined
    return `${base}.${property}`
  }
  return undefined
}

/** Lower-cased dotted segments of a receiver expression, or `undefined` when dynamic. */
function pathSegments(node: AnyNode | undefined): string[] | undefined {
  const path = staticPath(node)
  return path === undefined ? undefined : path.toLowerCase().split('.')
}

/** Does the lower-cased dotted path of a receiver name one of `names`? */
function receiverMatches(segments: readonly string[] | undefined, names: ReadonlySet<string>): boolean {
  if (segments === undefined) return false
  return segments.some((segment) => names.has(segment))
}

/** Is this receiver a page/window host rather than ordinary user data?
 *
 * `cfg.location.href = …` / `o.location.assign = 2` are data writes, not
 * navigation; only a bare `location` / global-rooted path (`window.location`,
 * `document.location`) names the real host. */
function onGlobalRoot(segments: readonly string[] | undefined): boolean {
  if (segments === undefined || segments.length === 0) return false
  return GLOBAL_ROOTS.has(segments[0]!)
}

/**
 * Refusal reason for a destructive member access, or `null`.
 * @param segments - lower-cased dotted path of the member's receiver.
 * @param name - the member name as written (folded when statically knowable).
 * @param verb - a plain assignment/update or a call.
 */
function destructiveMemberReason(segments: readonly string[] | undefined, name: string, verb: 'assign' | 'call'): string | null {
  const lower = name.toLowerCase()
  const global = onGlobalRoot(segments)
  if (verb === 'assign') {
    if (lower === 'cookie' && receiverMatches(segments, DOCUMENT_RECEIVERS)) return 'writing document.cookie is not allowed'
    if ((lower === 'location' || lower === 'history') && global) {
      return lower === 'location'
        ? 'assigning to location is not allowed — use browser_navigate (the navigation policy is not bypassed by eval)'
        : 'assigning to history is not allowed — use browser_navigate (direction: back)'
    }
    if (global && receiverMatches(segments, NAV_RECEIVERS)) return 'assigning to location is not allowed — use browser_navigate (the navigation policy is not bypassed by eval)'
    if (global && receiverMatches(segments, HISTORY_RECEIVERS)) return 'assigning to history is not allowed — use browser_navigate (direction: back)'
    if (global && receiverMatches(segments, STORAGE_RECEIVERS)) return 'writing localStorage/sessionStorage is not allowed'
    return null
  }
  if ((lower === 'set' || lower === 'delete') && receiverMatches(segments, COOKIE_STORE_RECEIVERS)) return 'writing cookies through cookieStore is not allowed'
  if (DOCUMENT_WRITES.has(lower) && receiverMatches(segments, DOCUMENT_RECEIVERS)) {
    return `document.${name}() is not allowed — it replaces or destroys the page; use browser_navigate and browser_get_snapshot instead`
  }
  if (global && NAV_CALLS.has(lower) && receiverMatches(segments, NAV_RECEIVERS)) return `location.${name}() is not allowed — use browser_navigate`
  if (global && HISTORY_CALLS.has(lower) && receiverMatches(segments, HISTORY_RECEIVERS)) return `history.${name}() is not allowed — use browser_navigate (direction: back)`
  if (global && STORAGE_CALLS.has(lower) && receiverMatches(segments, STORAGE_RECEIVERS)) return `${name}() on localStorage/sessionStorage is not allowed`
  return null
}

/** Is this call a `getOwnPropertyDescriptor`/`Reflect.getOwnPropertyDescriptor`
 * read of a destructive host property (`window.location`, `Document.prototype.cookie`,
 * `localStorage`)? The returned descriptor's `set`/`value` re-opens the surface. */
function isDestructiveHostDescriptorCall(node: AnyNode | undefined, aliases: AliasMap): boolean {
  if (node === undefined || node.type !== 'CallExpression') return false
  const callee = (node as { callee?: AnyNode }).callee
  if (callee === undefined) return false
  const target = callee.type === 'ChainExpression' ? (callee as { expression?: AnyNode }).expression : callee
  if (target === undefined || target.type !== 'MemberExpression') return false
  const method = memberName(target)?.toLowerCase()
  if (method !== 'getownpropertydescriptor') return false
  const receiver = (target as { object?: AnyNode }).object
  const receiverPath = staticPath(receiver)?.toLowerCase()
  if (receiverPath !== 'object' && receiverPath !== 'reflect') return false
  const args = (node as { arguments?: AnyNode[] }).arguments ?? []
  const key = foldStringConcat(args[1])?.toLowerCase()
  if (key === undefined) return false
  if (key !== 'location' && key !== 'history' && key !== 'cookie' && key !== 'localstorage' && key !== 'sessionstorage') return false
  const holder = args[0]
  if (holder === undefined) return false
  if (holder.type === 'Identifier') {
    const name = (holder as { name?: string }).name
    if (name === undefined) return false
    if (name === 'window' || name === 'globalThis' || name === 'document' || name === 'self') return true
    return aliases.location.has(name) || aliases.history.has(name) || aliases.storage.has(name)
      || aliases.globals.has(name) || aliases.documents.has(name)
  }
  const segments = segmentsWithAliases(holder, aliases)
  return onGlobalRoot(segments) || receiverMatches(segments, DOCUMENT_RECEIVERS) || receiverMatches(segments, STORAGE_RECEIVERS)
}

/** Aliases a program binds to a destructive host (`const l = location; l.assign(…)`). */
interface AliasMap {
  readonly location: Set<string>
  readonly history: Set<string>
  readonly storage: Set<string>
  /** Aliases of the window/global object (`const w = window; w.location = …`). */
  readonly globals: Set<string>
  /** Aliases of the document object (`const d = document; d.write(…)`). */
  readonly documents: Set<string>
}

/** Collect simple aliases of the destructive globals declared in this program. */
function collectAliases(program: AnyNode): AliasMap {
  const location = new Set<string>()
  const history = new Set<string>()
  const storage = new Set<string>()
  const globals = new Set<string>()
  const documents = new Set<string>()
  const stack: AnyNode[] = [program]
  const addFromInit = (id: string, init: AnyNode | null | undefined): void => {
    // acorn gives `null` (not `undefined`) for declarations without an
    // initializer: `let x;`, `for (const el of …)`, `for (let k in …)`.
    if (init === undefined || init === null) return
    if (init.type === 'Identifier') {
      const name = (init as { name?: string }).name
      if (name === 'location') location.add(id)
      else if (name === 'history') history.add(id)
      else if (name === 'localStorage' || name === 'sessionStorage') storage.add(id)
      else if (name === 'window' || name === 'globalThis' || name === 'self') globals.add(id)
      else if (name === 'document') documents.add(id)
      return
    }
    if (init.type !== 'MemberExpression') return
    const path = staticPath(init)?.toLowerCase()
    if (path === undefined) return
    if (path === 'window.location' || path === 'document.location' || path === 'globalthis.location' || path === 'self.location') location.add(id)
    if (path === 'window.history' || path === 'globalthis.history' || path === 'self.history') history.add(id)
    if (path === 'window.localstorage' || path === 'window.sessionstorage' || path === 'globalthis.localstorage' || path === 'globalthis.sessionstorage') storage.add(id)
    if (path === 'document.defaultview') globals.add(id)
  }
  while (stack.length > 0) {
    const current = stack.pop()!
    if (current.type === 'VariableDeclarator') {
      const id = (current as { id?: AnyNode }).id
      const init = (current as { init?: AnyNode }).init
      if (id !== undefined && id.type === 'Identifier') {
        const name = (id as { name?: string }).name
        if (name !== undefined) addFromInit(name, init)
      }
    }
    for (const key of Object.keys(current)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'raw' || key === 'range') continue
      const value = current[key]
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) stack.push(item)
      } else if (isNode(value)) {
        stack.push(value)
      }
    }
  }
  return { location, history, storage, globals, documents }
}

/** Lower-cased path of a receiver, with a first-segment alias resolved to its host. */
function segmentsWithAliases(node: AnyNode | undefined, aliases: AliasMap): string[] | undefined {
  const segments = pathSegments(node)
  if (segments === undefined || segments.length === 0) return segments
  const first = segments[0]!
  const canonical = aliases.location.has(first) ? 'location'
    : aliases.history.has(first) ? 'history'
      : aliases.storage.has(first) ? 'localstorage'
        : aliases.globals.has(first) ? 'window'
          : aliases.documents.has(first) ? 'document'
            : undefined
  if (canonical === undefined) return segments
  return [canonical, ...segments.slice(1)]
}

/** Destructive global referenced as a bare identifier (`location`, `history`, `localStorage`, …). */
function destructiveGlobalIdentifier(node: AnyNode | undefined, aliases: AliasMap): string | null {
  if (node === undefined || node.type !== 'Identifier') return null
  const name = (node as { name?: string }).name
  if (name === undefined) return null
  if (aliases.location.has(name)) return 'assigning to location is not allowed — use browser_navigate (the navigation policy is not bypassed by eval)'
  if (aliases.history.has(name)) return 'assigning to history is not allowed — use browser_navigate (direction: back)'
  if (aliases.storage.has(name)) return 'writing localStorage/sessionStorage is not allowed'
  if (name === 'location') return 'assigning to location is not allowed — use browser_navigate (the navigation policy is not bypassed by eval)'
  if (name === 'history') return 'assigning to history is not allowed — use browser_navigate (direction: back)'
  if (name === 'localStorage' || name === 'sessionStorage') return `writing ${name} is not allowed`
  if (name === 'document') return 'mutating the document object is not allowed'
  return null
}

/** Refusal reason for a destructive assignment/update/reflection target; `null` when fine. */
function destructiveTargetReason(target: AnyNode | undefined, aliases: AliasMap): string | null {
  if (target === undefined) return null
  const node = target.type === 'ChainExpression' ? (target as { expression?: AnyNode }).expression : target
  if (node === undefined) return null
  // Bare `location = '/x'` routes through the (unforgeable) window.location setter,
  // which a page-side shim cannot intercept — the AST has to catch it.
  if (node.type === 'Identifier') return destructiveGlobalIdentifier(node, aliases)
  if (node.type !== 'MemberExpression') return null
  const name = memberName(node)
  if (name === undefined || name === null) {
    // `document[m] = …` / `localStorage[m] = …`: an unverifiable member of a
    // destructive host is refused rather than guessed.
    const segments = segmentsWithAliases((node as { object?: AnyNode }).object, aliases)
    if (receiverMatches(segments, DOCUMENT_RECEIVERS) || receiverMatches(segments, NAV_RECEIVERS)
      || receiverMatches(segments, HISTORY_RECEIVERS) || receiverMatches(segments, STORAGE_RECEIVERS)) {
      return 'writing a dynamically named member of a destructive host is not allowed'
    }
    return null
  }
  return destructiveMemberReason(segmentsWithAliases((node as { object?: AnyNode }).object, aliases), name, 'assign')
}

/** Refusal reason for a destructive call (incl. `call`/`apply`/`bind`, reflection
 * smuggling and function-constructor escapes); `null` when fine. */
function destructiveCall(call: AnyNode, aliases: AliasMap): string | null {
  const callee = (call as { callee?: AnyNode }).callee
  if (callee === undefined) return null
  const node = callee.type === 'ChainExpression' ? (callee as { expression?: AnyNode }).expression : callee
  if (node === undefined) return null
  const args = (call as { arguments?: AnyNode[] }).arguments ?? []
  if (node.type === 'Identifier') {
    const name = (node as { name?: string }).name
    return name !== undefined && CODE_EXECUTION_NAMES.has(name) ? `call to ${name} is not allowed (code execution)` : null
  }
  if (node.type !== 'MemberExpression') return null
  const name = memberName(node)
  const receiver = (node as { object?: AnyNode }).object
  // `window.eval(...)`, `window.Function(...)`, `foo.constructor(...)`.
  if (name !== undefined && name !== null && (CODE_EXECUTION_NAMES.has(name) || name === 'constructor')) {
    return `call to ${name} is not allowed (code execution)`
  }
  // `document[m]('x')` / `localStorage[m]('k')`: dynamic member of a destructive host.
  if (name === undefined || name === null) {
    const segments = segmentsWithAliases(receiver, aliases)
    if (receiverMatches(segments, DOCUMENT_RECEIVERS) || receiverMatches(segments, NAV_RECEIVERS)
      || receiverMatches(segments, HISTORY_RECEIVERS) || receiverMatches(segments, STORAGE_RECEIVERS)) {
      return 'calling a dynamically named member of a destructive host is not allowed'
    }
    return null
  }
  const lower = name.toLowerCase()
  // `Object.getOwnPropertyDescriptor(window, 'location').set.call(…)`
  if (isDestructiveHostDescriptorCall(receiver, aliases)) {
    return 'reading a destructive host property descriptor is not allowed (it hands out the setter)'
  }
  // `localStorage.setItem.call(…)`, `history.pushState.apply(…)`, `document.write.bind(…)`.
  if (CALL_WRAPPERS.has(lower)) {
    const inner = receiver !== undefined && receiver.type === 'ChainExpression' ? (receiver as { expression?: AnyNode }).expression : receiver
    if (inner !== undefined && inner.type === 'MemberExpression') {
      if (isDestructiveHostDescriptorCall((inner as { object?: AnyNode }).object, aliases)) {
        return 'reading a destructive host property descriptor is not allowed (it hands out the setter)'
      }
      const innerName = memberName(inner)
      if (innerName === undefined || innerName === null) {
        const segments = segmentsWithAliases((inner as { object?: AnyNode }).object, aliases)
        if (receiverMatches(segments, DOCUMENT_RECEIVERS) || receiverMatches(segments, NAV_RECEIVERS)
          || receiverMatches(segments, HISTORY_RECEIVERS) || receiverMatches(segments, STORAGE_RECEIVERS)) {
          return 'wrapping a dynamic member of a destructive host is not allowed'
        }
      } else {
        const reason = destructiveMemberReason(segmentsWithAliases((inner as { object?: AnyNode }).object, aliases), innerName, 'call')
        if (reason !== null) return reason
      }
    }
    if (inner !== undefined && inner.type === 'Identifier') {
      const innerName = (inner as { name?: string }).name
      if (innerName !== undefined && CODE_EXECUTION_NAMES.has(innerName)) return `call to ${innerName} is not allowed (code execution)`
    }
  }
  const receiverPath = staticPath(receiver)?.toLowerCase()
  // Object.assign(location, …) / Object.defineProperty(localStorage, …) etc.
  if (receiverPath === 'object' && DESTRUCTIVE_TARGET_CALLS.has(lower)) {
    const reason = destructiveTargetReason(args[0], aliases)
    if (reason !== null) return reason
  }
  // Reflect.set(localStorage, …) / Reflect.deleteProperty(history, …).
  if (receiverPath === 'reflect' && (lower === 'set' || lower === 'deleteproperty' || lower === 'defineproperty')) {
    const reason = destructiveTargetReason(args[0], aliases)
    if (reason !== null) return reason
  }
  // Reflect.get(window, 'location') hands out the location object for later use.
  if (receiverPath === 'reflect' && lower === 'get') {
    const key = foldStringConcat(args[1])?.toLowerCase()
    const targetPath = staticPath(args[0])?.toLowerCase()
    if (key !== undefined && REFLECT_GLOBAL_READS.has(key)
      && (targetPath === undefined || GLOBAL_ROOTS.has(targetPath) || targetPath === 'globalthis')) {
      return `Reflect.get(…, '${key}') is not allowed (it hands out a destructive host)`
    }
  }
  const reason = destructiveMemberReason(segmentsWithAliases(receiver, aliases), name, 'call')
  if (reason !== null) return reason
  // Reflect.apply(target, …) must not smuggle a destructive target past the checks.
  if (lower === 'apply' && receiverPath === 'reflect') {
    const target = args[0]
    if (target !== undefined && target.type === 'MemberExpression') {
      const targetName = memberName(target)
      if (targetName !== undefined && targetName !== null) {
        return destructiveMemberReason(segmentsWithAliases((target as { object?: AnyNode }).object, aliases), targetName, 'call')
      }
    }
  }
  return null
}

/** Walk the program; return the first destructive-surface reason, or `null`. */
function findDestructive(node: AnyNode): string | null {
  const aliases = collectAliases(node)
  const stack: AnyNode[] = [node]
  while (stack.length > 0) {
    const current = stack.pop()!
    if (current.type === 'AssignmentExpression') {
      const reason = destructiveTargetReason((current as { left?: AnyNode }).left, aliases)
      if (reason !== null) return reason
    }
    if (current.type === 'UpdateExpression') {
      const reason = destructiveTargetReason((current as { argument?: AnyNode }).argument, aliases)
      if (reason !== null) return reason
    }
    if (current.type === 'CallExpression') {
      const reason = destructiveCall(current, aliases)
      if (reason !== null) return reason
    }
    if (current.type === 'MemberExpression') {
      const name = memberName(current)
      // `window.eval(...)`, `window['Function'](...)` — the identifier rule only
      // sees bare identifiers, so the member spelling needs its own check.
      if (name !== undefined && name !== null && CODE_EXECUTION_NAMES.has(name)) return `${name} is not allowed (code execution)`
    }
    if (current.type === 'Identifier') {
      const name = (current as { name?: string }).name
      if (name !== undefined && CODE_EXECUTION_NAMES.has(name)) return `references to ${name} are not allowed (code execution)`
    }
    for (const key of Object.keys(current)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'raw' || key === 'range') continue
      if (current.type === 'MemberExpression' && key === 'property' && (current as { computed?: boolean }).computed !== true) continue
      if (current.type === 'Property' && key === 'key' && (current as { computed?: boolean }).computed !== true) continue
      const value = current[key]
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) stack.push(item)
      } else if (isNode(value)) {
        stack.push(value)
      }
    }
  }
  return null
}

/** Validate one eval program (throws BrowserError code 'eval-policy'). */
export function validateEvalExpression(expression: string): void {
  if (typeof expression !== 'string' || expression.trim().length === 0) {
    throw browserError('eval-policy', 'browser_eval: program must be a non-empty string')
  }
  if (expression.length > MAX_EVAL_PROGRAM) {
    throw browserError('eval-policy', `browser_eval: program must be ≤ ${MAX_EVAL_PROGRAM} chars`)
  }
  const violation = findDestructive(parseProgram(expression))
  if (violation !== null) {
    throw browserError('eval-policy', `browser_eval: ${violation}`)
  }
}

/** Rewrite a trailing expression statement into `return (…)` so a REPL-style
 * program yields its last value (statements before it run for their effects). */
function withReturnOfLastExpression(source: string): string {
  let program: AnyNode
  try {
    program = parseProgram(source)
  } catch {
    return source
  }
  const body = (program as { body?: AnyNode[] }).body ?? []
  const last = body[body.length - 1]
  if (last === undefined || last.type !== 'ExpressionStatement') return source
  const expression = (last as { expression?: AnyNode }).expression
  if (expression === undefined) return source
  const start = (last as { start?: unknown }).start
  const end = (last as { end?: unknown }).end
  const exprStart = (expression as { start?: unknown }).start
  const exprEnd = (expression as { end?: unknown }).end
  if (typeof start !== 'number' || typeof end !== 'number' || typeof exprStart !== 'number' || typeof exprEnd !== 'number') return source
  return `${source.slice(0, start)}return (${source.slice(exprStart, exprEnd)});${source.slice(end)}`
}

/** Read helper definitions injected ahead of every program. */
const EVAL_HELPERS_SOURCE = `
    const __readText = (sel) => { const el = document.querySelector(sel); return el ? (el.innerText ?? el.textContent ?? '').slice(0, 4096) : null; };
    const __readAttr = (sel, name) => { const el = document.querySelector(sel); return el ? el.getAttribute(name) : null; };
    const __readJson = (sel) => { const el = document.querySelector(sel); if (!el) return null; try { return JSON.parse(el.textContent || 'null'); } catch { return null; } };
    const __readVar = (path) => { const parts = String(path).split('.'); let cur = globalThis; for (const p of parts) { cur = cur?.[p]; if (cur === undefined) return undefined; } try { return JSON.parse(JSON.stringify(cur)); } catch { return String(cur); } };
    const readText = __readText, readAttr = __readAttr, readJson = __readJson, readVar = __readVar;`

/**
 * Marker thrown by the page-side eval blocker (see {@link wrapEvalExpression}).
 * The runtime can recognize it to turn a page exception into an explicit policy
 * error instead of a generic "page script failed".
 */
export const EVAL_BLOCKED_MARKER = 'ZEOKEEL_EVAL_BLOCKED'

/** Installs the page-side destructive-surface shims for one evaluation.
 *
 * What a shim CAN enforce here (verified against real DOM layout, 2026-10-23
 * batch1-fix audit): `Document.prototype.{write,writeln,open,close}`,
 * `Storage.prototype.{setItem,removeItem,clear}`, `History.prototype` navigation,
 * `Document.prototype.cookie` setter, `globalThis.{eval,Function}`, and — because
 * a Storage object's exotic `[[Set]]` bypasses prototype methods — the
 * `window.localStorage`/`sessionStorage` getters are swapped for Proxies whose
 * set/define/delete traps throw.
 *
 * What it CANNOT enforce: `window.location` and `location.href/assign/replace/
 * reload` are own, non-configurable properties in real Chromium ("[LegacyUnforgeable]")
 * and `Location.prototype` does not carry them, so no page-side shim can patch
 * them. Those are handled by (a) the AST validator (direct forms + aliases) and
 * (b) the runtime's navigation gate, which refuses every top-level navigation
 * while an eval is in flight (`evalInFlight` in runtime.ts).
 */
const EVAL_BLOCK_SOURCE = `
    const __marker = ${JSON.stringify(EVAL_BLOCKED_MARKER)};
    const __block = (label) => { const err = new Error(__marker + ': ' + label + ' is blocked inside browser_eval'); err.name = 'BrowserEvalBlocked'; throw err; };
    const __restores = [];
    const __shadow = (target, key, label) => {
      if (target === undefined || target === null) return;
      let desc;
      try { desc = Object.getOwnPropertyDescriptor(target, key); } catch { return; }
      try {
        Object.defineProperty(target, key, { configurable: true, writable: true, enumerable: desc === undefined ? false : desc.enumerable, value: function () { return __block(label); } });
        __restores.push(() => { try { if (desc === undefined) delete target[key]; else Object.defineProperty(target, key, desc); } catch { /* restore is best effort */ } });
      } catch { /* non-configurable */ }
    };
    const __denySetter = (target, key, label) => {
      if (target === undefined || target === null) return;
      let desc;
      try { desc = Object.getOwnPropertyDescriptor(target, key); } catch { return; }
      if (desc === undefined || typeof desc.set !== 'function') return;
      try {
        Object.defineProperty(target, key, Object.assign({}, desc, { set: function () { return __block(label); } }));
        __restores.push(() => { try { Object.defineProperty(target, key, desc); } catch { /* restore is best effort */ } });
      } catch { /* non-configurable */ }
    };
    const __swapAccessor = (target, key, value) => {
      if (target === undefined || target === null || value === undefined) return;
      let desc;
      try { desc = Object.getOwnPropertyDescriptor(target, key); } catch { return; }
      try {
        Object.defineProperty(target, key, { configurable: true, enumerable: desc === undefined ? true : desc.enumerable, get: function () { return value; } });
        __restores.push(() => { try { if (desc === undefined) delete target[key]; else Object.defineProperty(target, key, desc); } catch { /* restore is best effort */ } });
      } catch { /* non-configurable */ }
    };
    const __storageProxy = (host, label) => {
      if (host === undefined || host === null) return undefined;
      try {
        return new Proxy(host, {
          set() { return __block(label + ' property write'); },
          defineProperty() { return __block(label + ' property write'); },
          deleteProperty() { return __block(label + ' property delete'); },
          get(target, key) {
            if (key === 'setItem' || key === 'removeItem' || key === 'clear') {
              return function () { return __block(label + '.' + String(key)); };
            }
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      } catch { return undefined; }
    };
    const __protoOf = (name) => (globalThis[name] && globalThis[name].prototype) || undefined;
    const __documentHost = __protoOf('Document') || globalThis.document;
    const __storageHost = __protoOf('Storage');
    const __historyHost = __protoOf('History');
    for (const key of ['write', 'writeln', 'open', 'close']) __shadow(__documentHost, key, 'document.' + key);
    for (const key of ['setItem', 'removeItem', 'clear']) __shadow(__storageHost, key, 'storage.' + key);
    for (const key of ['pushState', 'replaceState', 'go', 'back', 'forward']) __shadow(__historyHost, key, 'history.' + key);
    __denySetter(__documentHost, 'cookie', 'document.cookie');
    const __cookieStoreHost = __protoOf('CookieStore');
    for (const key of ['set', 'delete']) __shadow(__cookieStoreHost, key, 'cookieStore.' + key);
    __swapAccessor(globalThis, 'localStorage', __storageProxy(globalThis.localStorage, 'localStorage'));
    __swapAccessor(globalThis, 'sessionStorage', __storageProxy(globalThis.sessionStorage, 'sessionStorage'));
    __shadow(globalThis, 'eval', 'eval');
    __shadow(globalThis, 'Function', 'Function');`

/**
 * Wrap a validated program for page execution.
 *
 * The wrapper does three things:
 * 1. defines the `read*` helpers locally;
 * 2. installs **page-side shims** for the shimmable destructive surfaces
 *    (document writes, storage writes + storage property sets, history
 *    navigation, `document.cookie` setter, `eval`/`Function`) and restores them
 *    in a `finally`. This closes the indirect shapes a static walk cannot see —
 *    descriptors fetched at runtime, `X.call/apply/bind`, aliases captured before
 *    the call. `location` is NOT shimmable (see EVAL_BLOCK_SOURCE); it is covered
 *    by the AST validator and the runtime navigation gate;
 * 3. runs the program as an async IIFE so top-level `await` works and the last
 *    expression's value is returned.
 *
 * Honest boundary: `window.location` is unforgeable, so `location` changes
 * cannot be shimmed at all; the AST validator refuses the direct and aliased
 * spellings, and the runtime refuses every top-level navigation while an eval is
 * in flight. A reference captured into a page global before the call is still
 * outside both layers — this is a guardrail, not a sandbox.
 */
export function wrapEvalExpression(expression: string): string {
  const body = withReturnOfLastExpression(expression)
  const prologue = `${EVAL_HELPERS_SOURCE}${EVAL_BLOCK_SOURCE}`
  return `(async () => {${prologue}
    try {
${body}
    } finally {
      for (let i = __restores.length - 1; i >= 0; i--) { try { __restores[i](); } catch { /* restore is best effort */ } }
    }
  })()`
}

/** Apply the depth/width/per-string caps to an arbitrary JSON value (deep).
 * Strings, keys and values pass through verbatim: the 2026-12-08 owner
 * decision (the agent sees what the employee sees) retired every content mask,
 * so only size bounds remain. */
function capEvalValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_EVAL_RESULT_DEPTH) return '[depth-limit]'
  if (typeof value === 'string') {
    return value.length > MAX_RESULT_STRING_CHARS ? `${value.slice(0, MAX_RESULT_STRING_CHARS)}…` : value
  }
  if (Array.isArray(value)) return value.slice(0, MAX_RESULT_ARRAY_ITEMS).map((item) => capEvalValue(item, depth + 1))
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (count >= MAX_RESULT_OBJECT_KEYS) { out['…'] = '[truncated]'; break }
      count++
      out[key] = capEvalValue((value as Record<string, unknown>)[key], depth + 1)
    }
    return out
  }
  return value
}

/** Serialize an eval result with size + depth caps applied. Never throws. */
export function serializeEvalResult(value: unknown): string {
  let text: string
  try {
    text = JSON.stringify(capEvalValue(value), null, 0) ?? 'null'
  } catch {
    return '"[unserializable]"'
  }
  if (text.length > MAX_EVAL_RESULT_BYTES) {
    text = `${text.slice(0, MAX_EVAL_RESULT_BYTES)}…`
  }
  return text
}
