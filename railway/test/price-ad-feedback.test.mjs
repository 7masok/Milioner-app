import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
const source=readFileSync(new URL('../../prices-v1.js',import.meta.url),'utf8');
test('WB price rule rejects inverted discounts visibly, swap never submits and double tap sends one request',async()=>{
 let Widget;
 const el=()=>({style:{removeProperty(){}},validity:{valid:true},removeAttribute(){},setAttribute(k,v){this[k]=v},after(){},scrollIntoView(){}});
 const puts=[],toggle=el(),lo=el(),hi=el(),msg=el(),button=el(),swap=el();
 const fetch=async(url,opt)=>{
  if(opt.body)puts.push(JSON.parse(opt.body));
  return {ok:true,json:async()=>opt.body?{ok:true,enabled:true,id:123,running:false,note:'Недостаточно бюджета'}:{ok:true,enabled:false,version:null}};
 };
 vm.runInNewContext(source.slice(source.indexOf('if(typeof customElements'),source.indexOf('function priceInlineEditor(')),{
  fetch,HTMLElement:class{},customElements:{get(){},define(k,w){Widget=w}},document:{createElement:()=>swap}
 });
 const root=Object.assign(new Widget(),{querySelectorAll:()=>[toggle,lo,hi],querySelector:q=>q==='button'?button:q==='[role=status]'?msg:el()});
 await root.load();toggle.checked=true;toggle.onchange();lo.value='15';hi.value='0';
 button.onclick();assert.equal(msg.role,'alert');assert.match(msg.textContent,/Кампания не создана/);
 assert.equal(swap.style.display,'block');swap.onclick();assert.equal(puts.length,0);
 assert.deepEqual([lo.value,hi.value],['0','15']);
 button.onclick();assert.equal(button.disabled,true);assert.match(root.innerHTML,/Создаём кампанию/);
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(puts,[{enabled:true,discountMin:0,discountMax:15,manualCpm:true,version:null}]);assert.match(msg.textContent,/создана № 123/);assert.match(msg.textContent,/не запущена/);
});
