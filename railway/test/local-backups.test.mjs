import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const src=readFileSync(new URL('../../local-backups-v1.js',import.meta.url),'utf8');
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const ctx={Blob,Response,CompressionStream,DecompressionStream,Intl,console,Date,Error,JSON,Math,Set,Map};
vm.createContext(ctx);vm.runInContext(src,ctx);
const {isDue,expired,summary,encode,decode}=ctx.localWarehouseBackups;
const H=3600000,D=24*H;
test('first visit and three elapsed hours, missed slots never backfilled; manual copy does not postpone automatic checkpoint',()=>{
 const now=1700000000000;
 assert.equal(isDue([],now),true);
 const rows=[{at:now,reason:'auto'}];
 assert.equal(isDue(rows,now+3*H-1),false);
 assert.equal(isDue(rows,now+3*H),true);
 assert.equal(isDue(rows,now+9*H),true);
 assert.equal(isDue([...rows,{at:now+8*H,reason:'manual'}],now+9*H),true);
});
test('35 slots: the next successful insertion removes only the oldest version',()=>{
 const start=1700000000000;
 const rows=Array.from({length:35},(_,i)=>({id:'copy-'+i,at:start+i*H}));
 assert.deepEqual(Array.from(expired(rows.slice(0,34))),[]);
 assert.deepEqual(Array.from(expired(rows)),['copy-0']);
 assert.deepEqual(Array.from(expired(rows.slice().reverse())),['copy-0']);
});

const fixture=()=>({format:'millioner-warehouse-backup',version:6,state:{products:[{id:'a'}],purchases:[{id:'p'},{id:'inferno:p'}],movements:[{id:'m'}],sales:[]},finance:{accounts:[],transactions:[]}});
test('archive compression round trip retains original payload with separate Inferno rows',async()=>{
 const p=fixture(),r=await decode(await encode(p));
 assert.equal(r.text,JSON.stringify(p));
 assert.equal(r.summary.purchases,2);assert.equal(r.summary.movements,1);
});
test('reject truncated or duplicate purchase IDs',()=>{
 const p=fixture();delete p.state.purchases;assert.throws(()=>summary(p),/Неполная/);
 const q=fixture();q.state.purchases.push({id:'p'});assert.throws(()=>summary(q),/повторяющиеся/);
});
test('static module loads before owner auth and has archive controls; stock delete paths use guard',()=>{
 assert.match(html,/<script src="\.\/local-backups-v1\.js\?v=20261223"><\/script>\s*<script>initOwnerAuth/);
 for(const id of ['localBackupStatus','localBackupSelect','localBackupDownload'])assert.match(html,new RegExp('id="'+id+'"'));
 assert.match(html,/removedIds.length&&globalThis.localWarehouseBackups\?\.guardPurchaseMutation/);
 assert.match(html,/draft.some\(x=>x.qty===0\)&&globalThis.localWarehouseBackups\?\.guardPurchaseMutation/);
});

