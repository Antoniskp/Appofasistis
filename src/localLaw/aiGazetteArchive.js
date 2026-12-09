'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { cachePdf } = require('../../scripts/import-law-contribution');
const { gazetteIdentity } = require('./gazetteIndex');
const { sha256 } = require('./releases');

async function archiveGazettePdf(store, filename, proof) {
  const identity = gazetteIdentity({ fek_issue: 'Α', fek_number: proof.fek_number, fek_year: proof.year });
  if (!identity) throw new Error('The Gazette issue could not be identified.');
  const pdf = await fs.readFile(filename);
  if (pdf.subarray(0, 5).toString('ascii') !== '%PDF-' || sha256(pdf) !== proof.pdf_sha256) {
    throw new Error('The Gazette PDF changed after verification.');
  }

  const { id, issue, year } = identity;
  const localFile = proof.pdf_sha256 + '.pdf';
  const title = `ΦΕΚ Α΄ ${issue}/${year}`;
  const url = `https://api.et.gr/apiFEK/1/${year}/${issue}/pdf`;
  cachePdf(path.join(store.dataDirectory, 'files'), localFile, pdf);
  await store.saveGraphs([{
    document: {
      canonical_id: id, title, type: 'fek', document_type: 'fek', document_year: proof.year,
      fek_issue: identity.series, fek_number: String(issue), fek_year: proof.year,
      source: 'national_printing_office', source_url: url, source_hash: proof.pdf_sha256,
      source_page_count: proof.page_count, text_coverage: 'scan_only', published_at: proof.published_at,
      publication_label: proof.published_at.split('-').reverse().join('/'),
    },
    attachments: [{ url, title, file_type: 'Πρωτότυπο ΦΕΚ · PDF', source_field: 'official_gazette', position: 1, local_file: localFile }],
  }], 'archival_scan', { preserveExisting: true });
  return id;
}

module.exports = { archiveGazettePdf };
