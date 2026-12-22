import {isDeepStrictEqual} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {catalog,contentClient,updateBody,classify} from './wb-document-review.js';

export function payload(card){
 const d=card?.documents;
 if(!d||d.excludeDocuments!==false||('items' in d&&(!Array.isArray(d.items)||d.items.length))||
   (d.issues!==undefined&&(!Array.isArray(d.issues)||d.issues.some(i=>i?.code!=='document_missing'))))return;
 const normalized={...card,documents:{...d,items:[],issues:[]}};
 if(classify(normalized)!=='candidate')return;
 const {length,width,height,weightBrutto}=card.dimensions;
 if(![length,width,height,weightBrutto].every(Number.isFinite)||card.characteristics.some(x=>!x?.id||x.value==null))return;
 return updateBody(normalized);
}
export function unchanged(a,b){
 const fields=c=>Object.fromEntries(Object.entries(c).filter(([k])=>!['documents','updatedAt'].includes(k)));
 const sort=c=>({...fields(c),characteristics:[...c.characteristics].sort((x,y)=>x.id-y.id)});
 return isDeepStrictEqual(sort(a),sort(b));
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
   if(!current||!unchanged(c,current)||!isDeepStrictEqual(c.documents,current.documents)||!payload(current))throw Error('Changed before submission');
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
const sku='Котики';
export async function oneCard(call,log,delay=sleep){
 const find=async()=>{
  const result=await call('get/cards/list',{settings:{cursor:{limit:100},filter:{withPhoto:-1,textSearch:sku}}});
  if(!Array.isArray(result.cards)||result.cards.length>=100)throw Error('Incomplete search');
  const found=result.cards.filter(c=>c.vendorCode===sku);
  if(found.length!==1)throw Error('No unique match');
  return found[0];
 };
 const before=await find();
 const marked=c=>c.documents?.excludeDocuments===true;
 log({nmID:before.nmID,marked:marked(before),eligible:!!payload(before)});
 if(marked(before))return 0;
 if(!payload(before))throw Error('Not eligible');
 const current=await find();
 if(!payload(current)||!unchanged(before,current)||!isDeepStrictEqual(before.documents,current.documents))throw Error('Changed before submission');
 await call('cards/update',[payload(current)]);
 log({submitted:1});
 for(let i=0;i<7;i++){
  await delay(i?30000:12000);
  const after=await find();
  const same=unchanged(current,after);
  log({nmID:after.nmID,marked:marked(after),same,attempt:i+1});
  if(!same){
   log({differences:Object.keys(current).filter(k=>!['updatedAt','documents'].includes(k)&&!isDeepStrictEqual(current[k],after[k]))});
   throw Error('Changed fields');
  }
  if(marked(after))return 1;
  if(i===1||i===5){
   const list=await call('cards/error/list',{cursor:{limit:50},order:{ascending:false}});
   const item=list.data?.items?.find(x=>x.errors?.[sku]);
   if(item)log({errorAt:item.updatedAt,reason:String(item.errors[sku]).slice(0,240)});
  }
 }
 throw Error('Unconfirmed');
}
export async function launchOnce(){
 const {config}=await import('./config.js');
 if(config.storeProfile==='WB3'||!config.writesEnabled||process.env.WB_DOC_ONCE_DEC22!=='WB1-KOTIKI'||Date.now()>Date.parse('2026-12-22T09:00:00Z'))return;
 const {pool}=await import('./db.js');
 const {credentialFor}=await import('./connections.js');
 const key='WB1-KOTIKI-doc-20261222';
 const log=data=>console.info('WB_KOTIKI_RESULT '+JSON.stringify(data));
 const client=await pool.connect();
 let id;
 try{
  if(!(await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok',[key])).rows[0].ok)return;
  if((await client.query('SELECT 1 FROM sync_runs WHERE market=$1 LIMIT 1',[key])).rowCount)return;
  const request=contentClient(await credentialFor('WB',config.wbToken));
  id=(await client.query('INSERT INTO sync_runs(market,started_at) VALUES($1,$2) RETURNING id',[key,Date.now()])).rows[0].id;
  const count=await oneCard(request,log);
  await client.query('UPDATE sync_runs SET finished_at=$1,ok=1,items=$2 WHERE id=$3',[Date.now(),count,id]);
  log({done:count});
 }catch(e){
  const reason=/^(WB HTTP \d+|WB rejected request|Incomplete search|No unique match|Not eligible|Changed before submission|Changed fields|Unconfirmed|Missing Content access)$/.test(e.message)?e.message:e.name;
  log({stopped:reason});
  if(id)await client.query('UPDATE sync_runs SET finished_at=$1,error=$2 WHERE id=$3',[Date.now(),reason,id]);
 }finally{client.release(true)}
}
