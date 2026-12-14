'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { officialLawRecord } = require('../../scripts/prepare-law-gazette');

function catalogueGraph(record) {
  const { number, year, fek_number, published_at, page_count, source_url, issue_url } = record;
  const title = `Νόμος ${number}/${year}`;
  return {
    document: {
      canonical_id: `law:${number}:${year}`, type: 'law', document_type: 'law', document_number: number,
      document_year: year, law_number: number, law_year: year, title, source: 'national_printing_office',
      fek_issue: 'Α', fek_number, fek_year: year, published_at, publication_label: published_at.split('-').reverse().join('/'),
      source_page_count: page_count, source_url, text_coverage: 'metadata_only', text_provenance: 'official_gazette_catalogue',
    },
    attachments: [
      { url: source_url, title, file_type: 'Πρωτότυπο ΦΕΚ · PDF', source_field: 'official_gazette', position: 1 },
      { url: issue_url, title: `ΦΕΚ Α΄ ${fek_number}/${year}`, file_type: 'Εθνικό Τυπογραφείο', source_field: 'catalogue', position: 2 },
    ],
  };
}

// Keep the catalogue independent of OCR. The database is the durable record of
// completed lookups. A resumed build only requests identities still absent.
async function catalogueMissing({ store, candidates, signal, report, lookup = officialLawRecord, wait = delay }) {
  const seen = new Set((await store.reviewSources()).keys());
  let added = 0;
  let unresolved = 0;
  const attempts = new Map();
  while (!signal.aborted) {
    const pending = new Map();
    for (const { year, number } of candidates()) {
      const id = `law:${number}:${year}`;
      if (!seen.has(id) && /^[1-9]\d{0,5}$/.test(number) && /^\d{4}$/.test(year) && Number(year) >= 1974) {
        pending.set(id, { year, number });
      }
    }
    if (!pending.size) {
      report({ added, unresolved, pending: 0 });
      await wait(30000, undefined, { signal });
      continue;
    }
    for (const [id, { year, number }] of pending) {
      signal.throwIfAborted();
      report({ added, unresolved, pending: pending.size, current: { year, number } });
      let record;
      try {
        record = await lookup(year, number, signal);
      } catch (issue) {
        signal.throwIfAborted();
        const transient = issue.name === 'TimeoutError' || issue.status >= 500 ||
          /^(fetch failed|Official Gazette search failed)/.test(issue.message);
        const count = (attempts.get(id) || 0) + 1;
        if ([403, 429].includes(issue.status) || (transient && count <= 2)) {
          attempts.set(id, count);
          report({ added, unresolved, pending: pending.size, message: 'Catalogue unavailable. Retrying in one minute.' });
          await wait(60000, undefined, { signal });
          break;
        }
        unresolved++;
      }
      if (record) {
        signal.throwIfAborted();
        const result = await store.saveGraphs([catalogueGraph(record)], 'gazette_metadata', { verifyLinks: true });
        added += result.created;
      }
      seen.add(id);
      attempts.delete(id);
      pending.delete(id);
      report({ added, unresolved, pending: pending.size });
      // Share the Printing House request limiter with the PDF worker.
      await wait(2000, undefined, { signal });
    }
  }
}

module.exports = { catalogueMissing, catalogueGraph };
