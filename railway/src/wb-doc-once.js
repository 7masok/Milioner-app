import {isDeepStrictEqual} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {catalog,contentClient,updateBody,classify} from './wb-document-review.js';

function payload(card){
 const d=card?.documents;
 if(!d||d.excludeDocuments!==false||('items' in d&&(!Array.isArray(d.items)||d.items.length))||
   (d.issues!==undefined&&(!Array.isArray(d.issues)||d.issues.some(i=>i?.code!=='document_missing'))))return;
 const normalized={...card,documents:{...d,items:[],issues:[]}};
 if(classify(normalized)!=='candidate')return;
 const {length,width,height,weightBrutto}=card.dimensions;
 if(![length,width,height,weightBrutto].every(Number.isFinite)||card.characteristics.some(x=>!x?.id||x.value==null))return;
 return updateBody(normalized);
}
function unchanged(a,b){
 const fields=c=>Object.fromEntries(Object.entries(c).filter(([k])=>!['documents','updatedAt'].includes(k)));
 return isDeepStrictEqual(fields(a),fields(b));
}
export async function runBatch(call,expected,log,delay=sleep){
 let cards=await catalog(call);
 const initial=[...cards.values()].filter(c=>payload(c));
 const marked=[...cards.values()].filter(c=>c.documents?.excludeDocuments===true).length;
 log({total:cards.size,eligible:initial.length,marked});
 if(cards.size!==expected)throw Error('Inventory changed');
 let confirmed=0;
 while(initial.length){
  const group=initial.splice(0,confirmed?100:1);
  const body=group.map(c=>{
   const current=cards.get(c.nmID);
   if(!isDeepStrictEqual(c,current)||!payload(current))throw Error('Changed before submission');
   return payload(current);
  });
  await call('cards/update',body);
  log({submitted:body.length});
  for(let i=0;i<6;i++){
   await delay(i===0?10000:30000);
   cards=await catalog(call);
   const pending=group.filter(c=>cards.get(c.nmID)?.documents?.excludeDocuments!==true);
   const changed=group.filter(c=>!cards.has(c.nmID)||!unchanged(c,cards.get(c.nmID)));
   if(changed.length){
    log({changedFields:[...new Set(changed.flatMap(c=>Object.keys(c).filter(k=>!['documents','updatedAt'].includes(k)&&!isDeepStrictEqual(c[k],cards.get(c.nmID)?.[k]))))]});
    throw Error('Card changed');
   }
   log({verified:confirmed+group.length-pending.length,pending:pending.length});
   if(!pending.length)break;
   if(i===5)throw Error('Unconfirmed');
  }
  confirmed+=group.length;
 }
 return confirmed;
}
export async function launchOnce(){
 const {config}=await import('./config.js');
 const {pool}=await import('./db.js');
 const {credentialFor}=await import('./connections.js');
 const flag=process.env.WB_DOC_ONCE_DEC22;
 if(!flag||!config.writesEnabled||Date.now()>Date.parse('2026-12-22T09:00:00Z'))return;
 const markets=config.storeProfile==='WB3'?['WB3']:['WB1','WB2'];
 await Promise.all(markets.filter(m=>flag.split(',').includes(m)).map(async market=>{
  const log=data=>console.info('WB_ONCE_RESULT '+JSON.stringify({market,...data}));
  const key='doc-dec22-'+market;
  const client=await pool.connect();
  let id;
  try{
   if(!(await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok',[key])).rows[0].ok)return;
   if((await client.query('SELECT 1 FROM sync_runs WHERE market=$1 LIMIT 1',[key])).rowCount)return;
   const second=market==='WB2';
   const token=await credentialFor(second?'WB2':'WB',second?config.wbToken2:config.wbToken);
   const request=contentClient(token);
   id=(await client.query('INSERT INTO sync_runs(market,started_at) VALUES($1,$2) RETURNING id',[key,Date.now()])).rows[0].id;
   const call=async(path,body)=>{
    for(let i=0;;i++){
     try{return await request(path,body)}
     catch(e){if(path==='cards/update'||e.message!=='WB HTTP 429'||i>=2)throw e;await sleep(65000)}
    }
   };
   const count=await runBatch(call,({WB1:298,WB2:62,WB3:52})[market],log);
   await client.query('UPDATE sync_runs SET finished_at=$1,ok=1,items=$2 WHERE id=$3',[Date.now(),count,id]);
   log({done:count});
  }catch(e){
   const reason=/^(WB HTTP \d+|WB rejected request|Inventory changed|Changed before submission|Card changed|Unconfirmed|Missing Content access|Incomplete catalog|Unstable catalog|Incomplete cursor)$/.test(e.message)?e.message:e.name;
   log({stopped:reason});
   if(id)await client.query('UPDATE sync_runs SET finished_at=$1,error=$2 WHERE id=$3',[Date.now(),reason,id]);
  }finally{client.release(true)}
 }));
}
