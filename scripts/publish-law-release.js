'use strict';

require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const { createPrivateKey, createPublicKey, generateKeyPairSync } = require('node:crypto');
const { parseArgs, promisify } = require('node:util');
const { LawStore } = require('../src/localLaw/store');
const { graphSettings } = require('../src/localLaw/runtime');
const { atomicWrite, isYear, sha256, publicDocument, encodePack, publisherKey, verifyManifest, signManifest, manifestUrl, packName } = require('../src/localLaw/releases');

async function exportYear(store, year) {
  return store.write(async tx => {
    const result = await tx.run(`MATCH (d:LegalDocument {namespace:$ns,imported:true})
      WHERE d.text_kind IN ['source_text','archival_scan']
      RETURN d.id AS id,d.catalogue_metadata AS catalogue,d.text_kind AS kind ORDER BY d.id`);
    const graphs = [];
    for (const row of result.records) {
      const kind = row.get('kind');
      if (!publicDocument(JSON.parse(row.get('catalogue')), kind, year)) continue;
      const id = row.get('id');
      const content = await tx.run(`MATCH (d:LegalDocument {namespace:$ns,id:$id})
        CALL (d) { MATCH (d)-[:HAS_UNIT]->(u:LegalUnit {active:true}) WITH u ORDER BY u.position RETURN collect(u.payload) AS units }
        CALL (d) { MATCH (d)-[:HAS_REFERENCE]->(r:LegalReference) WITH r ORDER BY r.id RETURN collect(r.payload) AS refs }
        CALL (d) { MATCH (d)-[:HAS_SOURCE]->(s:Source) WITH s ORDER BY s.id RETURN collect(s.payload) AS sources }
        RETURN d.metadata AS metadata,units,refs,sources`, { id });
      const graph = content.records[0];
      graphs.push({ document: JSON.parse(graph.get('metadata')), text_kind: kind,
        units: graph.get('units').map(value => JSON.parse(value)), references: graph.get('refs').map(value => JSON.parse(value)),
        attachments: graph.get('sources').map(value => JSON.parse(value)) });
    }
    return graphs;
  });
}

async function publish({ year, graphs, directory, privateKey, url, trackers = [] }) {
  const publicKey = createPublicKey(privateKey).export({ format: 'pem', type: 'spki' });
  const publisher = publisherKey(publicKey).id;
  const feedUrl = manifestUrl(url).href;
  const cataloguePath = path.join(directory, 'manifest.json');
  const existing = fs.existsSync(cataloguePath) && verifyManifest(JSON.parse(fs.readFileSync(cataloguePath, 'utf8')), publicKey);
  const prior = existing?.collections?.find(entry => entry.year === year);
  const data = encodePack(year, graphs);
  const digest = sha256(data);
  const name = packName({ sha256: digest });
  const { default: createTorrent } = await import('create-torrent');
  const torrent = await promisify(createTorrent)(data, { name, pieceLength: 256 * 1024,
    announceList: trackers.map(tracker => [tracker]), creationDate: new Date(1000) });
  const existingTorrent = prior && Buffer.from(prior.torrent, 'base64');
  const unchanged = prior?.sha256 === digest && existingTorrent.equals(torrent);
  const entry = unchanged ? prior : { year, revision: (prior?.revision || 0) + 1, sha256: digest, bytes: data.length,
    documents: graphs.length, torrent: Buffer.from(torrent).toString('base64') };
  const collections = [...(existing?.collections || []).filter(item => item.year !== year), entry].sort((a, b) => a.year.localeCompare(b.year));
  const envelope = signManifest({ version: 1, publisher, sequence: (existing?.sequence || 0) + (unchanged ? 0 : 1), collections }, privateKey);
  verifyManifest(envelope, publicKey);
  atomicWrite(path.join(directory, name), data);
  atomicWrite(path.join(directory, name + '.torrent'), torrent);
  atomicWrite(cataloguePath, JSON.stringify(envelope));
  atomicWrite(path.join(directory, 'subscribe-lawdb.json'), JSON.stringify({ url: feedUrl, publicKey, manifest: envelope }));
  return { year, revision: entry.revision, documents: entry.documents, publisher, directory };
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true,
    options: { year: { type: 'string' }, key: { type: 'string' }, out: { type: 'string' }, url: { type: 'string' }, tracker: { type: 'string', multiple: true } } });
  if (positionals[0] === 'keygen' && positionals.length === 2) {
    const directory = path.resolve(positionals[1]);
    fs.mkdirSync(directory, { recursive: true });
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    fs.writeFileSync(path.join(directory, 'private.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(path.join(directory, 'public.pem'), publicKey.export({ format: 'pem', type: 'spki' }), { flag: 'wx' });
    console.log('Generated release signing keys in ' + directory);
    return;
  }
  if (positionals[0] !== 'publish' || positionals.length !== 1 || !isYear(values.year) || !values.key || !values.out || !values.url) {
    throw new Error('Use keygen <private-directory> or publish --year=YYYY --key=private.pem --out=publish-directory --url=https://host/manifest.json');
  }
  const directory = path.resolve(values.out);
  const privatePath = fs.realpathSync(values.key);
  fs.mkdirSync(directory, { recursive: true });
  const realOutput = fs.realpathSync(directory);
  const relativeKey = path.relative(realOutput, privatePath);
  if (relativeKey !== '..' && !relativeKey.startsWith('..' + path.sep) && !path.isAbsolute(relativeKey)) {
    throw new Error('Keep the private signing key outside the public release directory.');
  }
  const trackers = values.tracker || [];
  if (trackers.some(value => !['udp:', 'https:', 'http:'].includes(new URL(value).protocol))) throw new Error('Invalid BitTorrent tracker URL.');
  const store = new LawStore({ ...graphSettings(), recoverInterruptedJobs: false });
  try {
    const graphs = await exportYear(store, values.year);
    const result = await publish({ year: values.year, graphs, directory, privateKey: createPrivateKey(fs.readFileSync(privatePath)), url: values.url, trackers });
    console.log(JSON.stringify(result, null, 2));
  } finally { await store.close(); }
}

module.exports = { exportYear, publish };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
