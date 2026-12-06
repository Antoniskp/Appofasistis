'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { prepareContribution, cachePdf } = require('../../scripts/import-law-contribution');
const { buildRecentGraph } = require('../../scripts/import-recent-laws');
const { draftByPage, makeDraft, model, ollama, reviewKey } = require('../../scripts/review-laws-local');
const { atomicWrite, sha256 } = require('./releases');

const lawId = (number, year) => `law:${number}:${year}`;
const hasSource = kind => kind === 'source_text' || kind === 'archival_scan';
const problem = (message, status = 400) => Object.assign(new Error(message), { status });

async function nextLaws(store, year, before, excluded = []) {
  const candidates = Array.from({ length: Math.min(Number(before) - 1, 100) }, (_, index) => String(Number(before) - index - 1));
  const kinds = await store.sourceKinds(candidates.map(number => lawId(number, year)));
  return candidates.filter(number => !excluded.includes(number) && !hasSource(kinds.get(lawId(number, year)))).slice(0, 10).reverse();
}

function nativeSection(section) {
  // The PDF extractor counts Unicode code points. Paragraph and citation offsets
  // in the reader count JavaScript code units.
  const offsets = [0];
  for (const character of section.text) offsets.push(offsets.at(-1) + character.length);
  const spans = section.page_spans || [{ page: section.source_pages[0], start: 0, end: offsets.length - 1 }];
  return { ...section, source_page: section.source_pages[0],
    page_spans: spans.map(span => ({ page: span.page, start: offsets[span.start], end: offsets[span.end] })) };
}

function prepareReviewedLaw(output, batch, number, digest, known) {
  const name = `law-${number}-${batch.year}`;
  const base = path.join(output, `laws-${batch.year}`, name);
  const directory = path.join(batch.directory, number);
  const bytes = fs.readFileSync(base + '.json');
  const source = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  const pdf = fs.readFileSync(base + '.pdf');
  const draft = JSON.parse(fs.readFileSync(path.join(directory, `${name}.draft.json`), 'utf8'));
  const expected = makeDraft(source);
  if (source.number !== number || source.year !== batch.year || !isDeepStrictEqual(draft, expected)) {
    throw problem(`${name} changed after review. Restage it before importing.`);
  }
  const { filename, summary } = prepareContribution(draft, pdf);
  if (source.sha256 !== summary.pdfSha256) throw problem(`${name} no longer matches the original Gazette checksum.`);
  const pages = draftByPage(source.sections, source.page_count);
  const review = path.join(directory, 'pages', reviewKey(sha256(bytes), summary.pdfSha256, pages, digest));
  if (!fs.existsSync(path.join(directory, 'review.md')) || pages.some((_, index) => !fs.existsSync(path.join(review, `${index + 1}.json`)))) {
    throw problem(`${name} needs a complete review of this exact PDF and extraction.`);
  }
  const sections = source.sections.map(nativeSection);
  const graph = buildRecentGraph({ ...source, sections, text: sections.map(section => `${section.original_label || section.label}\n${section.text}`).join('\n\n'),
    coverage_note: draft.coverage_note, text_coverage: draft.coverage === 'excerpt' ? 'excerpt' : 'numbered_articles' },
  { short_title: source.title, article_count: sections.length }, known);
  graph.attachments[0].local_file = filename;
  return { graph, filename, pdf };
}

async function importReviewedBatch({ output, batch, store, numbers }) {
  const kinds = await store.sourceKinds(numbers.map(number => lawId(number, batch.year)));
  const missing = numbers.filter(number => !hasSource(kinds.get(lawId(number, batch.year))));
  if (!missing.length) throw problem('LawDB already has the selected source texts.', 409);
  const tags = await ollama('/api/tags').catch(() => null);
  const digest = tags?.models?.find(item => item.name === model)?.digest;
  if (!digest) throw problem('Start the local Qwen model so the completed review can be identified.', 503);
  const known = await store.knownDocuments();
  const prepared = missing.map(number => prepareReviewedLaw(output, batch, number, digest, known));
  const id = 'ai-review-' + randomUUID();
  const before = await store.stats();
  await store.startJob(id, { source: 'national_printing_office', collection: 'local_ai_review', pageSize: prepared.length });
  let saved;
  try {
    for (const item of prepared) cachePdf(path.join(store.dataDirectory, 'files'), item.filename, item.pdf);
    saved = await store.saveGraphs(prepared.map(item => item.graph), 'source_text', { requireMissingSource: true, verifyLinks: true });
  } catch (issue) {
    await store.finishJob(id, null, issue.message);
    throw issue;
  }
  const result = { ...saved, before, after: await store.stats() };
  await store.finishJob(id, result);
  const prior = fs.existsSync(batch.receipt) ? JSON.parse(fs.readFileSync(batch.receipt, 'utf8')) : [];
  atomicWrite(batch.receipt, JSON.stringify([...prior, ...saved.verified], null, 2));
  return saved.verified;
}

module.exports = { hasSource, importReviewedBatch, lawId, nextLaws, prepareReviewedLaw };
