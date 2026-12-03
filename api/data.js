import { roleFor, noteVisible } from './_auth.js';

// Stan grafiku trzymany w jednym wierszu bazy Supabase (schemat grafik), z historią
// ostatnich 100 wersji i kontrolą wersji przy zapisie (bez nadpisywania cudzych zmian).
// Dostęp tylko przez funkcje grafik_get / grafik_put z tajnym kluczem serwera.
const PEOPLE = ['tomek', 'natalia', 'kuba'];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

async function rpc(fn, args) {
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: process.env.SUPABASE_ANON_KEY, Authorization: `Bearer ${process.env.SUPABASE_ANON_KEY}` },
    body: JSON.stringify({ p_secret: process.env.GRAFIK_DB_SECRET, ...args }),
    cache: 'no-store',
  });
  if (!r.ok) throw new Error(`db ${fn} ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

export async function load() {
  const r = await rpc('grafik_get', {});
  const state = r.data || { shifts: [], notes: [] };
  return { state, v: Number(r.version) || 0, empty: !r.data };
}

export async function save(state, v) {
  const r = await rpc('grafik_put', { p_data: state, p_version: v });
  if (!r.ok) { const e = new Error('conflict'); e.conflict = true; throw e; }
  return r.version;
}

// Odczyt → zmiana → zapis; przy jednoczesnym zapisie kogoś innego ponawia na świeżych danych
async function mutate(fn) {
  for (let i = 0; i < 4; i++) {
    const { state, v } = await load();
    const out = fn(state);
    if (out && out.stop) return out;
    try { await save(state, v); return { state }; } catch (e) { if (!e.conflict) throw e; }
  }
  throw new Error('conflict');
}

function clean(kind, d) {
  if (!d || typeof d !== 'object' || !DATE.test(d.date)) return null;
  if (kind === 'shifts') {
    if (!PEOPLE.includes(d.person)) return null;
    // Wpis tekstowy zamiast godzin (np. FERIE, URLOP, L4)
    const label = String(d.label || '').trim().slice(0, 24);
    if (label) return { date: d.date, person: d.person, label };
    if (!TIME.test(d.start) || !TIME.test(d.end)) return null;
    return { date: d.date, person: d.person, start: d.start, end: d.end, extra: !!d.extra };
  }
  const text = String(d.text || '').trim().slice(0, 300);
  const raw = Array.isArray(d.persons) ? d.persons : (d.person ? [d.person] : []);
  if (!text || raw.some(p => !PEOPLE.includes(p))) return null;
  const persons = PEOPLE.filter(p => raw.includes(p)); // bez duplikatów, stała kolejność
  return { date: d.date, persons, text, created: Number(d.created) || Date.now() };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const role = roleFor(req.headers['x-key']);
  // Diagnostyka: kto się łączy (bez pełnego klucza)
  const k = String(req.headers['x-key'] || '');
  console.log(JSON.stringify({ m: req.method, role: role || 'BRAK', key: k ? k.slice(0, 3) + '…(' + k.length + ')' : 'pusty', ua: String(req.headers['user-agent'] || '').slice(0, 120) }));
  if (!role) return res.status(401).json({ error: 'key' });
  const view = (st, extra = {}) => ({ shifts: st.shifts || [], notes: (st.notes || []).filter(n => noteVisible(role, n)), role, updated: st.updated || 0, ...extra });
  try {
    if (req.method === 'GET') {
      const { state, empty } = await load();
      return res.status(200).json(view(state, { empty, restored: !!state.restored, restoredFrom: state.restoredFrom || 0 }));
    }
    if (req.method === 'POST') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
      if (b.action === 'restore') return restore(req, res, role, b, view);
      const { action, kind, id } = b;
      if (!['shifts', 'notes'].includes(kind) || !ID.test(id || '')) return res.status(400).json({ error: 'bad request' });
      let d = null;
      if (action === 'set') {
        d = clean(kind, b.data);
        if (!d) return res.status(400).json({ error: 'invalid data' });
        if (kind === 'notes' && !noteVisible(role, d)) return res.status(403).json({ error: 'forbidden' });
      } else if (action !== 'delete') return res.status(400).json({ error: 'bad action' });
      const out = await mutate(state => {
        const listK = state[kind] || (state[kind] = []);
        const i = listK.findIndex(x => x.id === id);
        // Widok ograniczony nie może ruszać notatek, których nie widzi
        if (kind === 'notes' && i >= 0 && !noteVisible(role, listK[i])) return { stop: true, forbidden: true };
        if (action === 'delete') { if (i >= 0) listK.splice(i, 1); }
        else if (i >= 0) listK[i] = { id, ...d }; else listK.push({ id, ...d });
        state.updated = Date.now();
        delete state.restored; delete state.restoredFrom; // ktoś już edytuje – kopie z urządzeń nie nadpiszą zmian
      });
      if (out.forbidden) return res.status(403).json({ error: 'forbidden' });
      return res.status(200).json(view(out.state));
    }
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).end();
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'server' });
  }
}

// Odtworzenie danych z kopii zapisanej na urządzeniu (tylko pełny widok).
// Przyjmowane, gdy baza jest pusta albo gdy zawiera tylko wcześniej odtworzoną, starszą kopię,
// której nikt jeszcze nie edytował. Najnowsza kopia wygrywa.
async function restore(req, res, role, b, view) {
  if (role !== 'full') return res.status(403).json({ error: 'forbidden' });
  const src = b.state || {};
  const from = Number(src.updated) || 0;
  const shifts = (Array.isArray(src.shifts) ? src.shifts : []).filter(s => s && ID.test(s.id || '')).map(s => { const d = clean('shifts', s); return d && { id: s.id, ...d }; }).filter(Boolean);
  const notes = (Array.isArray(src.notes) ? src.notes : []).filter(n => n && ID.test(n.id || '')).map(n => { const d = clean('notes', n); return d && { id: n.id, ...d }; }).filter(Boolean);
  if (!shifts.length) return res.status(200).json({ restored: false, reason: 'pusta kopia' });
  const out = await mutate(state => {
    const empty = !(state.shifts || []).length && !(state.notes || []).length;
    const newer = state.restored && from > (state.restoredFrom || 0);
    if (!empty && !newer) return { stop: true, skip: true };
    Object.assign(state, { shifts, notes, updated: Date.now(), restored: true, restoredFrom: from });
  });
  if (out.skip) return res.status(200).json({ restored: false, reason: 'dane są już aktualne' });
  return res.status(200).json({ restored: true, shifts: shifts.length, notes: notes.length, from, ...view(out.state) });
}
