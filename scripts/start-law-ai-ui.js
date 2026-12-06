'use strict';

const http = require('node:http');
const { internalApiPort } = require('../src/config');

const oldResourcePaths = new Set(['/app.js', '/style.css', '/api/state', '/api/findings', '/api/file']);

function redirectToLawApp(port) {
  const dashboard = `http://127.0.0.1:${port}/laws/ai/`;
  return (req, res) => {
    const url = URL.parse(req.url, 'http://127.0.0.1:3010');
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

if (require.main === module) {
  if (internalApiPort === 3010) throw new Error('Appofasistis already uses port 3010. Open /laws/ai/ on that port.');
  http.createServer(redirectToLawApp(internalApiPort)).listen(3010, '127.0.0.1', () => {
    console.log(`LawDB Local AI: http://127.0.0.1:${internalApiPort}/laws/ai/ (port 3010 redirects here)`);
  });
}

module.exports = { redirectToLawApp };
