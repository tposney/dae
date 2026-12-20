import { approvalEnforced, onRecordsChanged, scriptHash, vouchedBy } from "./scriptApproval.js";

/*
 * Evaluating expressions stored on documents (conditions, change values): one evaluator for DAE and midi-qol.
 *
 * With script approval on (lib/scriptApproval.ts), an expression is parsed and checked once per text and re-emitted as
 * the code that runs, so what runs is what was checked. Allowed: literals, names (looked up in the sandbox, then Math),
 * property reads (a name that reaches Function or a prototype is refused, a computed key is checked when read),
 * operators, conditionals, template strings, array literals (with spread) and plain object literals, regular expressions, arrow functions with an expression body, `await`
 * (async evaluation only), and calls to: a name from the sandbox, a read-only method (READ_METHODS), or any function of
 * a namespace the caller names (`MidiQOL.canSee(...)`). Anything else (`this`, `function`, `new`, assignment,
 * other methods) is refused unless the text itself is vouched for (approved by a GM, written by a Trusted
 * user or the running user), in which case it runs as written. Off, everything runs as written.
 */

/**
 * Methods an expression may call on any value: none of them changes the values a condition reaches (new values may be
 * made: `flat`, `map`, `slice`). Not those that change in place (push, splice, sort, reverse, fill, set, delete), nor
 * those that can make huge strings (repeat, padStart, padEnd) or call a function from data (replace)
 */
export const READ_METHODS = new Set(["includes", "some", "every", "find", "findIndex", "filter", "has", "get", "first",
  "startsWith", "endsWith", "toLowerCase", "toLocaleLowerCase", "getActionType", "getByType", "getFlag", "test", "match",
  "flat", "flatMap", "map", "reduce", "concat", "slice", "join", "indexOf", "lastIndexOf", "at", "keys", "values", "entries",
  "toSorted", "toReversed", "trim", "split", "toUpperCase", "toLocaleUpperCase", "substring", "localeCompare", "toFixed"]);

/** Names that lead to Function, prototypes or property definition: never read, never called */
const REFUSED_NAMES = new Set(["constructor", "__proto__", "prototype", "__defineGetter__", "__defineSetter__",
  "__lookupGetter__", "__lookupSetter__", "caller", "callee", "arguments", "eval", "Function"]);

const KEYWORDS_REFUSED = new Set(["this", "function", "new", "class", "delete", "import", "export", "yield", "super",
  "var", "let", "const", "if", "else", "for", "while", "do", "return", "throw", "try", "catch", "finally", "switch",
  "case", "default", "break", "continue", "with", "debugger", "extends", "async", "enum", "implements", "interface",
  "package", "private", "protected", "public", "static"]);

/** Methods that call a function they are given: only an arrow function written in the expression, never one from data */
const CALLBACK_METHODS = new Set(["some", "every", "find", "findIndex", "filter", "map", "flatMap", "reduce", "toSorted"]);

const HELPER_KEY = "__daeKey";
const HELPER_STR = "__daeStr";
const HELPERS = new Set([HELPER_KEY, HELPER_STR]);

class Refused extends Error {}

type Node =
  | { t: "lit", v: string | number | boolean | null }
  | { t: "id", name: string, param: boolean }
  | { t: "tmpl", parts: string[], exprs: Node[] }
  | { t: "arr", items: Node[] }
  | { t: "spread", arg: Node }
  | { t: "regex", body: string, flags: string }
  | { t: "obj", props: [string, Node][] }
  | { t: "unary", op: string, arg: Node }
  | { t: "bin", op: string, left: Node, right: Node }
  | { t: "cond", test: Node, yes: Node, no: Node }
  | { t: "member", obj: Node, name: string, optional: boolean }
  | { t: "index", obj: Node, key: Node, optional: boolean }
  | { t: "call", callee: Node, args: Node[], optional: boolean }
  | { t: "arrow", params: string[], body: Node };

const PUNCT = [">>>", "===", "!==", "**", "...", "?.", "??", "=>", "==", "!=", "<=", ">=", "&&", "||", "<<", ">>", "++", "--",
  "(", ")", "[", "]", "{", "}", ",", ".", "?", ":", "+", "-", "*", "/", "%", "<", ">", "!", "~", "&", "|", "^", "=", ";"];

