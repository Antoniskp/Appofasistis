'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.resolve(__dirname,'../public/laws/app.js'),'utf8');
function harness() {
  const elements=new Map();
  const $=key=>{if(!elements.has(key))elements.set(key,{value:'',hidden:false,innerHTML:'',textContent:'',removeAttribute(key){delete this[key];}});return elements.get(key)};
  const state={};
  const context=vm.createContext({$,state,number:value=>String(value??0),esc:String,document:{querySelectorAll:()=>[]},foldQuery:String,sourceLink:String});
  vm.runInContext(source.slice(source.indexOf('function renderCollectionProgress'),source.indexOf('async function refreshStatus')),context);
  vm.runInContext(source.slice(source.indexOf('const gazetteDate ='),source.indexOf('function allowNavigation()')),context);
  return {$,state,context};
}
test('Year choices are grouped by series and title searches reveal the matching issue contents', () => {
  const { $, context } = harness();
  context.data = {
    summary: { registered: 1, withText: 1 }, categories: [],
    years: ['Α', 'Β'].map(series => ({ year: 2020, series, total: 1 })),
    issues: [{ year: 2020, series: 'Α', issue: 184, inCatalogue: true,
      documents: [{ id: 'a', title: 'Ψηφιακή διακυβέρνηση', hasText: true }] }],
  };
  vm.runInContext('renderGazetteIndex(data)', context);
  assert.match($('#gazette-years').innerHTML, /Τεύχος Α΄.*data-gazette-series="Α".*Τεύχος Β΄.*data-gazette-series="Β"/);
  assert.doesNotMatch($('#gazette-issues').innerHTML, /<details open/);
  $('#gazette-search').value = 'Ψηφιακή';
  vm.runInContext('renderGazettes()', context);
  assert.match($('#gazette-issues').innerHTML, /<details open>.*Ψηφιακή διακυβέρνηση/);
  assert.match($('#gazette-result-count').textContent, /Τεύχος Α΄ · 2020/);
  $('#gazette-series').value = 'Β';
  vm.runInContext('renderGazettes()', context);
  assert.match($('#gazette-issues').innerHTML, /Δεν βρέθηκαν/);
});

test('Gazette progress uses catalogued issues, regardless of PDF availability and list filters', () => {
  const { $, context } = harness();
  const issue = { year: 1833, series: 'Α', inCatalogue: true, saved: false, documents: [] };
  context.data = {
    summary: { registered: 3, withText: 2 }, categories: [],
    years: [{ year: 1833, series: 'Α', total: 3, openYear: true }],
    issues: [
      { ...issue, issue: 1, documents: [{ hasText: true, excerpt: true }, { hasText: false }] },
      { ...issue, issue: 2, documentId: 'fek:Α:2:1833' },
      { ...issue, issue: 4, saved: true },
      { ...issue, issue: 5, inCatalogue: false, documents: [{ hasText: true }] },
    ],
  };
  vm.runInContext('renderGazetteIndex(data)', context);
  const progress = $('#gazette-year-progress').innerHTML;
  assert.match(progress, /2<\/strong><small>από 3 · 66,7%/);
  assert.match(progress, /1<\/strong><small>από 3 · 33,3%/);
  assert.match(progress, /ανοιχτός/);
  assert.match(progress, /Εκτός καταλόγου και ποσοστών · 1 φύλλο/);
  assert.match($('#gazette-years').innerHTML, /2 \/ 3/);
  assert.match($('#gazette-home-progress').textContent, /3 ΦΕΚ στη βιβλιοθήκη · 2 με κείμενο πράξεων/);
  for (const id of ['stats', 'years', 'year-progress', 'issues']) {
    assert.doesNotMatch($('#gazette-' + id).innerHTML, /PDF|NaN/);
  }
  for (const [status, numbers] of [['metadata', [2]], ['missing', [4]], ['text', [1, 5]], ['mixed', [1]], ['excerpt', [1]]]) {
    $('#gazette-status').value = status;
    vm.runInContext('renderGazettes()', context);
    assert.deepEqual([...$('#gazette-issues').innerHTML.matchAll(/ΦΕΚ Α (\d+)\/1833/g)].map(m => +m[1]), numbers);
    assert.equal($('#gazette-year-progress').innerHTML, progress);
  }
});

