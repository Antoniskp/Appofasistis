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
  vm.runInContext(source.slice(source.indexOf('const gazetteDate ='),source.indexOf('function allowNavigation()')),context);
  return {$,state,context};
}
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
  assert.match(progress, /2 από 3 · 66,7%/);
  assert.match(progress, /1 από 3 · 33,3%/);
  assert.match(progress, /ανοιχτός/);
  assert.match(progress, /Εκτός καταλόγου και ποσοστών · 1 φύλλο/);
  assert.match($('#gazette-years').innerHTML, /2 \/ 3/);
  assert.match($('#gazette-home-progress').textContent, /3 ΦΕΚ στη βιβλιοθήκη · 2 με κείμενο πράξεων/);
  for (const id of ['stats', 'years', 'year-progress', 'issues']) {
    assert.doesNotMatch($('#gazette-' + id).innerHTML, /PDF|NaN/);
  }
  for (const [status, numbers] of [['metadata', [2]], ['missing', [4]], ['text', [1, 5]]]) {
    $('#gazette-status').value = status;
    vm.runInContext('renderGazettes()', context);
    assert.deepEqual([...$('#gazette-issues').innerHTML.matchAll(/ΦΕΚ Α (\d+)\/1833/g)].map(m => +m[1]), numbers);
    assert.equal($('#gazette-year-progress').innerHTML, progress);
  }
});

test('An unverified year shows counts without guessing catalogue coverage', () => {
  const { $, context } = harness();
  context.data = {
    summary: { registered: 1, withText: 0 }, categories: [],
    years: [{ year: 1900, series: 'Β', total: null }],
    issues: [{ year: 1900, series: 'Β', issue: 70, documentId: 'scan', documents: [] }],
  };
  vm.runInContext('renderGazetteIndex(data)', context);
  assert.match($('#gazette-year-progress').innerHTML, /Στη βιβλιοθήκη · <strong>1/);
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
