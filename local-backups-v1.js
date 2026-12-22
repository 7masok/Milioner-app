(function(root){
'use strict';
const PERIOD=3*60*60*1000, SLOTS=35;
const DB='sklad_local_backup_archive_v1', META='metadata', DATA='snapshots';
const dayKey=t=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Almaty',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(t));
const isDue=(rows,now)=>{
 const last=rows.filter(x=>x.reason==='auto').reduce((max,x)=>Math.max(max,Number(x.at)||0),0);
 return !last||now-last>=PERIOD;
};
const expired=rows=>rows.slice().sort((a,b)=>a.at-b.at||String(a.id).localeCompare(String(b.id))).slice(0,Math.max(0,rows.length-SLOTS+1)).map(x=>x.id);
const summary=p=>{
 if(p?.format!=='millioner-warehouse-backup'||!Array.isArray(p.state?.products)||!Array.isArray(p.state?.purchases)||!Array.isArray(p.state?.movements)||!Array.isArray(p.state?.sales))throw Error('Неполная копия склада');
 const ids=new Set();
 for(const x of p.state.purchases){if(!x?.id||ids.has(String(x.id)))throw Error('Неполные или повторяющиеся ID закупок');ids.add(String(x.id))}
 return {products:p.state.products.length,purchases:p.state.purchases.length,movements:p.state.movements.length,sales:p.state.sales.length};
};
function req(request){return new Promise((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error||Error('Не удалось прочитать архив'))})}
function done(tx){return new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error||Error('Не удалось сохранить архив'));tx.onabort=()=>reject(tx.error||Error('Сохранение архива отменено'))})}
let databasePromise;
function openDB(){
 if(!databasePromise)databasePromise=new Promise((resolve,reject)=>{
  if(!root.indexedDB)return reject(Error('В браузере недоступен локальный архив'));
  const r=root.indexedDB.open(DB,1);
  r.onupgradeneeded=()=>{const db=r.result;if(!db.objectStoreNames.contains(META))db.createObjectStore(META,{keyPath:'id'});if(!db.objectStoreNames.contains(DATA))db.createObjectStore(DATA,{keyPath:'id'})};
  r.onsuccess=()=>{r.result.onversionchange=()=>{r.result.close();databasePromise=null};resolve(r.result)};
  r.onerror=()=>reject(r.error||Error('Не открывается локальный архив'));r.onblocked=()=>reject(Error('Закройте другую вкладку Склада и повторите'));
 }).catch(e=>{databasePromise=null;throw e});
 return databasePromise;
}
async function list(){const db=await openDB(),tx=db.transaction(META,'readonly');return (await req(tx.objectStore(META).getAll())).sort((a,b)=>b.at-a.at)}
async function encode(value){const plain=new Blob([JSON.stringify(value)],{type:'application/json'});if(typeof CompressionStream==='function'){try{return {blob:await new Response(plain.stream().pipeThrough(new CompressionStream('gzip'))).blob(),encoding:'gzip'}}catch{}}return {blob:plain,encoding:'json'}}
async function decode(record){if(!record?.blob)throw Error('Копия отсутствует');let text;if(record.encoding==='gzip'){if(typeof DecompressionStream!=='function')throw Error('Браузер не может открыть сжатую копию');text=await new Response(record.blob.stream().pipeThrough(new DecompressionStream('gzip'))).text()}else text=await record.blob.text();const parsed=JSON.parse(text);return {text,summary:summary(parsed)}}
let busy=null,lastError='',started=false,autoBusy=false;
function allowed(){return typeof warehouseEditReady==='function'&&warehouseEditReady()&&document.body.classList.contains('auth-ready')&&(!root.unifiedWarehouseEnabled||root.infernoAvailable!==false&&state.settings?.unifiedWarehouseVersion===1)}
function synced(){return allowed()&&!warehouseSaveInFlight&&!warehouseLocalDirty&&!warehousePullInFlight}
function friendly(e){return e?.name==='QuotaExceededError'?'Не хватает памяти телефона. Скачайте архив и освободите место.':String(e?.message||e)}
async function render(){
 const status=document.getElementById('localBackupStatus'),select=document.getElementById('localBackupSelect'),download=document.getElementById('localBackupDownload');
 if(!status||!select||!download||!document.body.classList.contains('auth-ready'))return;
 try{
  const rows=await list(),today=dayKey(Date.now()),n=rows.filter(x=>dayKey(x.at)===today&&x.reason==='auto').length,bytes=rows.reduce((sum,x)=>sum+(x.size||0),0),prev=select.value;
  status.textContent=(lastError?'Ошибка: '+lastError+' · ':'')+'Сегодня автокопий: '+n+' · В архиве: '+rows.length+'/'+SLOTS+' · '+(bytes/1048576).toFixed(1)+' МБ'+(rows.length?' · Последняя '+new Date(rows[0].at).toLocaleString('ru-RU',{timeZone:'Asia/Almaty'}):'');
  select.replaceChildren(...rows.map(x=>{const opt=document.createElement('option');opt.value=x.id;opt.textContent=new Date(x.at).toLocaleString('ru-RU',{timeZone:'Asia/Almaty'})+' · '+x.products+' тов. · '+x.purchases+' строк'+(x.reason==='before-delete'?' · перед удалением':x.reason==='manual'?' · вручную':'');return opt}));
  if(rows.some(x=>x.id===prev))select.value=prev;download.disabled=!rows.length;
 }catch(e){status.textContent='Архив: '+friendly(e);download.disabled=true}
}
async function capture(reason='auto'){
 if(reason==='auto'?!synced():!allowed())throw Error('Дождитесь полной загрузки склада и Инферно');
 while(busy){if(reason==='auto')return false;await busy}
 const task=(async()=>{
  const now=Date.now(),rows=await list();if(reason==='auto'&&!isDue(rows,now))return false;
  // Serialize a single immutable copy before any destructive purchase operation.
  if(reason==='auto'?!synced():!allowed())throw Error('Дождитесь синхронизации склада');
  const payload=backupPayload();const info=summary(payload),packed=await encode(payload);
  // Verify the stored representation itself, not only the source object.
  const checked=await decode(packed);if(JSON.stringify(checked.summary)!==JSON.stringify(info))throw Error('Проверка копии не прошла');
  const db=await openDB(),tx=db.transaction([META,DATA],'readwrite'),finished=done(tx),m=tx.objectStore(META),d=tx.objectStore(DATA);
  finished.catch(()=>{});
  // The transaction serializes writers across tabs; re-check cadence before write.
  try{
   const current=await req(m.getAll());
   if(reason==='auto'&&!isDue(current,now)){await finished;return false}
   const id=String(now)+'-'+(root.crypto?.randomUUID?.()||Math.random().toString(36).slice(2)),meta={id,at:now,reason,size:packed.blob.size,...info};
   m.add(meta);d.add({id,...packed});
   for(const key of expired(current)){m.delete(key);d.delete(key)}
   await finished;lastError='';return true;
  }catch(e){try{tx.abort()}catch{}await finished.catch(()=>{});throw e}
 })();
 busy=task;try{return await task}catch(e){lastError=friendly(e);throw e}finally{if(busy===task)busy=null;void render()}
}
async function tick(){
 if(autoBusy||document.visibilityState!=='visible'||!synced())return;
 autoBusy=true;try{await capture('auto')}catch(e){lastError=friendly(e);void render()}finally{autoBusy=false}
}
async function downloadSelected(){
 try{if(!document.body.classList.contains('auth-ready'))throw Error('Войдите в Склад');const id=document.getElementById('localBackupSelect')?.value;if(!id)return;
 const db=await openDB(),tx=db.transaction(DATA,'readonly'),record=await req(tx.objectStore(DATA).get(id)),{text}=await decode(record);
 const url=URL.createObjectURL(new Blob([text],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='sklad-backup-'+new Date(Number(id.split('-')[0])).toISOString().replace(/[:.]/g,'-')+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
 }catch(e){alert('Не удалось скачать копию: '+friendly(e))}
}
async function saveNow(){try{await capture('manual');alert('Локальная копия сохранена и проверена.')}catch(e){alert('Копия не сохранена: '+friendly(e))}}
function start(){if(started)return;started=true;setTimeout(tick,5000);setInterval(tick,60000);document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')void tick()});window.addEventListener('pageshow',()=>void tick());window.addEventListener('online',()=>void tick());void render()}
let guarding=false;
async function guardPurchaseMutation(key,action){
 if(guarding)return;
 guarding=true;
 const fingerprint=()=>JSON.stringify(purchaseShipmentRows(key));
 try{
  const before=fingerprint();
  await capture('before-delete');
  if(!allowed()||fingerprint()!==before)throw Error('Поставка изменилась. Откройте её снова и повторите действие.');
  return action();
 }catch(e){alert('Действие отменено: '+friendly(e))}
 finally{guarding=false}
}
root.localWarehouseBackups={start,render,saveNow,downloadSelected,guardPurchaseMutation,isDue,expired,summary,encode,decode};
})(globalThis);
