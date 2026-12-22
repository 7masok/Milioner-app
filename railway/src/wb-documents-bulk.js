import {setTimeout as wait} from 'node:timers/promises';
import {randomUUID,createHash} from 'node:crypto';
import {config} from './config.js';
import {pool} from './db.js';
import {credentialFor} from './connections.js';
import {catalog,contentClient} from './wb-document-review.js';
import {payload} from './wb-doc-once.js';
import {requireTrustedOrigin,requireWritesEnabled} from './http.js';

export function documentIds(ids){
 if(!Array.isArray(ids)||!ids.length||ids.length>2000||ids.some(x=>typeof x!=='string'||!(/^[1-9]\d{0,14}$/).test(x)))return null;
 return [...new Set(ids.map(Number))];
}
const later=Date.now;
const sorted=x=>Array.isArray(x)?x.map(sorted):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sorted(x[k])])):x;
function signature(card){
 const {documents,updatedAt,characteristics,...rest}=card;
 const data={...rest,characteristics:[...(characteristics||[])].sort((a,b)=>a.id-b.id)};
 return createHash('sha256').update(JSON.stringify(sorted(data))).digest('hex');
}
export function newJob(label,ids){
 return {run:randomUUID(),label,ids,total:ids.length,started:later(),running:true,stage:'В очереди на сервере',
  sent:[],verified:[],already:[],skipped:[],remaining:[],hashes:{},checking:[],checks:0,failures:0};
}
export function publicJob(job){
 if(!job)return null;
 const {hashes,ids,checking,...info}=job;
 const done=new Set([...job.verified,...job.already,...job.skipped.map(x=>x.nm)]);
 return {...info,remaining:ids.filter(id=>!done.has(id)),waiting:checking.length};
}
function finish(job,stage){job.running=false;job.stage=stage;job.finished=later();return 0}

// Один проход сверяет все отправленные позиции и отправляет не более одной новой партии.
export async function advance(call,job,save){
 job.stage=job.checking.length?'Проверяю отметки на WB':'Сверяю остаток списка с WB';
 await save();
 const cards=await catalog(call);
 const sent=new Set(job.sent);
 const skip=(nm,reason)=>job.skipped.push({nm,reason});
 const done=new Set([...job.verified,...job.already,...job.skipped.map(x=>x.nm)]);
 const pending=[];
 let changed=false;
 for(const id of job.ids){
  if(done.has(id))continue;
  const c=cards.get(id);
  if(sent.has(id)){
   if(!c)continue;
   if(signature(c)!==job.hashes[id]){
    skip(id,'Изменились другие поля, проверьте карточку');changed=true;
   }else if(c.documents?.excludeDocuments===true)job.verified.push(id);
   continue;
  }
  if(!c)skip(id,'Не найдена в кабинете');
  else if(c.documents?.items?.length)skip(id,'Прикреплены документы');
  else if(c.documents?.excludeDocuments===true)job.already.push(id);
  else if(!payload(c))skip(id,'Проверьте поля и замечания WB');
  else if(job.hashes[id]&&job.hashes[id]!==signature(c))skip(id,'Карточка изменилась');
  else{job.hashes[id]=signature(c);pending.push(id)}
 }
 if(changed)throw Error('changed');
 const confirmed=new Set(job.verified);
 job.checking=job.checking.filter(id=>!confirmed.has(id));
 if(job.checking.length){
  job.checks++;
  if(job.checks<10){
   job.stage='Жду подтверждения WB · '+job.checking.length;
   return Math.min(120000,15000*job.checks);
  }
  // Не повторяем неоднозначную запись. Продолжаем только после успешной первой проверки.
  if(!confirmed.size)return finish(job,'WB не подтвердил первую карточку. Отправка остановлена');
  job.checking=[];
 }
 if(!pending.length){
  if(sent.size>confirmed.size&&(job.finalChecks||0)<5){
   job.finalChecks=(job.finalChecks||0)+1;
   job.stage='Перепроверяю неподтверждённые отметки';
   return 120000;
  }
  return finish(job,sent.size===confirmed.size?'Обработка завершена':'Завершено, часть отметок WB не подтвердил');
 }
 const group=pending.slice(0,sent.size?100:1);
 const body=group.map(id=>payload(cards.get(id)));
 job.stage='Отправляю в WB · '+group.length;
 job.checking=group;job.checks=0;job.sent.push(...group);
 // Сохраняем намерение до HTTP-запроса. При сбое сначала читаем WB, не дублируем отправку.
 await save();
 try{await call('cards/update',body)}
 catch(e){
  if(/^WB HTTP (429|401|403|400|422)$/.test(e.message)||e.message==='WB rejected request'){
   job.sent.splice(-group.length);job.checking=[];
  }
  throw e;
 }
 job.stage='Жду подтверждения WB · '+group.length;
 return 18000;
}
export async function processSelection(call,ids,job,delay=wait){
 Object.assign(job,newJob('WB',ids));
 while(job.running){
  const ms=await advance(call,job,async()=>{});
  if(ms)await delay(ms);
 }
}

