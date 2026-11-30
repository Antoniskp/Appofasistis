'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const { publish } = require('../scripts/publish-law-release');
const { decodePack, encodePack, verifyManifest, packName, sha256 } = require('../src/localLaw/releases');
const { createReleaseSync } = require('../src/localLaw/releaseSync');

function law(number = '5359') {
  const canonical_id = 'law:' + number + ':2026';
  const url = 'https://api.et.gr/apiLAW/1/2026/' + number + '/pdf';
  return { text_kind: 'source_text', document: { canonical_id, title: 'Δοκιμαστική δημοσίευση', law_year: '2026',
    law_number: number, source_url: url, source_text: 'Επίσημο κείμενο', text_provenance: 'official_gazette_pdf_extraction', notes: 'private' },
  attachments: [{ url, local_file: 'local-file.pdf', source_field: 'official_gazette' }], units: [], references: [], annotation: { notes: 'private' } };
}

test('signed public packages exclude local metadata, reject tampering, and advance only changed collections', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'law-release-publish-'));
  const { privateKey } = generateKeyPairSync('ed25519');
  const options = { year: '2026', graphs: [law()], directory, privateKey, url: 'https://example.test/manifest.json' };
  assert.equal((await publish(options)).revision, 1);
  assert.equal((await publish(options)).revision, 1);
  const subscription = JSON.parse(fs.readFileSync(path.join(directory, 'subscribe-lawdb.json'), 'utf8'));
  const [entry] = verifyManifest(subscription.manifest, subscription.publicKey).collections;
  const bytes = fs.readFileSync(path.join(directory, packName(entry)));
  const [graph] = decodePack(bytes, entry);
  assert.equal(graph.document.source_text, 'Επίσημο κείμενο');
  assert.equal(graph.document.notes, undefined);
  assert.equal(graph.annotation, undefined);
  assert.equal(graph.attachments[0].local_file, undefined);
  assert.throws(() => verifyManifest({ ...subscription.manifest, payload: Buffer.from('different').toString('base64') }, subscription.publicKey), /signature/);
  const changed = Buffer.from(bytes);
  changed[0] ^= 1;
  assert.throws(() => decodePack(changed, entry), /checksum/);
  assert.throws(() => encodePack('2026', [{ ...law(), document: { ...law().document, text_provenance: 'user_supplied_source_text' } }]), /eligible public source/);
  assert.equal((await publish({ ...options, graphs: [law(), law('5358')] })).revision, 2);
});

function client(directory, options) {
  const heads = {};
  const store = { dataDirectory: directory, releaseRevisions: async () => ({ ...heads }), async saveGraphs(graphs, kind, { release }) {
    heads[release.year] = release.revision;
    return { created: graphs.length, updated: 0, skipped: 0, total: graphs.length };
  } };
  return createReleaseSync(store, options);
}

async function serve(handler, port = 0) {
  const server = http.createServer(handler).listen(port, '127.0.0.1');
  await once(server, 'listening');
  return { url: 'http://127.0.0.1:' + server.address().port, async close() {
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } };
}

async function mirror(directory, port) {
  return serve((req, res) => {
    const file = path.join(directory, path.basename(req.url));
    if (!fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.end(fs.readFileSync(file));
  }, port);
}

const networkTest = process.env.LAWDB_NETWORK_TESTS === 'true' ? test : test.skip;
networkTest('a subscriber falls back to the mirror, checks for releases and updates an installed year', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'law-release-consumer-'));
  const publicDir = path.join(directory, 'published');
  const host = await mirror(publicDir);
  const subscriber = client(path.join(directory, 'user'), { aria2: path.join(directory, 'absent-aria2') });
  try {
    const { privateKey } = generateKeyPairSync('ed25519');
    const options = { year: '2026', graphs: [law()], privateKey, directory: publicDir, url: host.url + '/manifest.json' };
    await publish(options);
    await subscriber.action({ action: 'subscribe', subscription: JSON.parse(fs.readFileSync(path.join(publicDir, 'subscribe-lawdb.json'), 'utf8')) });
    await subscriber.action({ action: 'preferences', peerSharing: true, autoUpdate: true });
    const [initial] = (await subscriber.action({ action: 'sync', year: '2026' })).results;
    assert.equal(initial.transport, 'https');
    assert.equal(initial.created, 1);
    await publish({ ...options, graphs: [law(), law('5358')] });
    const [update] = (await subscriber.action({ action: 'auto' })).results;
    assert.equal(update.revision, 2);
    assert.equal((await subscriber.status()).collections[0].installed, 2);
  } finally { await subscriber.close(); await host.close(); }
});

