'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { cachePdf } = require('../../scripts/import-law-contribution');
const { gazetteIdentity } = require('./gazetteIndex');
const { sha256 } = require('./releases');

async function cacheVerifiedGazette(store, filename, proof) {
  const identity = gazetteIdentity({ fek_issue: 'Α', fek_number: proof.fek_number, fek_year: proof.year });
  if (!identity) throw new Error('The Gazette issue could not be identified.');
  const pdf = await fs.readFile(filename);
  if (pdf.subarray(0, 5).toString('ascii') !== '%PDF-' || sha256(pdf) !== proof.pdf_sha256) {
    throw new Error('The Gazette PDF changed after verification.');
  }

  const localFile = proof.pdf_sha256 + '.pdf';
  cachePdf(path.join(store.dataDirectory, 'files'), localFile, pdf);
  return { ...identity, localFile };
}

async function archiveGazettePdf(store, filename, proof) {
  const { id, issue, year, series, localFile } = await cacheVerifiedGazette(store, filename, proof);
  const title = `ΦΕΚ Α΄ ${issue}/${year}`;
  const url = `https://api.et.gr/apiFEK/1/${year}/${issue}/pdf`;
  await store.saveGraphs([{
    document: {
      canonical_id: id, title, type: 'fek', document_type: 'fek', document_year: proof.year,
      fek_issue: series, fek_number: String(issue), fek_year: proof.year,
      source: 'national_printing_office', source_url: url, source_hash: proof.pdf_sha256,
      source_page_count: proof.page_count, text_coverage: 'scan_only', published_at: proof.published_at,
      publication_label: proof.published_at.split('-').reverse().join('/'),
    },
    attachments: [{ url, title, file_type: 'Πρωτότυπο ΦΕΚ · PDF', source_field: 'official_gazette', position: 1, local_file: localFile }],
  }], 'archival_scan', { preserveExisting: true });
  return id;
}

async function archiveScannedLaw(store, filename, proof, signal) {
  const { issue, year, series, localFile } = await cacheVerifiedGazette(store, filename, proof);
  const id = `law:${proof.number}:${year}`;
  const previous = await store.get(id);
  if (['source_text', 'archival_scan'].includes(previous?.document.text_kind)) return false;
  const { text_kind, imported_at, updated_at, ...metadata } = previous?.document || {};
  const title = metadata.title || `Νόμος ${proof.number}/${year}`;
  const url = `https://api.et.gr/apiLAW/1/${year}/${proof.number}/pdf`;
  signal?.throwIfAborted();
  try {
    await store.saveGraphs([{
      document: { ...metadata,
        canonical_id: id, title, type: 'law', document_type: 'law', document_number: proof.number, document_year: proof.year,
        law_number: proof.number, law_year: proof.year,
        fek_issue: series, fek_number: String(issue), fek_year: proof.year,
        source: 'national_printing_office', source_url: url, source_hash: proof.pdf_sha256,
        source_page_count: proof.page_count, source_text: null, text_coverage: 'scan_only', text_provenance: 'official_archival_scan',
        published_at: proof.published_at, publication_label: proof.published_at.split('-').reverse().join('/'),
      },
      attachments: [{ url, title, file_type: 'Πρωτότυπο ΦΕΚ · PDF', source_field: 'official_gazette', position: 1, local_file: localFile }],
    }], 'archival_scan', { requireMissingSource: true, verifyLinks: true });
  } catch (issue) {
    if (issue.statusCode !== 409) throw issue;
    return false;
  }
  return true;
}

module.exports = { archiveGazettePdf, archiveScannedLaw };