let ready;
function ensure(){
 return ready ||= pool.query(`CREATE TABLE IF NOT EXISTS wb_document_jobs(
 label text PRIMARY KEY, run_id text NOT NULL, active boolean NOT NULL, due bigint NOT NULL,
 state jsonb NOT NULL, lease text NOT NULL DEFAULT '')`).catch(e=>{ready=null;throw e});
}
const live=new Set();
async function worker(market,label){
 if(!config.writesEnabled||live.has(label))return;
 live.add(label);
 try{
  await ensure();
  const lease=randomUUID();
  const result=await pool.query(`UPDATE wb_document_jobs SET lease=$2,due=$3
    WHERE label=$1 AND active AND due<=$4 RETURNING state`,[label,lease,later()+180000,later()]);
  const job=result.rows[0]?.state;if(!job)return;
  const persist=async(release=false,delay=0)=>{
   const r=await pool.query(`UPDATE wb_document_jobs SET state=$4,active=$5,due=$6,lease=$7
    WHERE label=$1 AND run_id=$2 AND lease=$3`,[label,job.run,lease,JSON.stringify(job),job.running,later()+(release?delay:180000),release?'':lease]);
   if(!r.rowCount)throw Error('lease');
  };
  let ms=0;
  try{
   const token=await credentialFor(market,market==='WB2'?config.wbToken2:config.wbToken);
   const client=contentClient(token);
   ms=await advance(async(path,body)=>{
    if(path==='get/cards/list')await persist();
    return client(path,body);
   },job,()=>persist());
   job.failures=0;
  }catch(e){
   if(e.message==='lease')return;
   if(e.message==='changed')finish(job,'Изменились поля карточки. Обработка остановлена');
   else if(/WB HTTP (401|403)|Missing Content access/.test(e.message))finish(job,'Проверьте доступ к Контенту WB');
   else if(/WB HTTP (400|422)|WB rejected request/.test(e.message))finish(job,'WB отклонил запрос. Проверьте оставшиеся позиции');
   else if(++job.failures>=12)finish(job,'Нет подтверждения WB после повторных проверок');
   else{
    ms=Math.max(e.retryMs||0,Math.min(900000,60000*2**(job.failures-1)));
    job.stage='Сервер повторит проверку через '+Math.ceil(ms/60000)+' мин.';
   }
  }
  await persist(true,ms);
  console.info('WB_DOCUMENT_PROGRESS',label,job.total,job.verified.length,job.already.length,job.skipped.length,job.stage);
 }finally{live.delete(label)}
}
function wake(market,label){
 worker(market,label).catch(()=>console.warn('WB_DOCUMENT_WORKER_RETRY',label));
}
export function resumeDocuments(){
 const tick=()=>{
  if(config.storeProfile==='WB3')wake('WB','WB3');
  else{wake('WB','WB1');wake('WB2','WB2')}
 };
 setInterval(tick,15000).unref();tick();
}
export function registerDocuments(app){
 app.post('/api/market-prices/document-mark',requireTrustedOrigin,requireWritesEnabled,(req,res,next)=>{
  const {market,action,confirm,remoteIds,accountLabel}=req.body||{};
  const inferno=config.storeProfile==='WB3';
  const label=inferno?'WB3':market==='WB'?'WB1':'WB2';
  if(!(market==='WB'||(!inferno&&market==='WB2'))||label!==accountLabel)
   return res.status(400).json({ok:false,error:'Кабинет не совпадает'});
  const ids=documentIds(remoteIds);
  if(action!=='status'&&(action!=='start'||confirm!==true||!ids))
   return res.status(400).json({ok:false,error:'Проверьте выбор и подтверждение'});
  return (async()=>{
   await ensure();
   if(action==='start'){
    const job=newJob(label,ids);
    const created=await pool.query(`INSERT INTO wb_document_jobs(label,run_id,active,due,state) VALUES($1,$2,true,0,$3)
     ON CONFLICT(label) DO UPDATE SET run_id=excluded.run_id,active=true,due=0,state=excluded.state,lease=''
     WHERE NOT wb_document_jobs.active RETURNING state`,[label,job.run,JSON.stringify(job)]);
    if(created.rowCount){wake(market,label);return res.json({ok:true,job:publicJob(job)})}
   }
   const current=(await pool.query('SELECT state FROM wb_document_jobs WHERE label=$1',[label])).rows[0]?.state;
   return res.json({ok:true,job:publicJob(current)});
  })().catch(next);
 });
}
