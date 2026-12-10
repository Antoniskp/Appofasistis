'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { checkLocalStartup } = require('../src/localLaw/startup');

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await fn(server.address().port); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('second launcher recognizes the running law app even if the graph is unavailable', async () => {
  await withServer((req, res) => {
    if (req.url === '/health') {
      res.end(JSON.stringify({ service: 'appofasistis', ok: true }));
      return;
    }
    res.writeHead(503);
    res.end();
  }, async port => {
    assert.deepEqual(await checkLocalStartup(port), { alreadyRunning: true, url: 'http://localhost:' + port + '/' });
  });
});

test('an unrelated occupied port produces a clear startup error', async () => {
  await withServer((req, res) => { res.end(JSON.stringify({ service: 'another-app', ok: true })); }, async port => {
    await assert.rejects(checkLocalStartup(port), /being used by another application/);
  });
});

test('an available port permits a normal start', async () => {
  let port;
  await withServer((req, res) => res.end(), async value => { port = value; });
  assert.equal((await checkLocalStartup(port)).alreadyRunning, false);
  await assert.rejects(checkLocalStartup(0), /between 1 and 65535/);
});
