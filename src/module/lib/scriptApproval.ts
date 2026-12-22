/*
 * Approval of script text stored on documents (item and activity macros, an effect's macro), as Foundry 14.371 approves
 * world script macros. Each user's own User document records hashes of the script text that user saved (`authored`);
 * a GM's records the text they approved (`approved`). A player can write only their own User document, so a hash on
 * another user's record came from that user. Text runs if a current GM approved it, a current Trusted user wrote it,
 * the running user wrote it, or it is unchanged from a module's or the system's compendium. One world setting
 * (scriptApproval) covers macros and condition expressions; off, everything runs.
 */

export const APPROVAL_SETTING = "scriptApproval";
const FLAG = "scripts";

type Records = { authored?: string[], approved?: string[] };

// ---- hashing: SHA-256 (synchronous: condition checks are), first 128 bits as hex ----

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);

export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const length = ((bytes.length + 9 + 63) >> 6) << 6;
  const data = new Uint8Array(length);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(length - 8, Math.floor(bytes.length / 0x20000000));
  view.setUint32(length - 4, (bytes.length << 3) >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  return [...h].map(x => x.toString(16).padStart(8, "0")).join("");
}

/** The key a script text is recorded under */
export function scriptHash(text: string): string {
  return sha256Hex(text.trim()).slice(0, 32);
}

// ---- the setting ----

/** On: "enforce", or "auto" (the default) with midi-qol 14.20.0 or later active */
export function approvalEnforced(): boolean {
  let mode: string;
  try { mode = game.settings.get("dae", "scriptApproval"); } catch { return false; }
  if (mode === "enforce") return true;
  if (mode !== "auto") return false;
  const midi = game.modules.get("midi-qol");
  return !!midi?.active && !foundry.utils.isNewerVersion("14.20.0", midi.version ?? "0");
}

// ---- the records ----

let index: { authored: Map<string, Set<string>>, approved: Map<string, Set<string>> } | undefined;
const changeListeners: (() => void)[] = [];
/** Called when the records change (what they allow changes) */
export function onRecordsChanged(listener: () => void) { changeListeners.push(listener); }
function recordsChanged() { index = undefined; for (const listener of changeListeners) listener(); }

function records(user: User.Implementation): Records {
  return (foundry.utils.getProperty(user, `flags.dae.${FLAG}`) ?? {}) as Records;
}

function recordIndex() {
  if (index) return index;
  index = { authored: new Map(), approved: new Map() };
  for (const user of game.users ?? []) {
    const r = records(user);
    index.authored.set(user.id!, new Set(r.authored ?? []));
    index.approved.set(user.id!, new Set(r.approved ?? []));
  }
  return index;
}

const sessionAllowed = new Set<string>();
let sessionAllowance = true;
/** Whether texts allowed for the session count (off: approval's own tests run as a table would see it) */
export function useSessionAllowance(on: boolean) { sessionAllowance = on; recordsChanged(); }
/**
 * Let script texts run on this client until it reloads, recording nothing (a test module allowing the macros its
 * tests write by script)
 */
export function allowForSession(texts: string[]) {
  for (const text of texts) if (text?.trim()) sessionAllowed.add(scriptHash(text));
  recordsChanged();
}

/** Why a text may run, or undefined if nothing vouches for it (the compendium check is separate) */
export function vouchedBy(hash: string, runner: User.Implementation | null | undefined = game.user): "approved" | "trusted" | "own" | "session" | undefined {
  if (sessionAllowance && sessionAllowed.has(hash)) return "session";
  const { authored, approved } = recordIndex();
  for (const user of game.users ?? []) {
    if (user.isGM && approved.get(user.id!)?.has(hash)) return "approved";
  }
  for (const user of game.users ?? []) {
    if (user.isTrusted && authored.get(user.id!)?.has(hash)) return "trusted";
  }
  if (runner && authored.get(runner.id!)?.has(hash)) return "own";
  return undefined;
}

// ---- compendium content ----

const packTexts = new Map<string, Promise<Set<string>>>();
/** The same, once fetched: for an answer without waiting (checkScriptNow) */
const packTextsFetched = new Map<string, Set<string>>();

/** The compendium source of a document, or of the top-level document it is embedded in */
function compendiumSource(document: foundry.abstract.Document.Any | null | undefined): string | undefined {
  let source = sourceOf(document);
  for (let doc = document?.parent; !source && doc; doc = doc.parent) source = sourceOf(doc);
  return source;
}

/** The script text hashes in a document's source in a module's or the system's compendium (none if not from one) */
function compendiumHashes(document: foundry.abstract.Document.Any | null | undefined): Promise<Set<string>> {
  const source = compendiumSource(document);
  if (!source?.startsWith("Compendium.")) return Promise.resolve(new Set());
  const packId = source.split(".").slice(1, 3).join(".");
  const pack = game.packs?.get(packId);
  if (!pack || pack.metadata.packageType === "world") return Promise.resolve(new Set());
  let found = packTexts.get(source);
  if (!found) {
    found = fromUuid(source).then(doc => new Set(scriptTexts(doc?.toObject()).map(scriptHash))).catch(() => new Set<string>());
    packTexts.set(source, found);
    void found.then(hashes => packTextsFetched.set(source, hashes));
  }
  return found;
}

function sourceOf(document: foundry.abstract.Document.Any | null | undefined): string | undefined {
  const source = foundry.utils.getProperty(document ?? {}, "_stats.compendiumSource");
  return typeof source === "string" ? source : undefined;
}

