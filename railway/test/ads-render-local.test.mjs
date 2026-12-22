import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
test('WB group toggles locally and remembers per market without rebuilding forms',()=>{
 const start=html.indexOf('function toggleWbAdGroup(');
 const ctx={adsMarket:'WB2',wbAdOpenGroups:new Set(['WB:g']),rememberWbAdOpenGroups(){calls++}};
 let calls=0;
 vm.runInNewContext(html.slice(start,html.indexOf('\n}',start)+2),ctx);
 const body={hidden:true},arrow={},button={closest:()=>({querySelector:()=>body}),setAttribute(k,v){this[k]=v},querySelector:()=>arrow};
 for(const open of [true,false]){
  ctx.toggleWbAdGroup('g',button);
  assert.equal(body.hidden,!open);
  assert.equal(button['aria-expanded'],String(open));
  assert.equal(arrow.textContent,open?'⌃':'⌄');
  assert.equal(ctx.wbAdOpenGroups.has('WB2:g'),open);
  assert.ok(ctx.wbAdOpenGroups.has('WB:g'));
 }
 assert.equal(calls,2);
});
