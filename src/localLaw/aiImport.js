'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { parse } = require('node-html-parser');
const { prepareContribution } = require('../../scripts/import-law-contribution');
const { buildRecentGraph } = require('../../scripts/import-recent-laws');
const { draftByPage, makeDraft, model, ollama, reviewKey } = require('../../scripts/review-laws-local');
const { atomicWrite, sha256 } = require('./releases');
const { fetchOfficialGazette } = require('./officialGazette');
const { scanTextProfile } = require('../../scripts/prepare-law-gazette');
const { applyEdits, pageParts } = require('./reviewEdits');

const lawId = (number, year) => `law:${number}:${year}`;
const hasSource = kind => kind === 'source_text' || kind === 'archival_scan';
const problem = (message, status = 400) => Object.assign(new Error(message), { status });

async function officialGazetteExists(year, number, signal) {
  let response;
  try {
    response = await fetchOfficialGazette(`https://api.et.gr/apiLAW/1/${year}/${number}/html`, { timeout: 10_000, signal });
    if (response.ok && response.headers.get('content-type')?.startsWith('text/html')) {
      const page = parse(await response.text());
      const pdf = `https://api.et.gr/apiLAW/1/${year}/${number}/pdf`;
      if (page.querySelector('h1')?.text.trim() === `Νόμος ${number}/${year}` &&
          page.querySelectorAll('a').some(link => link.getAttribute('href') === pdf)) return true;
    } else await response.body?.cancel();
  } catch {
    signal?.throwIfAborted();
    throw problem('Could not reach the National Printing House to check publication years. Try again.', 502);
  }
  if (response.status === 404) return false;
  if ([403, 429].includes(response.status)) {
    throw problem('The National Printing House is limiting requests. Wait at least a minute before resuming the search.', 503);
  }
  throw problem(`The National Printing House could not confirm law ${number}/${year} (HTTP ${response.status}). Try again.`, 502);
}