const peerTest = process.env.LAWDB_PEER_TESTS === 'true' ? test : test.skip;
peerTest('three subscribers get an initial release and a new law, including peer-only transfers', { timeout: 90000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'law-release-peers-'));
  const published = path.join(directory, 'published');
  const swarms = new Map();
  const tracker = await serve((req, res) => {
    const params = new URL(req.url, 'http://localhost').searchParams;
    const infoHash = req.url.match(/[?&]info_hash=([^&]+)/)?.[1];
    if (!swarms.has(infoHash)) swarms.set(infoHash, new Set());
    const ports = swarms.get(infoHash);
    const port = Number(params.get('port'));
    if (port > 0 && params.get('event') !== 'stopped') ports.add(port);
    else ports.delete(port);
    const peers = Buffer.concat([...ports].filter(peer => peer !== port).map(peer => Buffer.from([127, 0, 0, 1, peer >> 8, peer & 255])));
    res.end(Buffer.concat([Buffer.from('d8:intervali10e5:peers' + peers.length + ':'), peers, Buffer.from('e')]));
  });
  let host = await mirror(published);
  const reservations = await Promise.all([serve((req, res) => res.end()), serve((req, res) => res.end()), serve((req, res) => res.end())]);
  const clients = reservations.map((reservation, index) => client(path.join(directory, String(index)),
    { peerTimeout: 24000, peerOptions: { dht: false, listenPort: Number(new URL(reservation.url).port) } }));
  await Promise.all(reservations.map(reservation => reservation.close()));
  try {
    const { privateKey } = generateKeyPairSync('ed25519');
    const options = { year: '2026', graphs: [law()], privateKey, directory: published, url: host.url + '/manifest.json', trackers: [tracker.url + '/announce'] };
    await publish(options);
    const subscription = JSON.parse(fs.readFileSync(path.join(published, 'subscribe-lawdb.json'), 'utf8'));
    const [entry] = verifyManifest(subscription.manifest, subscription.publicKey).collections;
    assert.equal(sha256(fs.readFileSync(path.join(published, packName(entry)))), entry.sha256);
    for (const user of clients) await user.action({ action: 'subscribe', subscription });
    for (const user of clients.slice(0, 2)) {
      await user.action({ action: 'sync', year: '2026' });
      await user.action({ action: 'preferences', peerSharing: true });
    }
    for (let retry = 0; ![...swarms.values()].some(ports => ports.size === 2) && retry < 40; retry += 1) await pause(250);
    assert.ok([...swarms.values()].some(ports => ports.size === 2), 'both subscribers announce their cached editions: ' + JSON.stringify([...swarms.values()].map(ports => [...ports])));
    const port = Number(new URL(host.url).port);
    await host.close();
    await clients[2].action({ action: 'preferences', peerSharing: true });
    const [result] = (await clients[2].action({ action: 'sync', year: '2026' })).results;
    assert.equal(result.transport, 'peers');
    assert.equal(result.created, 1);

    host = await mirror(published, port);
    await publish({ ...options, graphs: [law(), law('5358')] });
    for (const user of clients) await user.action({ action: 'check' });
    await clients[0].action({ action: 'preferences', peerSharing: false });
    await clients[0].action({ action: 'sync', year: '2026' });
    await clients[0].action({ action: 'preferences', peerSharing: true });
    for (let retry = 0; swarms.size < 2 && retry < 40; retry += 1) await pause(250);
    assert.equal(swarms.size, 2, 'the updated edition announces its own swarm');
    await host.close();
    for (const user of clients.slice(1)) {
      const [update] = (await user.action({ action: 'sync', year: '2026' })).results;
      assert.equal(update.transport, 'peers');
      assert.equal(update.created, 2);
    }
    for (const user of clients) assert.equal((await user.status()).collections[0].installed, 2);
  } finally {
    await Promise.all(clients.map(user => user.close()));
    await host.close();
    await tracker.close();
  }
});