const BINARY: [string[], number][] = [
  [["??"], 1], [["||"], 2], [["&&"], 3], [["|"], 4], [["^"], 5], [["&"], 6], [["==", "!=", "===", "!=="], 7],
  [["<", ">", "<=", ">=", "in", "instanceof"], 8], [["<<", ">>", ">>>"], 9], [["+", "-"], 10], [["*", "/", "%"], 11]];
const PRECEDENCE = new Map(BINARY.flatMap(([ops, p]) => ops.map(op => [op, p] as [string, number])));

class Parser {
  pos = 0;
  params: string[][] = [];
  constructor(readonly src: string, readonly isAsync: boolean, readonly namespaces: ReadonlySet<string>, readonly methods: ReadonlySet<string>) {}

  fail(why: string): never { throw new Refused(`${why} at ${this.pos}`); }

  skip() {
    const s = this.src;
    for (;;) {
      const c = s[this.pos];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.pos++;
      else if (c === "/" && s[this.pos + 1] === "/") { while (this.pos < s.length && s[this.pos] !== "\n") this.pos++; }
      else if (c === "/" && s[this.pos + 1] === "*") {
        const end = s.indexOf("*/", this.pos + 2);
        if (end < 0) this.fail("unterminated comment");
        this.pos = end + 2;
      } else return;
    }
  }

  peekPunct(): string | undefined {
    this.skip();
    const s = this.src;
    for (const p of PUNCT) if (s.startsWith(p, this.pos)) {
      // `a?.5:b` is a conditional
      if (p === "?." && /\d/.test(s[this.pos + 2] ?? "")) return "?";
      return p;
    }
    return undefined;
  }
  eat(p: string): boolean {
    if (this.peekPunct() === p) { this.pos += p.length; return true; }
    return false;
  }
  expect(p: string) { if (!this.eat(p)) this.fail(`expected ${p}`); }

  peekWord(): string | undefined {
    this.skip();
    const m = /^[A-Za-z_$][\w$]*/.exec(this.src.slice(this.pos));
    if (!m) return undefined;
    const next = this.src[this.pos + m[0].length];
    if (next === "\\" || (next && next.charCodeAt(0) > 127)) this.fail("non-ASCII name");
    return m[0];
  }
  eatWord(w: string): boolean {
    if (this.peekWord() === w) { this.pos += w.length; return true; }
    return false;
  }

  parse(): Node {
    const node = this.expression();
    this.skip();
    if (this.pos < this.src.length) this.fail("unexpected text");
    return node;
  }

  expression(): Node {
    const test = this.binary(1);
    if (this.peekPunct() === "?") {
      this.pos++;
      const yes = this.expression();
      this.expect(":");
      const no = this.expression();
      return { t: "cond", test, yes, no };
    }
    const p = this.peekPunct();
    if (p === "=" || (p && /^[^=!<>]=$/.test(p))) this.fail("assignment");
    return test;
  }

  binaryOp(): string | undefined {
    const w = this.peekWord();
    if (w === "in" || w === "instanceof") return w;
    const p = this.peekPunct();
    if (p === "=" ) this.fail("assignment");
    return p && PRECEDENCE.has(p) ? p : undefined;
  }

  binary(min: number): Node {
    let left = this.exponent();
    for (;;) {
      const op = this.binaryOp();
      const prec = op ? PRECEDENCE.get(op)! : 0;
      if (!op || prec < min) return left;
      // An operator followed by `=` is an assignment (`+=`, `||=`...)
      if (this.src[this.pos + op.length] === "=" && !["==", "===", "!=", "!==", "<", ">"].includes(op)) this.fail("assignment");
      this.pos += op.length;
      const right = this.binary(prec + 1);
      left = { t: "bin", op, left, right };
    }
  }

  exponent(): Node {
    const base = this.unary();
    if (this.peekPunct() === "**") {
      if (base.t === "unary") this.fail("unary before **");
      this.pos += 2;
      return { t: "bin", op: "**", left: base, right: this.exponent() };
    }
    return base;
  }

