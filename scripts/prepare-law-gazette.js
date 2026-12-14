'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const { promisify, isDeepStrictEqual } = require('node:util');
const { parse } = require('node-html-parser');
const { downloadOfficialGazette } = require('./download-official-gazette');
const { fetchOfficialGazette } = require('../src/localLaw/officialGazette');
const { fetchGazetteRows } = require('../src/localLaw/gazetteCatalogue');
const { atomicWrite, sha256 } = require('../src/localLaw/releases');

const run = promisify(execFile);
const root = path.join(__dirname, '..');
const scanTextProfile = 'scanned_gazette_ocr_v1';
const scanCatalogues = new Map();
const readSource = async filename => {
  try { return JSON.parse((await fs.readFile(filename, 'utf8')).replace(/^\uFEFF/, '')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
};

async function runStage(directory, year, number, target, signal, timeout = 180_000, onProgress) {
  const python = process.env.LAWDB_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const pythonPath = [path.join(root, '.runtime', 'law-ai', 'python'), process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
  const env = { ...process.env, PYTHONPATH: pythonPath, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf8' };
  try {
    const args = Array.isArray(target) ? target : [target];
    const execution = run(python, [path.join(__dirname, 'stage-official-law.py'), directory, year, number, ...args],
      { env, windowsHide: true, timeout, encoding: 'utf8', signal });
    let progressError;
    if (onProgress) createInterface({ input: execution.child.stdout }).on('line', line => {
      if (progressError || !/^OCR page [1-9]\d*\/[1-9]\d*$/.test(line)) return;
      try { onProgress(line); } catch (issue) { progressError = issue; }
    });
    const { stdout } = await execution;
    if (progressError) throw progressError;
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } catch (error) {
    signal?.throwIfAborted();
    const issue = new Error(error.stderr?.trim().split(/\r?\n/).at(-1) || error.message, { cause: error });
    if (error.code === 3) issue.code = 'GAZETTE_SCAN';
    throw issue;
  }
}

function identifyGazette(directory, year, number, signal) {
  return runStage(directory, year, number, '--identify', signal);
}

async function reviewGazette(directory, year, number) {
  await fs.mkdir(directory, { recursive: true });
  const pdf = path.join(directory, `law-${number}-${year}.pdf`);
  await downloadOfficialGazette(year, number, pdf);
  return runStage(directory, year, number, '--review-info');
}

function reviewPageText(directory, year, number, page) {
  return runStage(directory, year, number, ['--page-text', String(page)]);
}

function identifyGazettes(directory, year, numbers) {
  return runStage(directory, year, numbers.join(','), '--identify-many');
}

function verifyGazetteText(directory, year, number) {
  return runStage(directory, year, number, '--verify-text');
}

async function officialLawRecord(year, number, signal) {
  if (!/^\d{4}$/.test(year) || !/^[1-9]\d{0,5}$/.test(number)) throw new Error('Invalid law identity.');
  const lawUrl = `https://api.et.gr/apiLAW/1/${year}/${number}`;
  const response = await fetchOfficialGazette(lawUrl + '/html', { timeout: 8000, signal });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) {
    await response.body?.cancel();
    throw Object.assign(new Error('The National Printing House could not confirm the law.'), { status: response.status });
  }
  const page = parse(await response.text());
  const links = page.querySelectorAll('a').map(link => link.getAttribute('href'));
  const issueLinks = links.filter(link => /^https:\/\/search\.et\.gr\/el\/fek\/\?fekId=[1-9]\d*$/.test(link || ''));
  if (page.querySelector('h1')?.text.trim() !== `Νόμος ${number}/${year}` ||
      !links.includes(lawUrl + '/pdf') || issueLinks.length !== 1) {
    throw new Error('The official law page could not be matched to a Gazette issue.');
  }
  let catalogue = scanCatalogues.get(year);
  if (!catalogue) {
    catalogue = await fetchGazetteRows(fetch, year, 1, signal);
    scanCatalogues.set(year, catalogue);
  }
  const id = new URL(issueLinks[0]).searchParams.get('fekId');
  const matches = catalogue.filter(row => row.search_ID === id);
  const entry = matches[0];
  const issue = entry?.search_DocumentNumber;
  const date = /^(\d{2})\/(\d{2})\/(\d{4})\s/.exec(entry?.search_IssueDate);
  if (matches.length !== 1 || entry.search_IssueGroupID !== '1' || !/^[1-9]\d*$/.test(issue) ||
      entry.search_PrimaryLabel?.trim() !== `Α ${issue}/${year}` || !/^[1-9]\d*$/.test(entry.search_Pages) || date?.[3] !== year) {
    throw new Error('The catalogue issue, year, date or page count could not be verified.');
  }
  const published = `${year}-${date[1]}-${date[2]}`;
  const timestamp = Date.parse(published);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== published) {
    throw new Error('Invalid Gazette publication date.');
  }
  return { year, number, fek_number: issue, published_at: published, page_count: Number(entry.search_Pages),
    source_url: lawUrl + '/pdf', issue_url: issueLinks[0] };
}

async function verifyOfficialScan(scan, reference, downloaded, signal) {
  const { year, number } = scan;
  const record = await officialLawRecord(year, number, signal);
  if (record.page_count !== scan.page_count) throw new Error('The catalogue PDF page count could not be verified.');
  if (!downloaded) {
    await downloadOfficialGazette(year, number, reference, undefined, signal);
    if (sha256(await fs.readFile(reference)) !== scan.pdf_sha256) {
      throw Object.assign(new Error('The cached scan differs from the official PDF.'), { code: 'GAZETTE_HASH_MISMATCH' });
    }
  }
  return { ...scan, fek_number: record.fek_number, published_at: record.published_at };
}

async function prepareGazette({ output, year, number, verify = false, allowScan = false, log = console.log, signal, onPdfReady,
  ocrCache, pageBudget = 0 }) {
  const name = `law-${number}-${year}`;
  const directory = path.join(output, `laws-${year}`);
  const base = path.join(directory, name);
  await fs.mkdir(directory, { recursive: true });
  signal?.throwIfAborted();
  log(`${name}: preparing official Gazette.`);
  let downloaded = false;
  try { await fs.access(base + '.pdf'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await downloadOfficialGazette(year, number, base + '.pdf', (received, total) =>
      log(`${name}: downloaded ${Math.round(received / total * 100)}% of the official Gazette.`), signal);
    downloaded = true;
  }
  if (onPdfReady) {
    try {
      const identity = await identifyGazette(directory, year, number, signal);
      await onPdfReady(base + '.pdf', identity);
    } catch (error) {
      signal?.throwIfAborted();
      if (!allowScan || error.code !== 'GAZETTE_SCAN') log(`${name}: PDF archive needs attention. ${error.message}`);
    }
    signal?.throwIfAborted();
  }
  const filename = base + '.json';
  const prior = await readSource(filename);
  if (prior && !verify) return;
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    let evidence;
    try {
      evidence = ocrCache
        ? await runStage(directory, year, number, [temporary, '--ocr-cache', ocrCache, String(pageBudget)],
          signal, 900_000, line => log(name + ': ' + line + '.'))
        : await runStage(directory, year, number, temporary, signal);
    } catch (error) {
      if (!allowScan || (prior && prior.extraction_profile !== scanTextProfile) || error.code !== 'GAZETTE_SCAN') throw error;
      log(`${name}: identifying scanned Gazette.`);
      try {
        const scan = await runStage(directory, year, number, '--scan-info', signal);
        return { scan: await verifyOfficialScan(scan, temporary, downloaded, signal) };
      } catch (issue) {
        signal?.throwIfAborted();
        if (issue.code === 'GAZETTE_HASH_MISMATCH') throw issue;
        log(`${name}: catalogue verification unavailable. ${issue.message} Trying Greek OCR.`);
      }
      return { scan: await runStage(directory, year, number, '--identify-scan', signal) };
    }
    signal?.throwIfAborted();
    const extracted = await readSource(temporary);
    if (!extracted || !extracted.sections.length) throw new Error('No articles were extracted from the Gazette.');
    if (!prior) {
      const bytes = await fs.readFile(temporary);
      signal?.throwIfAborted();
      atomicWrite(filename, bytes);
      return { hash: sha256(bytes), ...evidence };
    }
    // Keep an existing extraction and its checkpoints if the Gazette reproduces
    // the text, source spans and coverage. Only the printed metadata can be fixed here.
    const sourceFields = ['sha256', 'number', 'year', 'source_url', 'page_count', 'sections', 'closing', 'annex'];
    if (!sourceFields.every(field => isDeepStrictEqual(prior[field], extracted[field])) ||
        !isDeepStrictEqual(prior.pdf_only_pages || [], extracted.pdf_only_pages || []) ||
        (prior.coverage || 'articles') !== (extracted.coverage || 'articles') || prior.coverage_note !== extracted.coverage_note) {
      throw new Error('The saved draft differs from a fresh Gazette extraction. Its text or coverage needs review.');
    }
    const printed = ['title', 'fek_number', 'published_at'];
    if (printed.some(field => prior[field] !== extracted[field])) {
      for (const field of printed) prior[field] = extracted[field];
      atomicWrite(filename, JSON.stringify(prior, null, 2) + '\n');
      log(`${name}: corrected draft metadata from the Gazette masthead.`);
    }
    return { hash: sha256(await fs.readFile(filename)), ...evidence };
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function prepareScanText({ output, scan, reviewDraft, signal, log = console.log, pageBudget = 0 }) {
  const { year, number } = scan;
  const name = `law-${number}-${year}`;
  const directory = path.join(output, `laws-${year}`);
  const filename = path.join(directory, name + '.json');
  const temporary = filename + '.' + randomUUID() + '.tmp';
  const draft = temporary + '.ocr';
  log(`${name}: transcribing scanned Gazette.`);
  try {
    const args = ['--transcribe-scan', JSON.stringify(scan), temporary, draft];
    if (reviewDraft) args.push('--ocr-cache', path.dirname(reviewDraft), String(pageBudget));
    const result = await runStage(directory, year, number, args,
      signal, 900_000, line => log(name + ': ' + line + '.'));
    const bytes = await fs.readFile(temporary);
    signal?.throwIfAborted();
    atomicWrite(filename, bytes);
    return { hash: sha256(bytes), ocrPdfHash: scan.pdf_sha256, ...result };
  } finally {
    try {
      if (reviewDraft && !signal?.aborted) {
        const draftText = await fs.readFile(draft).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (draftText) atomicWrite(reviewDraft, draftText);
      }
    } finally {
      await Promise.all([fs.rm(temporary, { force: true }), fs.rm(draft, { force: true })]);
    }
  }
}

module.exports = { identifyGazette, identifyGazettes, officialLawRecord, prepareGazette, prepareScanText, scanTextProfile, verifyGazetteText,
  reviewGazette, reviewPageText };
