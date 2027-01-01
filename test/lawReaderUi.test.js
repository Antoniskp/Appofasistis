'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const app=fs.readFileSync(path.resolve(__dirname,'../public/laws/app.js'),'utf8');
const css=fs.readFileSync(path.resolve(__dirname,'../public/laws/style.css'),'utf8');
const study=fs.readFileSync(path.resolve(__dirname,'../public/laws/study.js'),'utf8');
const context=vm.createContext({localStorage:{getItem(){return null}},esc:value=>String(value??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'),sourceLink:(url,label)=>`<a href="${url}">${label}</a>`,sourcePublicationNote:()=>'<p>Exact provenance details</p>'});
vm.runInContext(app.slice(app.indexOf('const readerPreferenceKey'),app.indexOf('function renderReader()')),context);
const call=(name,value)=>{context.input=value;return vm.runInContext(`${name}(input)`,context);};
test('Reader preference defaults are comfortable and invalid stored settings cannot escape bounds',()=>{
  assert.equal(call('normalizeReaderPreferences',null).size,19);
  assert.equal(call('normalizeReaderPreferences',{}).layout,'reading');
  assert.equal(call('normalizeReaderPreferences',{size:24,layout:'research'}).size,24);
  assert.equal(call('normalizeReaderPreferences',{size:999,layout:'unexpected'}).size,19);
  assert.equal(call('normalizeReaderPreferences',{size:18.5}).size,19);
});
test('Only actual source-text documents open in the reading view; metadata is not transcribed',()=>{
  const t={document:{text_kind:'source_text'},units:[{parent_id:null,text:'Άρθρο 1'}]};
  assert.equal(call('readableDocument',t),true);
  for(const kind of ['archival_scan','gazette_metadata','parliament_metadata']) assert.equal(call('readableDocument',{...t,document:{text_kind:kind}}),false);
  assert.equal(call('readableDocument',{...t,units:[{parent_id:null,text:' '}]}),false);
});
test('Reader preserves visible original-publication warning, source and partial coverage',()=>{
  const partial=call('readableSourceNote',{text_coverage:'excerpt',source_url:'https://example.test/official.pdf'});
  assert.match(partial,/όχι επικαιροποιημένο κείμενο/);assert.match(partial,/Μερική κάλυψη/);assert.match(partial,/Επίσημο πρωτότυπο/);assert.match(partial,/Exact provenance details/);
  assert.doesNotMatch(call('readableSourceNote',{text_coverage:'complete',coverage_note:'General note'}),/Μερική κάλυψη/);
});
test('Reader retains research navigation and a one-column option on all screen sizes',()=>{
  assert.match(app,/state\.tab = readableDocument\(result\) \? 'text' : 'overview'/);
  assert.match(app,/reader-related/);assert.match(app,/if \(disclosure\) disclosure\.open = true/);
  assert.match(css,/#reader\[data-reader-layout="reading"\] \.research-reader/);
  assert.match(css,/font-size:var\(--reader-font-size,19px\)/);
  assert.match(study,/Με απλά λόγια · AI/);
  assert.match(study,/attachProvisionActions/);
  assert.match(app,/reader-provision-actions/);
  assert.doesNotMatch(app,/feedbackLink\(data, paragraph\)/);
  assert.doesNotMatch(study,/Εργαλεία παραγράφου/);
});
