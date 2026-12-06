'use strict';

const http = require('node:http');
const { createAiReviewHandler } = require('../src/localLaw/aiReviewUi');

if (require.main === module) {
  http.createServer(createAiReviewHandler()).listen(3010, '127.0.0.1', () => {
    console.log('LawDB Local AI is open at http://127.0.0.1:3010/');
  });
}
