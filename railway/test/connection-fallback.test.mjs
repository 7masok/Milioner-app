import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const sw=readFileSync(new URL('../../sw.js',import.meta.url),'utf8');
const ui=readFileSync(new URL('../../connection-status-v1.js',import.meta.url),'utf8');
const page=readFileSync(new URL('../../offline.html',import.meta.url),'utf8');
function worker(fetch){
 const handlers={};const cached=[];
 const context={URL,Request,Response,AbortController,setTimeout,clearTimeout,fetch,caches:{open:async()=>({add:async r=>cached.push(r.url),match:async()=>new Response(page)})},self:{location:{origin:'https://warehouse.test'},addEventListener:(name,fn)=>handlers[name]=fn,skipWaiting:async()=>{},clients:{claim:async()=>{}}}};
 vm.runInNewContext(sw,context);
 const navigate=()=>{let result;handlers.fetch({request:{url:'https://warehouse.test/',method:'GET',mode:'navigate'},respondWith:r=>result=r});return result};
 return {handlers,navigate,cached};
}
test('navigation failure supplies a deliberate page with the observed error, never old orders',async()=>{
 const w=worker(async()=>new Response('upstream failure',{status:502}));const r=await w.navigate();const html=await r.text();assert.equal(r.status,503);assert.match(html,/HTTP 502/);assert.match(html,/Нет связи со складом/);assert.doesNotMatch(html,/Старая страница не подставляется|Не нужно очищать|Кнопка открытия доступна/);assert.ok(html.indexOf('<details>')<html.indexOf('id="pageCheck"'));assert.doesNotMatch(html,/__CONNECTION_CODE__/);
});
test('network failure and timeout remain distinguishable, success is passed through',async()=>{
 for(const [error,code] of [[new TypeError('fetch failed'),'NETWORK'],[Object.assign(new Error(),{name:'AbortError'}),'TIMEOUT']]){const w=worker(async()=>{throw error});assert.match(await (await w.navigate()).text(),new RegExp(code))}
 const response=new Response('current warehouse');assert.equal(await worker(async()=>response).navigate(),response);
});
test('worker leaves authenticated API, unrelated pages and foreign sites alone',()=>{
 const w=worker(()=>{throw new Error('must not fetch')});
 for(const [url,mode] of [['https://warehouse.test/api/warehouse-state','cors'],['https://warehouse.test/developers','navigate'],['https://other.test/','navigate']])w.handlers.fetch({request:{url,method:'GET',mode},respondWith:()=>assert.fail('intercepted unrelated request')});
});
test('worker caches only the public status page, no business snapshot',async()=>{
 // Cache.add uses a browser-relative URL; substitute Request for this install check.
 const handlers={},cached=[];vm.runInNewContext(sw,{URL,Response,AbortController,setTimeout,clearTimeout,Request:class{constructor(url){this.url=url}},fetch:async()=>{},caches:{open:async()=>({add:async r=>cached.push(r.url)})},self:{location:{origin:'https://warehouse.test'},addEventListener:(name,fn)=>handlers[name]=fn,skipWaiting:async()=>{},clients:{claim:async()=>{}}}});
 let pending;handlers.install({waitUntil:p=>pending=p});await pending;assert.deepEqual(cached,['/offline.html']);
});
function panel(){
 const elements=new Map(),attrs=()=>({textContent:'',style:{},attributes:{},setAttribute(key,value){this.attributes[key]=value}});elements.set('cloudStatus',attrs());
 let next=async()=>new Response(JSON.stringify({ok:true}),{headers:{'Content-Type':'application/json'}});
 const window={fetch:(...args)=>next(...args),addEventListener(){}};
 const document={getElementById:id=>elements.get(id),addEventListener(){},createElement:()=>attrs(),head:{appendChild(){}},querySelector:()=>({after(box){elements.set(box.id,box);for(const match of box.innerHTML.matchAll(/id="([^"]+)"/g))elements.set(match[1],attrs())}})};
 const context={window,URL,Date,JSON,AbortController,setTimeout,clearTimeout,location:{href:'https://warehouse.test/'},MILLIONER_API:'https://warehouse.test',navigator:{onLine:true},localStorage:{getItem:()=>null},document};
 vm.runInNewContext(ui,context);return {window,elements,context,respond:fn=>next=fn};
}
test('warehouse errors stay visible through unrelated successes, then clear on warehouse recovery',async()=>{
 const p=panel();p.respond(async()=>new Response('{}',{status:503}));await p.window.fetch('https://warehouse.test/api/warehouse-state');assert.equal(p.elements.get('cloudStatus').textContent,'нет связи');assert.match(p.elements.get('connectionCode').textContent,/HTTP 503/);
 p.respond(async()=>new Response('{"ok":true}'));await p.window.fetch('https://warehouse.test/health');assert.equal(p.elements.get('warehouseConnectionPanel').hidden,false);
 await p.window.fetch('https://warehouse.test/api/warehouse-state');assert.equal(p.elements.get('warehouseConnectionPanel').hidden,true);
});
test('offline is an observed browser signal; unknown network failure does not blame Railway',async()=>{
 const p=panel();p.context.navigator.onLine=false;p.respond(async()=>{throw new TypeError('fetch failed')});await assert.rejects(p.window.fetch('https://warehouse.test/api/warehouse-state'));assert.equal(p.elements.get('connectionTitle').textContent,'Нет подключения к интернету');
 p.context.navigator.onLine=true;await assert.rejects(p.window.fetch('https://warehouse.test/api/warehouse-state'));assert.match(p.elements.get('connectionReason').textContent,/нельзя определить/);
});


function offline(fetch){
 const elements=new Map(),events={},timers=[];let reloads=0;
 const get=id=>{if(!elements.has(id))elements.set(id,{textContent:id==='code'?'NETWORK':''});return elements.get(id)};
 const context={Date,JSON,Promise,AbortController,navigator:{onLine:true},document:{getElementById:get},location:{reload:()=>reloads++},localStorage:{getItem:()=>null,setItem(){}},window:{addEventListener:(n,f)=>events[n]=f},fetch,setInterval(){},setTimeout:f=>(timers.push(f),timers.length),clearTimeout(){}};
 vm.runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)[1],context);
 return {elements,context,timers,reloads:()=>reloads};
}
test('manual opening never waits for stuck health or automatic page probe',()=>{
 const p=offline(()=>new Promise(()=>{}));p.elements.get('retry').onclick();assert.equal(p.reloads(),1);assert.notEqual(p.elements.get('retry').disabled,true);
});
test('a working page recovers even when database health stays unavailable',async()=>{
 const p=offline(async path=>path.startsWith('/?')?new Response('<script>initOwnerAuth();</script>'):new Response('{}',{status:503}));
 for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));
 assert.equal(p.reloads(),1);assert.match(p.elements.get('serverCheck').textContent,/HTTP 503/);
});
test('offline probes bound stalled response bodies and show both results',async()=>{
 const p=offline(async()=>({ok:true,status:200,text:()=>new Promise(()=>{})}));
 for(const timer of p.timers)timer();
 for(let i=0;i<8;i++)await Promise.resolve();
 assert.match(p.elements.get('pageCheck').textContent,/TIMEOUT/);assert.match(p.elements.get('serverCheck').textContent,/TIMEOUT/);
});
test('HTTP 200 with an invalid warehouse body is a visible error',async()=>{
 const p=panel();p.respond(async()=>new Response('<html>proxy</html>'));await assert.rejects(p.window.fetch('https://warehouse.test/api/warehouse-state'));assert.equal(p.elements.get('connectionCode').textContent.includes('INVALID_RESPONSE'),true);
});
test('warehouse request ends even when the transport ignores abort',async()=>{
 const p=panel(),timers=[];p.context.setTimeout=f=>(timers.push(f),timers.length);p.context.clearTimeout=()=>{};
 p.respond(()=>new Promise(()=>{}));const request=p.window.fetch('https://warehouse.test/api/warehouse-state');const rejected=assert.rejects(request,{name:'TimeoutError'});timers[0]();await rejected;assert.match(p.elements.get('connectionCode').textContent,/TIMEOUT/);
});
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const bootSource=readFileSync(new URL('../../warehouse-boot-guard.js',import.meta.url),'utf8');
function boot(){
 const elements=new Map(),events={},timers=[];let removed=false;
 const document={scripts:[{src:'https://warehouse.test/module.js',dataset:{}}],createElement:()=>({setAttribute(){},style:{},remove(){removed=true}}),documentElement:{appendChild(){}},getElementById:id=>{if(!elements.has(id))elements.set(id,{});return elements.get(id)}};
 const window={addEventListener:(name,fn)=>events[name]=fn};
 vm.runInNewContext(bootSource,{window,document,Date,URL,Array,location:{href:'https://warehouse.test/',reload(){}},setTimeout:f=>(timers.push(f),1),clearTimeout(){}});
 return {window,events,timers,elements,removed:()=>removed};
}
test('boot watchdog reports a stuck script before auth runtime and allows late recovery',()=>{
 const p=boot();p.timers[0]();assert.match(p.elements.get('warehouseBootResource').textContent,/module.js/);assert.equal(p.window.warehouseBoot.canStart(),true);p.window.warehouseBoot.complete();assert.equal(p.removed(),true);
});
test('a failed required script blocks launching a partially loaded app',()=>{
 const p=boot();p.events.error({target:{tagName:'SCRIPT',src:'https://warehouse.test/missing.js'}});assert.equal(p.window.warehouseBoot.canStart(),false);assert.match(p.elements.get('warehouseBootResource').textContent,/missing.js/);
});
const server=readFileSync(new URL('../src/server.js',import.meta.url),'utf8');
test('recovered diagnostics are authenticated, bounded and strip secrets and query strings',()=>{
 const source=server.slice(server.indexOf("app.post('/api/system/client-diagnostics'"),server.indexOf("app.get('/api/system/storage-status'"));
 let handler;const logs=[],gate={};
 vm.runInNewContext(source,{app:{post:(_path,middleware,fn)=>{assert.equal(middleware,gate);handler=fn}},requireTrustedOrigin:gate,Array,String,Number,Math,Date,URL,JSON,console:{warn:(...args)=>logs.push(args)}});
 let response;handler({body:{attempts:[{path:'/?token=secret',code:'BOOT_TIMEOUT',at:Date.now(),ms:15000,secret:'do-not-log'},{path:'/api/orders',code:'NETWORK'},{path:'/health',code:'PASSWORD secret'}]}},{set(){return this},json:r=>response=r});
 assert.equal(response.ok,true);assert.equal(logs.length,1);const payload=JSON.parse(logs[0][1]);assert.equal(payload.attempts.length,1);assert.equal(payload.attempts[0].path,'/');assert.doesNotMatch(logs[0][1],/secret|token|password/i);
 assert.ok(server.indexOf("app.use('/api', requireAppSession)")<server.indexOf("app.post('/api/system/client-diagnostics'"));
});

