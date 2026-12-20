'use strict';

const fs = require('node:fs');
const files = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify, isDeepStrictEqual } = require('node:util');
const { prepareGazette, reviewGazette, reviewPageText } = require('../../scripts/prepare-law-gazette');
const { model, ollama } = require('../../scripts/review-laws-local');
const { atomicWrite, sha256 } = require('./releases');
const { validateParts, reviewParagraphs } = require('./reviewEdits');
const { prepareReviewedLaw, importReviewedBatch } = require('./aiImport');

const problem = (message, status = 409) => Object.assign(new Error(message), { status });
const execute = promisify(execFile);
const isDiagram = decision => ['diagram', 'diagramChecked'].includes(decision);
const unresolved = checks => Object.values(checks || {}).some(value => value !== 'matches');

async function renderPage(pdf, page) {
  const bundled = path.join(__dirname, '../../.runtime/law-ai/poppler/pdftoppm.exe');
  const { stdout } = await execute(fs.existsSync(bundled) ? bundled : 'pdftoppm',
    ['-f', String(page), '-l', String(page), '-scale-to', '2200', '-singlefile', '-png', pdf],
    { windowsHide: true, timeout: 30000, maxBuffer: 24 * 1024 * 1024, encoding: 'buffer' });
  if (!stdout.length) throw problem('This page could not be rendered.', 422);
  return stdout;
}

// A manual transcription starts empty. Raw PDF text and OCR are references only.
async function manualReview(directory, year, number, readGazette) {
  const info = await readGazette(directory, year, number);
  const { page_count, pdf_sha256, title, fek_number, published_at } = info;
  const transcription = { year, number, page_count, title, fek_number, published_at, sha256: pdf_sha256,
    sections: [], source_url: `https://api.et.gr/apiLAW/1/${year}/${number}/pdf` };
  const pages = Array(page_count).fill('');
  return { transcription, proof: { hash: pdf_sha256 }, evidence: { key: sha256(JSON.stringify(transcription)),
    title, pages, pdfHash: pdf_sha256, parts: pages.map(() => []), issues: [] } };
}