  unary(): Node {
    const p = this.peekPunct();
    if (p === "++" || p === "--") this.fail("increment");
    if (p === "!" || p === "-" || p === "+" || p === "~") { this.pos++; return { t: "unary", op: p, arg: this.unary() }; }
    const w = this.peekWord();
    if (w === "typeof" || w === "void") { this.pos += w.length; return { t: "unary", op: w, arg: this.unary() }; }
    if (w === "await") {
      if (!this.isAsync || this.params.length) this.fail("await");
      this.pos += 5;
      return { t: "unary", op: "await", arg: this.unary() };
    }
    return this.postfix(this.primary());
  }

  postfix(node: Node): Node {
    for (;;) {
      const p = this.peekPunct();
      if (p === "." || p === "?.") {
        this.pos += p.length;
        if (p === "?." && this.peekPunct() === "(") { this.pos++; node = this.call(node, true); continue; }
        if (p === "?." && this.peekPunct() === "[") { this.pos++; node = this.index(node, true); continue; }
        const name = this.peekWord();
        if (!name) this.fail("property name");
        if (REFUSED_NAMES.has(name)) this.fail(`property ${name}`);
        this.pos += name.length;
        node = { t: "member", obj: node, name, optional: p === "?." };
      } else if (p === "[") { this.pos++; node = this.index(node, false); }
      else if (p === "(") { this.pos++; node = this.call(node, false); }
      else if (this.src[this.pos] === "`") this.fail("tagged template");
      else return node;
    }
  }

  index(obj: Node, optional: boolean): Node {
    const key = this.expression();
    this.expect("]");
    if (key.t === "lit" && REFUSED_NAMES.has(String(key.v))) this.fail(`property ${key.v}`);
    return { t: "index", obj, key, optional };
  }

  call(callee: Node, optional: boolean): Node {
    const allowed =
      (callee.t === "id" && !callee.param)
      || (callee.t === "member" && (this.methods.has(callee.name) || (callee.obj.t === "id" && !callee.obj.param && this.namespaces.has(callee.obj.name))))
      || (callee.t === "index" && callee.key.t === "lit" && this.methods.has(String(callee.key.v)));
    if (!allowed) this.fail("call");
    const args: Node[] = [];
    if (!this.eat(")")) {
      do {
        if (this.peekPunct() === "...") this.fail("spread");
        args.push(this.expression());
      } while (this.eat(","));
      this.expect(")");
    }
    const method = callee.t === "member" ? callee.name : callee.t === "index" && callee.key.t === "lit" ? String(callee.key.v) : undefined;
    if (method && CALLBACK_METHODS.has(method) && this.methods.has(method) && args[0]?.t !== "arrow"
      && !(callee.t === "member" && callee.obj.t === "id" && !callee.obj.param && this.namespaces.has(callee.obj.name))) this.fail(`${method} without an arrow function`);
    return { t: "call", callee, args, optional };
  }

  isParam(name: string) { return this.params.some(scope => scope.includes(name)); }

  arrowAfter(params: string[]): Node {
    this.params.push(params);
    const body = this.expression();
    this.params.pop();
    return { t: "arrow", params, body };
  }

