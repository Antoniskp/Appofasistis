'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.resolve(__dirname,'../public/laws/app.js'),'utf8');
const context=vm.createContext({esc:s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'),reformKinds:{modify:'modify',add:'add',repeal:'repeal',none:'none'}});
vm.runInContext(source.slice(source.indexOf('function reformDiff('),source.indexOf('function reformCard(')),context);
vm.runInContext(source.slice(source.indexOf('function parseReformReply('),source.indexOf('function reformUnit(')),context);
function parse(value){context.input=typeof value==='string'?value:JSON.stringify(value);return vm.runInContext('parseReformReply(input)',context)}
function diff(a,b){context.a=a;context.b=b;return Array.from(vm.runInContext('reformDiff(a,b)',context))}
test('AI reform validates structured output and supports an actual Qwen checklist array',()=>{
  const result=parse({kind:'modify',proposed:'νέο',reason:'λόγος',checks:['έλεγχος Α','έλεγχος Β']});
  assert.equal(result.checks,'• έλεγχος Α\n• έλεγχος Β');
  assert.equal(parse({kind:'none',proposed:'',reason:'σαφές',checks:'έλεγχος'}).kind,'none');
});
test('AI reform fails closed on malformed, unknown, incomplete or contradictory proposals',()=>{
  for(const payload of ['not json',{kind:'unrecognized',proposed:'a',reason:'b',checks:'c'},{kind:'modify',proposed:'',reason:'x',checks:'y'},{kind:'repeal',proposed:'x',reason:'r',checks:'c'},{kind:'none',proposed:'',reason:'r',checks:[null]}]) assert.throws(()=>parse(payload));
});
test('Side-by-side comparison retains shared source and escapes untrusted model text',()=>{
  const [before,after]=diff('Κάθε πρόσωπο δικαιούται.','Κάθε φυσικό πρόσωπο δικαιούται.');
  assert.equal(before,'Κάθε πρόσωπο δικαιούται.');assert.equal(after,'Κάθε <ins>φυσικό </ins>πρόσωπο δικαιούται.');
  assert.match(diff('α','<script>')[1],/&lt;script&gt;/);
  assert.equal(diff('abc','')[0],'<del>abc</del>');
});
test('Redesign preserves existing routes and separates local analysis from publication',()=>{
  const html=fs.readFileSync(path.resolve(__dirname,'../public/laws/index.html'),'utf8');
  for(const route of ['sources','library','gazettes','analysis','proposals','picks','justice','settings','jobs']) assert.match(html,new RegExp('id="'+route+'-view"'));
  assert.match(html,/id="analysis-local" hidden/);assert.match(source,/const publishedReforms = \[\]/);assert.match(source,/if \(isLocal\) \{[\s\S]*?localStorage.getItem\(reformStorage\)/);
});