test('Dashboard cards open matching lists, with Athens calendar boundaries and separate act totals', () => {
  const { $, state, context } = harness();
  const day = context.athensDay(new Date('2026-03-31T21:05:00Z'));
  assert.equal(day, '2026-04-01');
  const data = {
    summary: { registered: 1, withText: 1 }, years: [{ year: 1833, series: 'Α', total: 1 }],
    issues: [{ year: 1833, series: 'Α', issue: 8, inCatalogue: true, documents: [
      { id: 'a', title: 'A', hasText: true, excerpt: true }, { id: 'b', title: 'B', hasText: false },
    ] }],
    collection: [
      { id: 'law:1:2020', kind: 'source_text', firstTextDay: day },
      { id: 'law:2:2020', kind: 'source_excerpt', firstTextDay: '2026-03-30' },
      { id: 'law:3:2020', kind: 'archival_scan' }, { id: 'law:4:2020', kind: 'gazette_metadata' },
      { id: 'other', kind: 'source_text', firstTextDay: '2026-03-29' },
      { id: 'undated', kind: 'source_text' },
    ],
  };
  context.renderProgress(data, day);
  const count = key => state.progressLists.get(key).rows.length;
  assert.deepEqual(['today','week','month','history','undated'].map(count), [1,2,1,3,1]);
  assert.deepEqual(['standard','limited','scan','info'].map(count), [1,1,1,1]);
  assert.deepEqual(['registered','acts','transcribed','pending','excerpts','mixed'].map(count), [1,2,1,1,1,1]);
  assert.match($('#law-availability').innerHTML, /data-progress="limited"/);
  $('#progress-dialog').showModal = function () { this.open = true; };
  context.openProgress('pending');
  assert.match($('#progress-list').innerHTML, /data-doc="b"/);
  assert.doesNotMatch($('#progress-list').innerHTML, /data-doc="a"/);
  context.openProgress('mixed');
  assert.match($('#progress-list').innerHTML, /data-issue="8"/);
});

test('Failed refresh keeps the last dashboard and retry clears the warning even with unchanged data', async () => {
  const { $, context } = harness();
  const data = { years: [], categories: [], issues: [], summary: { registered: 0, withText: 0 } };
  context.api = async () => data;
  await context.loadGazettes();
  const html = $('#gazette-stats').innerHTML;
  context.api = async () => { throw new Error('offline'); };
  await context.loadGazettes();
  assert.equal($('#gazette-error').hidden, false);
  assert.match($('#gazette-error-message').textContent, /προηγούμενα/);
  assert.equal($('#gazette-stats').innerHTML, html);
  context.api = async () => data;
  await context.loadGazettes();
  assert.equal($('#gazette-error').hidden, true);
  assert.doesNotMatch($('#gazette-home-progress').textContent, /προηγούμενα/);
});

test('An unverified year shows counts without guessing catalogue coverage', () => {
  const { $, context } = harness();
  context.data = {
    summary: { registered: 1, withText: 0 }, categories: [],
    years: [{ year: 1900, series: 'Β', total: null }],
    issues: [{ year: 1900, series: 'Β', issue: 70, documentId: 'scan', documents: [] }],
  };
  vm.runInContext('renderGazetteIndex(data)', context);
  assert.match($('#gazette-year-progress').innerHTML, /Στη βιβλιοθήκη<\/span><strong>1/);
  assert.doesNotMatch($('#gazette-year-progress').innerHTML, /<progress|%/);
});
test('OCR progress shows the actual page being read and does not invent completed pages',()=>{
  const {$,context}=harness();
  context.review={year:'1992',number:'2091',checked:0,total:0,readingScan:true,scanPage:7,scanPages:12};
  vm.runInContext('renderGazetteReview(review)',context);
  assert.match($('#gazette-ai-review-status').textContent,/OCR: ανάγνωση σελίδας 7 από 12/);
  assert.equal($('#gazette-ai-review-bar').value,50);
  context.review={year:'1992',number:'2091',checked:3,total:12};
  vm.runInContext('renderGazetteReview(review)',context);
  assert.equal($('#gazette-ai-review-bar').value,25);
  context.review={year:'1992',number:'2091',checked:0,total:0,readingScan:true};
  vm.runInContext('renderGazetteReview(review)',context);
  assert.match($('#gazette-ai-review-status').textContent,/Αναγνώριση σαρωμένου ΦΕΚ/);
  assert.equal($('#gazette-ai-review-bar').value,undefined);
  vm.runInContext('renderGazetteReview(null)',context);
  assert.equal($('#gazette-ai-review').hidden,true);
});


test('Homepage completion uses weighted verified inventories and excludes unknown or out-of-catalogue issues', () => {
  const { $, context } = harness();
  context.data = { years: [{year:2026,series:'Α',total:2},{year:2025,series:'Α',total:3},{year:2024,series:'Α',total:null}], issues: [
    {year:2026,series:'Α',inCatalogue:true,documents:[{hasText:true}]},
    {year:2026,series:'Α',inCatalogue:true,documents:[{hasText:true}]},
    {year:2025,series:'Α',inCatalogue:true,documents:[{hasText:true}]},
    {year:2025,series:'Α',inCatalogue:true,documents:[{hasText:false}]},
    {year:2025,series:'Α',inCatalogue:true,documents:[]},
    {year:2025,series:'Α',inCatalogue:false,documents:[{hasText:true}]},
    {year:2024,series:'Α',inCatalogue:false,documents:[{hasText:true}]},
  ] };
  vm.runInContext('renderHomeGazetteCompletion(data)',context);
  assert.match($('#gazette-home-overall').innerHTML,/60%/);
  assert.match($('#gazette-home-overall').innerHTML,/80%/);
  assert.match($('#gazette-home-annual').innerHTML,/100%/);
  assert.match($('#gazette-home-annual').innerHTML,/Άγνωστο σύνολο/);
  assert.equal(vm.runInContext('homeGazettePercent(99999,100000)',context),'99,9%');
});
