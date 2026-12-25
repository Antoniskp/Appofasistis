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
test('Gazette dashboard shows retained records independently of the local PDF archive',()=>{
  const {$,context}=harness();
  const data={summary:{saved:0,registered:2,withText:1,catalogued:3,complete:0},categories:[],
    years:[{year:1833,series:'Α',total:3,saved:0,registered:2,withText:1,complete:false,percent:0,missing:[1,2,3],unexpected:[],sourceUrl:'https://example.org'}],
    issues:[]};
  context.data=data;
  vm.runInContext('renderGazetteIndex(data)',context);
  assert.match($('#gazette-stats').innerHTML,/ΦΕΚ καταχωρισμένα στη LawDB<\/span><strong class="stat-value">2/);
  assert.match($('#gazette-stats').innerHTML,/ΦΕΚ με τοπικό αντίγραφο PDF<\/span><strong class="stat-value">0/);
  assert.match($('#gazette-home-progress').textContent,/2 ΦΕΚ καταχωρισμένα στη LawDB · 1 με κείμενο πράξεων · 0 με τοπικό/);
  assert.match($('#gazette-years').innerHTML,/2 καταχωρισμένα στη LawDB · 1 με κείμενο/);
  assert.match($('#gazette-year-progress').innerHTML,/2 καταχωρισμένα στη LawDB · 1 με κείμενο πράξεων/);
  assert.match($('#gazette-year-progress').innerHTML,/0 από 3 PDF/);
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