function createPageReview({ store, prepare = prepareGazette, render = renderPage, readGazette = reviewGazette, onSave }) {
  let active;
  let timer;
  let busy = false;
  async function close() {
    clearTimeout(timer);
    const previous = active;
    active = undefined;
    if (previous) await files.rm(previous.output, { recursive: true, force: true, maxRetries: 3 });
  }
  function touch() {
    clearTimeout(timer);
    timer = setTimeout(() => close().catch(console.error), 30 * 60 * 1000);
    timer.unref();
  }
  function session(token) {
    if (!active || active.token !== token) throw problem('Review expired or changed. Reopen this law.');
    touch();
    return active;
  }
  function snapshot() {
    const { token, number, batch, evidence, decisions, changes, transcription, checks, paragraphs } = active;
    return { token, number, year: batch.year, title: evidence.title, pages: evidence.pages,
      issues: evidence.issues, decisions, checks, paragraphs, changes, parts: evidence.parts, pdfHash: evidence.pdfHash,
      manual: Boolean(transcription), canImport: !transcription || Boolean(transcription.title && transcription.published_at && transcription.fek_number) };
  }
  function save(page, decision, pageChecks, changes = active.changes) {
    const decisions = { ...active.decisions, [page]: decision };
    const checks = { ...active.checks };
    if (pageChecks && Object.keys(pageChecks).length) checks[page] = pageChecks;
    else delete checks[page];
    if (active.stale) {
      atomicWrite(active.filename + '.' + sha256(active.stale) + '.bak', active.stale);
      active.stale = undefined;
    }
    atomicWrite(active.filename, JSON.stringify({ key: active.evidence.key, extraction: active.proof.hash,
      pdfHash: active.evidence.pdfHash, manual: Boolean(active.transcription),
      updated: new Date().toISOString(), decisions, checks, changes }, null, 2));
    active.decisions = decisions;
    active.checks = checks;
    active.changes = changes;
    onSave?.(path.dirname(active.filename), { decisions, checks });
    return { decisions, checks };
  }
  function validatePage(review, page) {
    if (!Number.isInteger(page) || page < 1 || page > review.evidence.pages.length) throw problem('Invalid page.', 400);
  }
  return {
    close,
    async open(batch, number, { manual = false } = {}) {
      if (busy) throw problem('Wait for the current review request.');
      busy = true;
      try {
        await close();
        const output = await files.mkdtemp(path.join(os.tmpdir(), 'lawdb-page-review-'));
        try {
          const filename = path.join(batch.directory, number, 'human-review.json');
          const previous = fs.existsSync(filename) && fs.readFileSync(filename, 'utf8');
          const saved = previous && JSON.parse(previous);
          const directory = path.join(output, 'laws-' + batch.year);
          let proof, evidence, transcription;
          if (manual || saved?.manual) {
            ({ proof, evidence, transcription } = await manualReview(directory, batch.year, number, readGazette));
          } else {
            proof = await prepare({ output, number, year: batch.year, verify: true,
              ocrCache: path.join(batch.directory, number), log() {} });
            if (batch.automatic === false) proof.manualBatch = true;
            const tags = await ollama('/api/tags');
            const digest = tags.models?.find(item => item.name === model)?.digest;
            if (!digest) throw problem('Start the local Qwen model to identify this review.', 503);
            evidence = prepareReviewedLaw(output, batch, number, digest, [], proof, { completeOnly: true, inspect: true });
          }
          const decisions = saved?.key === evidence.key ? saved.decisions : {};
          // A new finding invalidates approvals, but human work still belongs to
          // the same PDF and extraction. Require another check of those edits.
          const sameDraft = saved && saved.extraction === proof.hash && saved.pdfHash === evidence.pdfHash &&
            Boolean(saved.manual) === Boolean(transcription);
          const changes = sameDraft ? saved.changes || {} : {};
          const paragraphs = evidence.parts.map((parts, i) => reviewParagraphs(changes[i + 1] || parts));
          const checks = saved?.key === evidence.key ? saved.checks || {} : {};
          if (sameDraft && saved.key !== evidence.key) {
            for (const [page, decision] of Object.entries(saved.decisions)) {
              if (isDiagram(decision)) decisions[page] = 'diagram';
              if (decision === 'correction') decisions[page] = decision;
            }
            for (const [page, prior] of Object.entries(saved.checks || {})) {
              for (const [id, status] of Object.entries(prior)) {
                if (status === 'correction') (checks[page] ??= {})[id] = status;
              }
            }
          }
          const pdf = path.join(directory, `law-${number}-${batch.year}.pdf`);
          active = { token: randomUUID(), output, number, batch, proof, evidence, filename, decisions, pdf, rendered: new Set(),
            transcription, changes, paragraphs, checks, stale: saved && saved.key !== evidence.key ? previous : undefined };
          touch();
          return snapshot();
        } catch (issue) {
          await files.rm(output, { recursive: true, force: true, maxRetries: 3 });
          if (issue.status) throw issue;
          throw problem('Could not reconstruct the exact draft. Retry the law to refresh its checks. ' + issue.message.slice(0, 180), 422);
        }
      } finally { busy = false; }
    },
    async image(token, page) {
      const current = session(token);
      validatePage(current, page);
      const bytes = await render(current.pdf, page);
      current.rendered.add(page);
      return bytes;
    },
    async reference(token, page) {
      const current = session(token);
      validatePage(current, page);
      const { batch, number, pdf } = current;
      const ocr = path.join(batch.directory, number, 'ocr.txt');
      // Scans can have a partial text layer. Keep the saved OCR accessible
      // even when that layer contains a long masthead or cannot be read.
      async function ocrText() {
        if (!fs.existsSync(ocr)) return '';
        const draft = await files.readFile(ocr, 'utf8');
        return draft.split(`--- PDF page ${page} ---`)[1]?.split('--- PDF page ')[0]?.trim();
      }
      if (current.transcription) {
        const pageText = await ocrText();
        if (pageText) return { text: pageText };
      }
      const { text } = await reviewPageText(path.dirname(pdf), batch.year, number, page);
      if (current.transcription || text.trim().length > 40) return { text };
      return { text: await ocrText() || text };
    },
    edit({ token, page, parts }) {
      if (busy) throw problem('Wait for the current review request.');
      const current = session(token);
      validatePage(current, page);
      if (!current.rendered.has(page)) throw problem('Open the original page before editing it.', 400);
      const original = current.evidence.parts[page - 1];
      const changes = { ...current.changes };
      if (isDeepStrictEqual(original, validateParts(original, parts))) delete changes[page];
      else changes[page] = parts;
      const paragraphs = reviewParagraphs(parts);
      const checks = {};
      for (const { id } of paragraphs) {
        const prior = current.checks[page]?.[id];
        if (prior) checks[id] = prior;
      }
      const saved = save(page, isDiagram(current.decisions[page]) ? 'diagram' : 'pending', checks, changes);
      current.paragraphs[page - 1] = paragraphs;
      return { ...saved, paragraphs, parts: changes[page] || null };
    },
    decide({ token, page, paragraph, decision }) {
      if (busy) throw problem('Wait for the current review request.');
      const current = session(token);
      validatePage(current, page);
      const prior = current.decisions[page];
      const checks = { ...current.checks[page] };
      if (['matches', 'outside', 'diagramChecked'].includes(decision) && !current.rendered.has(page)) {
        throw problem('Open the original page before confirming it.', 400);
      }
      if (paragraph !== undefined) {
        if (!current.paragraphs[page - 1].some(item => item.id === paragraph) ||
            !['matches', 'correction', 'pending'].includes(decision)) throw problem('Invalid paragraph decision.', 400);
        if (decision === 'pending') delete checks[paragraph];
        else checks[paragraph] = decision;
        return save(page, isDiagram(prior) ? 'diagram' : prior === 'correction' ? prior : 'pending', checks);
      }
      const empty = current.transcription && !current.changes[page];
      const approval = isDiagram(prior) ? 'diagramChecked' : empty ? 'outside' : 'matches';
      if (![approval, 'correction', 'diagram', 'pending'].includes(decision)) throw problem('Invalid review decision.', 400);
      if (decision === approval && unresolved(checks)) throw problem('Resolve the marked paragraphs before confirming this page.', 400);
      if (decision === approval) {
        for (const { id } of current.paragraphs[page - 1]) checks[id] = 'matches';
      }
      return save(page, decision, checks);
    },
    async finish({ token, reviewed }) {
      if (busy) throw problem('Wait for the current review request.');
      const { output, batch, number, proof, evidence, decisions, changes, transcription, checks } = session(token);
      if (transcription && (!transcription.title || !transcription.published_at || !transcription.fek_number)) {
        throw problem('The printed Gazette identity is unverified. Only a local draft can be saved.', 422);
      }
      const diagramPages = [];
      for (let page = 1; page <= evidence.pages.length; page++) {
        const expected = transcription && !changes[page] ? 'outside' : 'matches';
        if (decisions[page] === 'diagramChecked') diagramPages.push(page);
        if (reviewed !== true || unresolved(checks[page]) || ![expected, 'diagramChecked'].includes(decisions[page])) {
          throw problem('Check each flagged page and confirm every remaining page before importing.', 400);
        }
      }
      busy = true;
      clearTimeout(timer);
      try {
        const verified = await importReviewedBatch({ output, batch, store, numbers: [number],
          completeOnly: true, sourceProof: proof, confirmation: transcription ? evidence.pdfHash : evidence.key, changes, transcription, diagramPages });
        if (!verified.length) throw problem('LawDB already has a source for this law. Check the library.');
        await close();
        return verified;
      } finally {
        busy = false;
        if (active) touch();
      }
    },
  };
}

module.exports = { createPageReview };
