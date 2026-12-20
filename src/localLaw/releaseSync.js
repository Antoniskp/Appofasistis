'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { MiB, maxManifestBytes, sha256, verifyManifest, manifestUrl, decodePack, packName, atomicWrite } = require('./releases');

const run = promisify(execFile);
const defaultUploadKiB = 256;
const defaultCacheMiB = 256;
const cacheFilePattern = /^[a-f0-9]{64}\.laws\.json\.gz$/;

async function fetchLimited(url, maxBytes, signal) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]) });
  if (!response.ok || !response.body) throw new Error('Release server returned HTTP ' + response.status + '.');
  const chunks = [];
  let received = 0;
  for await (const chunk of response.body) {
    received += chunk.length;
    if (received > maxBytes) throw new Error('Release download exceeded its expected size.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, received);
}

function checkedSubscription(value) {
  const url = manifestUrl(value?.url).href;
  if (typeof value.publicKey !== 'string' || value.publicKey.length > 512) throw new Error('The subscription needs a publisher key.');
  const catalogue = verifyManifest(value.manifest, value.publicKey);
  return { url, publicKey: value.publicKey, manifest: value.manifest, catalogue };
}

async function torrentBytes(entry) {
  const { default: parseTorrent } = await import('parse-torrent');
  const bytes = Buffer.from(entry.torrent, 'base64');
  const parsed = await parseTorrent(bytes);
  if (parsed.info.files || parsed.name !== packName(entry) || parsed.length !== entry.bytes || parsed.urlList.length ||
      parsed.pieceLength !== 256 * 1024) throw new Error('Torrent metadata does not match the signed collection.');
  return bytes;
}

function ariaOptions(directory, uploadKiB, { dht = true, listenPort } = {}) {
  return ['--no-conf=true', '--enable-rpc=false', '--dir=' + directory, '--file-allocation=none', '--auto-file-renaming=false',
    '--check-integrity=true', '--enable-dht=' + dht, '--enable-dht6=false', '--summary-interval=0', '--console-log-level=warn',
    ...(listenPort ? ['--listen-port=' + listenPort] : []),
    '--max-overall-upload-limit=' + uploadKiB + 'K'];
}

async function downloadFromPeers(entry, { directory, aria2, uploadKiB, timeout, signal, peerOptions }) {
  const descriptor = await torrentBytes(entry);
  fs.mkdirSync(directory, { recursive: true });
  const staging = fs.mkdtempSync(path.join(directory, 'peer-'));
  const torrent = path.join(staging, 'download.torrent');
  const dataFile = path.join(staging, packName(entry));
  try {
    fs.writeFileSync(torrent, descriptor);
    await run(aria2, [...ariaOptions(staging, uploadKiB, peerOptions), '--seed-time=0', '--dht-file-path=' + path.join(directory, 'dht.dat'), torrent],
      { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]), windowsHide: true, maxBuffer: 1024 * 1024 });
    if (fs.statSync(dataFile).size !== entry.bytes) throw new Error('Peer download has an unexpected size.');
    return fs.readFileSync(dataFile);
  } finally {
    for (const file of [torrent, dataFile, dataFile + '.aria2']) fs.rmSync(file, { force: true });
    fs.rmdirSync(staging);
  }
}