import {IDBFactory} from 'fake-indexeddb';
function appFixture(){
 const idb=new IDBFactory(),callbacks={},alerts=[];
 let now=Date.parse('2026-12-23T05:00:00Z'),ready=true,payload=fixture(),visible='visible'; // 10:00 Алматы
 class Clock extends Date{static now(){return now}}
 const state=payload.state;state.settings={unifiedWarehouseVersion:1};
 const c={Blob,Response,CompressionStream,DecompressionStream,Intl,Date:Clock,console,JSON,Math,Set,Map,Error,indexedDB:idb,crypto:globalThis.crypto,
  state,warehouseEditReady:()=>ready,warehouseSaveInFlight:false,warehouseLocalDirty:false,warehousePullInFlight:false,
  unifiedWarehouseEnabled:true,infernoAvailable:true,backupPayload:()=>structuredClone(payload),
  purchaseShipmentRows:()=>state.purchases,alert:x=>alerts.push(x),
  document:{body:{classList:{contains:x=>x==='auth-ready'}},get visibilityState(){return visible},getElementById:()=>null,addEventListener:(n,cb)=>callbacks[n]=cb},
  setTimeout:cb=>{callbacks.first=cb},setInterval:cb=>{callbacks.interval=cb},addEventListener:(n,cb)=>callbacks[n]=cb};
 c.window=c;vm.createContext(c);vm.runInContext(src,c);c.localWarehouseBackups.start();
 async function get(store='metadata'){const db=await new Promise((r,j)=>{const q=idb.open('sklad_local_backup_archive_v1',1);q.onsuccess=()=>r(q.result);q.onerror=()=>j(q.error)});try{return await new Promise((r,j)=>{const q=db.transaction(store,'readonly').objectStore(store).getAll();q.onsuccess=()=>r(q.result);q.onerror=()=>j(q.error)})}finally{db.close()}}
 return {c,callbacks,get,alerts,set now(v){now=v},get now(){return now},set ready(v){ready=v},set visible(v){visible=v},set payload(v){payload=v}};
}
test('real IndexedDB transactions store five distinct automatic copies, skip premature duplicate, and catch up after reopening',async()=>{
 const f=appFixture();
 await f.callbacks.first();
 assert.equal((await f.get()).length,1);
 await f.callbacks.interval();assert.equal((await f.get()).length,1);
 for(let i=0;i<4;i++){f.now+=3*H;await f.callbacks.interval()}
 assert.equal((await f.get()).length,5);
 assert.equal((await f.get('snapshots')).length,5);
 f.visible='hidden';f.now+=6*H;await f.callbacks.interval();assert.equal((await f.get()).length,5);
 f.visible='visible';await f.callbacks.interval();assert.equal((await f.get()).length,6);
});
test('no partial combined archive; unsuccessful capture cannot remove old snapshots',async()=>{
 const f=appFixture();f.c.infernoAvailable=false;await f.callbacks.first();
 // An initial skipped capture never opens IndexedDB; after full data becomes available, it succeeds.
 f.c.infernoAvailable=true;await f.callbacks.interval();assert.equal((await f.get()).length,1);
 f.now+=9*D;f.payload={format:'bad'};await f.callbacks.interval();assert.equal((await f.get()).length,1);
 f.payload=fixture();await f.callbacks.interval();assert.equal((await f.get()).length,2);assert.equal((await f.get('snapshots')).length,2);
});
test('deletion guard stores verified copy before action and blocks on invalid snapshot',async()=>{
 const f=appFixture();await f.callbacks.first();let calls=0;
 await f.c.localWarehouseBackups.guardPurchaseMutation('s',()=>calls++);
 assert.equal(calls,1);
 assert.equal((await f.get()).filter(r=>r.reason==='before-delete').length,1);
 f.payload={format:'bad'};
 await f.c.localWarehouseBackups.guardPurchaseMutation('s',()=>calls++);
 assert.equal(calls,1);assert.match(f.alerts.at(-1),/отменено/);
});
test('35 successful snapshots retained; 36th evicts oldest, failed 37th retains all',async()=>{
 const f=appFixture();await f.callbacks.first();const oldest=(await f.get())[0].id;
 for(let i=1;i<35;i++){f.now+=3*H;await f.callbacks.interval()}
 assert.equal((await f.get()).length,35);
 assert.ok((await f.get()).some(r=>r.id===oldest));
 f.now+=3*H;await f.callbacks.interval();assert.equal((await f.get()).length,35);
 assert.ok(!(await f.get()).some(r=>r.id===oldest));
 const before=(await f.get()).map(r=>r.id);
 f.now+=3*H;f.payload={format:'bad'};await f.callbacks.interval();
 assert.deepEqual((await f.get()).map(r=>r.id),before);
 assert.equal((await f.get('snapshots')).length,35);
});
