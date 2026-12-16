'use strict';

const { lawId, officialGazetteExists } = require('./aiImport');
const manifests = [
  ...require('../../config/recent-laws.json').entries,
  ...require('../../config/recent-laws-2025.json').entries,
  ...require('../../config/recent-laws-2024.json').entries,
];

const currentYear = () => new Intl.DateTimeFormat('en', { timeZone: 'Europe/Athens', year: 'numeric' }).format();
const empty = () => ({ tracked: 0, text: 0, limited: 0, scans: 0, metadata: 0, missing: 0 });

// Batch membership is a lead, never evidence that a law has been imported.
// The modern sequence is separate from historical acts and citation placeholders.
function coveragePlan(sources, catalog, flags, rechecks, seeds = manifests, year = currentYear()) {
  const known = new Map();
  function track(id, key) {
    const match = /^law:([1-9]\d{0,5}):(\d{4})$/.exec(id);
    if (!match || match[2] < '1974' || match[2] > year) return;
    if (!known.has(id)) known.set(id, { number: match[1], year: match[2], key });
  }
  for (const batch of catalog) for (const n of batch.numbers) track(lawId(n, batch.year), batch.key);
  for (const { number, year } of seeds) track(lawId(number, year));
  for (const id of sources.keys()) track(id);
  for (const id of Object.keys(flags)) track(id);

  const totals = empty();
  const years = new Map();
  const queue = [];
  const resolved = [];
  const ordered = [...known].sort((a, b) => b[1].number - a[1].number || b[1].year - a[1].year);
  let previous;
  const gaps = [];
  let latest;
  for (const [id, item] of ordered) {
    const kind = sources.get(id);
    const field = { source_text: 'text', source_excerpt: 'limited', archival_scan: 'scans',
      gazette_metadata: 'metadata', parliament_metadata: 'metadata' }[kind] || 'missing';
    if (!years.has(item.year)) years.set(item.year, { year: item.year, ...empty() });
    for (const counts of [totals, years.get(item.year)]) {
      counts.tracked++;
      counts[field]++;
    }
    if (['text', 'limited', 'scans'].includes(field) && !latest) latest = item;
    if (previous && previous.number - item.number > 1 && previous.year >= item.year) {
      gaps.push({ number: Number(previous.number) - 1, after: Number(item.number), year: previous.year, minYear: item.year });
    }
    previous = item;
    if (field === 'text' && flags[id]) resolved.push(id);
    if (field === 'text' || field === 'limited') continue;
    if (flags[id] && !rechecks.has(id)) continue;
    queue.push(item);
  }
  // A fresh installation can start with the bundled verified manifest.
  latest ||= seeds.map(({ number, year }) => ({ number, year })).sort((a, b) => b.number - a.number)[0];
  return {
    coverage: { ...totals, years: [...years.values()].sort((a, b) => b.year - a.year),
      pending: queue.length, unconfirmed: gaps.reduce((sum, gap) => sum + gap.number - gap.after, 0) },
    resolved,
    build: { queue, gaps, latest, oldest: previous, checked: 0 },
  };
}

// A sequence gap only becomes a review task after the official law page
// confirms both the identity and the PDF link. Keep a cursor across outages.
async function discoverBuildLaw(build, signal, exists = officialGazetteExists, year = currentYear()) {
  if (build.latest) {
    const number = String(Number(build.latest.number) + 1);
    for (let y = Number(build.latest.year); y <= Number(year); y++) {
      if (await exists(String(y), number, signal)) {
        const law = { year: String(y), number };
        return { latest: law, found: law };
      }
    }
    return { latest: null };
  }
  const [gap, ...rest] = build.gaps;
  const number = String(gap.number);
  let found;
  for (let y = Number(gap.year); y >= Number(gap.minYear); y--) {
    if (await exists(String(y), number, signal)) {
      found = { year: String(y), number };
      break;
    }
  }
  if (gap.number - 1 > gap.after) rest.unshift({ ...gap, number: gap.number - 1, year: found?.year || gap.year });
  return { gaps: rest, found, unconfirmed: (build.unconfirmed || 0) + Number(!found) };
}

module.exports = { coveragePlan, discoverBuildLaw };
