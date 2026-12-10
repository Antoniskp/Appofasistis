'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { draftByPage, makeDraft, requestPageReview } = require('../scripts/review-laws-local');

const section = {
  number: '1', label: 'Άρθρο 1', original_label: 'Άρθρο πρώτο', title: 'Τίτλος', text: 'Α𐅃\n\nΒ',
  source_pages: [1, 2], page_spans: [{ page: 1, start: 0, end: 2 }, { page: 2, start: 4, end: 5 }],
};

test('local law review retains source page boundaries around whitespace and non-BMP characters', () => {
  assert.deepEqual(draftByPage([section], 3), ['Άρθρο πρώτο\nΤίτλος\nΑ𐅃', '[Continuation of article 1]\nΒ', '']);
});

test('local law review rejects overlapping spans and spans that silently omit text', () => {
  for (const end of [1, 5]) {
    const page_spans = [{ ...section.page_spans[0], end }, section.page_spans[1]];
    assert.throws(() => draftByPage([{ ...section, page_spans }], 2), /valid page_spans/);
  }
});

test('extractions with an inline title produce one heading in the review and the contribution', () => {
  const extracted = { ...section, text: 'Τίτλος\nΚείμενο', source_pages: [1], page_spans: undefined };
  assert.deepEqual(draftByPage([extracted], 1), ['Άρθρο πρώτο\nΤίτλος\nΚείμενο']);
  assert.deepEqual(makeDraft({ sections: [extracted] }).sections, [
    { number: '1', label: 'Άρθρο πρώτο', title: 'Τίτλος', text: 'Κείμενο', source_pages: [1] },
  ]);
});

test('a dense Gazette page is retried once with more context and the same inputs', async () => {
  const request = { options: { num_ctx: 8192, num_predict: 600 }, messages: [{ images: ['image'], content: 'draft' }] };
  const result = { done: true };
  const contexts = [];
  const respond = async (route, input) => {
    assert.equal(route, '/api/chat');
    assert.equal(input.messages, request.messages);
    contexts.push(input.options.num_ctx);
    if (contexts.length === 1) {
      throw Object.assign(new Error('request (9974 tokens) exceeds the available context size (8192 tokens)'), { ollamaStatus: 400 });
    }
    return result;
  };
  assert.equal(await requestPageReview(request, respond), result);
  assert.deepEqual(contexts, [8192, 16384]);
});

test('a page that exceeds the larger context remains pending', async () => {
  const request = { options: { num_ctx: 8192, num_predict: 600 } };
  const contexts = [];
  const respond = async (route, input) => {
    contexts.push(input.options.num_ctx);
    throw Object.assign(new Error('request (9974 tokens) exceeds the available context size'), { ollamaStatus: 400 });
  };
  await assert.rejects(requestPageReview(request, respond), /Check this page against the original PDF/);
  assert.deepEqual(contexts, [8192, 16384]);
});