function recoveryBoot(fetch){
 let now=0,reloads=0;const elements=new Map(),events={},timers=[],store=new Map([['owner_session','keep']]);
 class Clock extends Date{constructor(...args){super(...(args.length?args:[now]))}static now(){return now}}
 const document={scripts:[{src:'https://warehouse.test/module.js',dataset:{}}],createElement:()=>({setAttribute(){},style:{},remove(){}}),documentElement:{appendChild(){}},getElementById:id=>{if(!elements.has(id))elements.set(id,{});return elements.get(id)}};
 const sessionStorage={getItem:k=>store.get(k)||null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
 const context={window:{fetch,addEventListener:(k,f)=>events[k]=f},document,Date:Clock,URL,Array,AbortController,sessionStorage,location:{href:'https://warehouse.test/',reload:()=>reloads++},setTimeout:(fn,ms)=>{const t={fn,ms,cancelled:false};timers.push(t);return t},clearTimeout:t=>{if(t)t.cancelled=true}};
 vm.runInNewContext(bootSource,context);
 const fire=ms=>{const t=timers.find(t=>t.ms===ms&&!t.cancelled);assert.ok(t,'timer '+ms);t.cancelled=true;return t.fn()};
 return {context,events,timers,elements,store,fire,advance:ms=>now+=ms,reloads:()=>reloads};
}
test('slow startup is a continuing status, with no fifteen-second failure or blocked auth',()=>{
 const f=recoveryBoot(async()=>new Response(''));f.fire(10000);
 assert.equal(f.elements.get('warehouseBootTitle').textContent,'Загружаем склад');assert.match(f.elements.get('warehouseBootReason').textContent,/Загрузка продолжается/);
 assert.equal(f.context.window.warehouseBoot.canStart(),true);assert.ok(!f.timers.some(t=>t.ms===15000));assert.equal(f.reloads(),0);
});
test('a stalled dependency recovers by one navigation after public GET probes, preserving the session',async()=>{
 const paths=[],f=recoveryBoot(async url=>{paths.push(url);return new Response(url.endsWith('/module.js')?'window.module=true':'<script id="warehouse-boot-guard"></script>')});
 f.advance(31000);await f.fire(30000);assert.equal(f.reloads(),1);assert.equal(f.store.get('owner_session'),'keep');assert.ok(paths.every(url=>!url.includes('/api/')));
 assert.equal(JSON.parse(f.store.get('warehouse_boot_retries_v2')).count,1);
});
test('recovery never reloads after successful boot or after scripts resume progressing',async()=>{
 let resolve;const f=recoveryBoot(()=>new Promise(r=>resolve=r));f.advance(31000);const pending=f.fire(30000);
 f.context.window.warehouseBoot.complete();resolve(new Response('<script id="warehouse-boot-guard"></script>'));
 // The completed check must not even continue probing the old missing dependency.
 await new Promise(r=>setImmediate(r));
 // It can still have an in-progress asset check: terminate it as a real response.
 if(resolve)resolve(new Response('module'));
 await pending;assert.equal(f.reloads(),0);
 const g=recoveryBoot(async url=>{g.advance(1);g.events.load({target:{tagName:'SCRIPT',dataset:{}}});return new Response(url.endsWith('/module.js')?'module':'warehouse-boot-guard')});
 g.advance(31000);await g.fire(30000);assert.equal(g.reloads(),0);
});
test('automatic startup navigation is bounded, and an offline failure is kept recoverable',async()=>{
 const f=recoveryBoot(async()=>new Response('warehouse-boot-guard'));f.store.set('warehouse_boot_retries_v2',JSON.stringify({at:1,count:2}));f.advance(31000);await f.fire(30000);
 assert.equal(f.reloads(),0);assert.match(f.elements.get('warehouseBootReason').textContent,/вручную/);
 const g=recoveryBoot(async()=>{throw Error('offline')});g.advance(31000);await g.fire(30000);assert.equal(g.reloads(),0);assert.ok(g.timers.some(t=>t.ms===10000&&!t.cancelled));
});
test('a failed optional analytics script allows the warehouse to start',()=>{
 const p=boot();
 p.events.error({target:{tagName:'SCRIPT',src:'https://warehouse.test/warehouse-insights.js',dataset:{bootOptional:'1'}}});
 assert.equal(p.window.warehouseBoot.canStart(),true);
 assert.equal(p.elements.has('warehouseBootResource'),false);
});

test('connection diagnostics still expose the last successful check after a failure',async()=>{
 const p=panel();
 p.respond(async()=>new Response('{"ok":true}'));await p.window.fetch('https://warehouse.test/api/warehouse-state');
 p.respond(async()=>new Response('{}',{status:503}));await p.window.fetch('https://warehouse.test/api/warehouse-state');
 assert.equal(p.elements.get('warehouseConnectionPanel').hidden,false);
 assert.match(p.elements.get('connectionTime').textContent,/Последняя успешная связь: \d{2}\.\d{2}.*\d{2}:\d{2} · Алматы/);
 assert.equal(p.elements.get('connectionDetails').hidden,true);
 p.elements.get('connectionDetailsToggle').onclick();assert.equal(p.elements.get('connectionDetails').hidden,false);
});


test('compact connection panel defaults closed, preserves the explicit toggle and hides on recovery',async()=>{
 const p=panel(),url='https://warehouse.test/api/warehouse-state';
 p.respond(async()=>new Response('{}',{status:503}));await p.window.fetch(url);
 const get=id=>p.elements.get(id),toggle=get('connectionDetailsToggle');
 assert.match(get('warehouseConnectionPanel').innerHTML,/<svg[^>]*viewBox="0 0 24 24"/);
 assert.equal(get('connectionSummary').textContent,'Данные могут быть неактуальны.');
 assert.equal(get('connectionDetails').hidden,true);assert.equal(toggle.attributes['aria-expanded'],'false');
 toggle.onclick();assert.equal(get('connectionDetails').hidden,false);assert.equal(toggle.attributes['aria-expanded'],'true');
 await p.window.fetch(url);assert.equal(get('connectionDetails').hidden,false);
 toggle.onclick();await p.window.fetch(url);assert.equal(get('connectionDetails').hidden,true,'automatic repeated failures never expand diagnostics');
 p.context.warehouseLocalDirty=true;await p.window.fetch(url);assert.match(get('connectionSummary').textContent,/Изменения не сохранены.*Не закрывайте/);
 let saves=0;let release;p.context.pushWarehouseToServer=()=>{saves++;return new Promise(r=>release=r)};
 const retry=get('connectionRetry');const pending=retry.onclick();assert.equal(retry.disabled,true);assert.equal(retry.attributes['aria-busy'],'true');
 await retry.onclick();assert.equal(saves,1);release();await pending;assert.equal(retry.disabled,false);assert.equal(retry.attributes['aria-label'],'Проверить связь');
 p.respond(async()=>new Response('{"ok":true}'));await p.window.fetch(url);assert.equal(get('warehouseConnectionPanel').hidden,true);assert.equal(get('connectionDetails').hidden,true);
});
