import { roleFor } from './_auth.js';
import { load, save } from './data.js';

// Wgrywanie grafiku hurtem (tylko z pełnym kluczem). Zadania są zdefiniowane w kodzie,
// żeby nikt nie mógł wgrać czegoś przypadkowego z zewnątrz.
//   GET /api/import?k=<pełny klucz>&job=<nazwa>&dry=1  → podgląd bez zapisu
//   GET /api/import?k=<pełny klucz>&job=<nazwa>        → zapis
// Zadanie typu "cycle": osoba pracuje `on` dni, potem ma `off` dni wolnego, zaczynając od `start`.
// W zakresie [from, end] jej dotychczasowe zmiany są zastępowane wygenerowanymi.
const JOBS = {
  'ferie-2027-01': { type: 'labels', from: '2027-01-15', end: '2027-01-24', entries: [
    ...['natalia', 'kuba'].map(person => ({ date: '2027-01-15', person, label: 'PRE FERIE' })),
    ...[16, 17, 18, 19, 20, 21, 22, 23].flatMap(d => ['natalia', 'kuba'].map(person => ({ date: `2027-01-${String(d).padStart(2, '0')}`, person, label: 'FERIE' }))),
    ...['natalia', 'kuba'].map(person => ({ date: '2027-01-24', person, label: 'POST FERIE' })),
  ] },
  // Kontynuacja rytmu z lutego (bloki 4–10 i 18–24.02) od marca do końca roku; styczeń i luty ustawione ręcznie
  'natalia-2027-od-marca': { type: 'cycle', person: 'natalia', start: '2027-02-18', from: '2027-03-01', end: '2027-12-31', on: 7, off: 7, startT: '07:00', endT: '19:00' },
  'natalia-2027': { type: 'cycle', person: 'natalia', start: '2027-01-07', from: '2027-01-01', end: '2027-12-31', on: 7, off: 7, startT: '07:00', endT: '19:00',
    exclude: ['2027-01-21', '2027-01-22', '2027-01-23', '2027-01-24'] }, // ferie – usunięte ręcznie 28.11
};

const iso = d => d.toISOString().slice(0, 10);
const day = s => new Date(s + 'T00:00:00Z');

function generate(j) {
  const out = [];
  const s = day(j.start), e = day(j.end), period = j.on + j.off;
  for (let d = new Date(s); d <= e; d.setUTCDate(d.getUTCDate() + 1)) {
    const n = Math.round((d - s) / 864e5);
    if (n % period < j.on) {
      const date = iso(d);
      if ((j.exclude || []).includes(date) || date < j.from) continue;
      out.push({ id: `${date}-${j.person}`, date, person: j.person, start: j.startT, end: j.endT, extra: false });
    }
  }
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (roleFor(req.query.k) !== 'full') return res.status(401).json({ error: 'key' });
  const j = JOBS[String(req.query.job || '')];
  if (!j) return res.status(404).json({ error: 'job', jobs: Object.keys(JOBS) });
  if (j.type === 'labels') return labels(req, res, j);
  const add = generate(j);
  const { state, v } = await load();
  const inRange = s => s.person === j.person && s.date >= j.from && s.date <= j.end;
  const removed = (state.shifts || []).filter(inRange);
  const summary = {
    job: req.query.job, person: j.person, from: j.from, to: j.end,
    removedExisting: removed.length, added: add.length, hours: add.length * 12, restoredFlagKept: !!state.restored,
    first: add.slice(0, 3).map(s => s.date), last: add.slice(-3).map(s => s.date),
    notesUntouched: (state.notes || []).length,
  };
  if (req.query.dry) return res.status(200).json({ dryRun: true, ...summary });
  state.shifts = (state.shifts || []).filter(s => !inRange(s)).concat(add);
  state.updated = Date.now();
  await save(state, v);
  return res.status(200).json({ saved: true, ...summary, totalShifts: state.shifts.length });
}

// Zadanie typu "labels": wpisy tekstowe w polach osób. Podmienia tylko wpisy o tych samych id,
// zmian z godzinami nie rusza (konflikty tylko raportuje).
async function labels(req, res, j) {
  const add = j.entries.map(e => ({ id: `${e.date}-${e.person}-lbl`, date: e.date, person: e.person, label: e.label }));
  const ids = new Set(add.map(e => e.id));
  const { state, v } = await load();
  const conflicts = (state.shifts || []).filter(s => !s.label && add.some(e => e.date === s.date && e.person === s.person))
    .map(s => `${s.date} ${s.person} ${s.start}-${s.end}`);
  const summary = { job: req.query.job, added: add.length, replacedSame: (state.shifts || []).filter(s => ids.has(s.id)).length, conflictsWithShifts: conflicts };
  if (req.query.dry) return res.status(200).json({ dryRun: true, ...summary });
  state.shifts = (state.shifts || []).filter(s => !ids.has(s.id)).concat(add);
  state.updated = Date.now();
  await save(state, v);
  return res.status(200).json({ saved: true, ...summary });
}
