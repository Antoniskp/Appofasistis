'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { prepareContribution } = require('../scripts/import-law-contribution');

const pdf = Buffer.from('%PDF-1.7\nContribution test fixture');

function contribution() {
  return {
    version: 1,
    number: '1234',
    year: '2026',
    title: 'Δοκιμαστικός νόμος',
    published_at: '2026-01-15',
    fek_number: '4',
    source_url: 'https://api.et.gr/apiFEK/1/2026/4/pdf',
    page_count: 5,
    coverage: 'excerpt',
    coverage_note: 'Το άρθρο 3 παραμένει στο πρωτότυπο PDF.',
    sections: [
      { number: '1', label: 'Άρθρο 1', title: null, text: '1. Σύμφωνα με τον ν. 4624/2019.', source_pages: [2, 3] },
      { number: '2', label: 'Άρθρο 2', title: 'Έναρξη ισχύος', text: 'Η ισχύς αρχίζει με τη δημοσίευση.', source_pages: [4] },
    ],
  };
}

test('a contribution builds existing law IDs, citations and a content-addressed PDF attachment', () => {
  const { graph, filename, summary } = prepareContribution(contribution(), pdf);
  assert.equal(summary.id, 'law:1234:2026');
  assert.equal(graph.document.fek_canonical_id, 'fek:Α:4:2026');
  assert.equal(graph.document.text_coverage, 'excerpt');
  assert.equal(graph.document.coverage_note, contribution().coverage_note);
  assert.deepEqual(graph.units[0].source_pages, [2, 3]);
  assert.equal(graph.units[1].id, 'law:1234:2026:article:1:paragraph:1');
  assert.equal(graph.units[1].source_page, undefined);
  assert.equal(graph.units[2].source_page, 4);
  assert.equal(graph.references[0].document_canonical_id, 'law:4624:2019');
  assert.equal(graph.references[0].source_page, undefined);
  assert.equal(graph.attachments[0].local_file, filename);
  assert.equal(filename, summary.pdfSha256 + '.pdf');
});

test('format validation rejects duplicate articles, wrong source identity, impossible dates and out-of-range pages', () => {
  const draft = contribution();
  assert.throws(() => prepareContribution({ ...draft, sections: [draft.sections[0], draft.sections[0]] }, pdf), /repeated article/);
  assert.throws(() => prepareContribution({ ...draft, source_url: 'https://api.et.gr/apiFEK/1/2026/5/pdf' }, pdf), /must match/);
  assert.throws(() => prepareContribution({ ...draft, published_at: '2026-02-30' }, pdf), /Invalid Gazette publication date/);
  assert.throws(() => prepareContribution({ ...draft, page_count: 3 }, pdf), /Invalid PDF pages/);
  assert.throws(() => prepareContribution({ ...draft, coverage_note: '' }, pdf), /coverage_note/);
  assert.throws(() => prepareContribution(draft, Buffer.from('not a PDF')), /must be a PDF/);
});
