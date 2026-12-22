import {setTimeout as wait} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {config} from './config.js';
import {credentialFor} from './connections.js';
import {catalog,contentClient} from './wb-document-review.js';
import {payload,unchanged} from './wb-doc-once.js';
import {requireTrustedOrigin,requireWritesEnabled} from './http.js';

const jobs=new Map();
export function documentIds(ids){
 if(!Array.isArray(ids)||!ids.length||ids.length>2000||ids.some(x=>typeof x!=='string'||!(/^[1-9]\d{0,14}$/).test(x)))return null;
 return [...new Set(ids.map(Number))];
}
export async function processSelection(call,ids,job,delay=wait){
 job.stage='Читаю карточки WB';
 const read=async()=>new Map([...(await catalog(call)).values()].map(c=>[Number(c.nmID),c]));
 const start=await read();
 const skip=(id,reason)=>job.skipped.push({nm:id,reason});
 const pending=[];
 for(const id of ids){
  const c=start.get(id);
  if(!c)skip(id,'Не найдена в кабинете');
  else if(c.documents?.items?.length)skip(id,'Прикреплены документы');
  else if(c.documents?.excludeDocuments===true)job.already.push(id);
  else if(!payload(c))skip(id,'Проверьте поля и замечания WB');
  else pending.push(id);
 }
 let current;
 while(pending.length){
  job.stage='Сверяю перед отправкой';
  current=await read();
  const group=pending.splice(0,job.sent.length?100:1).filter(id=>{
   const a=start.get(id),b=current.get(id);
   if(b&&payload(b)&&unchanged(a,b)&&isDeepStrictEqual(a.documents,b.documents))return true;
   skip(id,'Карточка изменилась');return false;
  });
  if(!group.length)continue;
  job.stage='Отправляю в WB';
  const body=group.map(id=>payload(current.get(id)));
  job.sent.push(...group);
  await call('cards/update',body);
  job.stage='Проверяю отметки на WB';
  let check=group;
  for(let i=0;i<7&&check.length;i++){
   await delay(i?30000:12000);
   const after=await read();
   let changed=false;
   check=check.filter(id=>{
    const c=after.get(id);
    if(!c)return true;
    if(!unchanged(current.get(id),c)){
     changed=true;skip(id,'Изменились другие поля, проверьте карточку');return false;
    }
    if(c.documents?.excludeDocuments!==true)return true;
    job.verified.push(id);return false;
   });
   if(changed)throw Error('changed');
  }
  if(check.length)throw Error('pending');
 }
}
function stopReason(e){
 if(e.message==='changed')return 'Другие поля изменились. Обработка остановлена';
 if(e.message==='pending')return 'WB пока не подтвердил все отметки';
 if(e.message==='Missing Content access'||/^WB HTTP 40[13]$/.test(e.message))return 'Проверьте доступ к Контенту WB';
 if(e.message==='WB HTTP 429')return 'Лимит WB. Повторите позже';
 return 'Не удалось завершить проверку WB';
}
export function registerDocuments(app){
 const path='/api/market-prices/document-mark';
 app.post(path,requireTrustedOrigin,requireWritesEnabled,(req,res)=>{
  const {market,action,confirm,remoteIds,accountLabel}=req.body||{};
  const inferno=config.storeProfile==='WB3';
  const label=inferno?'WB3':market==='WB'?'WB1':'WB2';
  if(!(market==='WB'||(!inferno&&market==='WB2'))||label!==accountLabel)
   return res.status(400).json({ok:false,error:'Кабинет не совпадает'});
  const job=jobs.get(market);
  if(action==='status')return res.json({ok:true,job:job||null});
  const ids=documentIds(remoteIds);
  if(action!=='start'||confirm!==true||!ids)return res.status(400).json({ok:false,error:'Проверьте выбор и подтверждение'});
  if(job?.running)return res.status(409).json({ok:false,error:'В этом кабинете уже идёт обработка'});
  const next={run:randomUUID(),label,running:true,total:ids.length,stage:'Подключаюсь к WB',sent:[],verified:[],already:[],skipped:[],remaining:[]};
  jobs.set(market,next);
  res.json({ok:true,job:next});
  (async()=>{
   try{
    const token=await credentialFor(market,market==='WB2'?config.wbToken2:config.wbToken);
    await processSelection(contentClient(token),ids,next);
    next.stage='Проверка завершена';
   }catch(e){next.stage=stopReason(e)}
   finally{
    const done=new Set([...next.verified,...next.already,...next.skipped.map(x=>x.nm)]);
    next.remaining=ids.filter(id=>!done.has(id));
    next.running=false;
    setTimeout(()=>{if(jobs.get(market)===next)jobs.delete(market)},3600000).unref();
   }
  })();
 });
}
