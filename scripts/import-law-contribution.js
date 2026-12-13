'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { buildFoundationGraph } = require('./import-basic-laws');
const { graphSettings } = require('../src/localLaw/runtime');
const { LawStore } = require('../src/localLaw/store');

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const hasText = value => typeof value === 'string' && value.trim().length > 0;

function prepareContribution(input, pdf) {
  if (input?.version !== 1) throw new Error('Expected a LawDB contribution with version 1.');
  const { number, year, title, published_at, fek_number, source_url, page_count, coverage, coverage_note } = input;
  const positiveNumber = /^[1-9]\d{0,5}$/;
  if (typeof number !== 'string' || !positiveNumber.test(number) || typeof year !== 'string' || !/^\d{4}$/.test(year) ||
      typeof fek_number !== 'string' || !positiveNumber.test(fek_number) || !hasText(title)) {
    throw new Error('Provide the printed law number, year, title and Gazette issue number.');
  }
  if (typeof published_at !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(published_at) || !published_at.startsWith(year + '-')) {
    throw new Error('Provide the Gazette publication date in YYYY-MM-DD format.');
  }
  const date = new Date(published_at);
  if (Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== published_at) throw new Error('Invalid Gazette publication date.');
  const officialUrls = [
    `https://api.et.gr/apiLAW/1/${year}/${number}/pdf`,
    `https://api.et.gr/apiFEK/1/${year}/${fek_number}/pdf`,
  ];
  if (!officialUrls.includes(source_url)) throw new Error('The official PDF URL must match the stated law or Gazette issue.');
  if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('The original Gazette file must be a PDF.');
  if (!Number.isSafeInteger(page_count) || page_count < 1) throw new Error('Provide the total number of pages in the original PDF.');
  if (!['articles', 'excerpt'].includes(coverage) || (coverage_note !== undefined && !hasText(coverage_note)) ||
      (coverage === 'excerpt' && !hasText(coverage_note))) {
    throw new Error('Use coverage "articles" or "excerpt". Explain any missing or unreadable material in coverage_note.');
  }
  if (!Array.isArray(input.sections) || !input.sections.length) throw new Error('Provide at least one transcribed article.');

  const seen = new Set();
  let lastPage = 1;
  const sections = input.sections.map((section, index) => {
    const { number, label, title, text, source_pages } = section || {};
    if (typeof number !== 'string' || !/^[1-9]\d*[a-z\p{Script=Greek}]?$/iu.test(number) || seen.has(number.toLowerCase()) ||
        !hasText(label) || !hasText(text) || (title !== null && !hasText(title))) {
      throw new Error(`Invalid or repeated article at position ${index + 1}.`);
    }
    if (!Array.isArray(source_pages) || !source_pages.length || source_pages[0] < lastPage ||
        source_pages.some((page, i) => !Number.isSafeInteger(page) || page < 1 || page > page_count ||
          (i > 0 && page <= source_pages[i - 1]))) {
      throw new Error(`Invalid PDF pages for article ${number}.`);
    }
    seen.add(number.toLowerCase());
    lastPage = source_pages.at(-1);
    return { number, label: label.trim(), title: title?.trim() ?? null, text: text.trim(), source_pages, source_page: source_pages[0] };
  });
  const hash = sha256(pdf);
  const graph = buildFoundationGraph({
    number, year, title: title.trim(), published_at, fek_number, source_url, page_count,
    sections, sha256: hash, text_provenance: 'ai_assisted_official_gazette_transcription',
    text: sections.map(section => [section.label, section.title, section.text].filter(Boolean).join('\n')).join('\n\n'),
    text_coverage: coverage === 'excerpt' ? 'excerpt' : 'numbered_articles', coverage_note: coverage_note?.trim(),
  });
  // Only the article's page range is supplied. A specific paragraph or citation
  // page within a multi-page article would require more precise source evidence.
  const multiPageArticles = new Set(graph.units.filter(unit => unit.source_pages?.length > 1).map(unit => unit.id));
  const inexactUnits = new Set(multiPageArticles);
  for (const unit of graph.units) {
    if (!multiPageArticles.has(unit.parent_id)) continue;
    delete unit.source_page;
    inexactUnits.add(unit.id);
  }
  for (const ref of graph.references) {
    if (inexactUnits.has(ref.from_unit_id) && !ref.evidence_source_url) delete ref.source_page;
  }
  const filename = hash + '.pdf';
  graph.attachments[0].local_file = filename;
  const summary = { id: graph.document.canonical_id, title: graph.document.title, coverage,
    ...(coverage_note && { coverageNote: coverage_note.trim() }),
    articleCount: sections.length, pdfPageCount: page_count, pdfSha256: hash, sourceUrl: source_url };
  return { graph, filename, summary };
}

function cachePdf(directory, filename, pdf) {
  fs.mkdirSync(directory, { recursive: true });
  const destination = path.join(directory, filename);
  if (fs.existsSync(destination)) {
    if (sha256(fs.readFileSync(destination)) + '.pdf' !== filename) throw new Error('The existing PDF cache file has a different checksum.');
    return;
  }
  const temporary = destination + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, pdf, { flag: 'wx' });
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { apply: { type: 'boolean' } } });
  if (positionals.length !== 2) throw new Error('Usage: npm run laws:contribution -- <contribution.json> <official.pdf> [--apply]');
  const [jsonPath, pdfPath] = positionals;
  const input = JSON.parse(fs.readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, ''));
  if (input.annex || input.ocr_review_pages) throw new Error('Review this draft in Local AI so its annex and OCR checks are preserved.');
  const pdf = fs.readFileSync(pdfPath);
  const { graph, filename, summary } = prepareContribution(input, pdf);
  if (!values.apply) {
    console.log(JSON.stringify({ ...summary, mode: 'validation' }, null, 2));
    return;
  }

  const settings = graphSettings();
  const store = new LawStore({ ...settings, recoverInterruptedJobs: false });
  try {
    await store.ready;
    cachePdf(path.join(settings.dataDirectory, 'files'), filename, pdf);
    const saved = await store.saveGraphs([graph], 'source_text', { requireMissingSource: true });
    console.log(JSON.stringify({ ...summary, mode: 'import', ...saved }, null, 2));
  } finally {
    await store.close();
  }
}

module.exports = { prepareContribution, cachePdf };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
