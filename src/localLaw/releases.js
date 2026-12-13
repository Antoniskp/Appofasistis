'use strict';

const { createHash, createPublicKey, randomUUID, sign, verify } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { gzipSync, gunzipSync } = require('node:zlib');

const MiB = 1024 * 1024;
const maxPackBytes = 64 * MiB;
const maxManifestBytes = 2 * MiB;
const sha256 = data => createHash('sha256').update(data).digest('hex');
const isYear = year => typeof year === 'string' && /^[1-9]\d{3}$/.test(year);
const releaseYear = document => String(document.fek_year || document.law_year || document.document_year || '');
const provenance = new Set(['official_gazette_pdf_extraction', 'official_gazette_transcription', 'official_archival_scan',
  'reviewed_scan_transcription_monotonic', 'eu_official_journal', 'ai_assisted_official_gazette_transcription']);
const officialHosts = new Set(['api.et.gr', 'search.et.gr', 'www.hellenicparliament.gr', 'library.parliament.gr', 'eur-lex.europa.eu']);
const publicFields = `canonical_id title title_official short_title title_is_editorial type document_type document_year law_number law_year citation_label
  source source_url source_text published_at fek_issue fek_number fek_year fek_canonical_id fek_raw text_provenance source_hash source_page_count
  text_coverage coverage_note consolidation_status publication_label publication_notes chronology_key category extraction_profile historical date_basis
  date_precision source_edition_note source_edition_year transcription_note primary_unit_type original_provision_count published_at_julian
  published_at_gregorian issued_at_julian issued_at_gregorian pdf_only_pages reviewed_table_pages recovered_font_pages visible_text_corrections
  reviewed_diagram_pages incorporated_code_article_count starter_topics`.split(/\s+/);
const legalId = /^[a-z][a-z0-9_]*:[\p{L}\p{N}_.:-]{1,250}$/u;

function officialSource(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && officialHosts.has(url.hostname) && !url.username && !url.password && !url.port;
  } catch { return false; }
}

function publicDocument(document, kind, year) {
  return ['source_text', 'archival_scan'].includes(kind) && document && releaseYear(document) === year &&
    provenance.has(document.text_provenance) && officialSource(document.source_url) &&
    legalId.test(document.canonical_id) && typeof document.title === 'string' && document.title.trim();
}

function publicGraph(graph, year) {
  const { document, text_kind, units, references, attachments } = graph;
  if (!publicDocument(document, text_kind, year)) throw new Error('This record has no eligible public source for ' + year + '.');
  if (![units, references, attachments].every(Array.isArray)) throw new Error('Invalid public law graph.');
  const id = document.canonical_id;
  const unitIds = new Set(units.map(unit => unit?.id));
  if (unitIds.size !== units.length || units.some(unit => typeof unit?.id !== 'string' || !unit.id.startsWith(id + ':') ||
      unit.document_id !== id || typeof unit.text !== 'string' || (unit.parent_id && !unitIds.has(unit.parent_id)))) {
    throw new Error('Invalid public provision identity in ' + id + '.');
  }
  if (references.some(ref => !ref || (ref.from_unit_id && ref.from_unit_id !== id && !unitIds.has(ref.from_unit_id)))) {
    throw new Error('Invalid public citation origin in ' + id + '.');
  }
  return {
    document: Object.fromEntries(publicFields.filter(key => Object.hasOwn(document, key)).map(key => [key, document[key]])),
    text_kind, units, references,
    attachments: attachments.filter(source => officialSource(source?.url)).map(({ url, file_type, title, source_field, position }) =>
      ({ url, file_type, title, source_field, position })),
  };
}

function checkedGraphs(graphs, year) {
  if (!Array.isArray(graphs) || !graphs.length) throw new Error('This collection contains no public laws.');
  const sanitized = graphs.map(graph => publicGraph(graph, year));
  if (new Set(sanitized.map(graph => graph.document.canonical_id)).size !== sanitized.length) throw new Error('Duplicate public law identity.');
  return sanitized;
}

function encodePack(year, graphs) {
  if (!isYear(year)) throw new Error('Enter a four-digit collection year.');
  const json = JSON.stringify({ version: 1, year, graphs: checkedGraphs(graphs, year) });
  if (Buffer.byteLength(json) > 256 * MiB) throw new Error('This collection is too large for one package.');
  const data = gzipSync(json);
  if (data.length > maxPackBytes) throw new Error('This compressed collection is too large.');
  return data;
}

function decodePack(data, entry) {
  if (data.length !== entry.bytes || sha256(data) !== entry.sha256) throw new Error('Collection checksum does not match the signed release.');
  const pack = JSON.parse(gunzipSync(data, { maxOutputLength: 256 * MiB }).toString('utf8'));
  if (pack.version !== 1 || pack.year !== entry.year) throw new Error('Invalid collection version or year.');
  return checkedGraphs(pack.graphs, pack.year);
}

function publisherKey(pem) {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The publisher must use an Ed25519 key.');
  return { key, id: sha256(key.export({ type: 'spki', format: 'der' })) };
}

function verifyManifest(envelope, pem) {
  const { key, id } = publisherKey(pem);
  if (typeof envelope?.payload !== 'string' || envelope.payload.length > maxManifestBytes || typeof envelope.signature !== 'string' ||
      envelope.signature.length !== 88) throw new Error('Invalid signed release catalogue.');
  const payload = Buffer.from(envelope.payload, 'base64');
  if (!verify(null, payload, key, Buffer.from(envelope.signature, 'base64'))) throw new Error('Release signature does not match the publisher key.');
  const manifest = JSON.parse(payload.toString('utf8'));
  if (manifest.version !== 1 || manifest.publisher !== id || !Number.isSafeInteger(manifest.sequence) || manifest.sequence < 1 ||
      !Array.isArray(manifest.collections) || manifest.collections.length > 1000) throw new Error('Invalid release catalogue.');
  const years = new Set();
  for (const entry of manifest.collections) {
    if (!entry || !isYear(entry.year) || years.has(entry.year) || !Number.isSafeInteger(entry.revision) || entry.revision < 1 ||
        !/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > maxPackBytes ||
        !Number.isSafeInteger(entry.documents) || entry.documents < 1 || typeof entry.torrent !== 'string' || entry.torrent.length > 24000) {
      throw new Error('Invalid collection in the signed release catalogue.');
    }
    years.add(entry.year);
  }
  return manifest;
}

function signManifest(manifest, key) {
  const payload = Buffer.from(JSON.stringify(manifest));
  return { payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64') };
}

function manifestUrl(value) {
  if (typeof value !== 'string' || value.length > 2000) throw new Error('Enter a release catalogue URL.');
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) || url.username || url.password || url.hash) {
    throw new Error('The release catalogue needs an HTTPS URL.');
  }
  return url;
}

const packName = entry => entry.sha256 + '.laws.json.gz';

function atomicWrite(filename, content) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx' });
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

module.exports = { MiB, maxManifestBytes, sha256, isYear, publicDocument, encodePack, decodePack, publisherKey, verifyManifest,
  signManifest, manifestUrl, packName, atomicWrite };