function createReleaseSync(store, { aria2 = process.env.LAWDB_ARIA2 || 'aria2c', peerTimeout = 20000, peerOptions } = {}) {
  const directory = path.join(store.dataDirectory, 'lawdb-sharing');
  const cache = path.join(directory, 'cache');
  const settingsFile = path.join(directory, 'settings.json');
  const controller = new AbortController();
  let settings = { peerSharing: false, autoUpdate: false, uploadKiB: defaultUploadKiB, cacheMiB: defaultCacheMiB };
  let subscription;
  let pending;
  let seeder;
  let seedKey;
  let message = '';
  const save = () => atomicWrite(settingsFile, JSON.stringify({ ...settings, subscription }));
  try {
    if (fs.existsSync(settingsFile)) {
      const previous = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      if (previous.subscription) subscription = checkedSubscription(previous.subscription);
      settings = { peerSharing: previous.peerSharing === true, autoUpdate: previous.autoUpdate === true,
        uploadKiB: validLimit(previous.uploadKiB, 16, 2048, defaultUploadKiB), cacheMiB: validLimit(previous.cacheMiB, 64, 1024, defaultCacheMiB) };
    }
  } catch { message = 'Could not open saved LawDB sharing settings.'; }

  function validLimit(value, minimum, maximum, fallback) {
    return Number.isInteger(value) && value >= minimum && value <= maximum ? value : fallback;
  }

  async function status() {
    const installed = subscription ? await store.releaseRevisions(subscription.catalogue.publisher) : {};
    return { ...settings, url: subscription?.url, publisher: subscription?.catalogue.publisher, busy: Boolean(pending),
      seeding: Boolean(seeder?.pid), message, collections: (subscription?.catalogue.collections || []).map(({ year, revision, bytes, documents, sha256 }) =>
        ({ year, revision, bytes, documents, installed: installed[year] || 0, torrentFile: packName({ sha256 }) + '.torrent' })) };
  }

  async function refresh() {
    const envelope = JSON.parse((await fetchLimited(subscription.url, maxManifestBytes + 1024, controller.signal)).toString('utf8'));
    const catalogue = verifyManifest(envelope, subscription.publicKey);
    if (catalogue.sequence < subscription.catalogue.sequence) throw new Error('The release server returned an older catalogue.');
    if (catalogue.sequence === subscription.catalogue.sequence) {
      if (envelope.payload !== subscription.manifest.payload) throw new Error('The publisher reused a catalogue version.');
      return;
    }
    for (const previous of subscription.catalogue.collections) {
      const next = catalogue.collections.find(entry => entry.year === previous.year);
      if (next && (next.revision < previous.revision || (next.revision === previous.revision && next.sha256 !== previous.sha256))) {
        throw new Error('The catalogue changed a previously published collection version.');
      }
    }
    subscription = { ...subscription, manifest: envelope, catalogue };
    save();
  }

  async function stopSeeder() {
    if (!seeder) return;
    const process = seeder;
    seeder = null;
    seedKey = null;
    if (process.exitCode !== null || process.signalCode !== null || !process.pid) return;
    await new Promise(resolve => { process.once('close', resolve); process.kill(); });
  }

  async function restartSeeder() {
    if (!settings.peerSharing || !subscription || controller.signal.aborted) return stopSeeder();
    const entries = subscription.catalogue.collections.filter(entry => fs.existsSync(path.join(cache, packName(entry)))).slice(-32);
    const key = JSON.stringify([settings.uploadKiB, ...entries.map(entry => [entry.sha256, entry.torrent])]);
    if (seeder?.pid && seedKey === key) return;
    await stopSeeder();
    const torrents = [];
    for (const entry of entries) {
      const file = path.join(cache, packName(entry));
      if (!fs.existsSync(file) || fs.statSync(file).size !== entry.bytes || sha256(fs.readFileSync(file)) !== entry.sha256) continue;
      const descriptor = file + '.torrent';
      atomicWrite(descriptor, await torrentBytes(entry));
      torrents.push(descriptor);
    }
    if (!torrents.length || controller.signal.aborted) return;
    const process = spawn(aria2, [...ariaOptions(cache, settings.uploadKiB, peerOptions), '--seed-ratio=0.0',
      '--dht-file-path=' + path.join(directory, 'dht-seed.dat'), '--max-concurrent-downloads=32', ...torrents], { windowsHide: true, stdio: 'ignore' });
    seeder = process;
    seedKey = key;
    process.on('error', () => { message = 'BitTorrent sharing needs aria2c. HTTPS downloads are available.'; });
    process.on('close', code => {
      if (seeder !== process) return;
      seeder = null;
      seedKey = null;
      if (code) message = 'BitTorrent seeding stopped. Check the local aria2c setup.';
    });
  }

  function pruneCache(keep, additional = 0) {
    if (!fs.existsSync(cache)) return;
    const files = fs.readdirSync(cache).filter(file => cacheFilePattern.test(file)).map(name => {
      const file = path.join(cache, name);
      const { mtimeMs, size } = fs.statSync(file);
      return { file, mtimeMs, size };
    }).sort((left, right) => left.mtimeMs - right.mtimeMs);
    let size = files.reduce((total, file) => total + file.size, additional);
    for (const { file, size: bytes } of files) {
      if (size <= settings.cacheMiB * MiB) break;
      if (file === keep) continue;
      fs.rmSync(file);
      fs.rmSync(file + '.torrent', { force: true });
      fs.rmSync(file + '.aria2', { force: true });
      size -= bytes;
    }
  }

  async function syncYear(year) {
    const entry = subscription.catalogue.collections.find(item => item.year === year);
    if (!entry) throw new Error('The publisher has no collection for that year.');
    const installed = await store.releaseRevisions(subscription.catalogue.publisher);
    if ((installed[year] || 0) >= entry.revision) return { year, revision: entry.revision, transport: 'current' };
    const filename = path.join(cache, packName(entry));
    let data;
    let transport = 'cache';
    if (fs.existsSync(filename) && fs.statSync(filename).size === entry.bytes) {
      const cached = fs.readFileSync(filename);
      if (sha256(cached) === entry.sha256) data = cached;
    }
    if (!data && settings.peerSharing) {
      await stopSeeder();
      try {
        const downloaded = await downloadFromPeers(entry, { directory, aria2, uploadKiB: settings.uploadKiB,
          signal: controller.signal, timeout: peerTimeout, peerOptions });
        if (sha256(downloaded) === entry.sha256) { data = downloaded; transport = 'peers'; }
      } catch (error) { message = error.code === 'ENOENT' ? 'aria2c is unavailable. Using HTTPS.' : 'Peers did not complete the download. Using HTTPS.'; }
    }
    if (!data) {
      data = await fetchLimited(new URL(packName(entry), subscription.url), entry.bytes, controller.signal);
      transport = 'https';
    }
    const graphs = decodePack(data, entry);
    if (graphs.length !== entry.documents) throw new Error('Collection item count does not match the signed release.');
    await stopSeeder();
    if (fs.existsSync(filename)) fs.rmSync(filename);
    pruneCache(filename, entry.bytes);
    atomicWrite(filename, data);
    const result = await store.saveGraphs(graphs, 'source_text', { release: { publisher: subscription.catalogue.publisher, year, revision: entry.revision } });
    return { year, revision: entry.revision, transport, ...result };
  }

  async function action(input) {
    if (pending) throw new Error('A LawDB sharing operation is running.');
    if (controller.signal.aborted) throw new Error('LawDB is closing.');
    pending = (async () => {
      message = '';
      switch (input.action) {
        case 'subscribe': {
          const next = checkedSubscription(input.subscription);
          if (subscription?.catalogue.publisher === next.catalogue.publisher) {
            if (subscription.catalogue.sequence > next.catalogue.sequence) throw new Error('This subscription file contains an older catalogue.');
            if (subscription.catalogue.sequence === next.catalogue.sequence && subscription.manifest.payload !== next.manifest.payload) {
              throw new Error('The publisher reused a catalogue version.');
            }
          }
          subscription = next;
          save();
          break;
        }
        case 'preferences':
          settings = { peerSharing: input.peerSharing === true, autoUpdate: input.autoUpdate === true,
            uploadKiB: validLimit(input.uploadKiB, 16, 2048, settings.uploadKiB), cacheMiB: validLimit(input.cacheMiB, 64, 1024, settings.cacheMiB) };
          await stopSeeder();
          pruneCache();
          save();
          break;
        case 'check':
          if (!subscription) throw new Error('Open a LawDB subscription file first.');
          await refresh();
          break;
        case 'sync':
        case 'sync-all': {
          if (!subscription) throw new Error('Open a LawDB subscription file first.');
          const years = input.action === 'sync' ? [input.year] : subscription.catalogue.collections.map(entry => entry.year);
          const results = [];
          for (const year of years) results.push(await syncYear(year));
          return results;
        }
        case 'auto': {
          if (!subscription || !settings.autoUpdate) break;
          await refresh();
          const installed = await store.releaseRevisions(subscription.catalogue.publisher);
          const results = [];
          for (const entry of subscription.catalogue.collections) {
            if (installed[entry.year] && installed[entry.year] < entry.revision) results.push(await syncYear(entry.year));
          }
          return results;
        }
        default: throw new Error('Unknown LawDB sharing action.');
      }
      return [];
    })();
    try { return { results: await pending }; }
    finally {
      try { await restartSeeder(); } catch (error) { message = error.message; }
      pending = null;
    }
  }

  const timer = setInterval(() => {
    if (!pending && settings.autoUpdate) action({ action: 'auto' }).catch(error => { message = error.message; });
  }, 30 * 60 * 1000);
  timer.unref();
  if (subscription && settings.peerSharing) {
    pending = restartSeeder().catch(error => { message = error.message; }).finally(() => { pending = null; });
  }
  return { status, action, get busy() { return Boolean(pending); }, async close() {
    controller.abort();
    clearInterval(timer);
    await pending?.catch(() => {});
    await stopSeeder();
  } };
}

module.exports = { createReleaseSync, downloadFromPeers };