  primary(): Node {
    this.skip();
    const s = this.src;
    const c = s[this.pos];
    if (c === undefined) this.fail("unexpected end");
    if (c === "\"" || c === "'") return { t: "lit", v: this.string(c) };
    if (c === "`") return this.template();
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(s[this.pos + 1] ?? ""))) return { t: "lit", v: this.number() };
    if (c === "{") return this.object();
    if (c === "/") return this.regex();
    if (c === "[") {
      this.pos++;
      const items: Node[] = [];
      if (!this.eat("]")) {
        do {
          if (this.peekPunct() === "]") break;
          if (this.peekPunct() === ",") this.fail("array hole");
          // `[...set]`: a Set or collection as an array
          if (this.eat("...")) items.push({ t: "spread", arg: this.expression() });
          else items.push(this.expression());
        } while (this.eat(","));
        this.expect("]");
      }
      return { t: "arr", items };
    }
    if (c === "(") {
      // `(a, b) => ...` or a parenthesised expression
      const start = this.pos;
      this.pos++;
      const params: string[] = [];
      let arrow = true;
      if (!this.eat(")")) {
        do {
          const w = this.peekWord();
          if (!w || KEYWORDS_REFUSED.has(w) || REFUSED_NAMES.has(w)) { arrow = false; break; }
          this.pos += w.length;
          params.push(w);
        } while (this.eat(","));
        if (arrow && !this.eat(")")) arrow = false;
      }
      if (arrow && this.eat("=>")) return this.arrowAfter(params);
      this.pos = start + 1;
      const inner = this.expression();
      this.expect(")");
      return inner;
    }
    const w = this.peekWord();
    if (!w) this.fail("unexpected character");
    if (KEYWORDS_REFUSED.has(w) || REFUSED_NAMES.has(w) || w.startsWith("__dae")) this.fail(`name ${w}`);
    this.pos += w.length;
    if (w === "true") return { t: "lit", v: true };
    if (w === "false") return { t: "lit", v: false };
    if (w === "null") return { t: "lit", v: null };
    if (this.peekPunct() === "=>") { this.pos += 2; return this.arrowAfter([w]); }
    return { t: "id", name: w, param: this.isParam(w) };
  }

  /** A plain object literal: name or string keys, values or shorthand names; no methods, accessors, spread or computed keys */
  object(): Node {
    this.pos++;
    const props: [string, Node][] = [];
    if (this.eat("}")) return { t: "obj", props };
    do {
      if (this.peekPunct() === "}") break;
      this.skip();
      const c = this.src[this.pos];
      let key: string;
      if (c === "\"" || c === "'") key = this.string(c);
      else if (/[0-9]/.test(c ?? "")) key = String(this.number());
      else {
        const w = this.peekWord();
        if (!w) this.fail("property key");
        this.pos += w.length;
        key = w;
        if (this.peekPunct() !== ":") {
          // Shorthand `{ a }`: the name's value
          if (KEYWORDS_REFUSED.has(w) || REFUSED_NAMES.has(w) || w.startsWith("__dae") || ["true", "false", "null"].includes(w)) this.fail(`name ${w}`);
          props.push([key, { t: "id", name: w, param: this.isParam(w) }]);
          continue;
        }
      }
      if (REFUSED_NAMES.has(key)) this.fail(`property ${key}`);
      this.expect(":");
      props.push([key, this.expression()]);
    } while (this.eat(","));
    this.expect("}");
    return { t: "obj", props };
  }

  /** A regular expression literal, as JavaScript reads one */
  regex(): Node {
    const s = this.src;
    let inClass = false;
    let i = this.pos + 1;
    for (;; i++) {
      const c = s[i];
      if (c === undefined || c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") this.fail("unterminated regular expression");
      if (c === "\\") { i++; if (s[i] === undefined || /[\n\r\u2028\u2029]/.test(s[i])) this.fail("regular expression"); continue; }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
    }
    const body = s.slice(this.pos + 1, i);
    const flags = /^[a-z]*/.exec(s.slice(i + 1))![0];
    if (!body || /[^dgimsuyv]/.test(flags) || new Set(flags).size !== flags.length) this.fail("regular expression");
    try { new RegExp(body, flags); } catch { this.fail("regular expression"); }
    this.pos = i + 1 + flags.length;
    if (/[\w$]/.test(s[this.pos] ?? "")) this.fail("regular expression");
    return { t: "regex", body, flags };
  }

  number(): number {
    const m = /^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(this.src.slice(this.pos));
    if (!m || /^0\d/.test(m[0])) this.fail("number");
    this.pos += m[0].length;
    if (/[\w$]/.test(this.src[this.pos] ?? "")) this.fail("number");
    return Number(m[0]);
  }

  escape(): string {
    const s = this.src;
    const c = s[this.pos++];
    switch (c) {
      case "n": return "\n";
      case "t": return "\t";
      case "r": return "\r";
      case "b": return "\b";
      case "f": return "\f";
      case "v": return "\v";
      case "0": if (/[0-9]/.test(s[this.pos] ?? "")) this.fail("octal escape"); return "\0";
      case "x": { const h = s.slice(this.pos, this.pos + 2); if (!/^[0-9a-fA-F]{2}$/.test(h)) this.fail("escape"); this.pos += 2; return String.fromCharCode(parseInt(h, 16)); }
      case "u": {
        let h: string;
        if (s[this.pos] === "{") { const end = s.indexOf("}", this.pos); h = s.slice(this.pos + 1, end); this.pos = end + 1; }
        else { h = s.slice(this.pos, this.pos + 4); this.pos += 4; }
        if (!/^[0-9a-fA-F]{1,6}$/.test(h) || parseInt(h, 16) > 0x10ffff) this.fail("escape");
        return String.fromCodePoint(parseInt(h, 16));
      }
      case "\r": if (s[this.pos] === "\n") this.pos++; return "";
      case "\n": case " ": case " ": return "";
      case undefined: this.fail("escape");
      default: if (/[1-9]/.test(c)) this.fail("octal escape"); return c;
    }
  }

  string(quote: string): string {
    const s = this.src;
    let out = "";
    this.pos++;
    for (;;) {
      const c = s[this.pos++];
      if (c === undefined || c === "\n" || c === "\r") this.fail("unterminated string");
      if (c === quote) return out;
      out += c === "\\" ? this.escape() : c;
    }
  }

  template(): Node {
    const s = this.src;
    const parts: string[] = [];
    const exprs: Node[] = [];
    let out = "";
    this.pos++;
    for (;;) {
      const c = s[this.pos++];
      if (c === undefined) this.fail("unterminated template");
      if (c === "`") { parts.push(out); return { t: "tmpl", parts, exprs }; }
      if (c === "\\") { out += this.escape(); continue; }
      if (c === "$" && s[this.pos] === "{") {
        this.pos++;
        parts.push(out);
        out = "";
        exprs.push(this.expression());
        this.expect("}");
        continue;
      }
      out += c === "\r" ? (s[this.pos] === "\n" ? (this.pos++, "\n") : "\n") : c;
    }
  }
}

