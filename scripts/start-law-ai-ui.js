'use strict';

const http = require('node:http');

const redirectPort = 3010;
const oldResourcePaths = new Set(['/app.js', '/style.css', '/api/state', '/api/findings', '/api/file']);

function redirectToLawApp(port) {
  const dashboard = `http://127.0.0.1:${port}/laws/ai/`;
  return (req, res) => {
    const url = URL.parse(req.url, `http://127.0.0.1:${redirectPort}`);
    if (!url) {
      res.writeHead(400);
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' });
      res.end();
      return;
    }
    const resource = oldResourcePaths.has(url.pathname) ? url.pathname.slice(1) : '';
    res.writeHead(302, { location: dashboard + resource + url.search, 'cache-control': 'no-store' });
    res.end();
  };
}

function startLawAiRedirect(port) {
  return http.createServer(redirectToLawApp(port)).listen(redirectPort, '127.0.0.1');
}

if (require.main === module) {
  const { internalApiPort } = require('../src/config');
  if (internalApiPort === redirectPort) throw new Error(`Appofasistis already uses port ${redirectPort}. Open /laws/ai/ on that port.`);
  startLawAiRedirect(internalApiPort).once('listening', () => {
    console.log(`LawDB Local AI: http://127.0.0.1:${internalApiPort}/laws/ai/ (port ${redirectPort} redirects here)`);
  }).once('error', error => {
    console.error(`Could not open the Local AI shortcut on port ${redirectPort}: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { redirectPort, redirectToLawApp, startLawAiRedirect };
