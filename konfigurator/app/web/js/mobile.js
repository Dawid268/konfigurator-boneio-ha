// Mobile light recognition: pure helpers (Polish dictation parsing, speech
// support detection, session ordering, initial-firmware preview).
// No DOM access at module load: runs in the browser and in Node tests.
import { applyInitialFirmware, ctrlById, outputs, pairMode, pairOf, profileOf } from './gen.js';

const PL_FOLD = { ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z' };

export function normalizePl(s) {
  return String(s ?? '').toLowerCase()
    .replace(/[ąćęłńóśźż]/g, (c) => PL_FOLD[c])
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

// Locative-ish variants of one word (normalized form): "kuchnia" -> kuchni,
// "salon" -> salonie, "hol" -> holu, "pokój" -> pokoju, "łazienka" -> łazience.
function wordVariants(w) {
  const out = new Set([w]);
  if (w.endsWith('ia')) { out.add(`${w.slice(0, -2)}i`); out.add(`${w.slice(0, -2)}ie`); }
  else if (w.endsWith('ka')) { out.add(`${w.slice(0, -2)}ce`); out.add(`${w.slice(0, -2)}ke`); }
  else if (w.endsWith('ga')) { out.add(`${w.slice(0, -2)}dze`); }
  else if (w.endsWith('a')) { out.add(`${w.slice(0, -1)}ie`); out.add(`${w.slice(0, -1)}y`); out.add(`${w.slice(0, -1)}e`); }
  else if (w.endsWith('j')) { out.add(`${w.slice(0, -1)}ju`); }
  else if (/[^aeiouy]$/.test(w)) { out.add(`${w}u`); out.add(`${w}ie`); out.add(`${w}e`); }
  else if (w.endsWith('o')) { out.add(`${w.slice(0, -1)}ie`); }
  return out;
}

// All normalized variants of a (possibly multi-word) room name.
export function roomVariants(name) {
  const words = normalizePl(name).split(' ').filter(Boolean);
  if (!words.length) return new Set();
  const out = new Set([words.join(' ')]);
  // Inflect the first word ("pokój dziecka" -> "pokoju dziecka")...
  for (const v of wordVariants(words[0])) out.add([v, ...words.slice(1)].join(' '));
  // ...and the last word ("pokój dziecka" -> "pokój dziecmi" is wrong, but
  // "sypialnia główna" -> "w sypialni głównej"-style forms stay harmless:
  // only exact phrase matches count, so an unused variant costs nothing).
  if (words.length > 1) {
    for (const v of wordVariants(words[words.length - 1])) out.add([...words.slice(0, -1), v].join(' '));
  }
  return out;
}

// Typical rooms a user may dictate before they exist in the project.
export const TYPICAL_ROOMS = [
  'Salon', 'Kuchnia', 'Sypialnia', 'Łazienka', 'Hol', 'Korytarz', 'Przedpokój',
  'Pokój dziecka', 'Pokój gościnny', 'Garaż', 'Pralnia', 'Garderoba', 'Jadalnia',
  'Gabinet', 'Biuro', 'Taras', 'Balkon', 'Spiżarnia', 'Kotłownia', 'Wiatrołap',
];

function sentenceCase(s) {
  const t = String(s || '').trim().replace(/[.!?]+$/, '');
  return t ? t[0].toUpperCase() + t.slice(1) : '';
}

/**
 * Parse dictated/typed text like "salon światło główne" or "w salonie światło
 * główne" into { roomName, roomId, name, matchedRoom }.
 * `areas` are existing project rooms ({id, name}); a matched typical room that
 * is not in the project returns roomId null with its canonical name (new room).
 * Without a room match the name is the whole text and the room falls back to
 * opts.currentRoomName/currentRoomId (the remembered room). Never invents a
 * room from an unknown first word.
 */
export function parseDictation(text, areas = [], opts = {}) {
  const clean = String(text || '').trim().replace(/\s+/g, ' ');
  const fallback = {
    roomName: opts.currentRoomName || '', roomId: opts.currentRoomId || null,
    name: sentenceCase(clean), matchedRoom: false,
  };
  if (!clean) return { ...fallback, name: '' };

  const variantToRoom = new Map();
  for (const a of areas || []) {
    if (!a?.name) continue;
    for (const v of roomVariants(a.name)) if (!variantToRoom.has(v)) variantToRoom.set(v, { name: a.name, id: a.id });
  }
  for (const name of TYPICAL_ROOMS) {
    for (const v of roomVariants(name)) if (!variantToRoom.has(v)) variantToRoom.set(v, { name, id: null });
  }

  const rawWords = clean.split(' ').map((w) => w.replace(/^[^0-9A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż]+|[^0-9A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż]+$/g, '')).filter(Boolean);
  const normWords = rawWords.map(normalizePl);

  // Try a phrase match starting at `start` (longest first).
  function matchAt(start) {
    for (let len = Math.min(3, normWords.length - start); len >= 1; len--) {
      const phrase = normWords.slice(start, start + len).join(' ');
      const hit = variantToRoom.get(phrase);
      if (hit) return { ...hit, len };
    }
    return null;
  }

  // Leading preposition ("w salonie ...", "na tarasie ...") is dropped when a
  // room follows; also try the room at the very end ("światło główne salon").
  const prep = ['w', 'we', 'na', 'przy', 'do'].includes(normWords[0]) ? 1 : 0;
  let hit = matchAt(prep);
  let restWords = null;
  if (hit) {
    restWords = rawWords.slice(prep + hit.len);
  } else if (!prep) {
    for (let len = Math.min(3, normWords.length - 1); len >= 1; len--) {
      const phrase = normWords.slice(normWords.length - len).join(' ');
      const endHit = variantToRoom.get(phrase);
      if (endHit) { hit = { ...endHit, len }; restWords = rawWords.slice(0, normWords.length - len); break; }
    }
  }
  if (!hit) return fallback;
  return {
    roomName: hit.name, roomId: hit.id ?? null,
    name: sentenceCase((restWords || []).join(' ')), matchedRoom: true,
  };
}

// Speech recognition needs a secure context and may be blocked by the
// embedding frame (HA ingress). Detects, never throws; `win`/`doc` are
// injectable for tests.
export function speechSupport(win, doc) {
  const w = win || {};
  const d = doc || {};
  const hasApi = !!(w.SpeechRecognition || w.webkitSpeechRecognition);
  const secure = w.isSecureContext !== false;
  let policyBlocked = false;
  try {
    const fp = d.featurePolicy || d.permissionsPolicy;
    if (fp) {
      if (typeof fp.allowsFeature === 'function' && fp.allowsFeature('microphone') === false) policyBlocked = true;
      const listed = typeof fp.features === 'function' ? fp.features() : (typeof fp.allowedFeatures === 'function' ? fp.allowedFeatures() : null);
      if (Array.isArray(listed) && !listed.includes('microphone')) policyBlocked = true;
    }
  } catch { /* featurePolicy not readable: not blocked by us */ }
  if (!secure) return { ok: false, hasApi, secure, policyBlocked, code: 'no-secure-context',
    message: 'Dyktowanie mikrofonem wymaga bezpiecznego połączenia (HTTPS). Ta strona otwarta przez zwykłe HTTP nie może użyć mikrofonu — wpisz tekst w polu poniżej (klawiatura telefonu ma własny mikrofon).' };
  if (policyBlocked) return { ok: false, hasApi, secure, policyBlocked, code: 'policy-blocked',
    message: 'Mikrofon jest zablokowany przez zasady tej strony lub ramki Home Assistant. Wpisz tekst w polu poniżej albo otwórz tę stronę poza ramką.' };
  if (!hasApi) return { ok: false, hasApi, secure, policyBlocked, code: 'no-api',
    message: 'Ta przeglądarka nie obsługuje rozpoznawania mowy. Wpisz tekst w polu poniżej (klawiatura telefonu ma własny mikrofon).' };
  return { ok: true, hasApi, secure, policyBlocked, code: 'ok', message: '' };
}

export function isFramed(win) {
  try { return !!(win && win.self !== win.top); } catch { return true; }
}

// Serializes async operations (fast clicks, navigation while a switch is in
// flight): each job runs after the previous one settles; a failure does not
// break the queue and is reported to its own caller.
export function createSerialQueue() {
  let tail = Promise.resolve();
  return (fn) => {
    const result = tail.then(() => fn());
    tail = result.then(() => {}, () => {});
    return result;
  };
}

export const isUnassigned = (c) => !!c && (c.unassigned === true || !c.area);
const outNum = (c) => Number(String(c.out || '').match(/\d+/)?.[0] || 0);

// Circuits of one controller in walk order, optionally only unassigned ones.
export function sessionCircuits(P, ctrlId, { onlyUnassigned = false } = {}) {
  return (P?.circuits || [])
    .filter((c) => c.ctrl === ctrlId && (!onlyUnassigned || isUnassigned(c)))
    .slice().sort((a, b) => outNum(a) - outNum(b) || String(a.id).localeCompare(String(b.id)));
}

// What the initial firmware adds for one controller, without touching P:
// runs applyInitialFirmware on a clone with the given exclusions.
export function initialFirmwarePreview(P, ctrlId, excludeOutputs = [], excludePairs = []) {
  const ctrl = ctrlById(P || {}, ctrlId);
  if (!ctrl) return null;
  const clone = JSON.parse(JSON.stringify(P));
  const added = applyInitialFirmware(clone, ctrlId, { excludeOutputs, excludePairs });
  const prof = profileOf(ctrl);
  const coverPairs = prof.pairs
    ? Array.from({ length: Math.ceil(outputs(ctrl).length / 2) }, (_, i) => i + 1).filter((p) => pairMode(ctrl, p) === 'cover')
    : [];
  return {
    ctrl, added,
    existing: (P.circuits || []).filter((c) => c.ctrl === ctrl.id),
    coverPairs,
    totalOutputs: outputs(ctrl).length,
  };
}