/** The code a checked expression runs as: every operand parenthesised, keys checked when read */
function emit(node: Node): string {
  switch (node.t) {
    case "lit": return typeof node.v === "string" ? JSON.stringify(node.v) : `(${String(node.v)})`;
    case "id": return node.name;
    case "tmpl": return `(${node.parts.map((part, i) => JSON.stringify(part) + (i < node.exprs.length ? ` + ${HELPER_STR}(${emit(node.exprs[i])})` : "")).join(" + ")})`;
    case "arr": return `[${node.items.map(emit).join(", ")}]`;
    case "spread": return `...(${emit(node.arg)})`;
    case "regex": return `(/${node.body}/${node.flags})`;
    case "obj": return `({ ${node.props.map(([k, v]) => `${JSON.stringify(k)}: ${emit(v)}`).join(", ")} })`;
    case "unary": return `(${node.op}${/^[a-z]/.test(node.op) ? " " : ""}(${emit(node.arg)}))`;
    case "bin": return `((${emit(node.left)}) ${node.op} (${emit(node.right)}))`;
    case "cond": return `((${emit(node.test)}) ? (${emit(node.yes)}) : (${emit(node.no)}))`;
    case "arrow": return `((${node.params.join(", ")}) => (${emit(node.body)}))`;
    default: return `(${chain(node)})`;
  }
}

/** A member/call chain is emitted unbroken, so `?.` short-circuits all of it and a method keeps its object */
function chain(node: Node): string {
  switch (node.t) {
    case "member": return `${chain(node.obj)}${node.optional ? "?." : "."}${node.name}`;
    case "index": return `${chain(node.obj)}${node.optional ? "?." : ""}[${HELPER_KEY}(${emit(node.key)})]`;
    case "call": return `${chain(node.callee)}${node.optional ? "?." : ""}(${node.args.map(emit).join(", ")})`;
    default: return `(${emit(node)})`;
  }
}

function checkedKey(key: unknown): string | number | symbol {
  if (typeof key === "number") return key;
  const name = typeof key === "symbol" ? key : String(key);
  if (typeof name === "string" && REFUSED_NAMES.has(name)) throw new Refused(`property ${name}`);
  return name;
}
const toText = (value: unknown) => `${value}`;

/** The checked code for an expression, or why it was refused (exported for tests) */
export function checkExpression(text: string, { isAsync = false, namespaces = [] as readonly string[], methods = [] as readonly string[] } = {}): { code: string } | { refused: string } {
  try {
    return { code: emit(new Parser(text, isAsync, new Set(namespaces), new Set([...READ_METHODS, ...methods])).parse()) };
  } catch (err) {
    if (err instanceof Refused) return { refused: err.message };
    throw err;
  }
}