// ---- where script text is stored ----

const SCRIPT_PATH = /(^|\.)(macro\.command|macro\.data\.command|macroData\.command|itemMacro)$/;

/** Script texts in document data or an update diff, at the paths DAE and midi store them */
export function scriptTexts(data: unknown, path = "", out: string[] = []): string[] {
  // An effect change setting one of those paths (DAE's item-targeting changes)
  if (data && typeof data === "object" && "key" in data && "value" in data && typeof data.key === "string" && typeof data.value === "string"
    && SCRIPT_PATH.test(data.key.replace(/^activities\[[^\]]*\]/, "activities")) && data.value.trim()) out.push(data.value);
  if (typeof data === "string") {
    if (SCRIPT_PATH.test(path) && data.trim()) out.push(data);
  } else if (Array.isArray(data)) data.forEach(v => scriptTexts(v, path, out));
  else if (data && typeof data === "object") {
    for (const [k, v] of Object.entries(data)) scriptTexts(v, path ? `${path}.${k}` : k, out);
  }
  return out;
}

const pending = new Set<string>();
let flushing: Promise<unknown> | undefined;

/** Record text this client's user saved in an editor */
export function recordAuthored(texts: string[]) {
  const user = game.user;
  if (!user || !texts.length) return;
  const own = recordIndex().authored.get(user.id!) ?? new Set();
  for (const text of texts) {
    const hash = scriptHash(text);
    if (!own.has(hash)) pending.add(hash);
  }
  if (!pending.size || flushing) return;
  flushing = Promise.resolve().then(async () => {
    const add = [...pending];
    pending.clear();
    const now = records(user).authored ?? [];
    await user.update({ flags: { dae: { [FLAG]: { authored: [...new Set([...now, ...add])] } } } });
  }).catch(err => console.error("dae | could not record script text", err)).finally(() => { flushing = undefined; if (pending.size) recordAuthored([]); });
}

/** A GM approves script texts (one update) */
export async function approveScripts(texts: string[]): Promise<boolean> {
  const user = game.user;
  if (!user?.isGM) return false;
  const now = records(user).approved ?? [];
  const add = [...new Set(texts.filter(t => t?.trim()).map(scriptHash))].filter(h => !now.includes(h));
  if (add.length) await user.update({ flags: { dae: { [FLAG]: { approved: [...now, ...add] } } } });
  return true;
}

/** A GM approves script text */
export async function approveScript(text: string): Promise<boolean> {
  const user = game.user;
  if (!user?.isGM || !text?.trim()) return false;
  const hash = scriptHash(text);
  const now = records(user).approved ?? [];
  if (!now.includes(hash)) await user.update({ flags: { dae: { [FLAG]: { approved: [...now, hash] } } } });
  return true;
}

// ---- the decision ----

export interface ScriptCheck { allowed: boolean, reason: "off" | "approved" | "trusted" | "own" | "session" | "compendium" | "refused" }

/**
 * Whether stored script text may run on this client
 * @param document the document it is stored on (or that carried it here), for its compendium source
 */
export async function checkScript(text: string, { document }: { document?: foundry.abstract.Document.Any | null } = {}): Promise<ScriptCheck> {
  if (!approvalEnforced()) return { allowed: true, reason: "off" };
  const hash = scriptHash(text);
  const vouched = vouchedBy(hash);
  if (vouched) return { allowed: true, reason: vouched };
  if ((await compendiumHashes(document)).has(hash)) return { allowed: true, reason: "compendium" };
  return { allowed: false, reason: "refused" };
}

/**
 * The same decision where it can be made without waiting, else undefined (its compendium source is not fetched yet):
 * for code that must run the script before it returns, as a hook that changes a pending update does
 */
export function checkScriptNow(text: string, { document }: { document?: foundry.abstract.Document.Any | null } = {}): ScriptCheck | undefined {
  if (!approvalEnforced()) return { allowed: true, reason: "off" };
  const hash = scriptHash(text);
  const vouched = vouchedBy(hash);
  if (vouched) return { allowed: true, reason: vouched };
  const source = compendiumSource(document);
  if (source && packTextsFetched.get(source)?.has(hash)) return { allowed: true, reason: "compendium" };
  return undefined;
}

/** Tell the user a script was refused */
export function notifyRefused(name: string) {
  ui.notifications?.warn(game.i18n?.format("MACRO.APPROVAL.Required", { name }) ?? `${name} must be approved`, { console: true });
}

// ---- hooks ----

export function initScriptApproval() {
  game.settings.register("dae", "scriptApproval", {
    name: "dae.scriptApproval.Name",
    hint: "dae.scriptApproval.Hint",
    scope: "world",
    config: true,
    type: String,
    choices: { auto: "dae.scriptApproval.auto", enforce: "dae.scriptApproval.enforce", off: "dae.scriptApproval.off" },
    default: "auto"
  });
  Hooks.on("updateUser", (_user: User.Implementation, changes: Record<string, unknown>) => {
    if (foundry.utils.hasProperty(changes, `flags.dae.${FLAG}`) || "role" in changes) recordsChanged();
  });
  Hooks.on("createUser", recordsChanged);
  Hooks.on("deleteUser", recordsChanged);
  // Text is recorded as written where a user saves it in an editor (DAE's macro editor and effect sheet, midi's
  // activity macro editor: recordAuthored), never from document hooks: a client copying text in automation (a GM's
  // client applying a player's effect) would vouch for what it did not write.
}