async function nextLaws(store, year, before, { queued = [], exists = officialGazetteExists, hasLocalPdf = () => false, includeArchived = false, signal } = {}) {
  const exclusions = new Set(queued.flatMap(batch => batch.numbers.map(number => lawId(number, batch.year))));
  const numbers = [];
  let latestYear = Number(year);
  let publicationYear;
  let remainingLookups = 40;
  let blockFloor = Infinity;
  let blockYear;
  let years;
  let kinds;
  for (let candidate = Number(before) - 1; candidate > 0 && latestYear >= 1833 && numbers.length < 10; candidate--) {
    signal?.throwIfAborted();
    if (candidate < blockFloor || latestYear !== blockYear) {
      blockFloor = Math.max(1, candidate - 99);
      blockYear = latestYear;
      years = latestYear > 1833 ? [String(latestYear), String(latestYear - 1)] : [String(latestYear)];
      const candidates = Array.from({ length: candidate - blockFloor + 1 }, (_, index) => String(candidate - index));
      kinds = await store.sourceKinds(years.flatMap(value => candidates.map(number => lawId(number, value))));
    }

    const number = String(candidate);
    if (publicationYear && exclusions.has(lawId(number, publicationYear))) continue;
    // Modern law numbering continues across years. Use saved sources and cached
    // Gazettes to locate the year before making any calls to the public API.
    let confirmedYear = years.find(value => hasSource(kinds.get(lawId(number, value))) || hasLocalPdf(value, number));
    if (!confirmedYear) {
      for (const candidateYear of years) {
        if (exclusions.has(lawId(number, candidateYear))) continue;
        if (!remainingLookups) {
          if (numbers.length) return { year: publicationYear, numbers: numbers.reverse() };
          throw problem('The Gazette search reached its lookup limit before confirming an earlier missing law.', 422);
        }
        remainingLookups--;
        if (await exists(candidateYear, number, signal)) {
          confirmedYear = candidateYear;
          break;
        }
      }
    }
    if (!confirmedYear) continue;
    if (publicationYear && confirmedYear !== publicationYear) break;
    latestYear = Number(confirmedYear);
    const id = lawId(number, confirmedYear);
    const kind = kinds.get(id);
    if ((hasSource(kind) && (!includeArchived || kind !== 'archival_scan')) || exclusions.has(id)) continue;
    publicationYear = confirmedYear;
    numbers.push(number);
  }
  return { year: publicationYear, numbers: numbers.reverse() };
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

const normalized = text => text.normalize('NFC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('el');
const normalizedOrder = text => normalized(text)
  .replace(/^παραγγέλ{1,2}(?:ομε|ουμε) τη δημοσίευσ[ηή] του(?: παρόντος)?(?= στην εφημερίδα της κυβερνήσεως)/u,
    'παραγγέλλομε τη δημοσίευση του παρόντος')
  .replace(/\.$/, '');
const articleReference = /Article ([\d\p{L}]+)(?:,\s*(?:Paragraph|item) (?:\([\d\p{L}]+\)|[\d\p{L}]+)(?:\s+(?:«[^»]+»|'[^']+'))?)?/.source;
const missingQuote = new RegExp(
  '^(?:The )?draft(?: text)?(?: for ' + articleReference + ')? (?:is )?missing (?:the )?' +
  '(?:' + [
    /(?:final |last )?(?:phrase|word|sentence|line|clause)|introductory heading/.source,
    /(?:final |last )?sentence of the article found in the image:/.source,
    /second paragraph of Article (\d+)(?: found in the image:|, which states:)/.source,
    /paragraph \d+\s*\(/.source,
  ].join('|') + ')\\s*' +
  /(?:'([^']+)'|‘([^’]+)’|“([^”]+)”|"([^"]+)"|«([^»]+)»)/.source, 'iu');
const missingTextClaim = /\b(?:missing|omits?|omitted|absent|but|however|instead|also|incorrect|differs?|truncat\w*|discrepanc\w*)\b/i;
const exactAgreement = new RegExp('^The draft text(?: for ' + articleReference + ',?)? ' +
  /(?:is identical to the image|matches the image exactly(?:, including [^.!?]+)?)\.$/.source, 'iu');
const quotedTypo = /^The draft text contains a typo in the [^.!?\n]+ line: '([^']+)' is written as '([^']+)'\. The image shows '([^']+)', not '([^']+)'\.$/i;

function containsQuote(text, evidence) {
  const quote = normalized(evidence).replace(/^\s*(?:…|\.{3})\s*|\s*(?:…|\.{3})\s*$/gu, '');
  if (!/\p{Script=Greek}/u.test(quote)) return false;
  const literal = quote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, 'u').test(normalized(text));
}

function verifiedFinding(finding, text, publicationOrder, articleText) {
  if (finding?.kind !== 'text' || typeof finding.detail !== 'string') return false;
  const detail = finding.detail.trim();
  if (exactAgreement.test(detail) && !missingTextClaim.test(detail)) return true;
  if (/^The draft text(?: for Article [\d\p{L}]+(?:, Paragraph \d+)?)? is complete and matches the image(?: content)? exactly\.$/iu.test(detail)) return true;
  const matchingArticle = /^The draft text for Article ([\d\p{L}]+)(?:, Paragraph \d+)? is complete and matches the image(?: content)? exactly\. The image shows the full text of Article \1(?: \(including the continuation at the bottom of the page\))?, while the provided draft text contains the complete article\.$/iu;
  if (matchingArticle.test(detail)) return true;
  const missingColon = /^The draft text is missing the final colon \(:\) that appears at the end of the image text\.$/i;
  if (missingColon.test(detail)) return text.trimEnd().endsWith(':');
  const typo = quotedTypo.exec(detail);
  if (typo) {
    const [, expected, reportedDraft, expectedWord, reportedWord] = typo;
    if (!containsQuote(text, expected) || !containsQuote(expected, expectedWord) || !containsQuote(reportedDraft, reportedWord)) return false;
    if (normalized(expected) === normalized(reportedDraft)) return normalized(expectedWord) === normalized(reportedWord);
    return !containsQuote(text, reportedDraft);
  }
  const missing = missingQuote.exec(detail);
  if (!missing) return false;
  const [, namedArticle, paragraphArticle, ...quotes] = missing;
  const evidence = quotes.find(Boolean);
  if (missingTextClaim.test(detail.slice(missing[0].length))) return false;
  if (publicationOrder && normalizedOrder(evidence) === normalizedOrder(publicationOrder)) return true;
  if (namedArticle && paragraphArticle && namedArticle !== paragraphArticle) return false;
  const article = namedArticle || paragraphArticle;
  const passage = article && articleText ? articleText(article) : text;
  return containsQuote(passage, evidence);
}

function* pageIssues(pages, pdfOnlyPages, readPage, { contentsPages = [], publisherPages = [], blankPages = [],
  publicationOrders = {}, sections, ocrReviewPages = [], closingPages = [], imagePages = [] } = {}) {
  const outsideArticles = new Set([...pdfOnlyPages, ...contentsPages, ...publisherPages, ...blankPages]);
  for (const [index, text] of pages.entries()) {
    const page = index + 1;
    const findings = readPage(page);
    if (!Array.isArray(findings) || findings.some(item => typeof item?.detail !== 'string' || !item.detail.trim())) {
      yield { page, invalid: true, reason: `Page ${page} has invalid verification results.` };
      continue;
    }
    if (!text && outsideArticles.has(page)) continue;
    const articleText = sections && (article => {
      const section = sections.find(item => item.number === article && item.source_pages.includes(page));
      return section ? draftByPage([section], pages.length)[index] : '';
    });
    const unresolved = findings.filter(finding => !verifiedFinding(finding, text, publicationOrders[page], articleText));
    if (!text.trim() && !closingPages.includes(page) && !unresolved.length) unresolved.push({ kind: 'coverage',
      detail: 'No draft text covers this page. Check for omitted articles, tables or annexes.' });
    if (imagePages.includes(page)) unresolved.unshift({ kind: 'coverage',
      detail: 'A large image may contain text or tables missing from the draft. Check all rows and amounts against the Gazette.' });
    if (ocrReviewPages.includes(page)) unresolved.unshift({ kind: 'unreadable',
      detail: 'OCR could not confirm the entire page. Check all words, amounts and table rows against the image.' });
    if (unresolved.length) yield { page, findings: unresolved, reason: `Page ${page} needs source review. ${unresolved[0].detail}` };
  }
}

function automaticFinding(...args) {
  return pageIssues(...args).next().value?.reason;
}

function assertCompleteSource(source, sourceProof) {
  const annex = source.annex;
  if ((source.coverage ?? 'articles') !== 'articles' || source.coverage_note ||
      (annex && (!annex.text?.trim() || !annex.label?.trim() || !annex.source_pages?.length ||
        !isDeepStrictEqual(annex.source_pages, sourceProof?.annexPages) ||
        annex.source_page !== annex.source_pages[0] || !annex.page_spans?.length))) {
    throw problem('The full law text could not be verified. Review the official Gazette for missing articles or annexes.', 422);
  }
  const outsideLaw = new Set([...(sourceProof?.contentsPages || []), ...(sourceProof?.publisherPages || []), ...(sourceProof?.blankPages || [])]);
  const unverified = (source.pdf_only_pages || []).find(page => !outsideLaw.has(page));
  if (unverified) throw problem(`Gazette page ${unverified} has no verified law text. Review it before adding this law.`, 422);
  if (annex || source.ocr_pages) {
    const pages = draftByPage(source.sections, source.page_count, annex);
    if (!isDeepStrictEqual(source.ocr_review_pages || [], sourceProof?.ocrReviewPages || []) ||
        (source.ocr_pages || []).some(page => !pages[page - 1] || outsideLaw.has(page)) ||
        pages.some((text, index) => !text && !outsideLaw.has(index + 1) &&
          !source.closing?.source_pages?.includes(index + 1))) {
      throw problem('Missing page evidence for the annex or OCR text.', 422);
    }
  }
}

function prepareReviewedLaw(output, batch, number, digest, known, sourceProof, { completeOnly = false, inspect = false, confirmation, changes, diagramPages } = {}) {
  const name = `law-${number}-${batch.year}`;
  const base = path.join(output, `laws-${batch.year}`, name);
  const directory = path.join(batch.directory, number);
  const bytes = fs.readFileSync(base + '.json');
  const extractionHash = sha256(bytes);
  if (sourceProof && extractionHash !== sourceProof.hash) throw problem(`${name} changed after its source was verified.`);
  const decisions = path.join(directory, 'human-review.json');
  if (!inspect && !confirmation && fs.existsSync(decisions)) {
    const saved = JSON.parse(fs.readFileSync(decisions, 'utf8'));
    const correction = Object.keys(saved.changes || {})[0] || Object.keys(saved.decisions).find(page => saved.decisions[page] === 'correction');
    // A saved human review must finish in the viewer, even if a later
    // automatic pass reports no findings on the same PDF.
    const reviewed = Object.keys(saved.decisions);
    const blocked = correction || reviewed.find(page => ['diagram', 'pending'].includes(saved.decisions[page])) ||
      Object.keys(saved.checks || {})[0] || reviewed[0];
    if (blocked && (saved.extraction === extractionHash || saved.pdfHash === sha256(fs.readFileSync(base + '.pdf')))) {
      const reason = correction ? 'Marked for correction by a reviewer.' : 'Resume the saved human review.';
      throw problem(`Page ${blocked} needs source review. ${reason}`, 422);
    }
  }
  const source = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if ((source.annex || source.ocr_pages) && (!sourceProof || !completeOnly)) {
    throw problem('Use automatic review to verify the complete annex or OCR source.', 422);
  }
  if (completeOnly) assertCompleteSource(source, sourceProof);
  const pdf = fs.readFileSync(base + '.pdf');
  const expected = makeDraft(source);
  const ocr = sourceProof?.ocrPdfHash === source.sha256 && source.extraction_profile === scanTextProfile;
  if (sourceProof?.ocrPdfHash && !ocr) throw problem(`${name} does not match the verified OCR extraction.`);
  const draft = ocr ? expected : JSON.parse(fs.readFileSync(path.join(directory, `${name}.draft.json`), 'utf8'));
  if (source.number !== number || source.year !== batch.year || !isDeepStrictEqual(draft, expected)) {
    throw problem(`${name} changed after review. Restage it before importing.`);
  }
  const { summary } = prepareContribution(draft, pdf);
  if (source.sha256 !== summary.pdfSha256) throw problem(`${name} no longer matches the original Gazette checksum.`);
  const pages = draftByPage(source.sections, source.page_count, source.annex);
  if ((inspect || confirmation) && (ocr || !sourceProof || !completeOnly)) throw problem('Only complete page reviews can be confirmed.');
  if (!ocr) {
    const evidence = verifyPageReviews({ directory, pages, digest, pdfHash: summary.pdfSha256, extractionHash, source, sourceProof, name });
    if (inspect) return { ...evidence, pages, parts: pageParts(source), title: source.title, pdfHash: summary.pdfSha256 };
    if (confirmation && evidence.key !== confirmation) throw problem('The reviewed pages changed. Reopen this law.', 409);
    if (!confirmation && evidence?.issues.length) throw problem(evidence.issues[0].reason, 422);
  }
  if (changes && Object.keys(changes).length) {
    if (!confirmation) throw problem('Human edits require explicit page review.');
    return reviewedGraph(applyEdits(source, changes, diagramPages), known, pdf, diagramPages);
  }
  return sourceGraph(source, known, draft, completeOnly, ocr);
}

function reviewedGraph(source, known, pdf, diagramPages) {
  try {
    prepareContribution(makeDraft(source), pdf);
    draftByPage(source.sections, source.page_count, source.annex, diagramPages);
  } catch (issue) { throw problem(issue.message, 422); }
  if (sha256(pdf) !== source.sha256) throw problem('The original Gazette changed. Reopen this review.', 409);
  return sourceGraph(source, known, { coverage: 'articles' }, true, true);
}

function sourceGraph(source, known, draft, completeOnly, transcription) {
  const sections = source.sections.map(nativeSection);
  const annex = source.annex && nativeSection(source.annex);
  const text = sections.map(section => [section.original_label || section.label, section.text].join('\n'));
  if (annex) text.splice(sections.filter(item => item.source_page <= annex.source_page).length, 0, annex.text);
  const graph = buildRecentGraph({ ...source, sections, annex, text: text.join('\n\n'),
    pdf_only_pages: completeOnly ? [] : source.pdf_only_pages,
    coverage_note: completeOnly ? undefined : draft.coverage_note,
    text_coverage: draft.coverage === 'excerpt' ? 'excerpt' : 'numbered_articles' },
  { short_title: source.title, article_count: sections.length }, known);
  if (transcription || source.ocr_pages?.length) graph.document.text_provenance = 'official_gazette_transcription';
  return graph;
}

function verifyPageReviews({ directory, pages, digest, pdfHash, extractionHash, source, sourceProof, name }) {
  const allowedReviews = sourceProof && !sourceProof.manualBatch ? [true] : [false, true];
  const review = allowedReviews.map(automatic => path.join(directory, 'pages',
    reviewKey(extractionHash, pdfHash, pages, digest, automatic)))
    .find(folder => pages.every((_, index) => fs.existsSync(path.join(folder, `${index + 1}.json`))));
  if (!fs.existsSync(path.join(directory, 'review.md')) || !review) {
    throw problem(`${name} needs a complete review of this exact PDF and extraction.`);
  }
  if (sourceProof) {
    const pdfOnly = new Set(source.pdf_only_pages || []);
    if (!source.coverage_note && source.sections.some(section => {
      const first = section.source_pages[0];
      const last = section.source_pages.at(-1);
      return [...pdfOnly].some(page => page >= first && page <= last && !section.source_pages.includes(page));
    })) throw problem('An article crosses a PDF-only page. Its text coverage needs source review.', 422);
    const checks = pages.map((_, i) => JSON.parse(fs.readFileSync(path.join(review, `${i + 1}.json`), 'utf8')));
    const issues = [...pageIssues(pages, source.pdf_only_pages || [], page => checks[page - 1],
      { ...sourceProof, sections: source.sections, closingPages: source.closing?.source_pages })];
    const invalid = issues.find(issue => issue.invalid);
    if (invalid) throw problem(invalid.reason, 422);
    return { key: sha256(JSON.stringify([path.basename(review), checks, issues])), issues };
  }
}

async function importReviewedBatch({ output, batch, store, numbers, sourceProof, signal, completeOnly = false, confirmation, changes, transcription, diagramPages = [] }) {
  const kinds = await store.sourceKinds(numbers.map(number => lawId(number, batch.year)), { completeOnly });
  const allowScanUpgrade = Boolean(sourceProof?.ocrPdfHash || completeOnly && sourceProof);
  const missing = numbers.filter(number => {
    const kind = kinds.get(lawId(number, batch.year));
    if (kind === 'source_excerpt') return false;
    return !hasSource(kind) || (allowScanUpgrade && kind === 'archival_scan');
  });
  if (!missing.length) {
    if (sourceProof) return [];
    throw problem('LawDB already has the selected source texts.', 409);
  }
  let digest;
  if (!sourceProof?.ocrPdfHash && !transcription) {
    const tags = await ollama('/api/tags').catch(() => null);
    digest = tags?.models?.find(item => item.name === model)?.digest;
    if (!digest) throw problem('Start the local Qwen model so the completed review can be identified.', 503);
  }
  const known = await store.knownDocuments();
  const graphs = missing.map(number => {
    if (transcription) {
      if (!confirmation || !completeOnly || transcription.number !== number || transcription.year !== batch.year ||
          transcription.sha256 !== confirmation) throw problem('Invalid transcription identity.');
      const pdf = fs.readFileSync(path.join(output, 'laws-' + batch.year, `law-${number}-${batch.year}.pdf`));
      return reviewedGraph(applyEdits(transcription, changes, diagramPages), known, pdf, diagramPages);
    }
    return prepareReviewedLaw(output, batch, number, digest, known, sourceProof, { completeOnly, confirmation, changes, diagramPages });
  });
  if (confirmation && diagramPages.length) graphs[0].document.reviewed_diagram_pages = diagramPages;
  const id = 'ai-review-' + randomUUID();
  signal?.throwIfAborted();
  await store.startJob(id, { source: 'national_printing_office',
    collection: confirmation ? 'local_human_page_review' : sourceProof?.ocrPdfHash ? 'local_ocr_review' : 'local_ai_review', pageSize: graphs.length });
  let saved;
  try {
    signal?.throwIfAborted();
    saved = await store.saveGraphs(graphs, 'source_text',
      { requireMissingSource: true, allowScanUpgrade, verifyLinks: true });
  } catch (issue) {
    await store.finishJob(id, null, issue.message);
    throw issue;
  }
  // The transaction's receipt describes this import alone. Library-wide
  // deltas also included concurrent catalogue work and required two recounts.
  await store.finishJob(id, saved);
  const prior = fs.existsSync(batch.receipt) ? JSON.parse(fs.readFileSync(batch.receipt, 'utf8')) : [];
  atomicWrite(batch.receipt, JSON.stringify([...prior, ...saved.verified], null, 2));
  return saved.verified;
}

module.exports = { assertCompleteSource, automaticFinding, hasSource, importReviewedBatch, lawId, nextLaws, officialGazetteExists, prepareReviewedLaw };