type CompiledFn = (sandbox: object, key: typeof checkedKey, str: typeof toText) => unknown;
type Compiled = { fn: CompiledFn, checked: boolean } | { refused: string };
const compiled = new Map<string, Compiled>();
const reported = new Set<string>();
const refusedListeners: ((text: string) => void)[] = [];
/** Told once a session of each expression refused on this client (the approval window asks a GM) */
export function onExpressionRefused(listener: (text: string) => void) { refusedListeners.push(listener); }
const MAX_CACHE = 5000;

function compile(text: string, isAsync: boolean, namespaces: readonly string[], methods: readonly string[], enforced: boolean): Compiled {
  const cacheKey = `${enforced ? "e" : "o"}${isAsync ? "a" : "s"}${namespaces.join(",")}|${methods.join(",")}\u0000${text}`;
  let entry = compiled.get(cacheKey);
  if (entry) return entry;
  let code: string | undefined;
  let checked = false;
  if (enforced) {
    const check = checkExpression(text, { isAsync, namespaces, methods });
    if ("code" in check) { code = check.code; checked = true; }
    // Outside what is checked: as written, if the text itself is vouched for
    else if (vouchedBy(scriptHash(text))) code = text;
    else entry = { refused: check.refused };
  } else code = text;
  if (!entry) {
    const src = `with (sandbox) { return ${code} }`;
    const Fn = (isAsync ? (async function () { }).constructor : Function) as unknown as new (...args: string[]) => CompiledFn;
    entry = { fn: new Fn("sandbox", HELPER_KEY, HELPER_STR, src), checked };
  }
  if (compiled.size >= MAX_CACHE) compiled.clear();
  compiled.set(cacheKey, entry!);
  return entry!;
}

/** Changing the approval records changes what is allowed */
export function clearExpressionCache() { compiled.clear(); reported.clear(); }
onRecordsChanged(clearExpressionCache);

export interface EvaluateOptions {
  /** Evaluate as async (the expression may `await`); the result is then a promise */
  isAsync?: boolean;
  /** Returned when the expression throws, fails to compile or is refused */
  onErrorReturn?: unknown;
  /** Names in the sandbox whose every function may be called (a caller's own helpers: `MidiQOL.canSee(...)`) */
  namespaces?: readonly string[];
  /** Further read-only method names the caller's values have (beside READ_METHODS) */
  methods?: readonly string[];
  /** Told of an error or refusal (`refused` true for a refusal) */
  onError?: (err: unknown, refused: boolean) => void;
}

/**
 * Evaluate an expression with its names looked up in `sandbox` (then Math); nothing can be assigned to the sandbox
 * @returns the result (a promise with `isAsync`), or `onErrorReturn`
 */
export function evaluateExpression(text: string, sandbox: object, options: EvaluateOptions = {}): unknown {
  const { isAsync = false, onErrorReturn, namespaces = [], methods = [], onError } = options;
  const fail = (err: unknown, refused: boolean) => {
    if (refused) {
      if (!reported.has(text)) {
        reported.add(text);
        console.warn(`dae | expression refused (not checked or approved): ${text}`, err);
        for (const listener of refusedListeners) {
          try { listener(text); } catch (e) { console.warn("dae | expression refusal listener failed", e); }
        }
      }
    }
    onError?.(err, refused);
    return onErrorReturn;
  };
  let entry: Compiled;
  try { entry = compile(String(text), isAsync, namespaces, methods, approvalEnforced()); }
  catch (err) { return isAsync ? Promise.resolve(fail(err, false)) : fail(err, false); }
  if ("refused" in entry) {
    const result = fail(new Error(entry.refused), true);
    return isAsync ? Promise.resolve(result) : result;
  }
  const proxy = new Proxy(sandbox, {
    has: (_t, k) => !HELPERS.has(k as string),
    get: (t, k) => k === Symbol.unscopables ? undefined : ((t as Record<PropertyKey, unknown>)[k] ?? (Math as unknown as Record<PropertyKey, unknown>)[k]),
    set: () => false
  });
  try {
    const result = entry.fn(proxy, checkedKey, toText);
    if (isAsync) return Promise.resolve(result).catch(err => fail(err, err instanceof Refused));
    return result;
  } catch (err) {
    return isAsync ? Promise.resolve(fail(err, err instanceof Refused)) : fail(err, err instanceof Refused);
  }
}
