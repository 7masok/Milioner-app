import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';

export function classify(card){
 const d=card?.documents;
 if(!d||typeof d!=='object')return 'unknown';
 if(Array.isArray(d.items)&&d.items.length)return 'attached';
 if(d.excludeDocuments===true)return 'marked';
 if(d.excludeDocuments!==false||!Array.isArray(d.items)||d.issues?.length||d.overallVerdict?.status==='rejected')return 'unknown';
 if(!Number.isSafeInteger(card.nmID)||card.nmID<1||!card.vendorCode||!card.title||
    typeof card.description!=='string'||typeof card.brand!=='string'||typeof card.kizMarked!=='boolean'||
    card.needKiz&&!card.kizMarked||!card.dimensions||!Array.isArray(card.characteristics)||
    !Array.isArray(card.sizes)||!card.sizes.length||
    card.sizes.some(s=>!s.chrtID||!Array.isArray(s.skus)||!s.skus.length))return 'incomplete';
 return 'candidate';
}
export function updateBody(card){
 if(classify(card)!=='candidate')throw Error('No editable document status');
 const {nmID,vendorCode,brand,title,description,gtin,kizMarked,dimensions,characteristics,sizes}=card;
 const {length,width,height,weightBrutto}=dimensions;
 return {nmID,vendorCode,brand,title,description,gtin,kizMarked,dimensions:{length,width,height,weightBrutto},
  characteristics:characteristics.map(({id,value})=>({id,value})),
  sizes:sizes.map(({chrtID,techSize,wbSize,skus})=>({chrtID,techSize,wbSize,skus})),
  documents:{excludeDocuments:true,items:[]}};
}
export function contentClient(token){
 if(!token)throw Error('Missing Content access');
 let last=0;
 return async(path,body)=>{
  await wait(Math.max(0,6100-(Date.now()-last)));last=Date.now();
  const r=await fetch('https://content-api.wildberries.ru/content/v2/'+path,{method:'POST',redirect:'error',
   headers:{Authorization:token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
  if(!r.ok){
   const raw=r.headers.get('Retry-After')||r.headers.get('X-RateLimit-Retry');
   const ms=Number.isFinite(Number(raw))?Number(raw)*1000:Date.parse(raw)-Date.now();
   throw Object.assign(Error('WB HTTP '+r.status),{retryMs:ms>0?ms:0});
  }
  const data=await r.json();
  if(data.error)throw Error('WB rejected request');
  return data;
 };
}
export async function catalog(call){
 const cards=new Map();
 let cursor={limit:100};
 for(;;){
  const r=await call('get/cards/list',{settings:{cursor,filter:{withPhoto:-1},sort:{ascending:true}}});
  if(!Array.isArray(r.cards)||r.cursor?.total!==r.cards.length)throw Error('Incomplete catalog');
  for(const c of r.cards){
   if(!c.nmID||cards.has(c.nmID))throw Error('Unstable catalog');
   cards.set(c.nmID,c);
  }
  if(r.cards.length<100)return cards;
  const {nmID,updatedAt}=r.cursor;
  if(!nmID||!updatedAt)throw Error('Incomplete cursor');
  cursor={limit:100,nmID,updatedAt};
 }
}
const fingerprint=c=>createHash('sha256').update(JSON.stringify(c)).digest('hex');
export async function review(call){
 return [...(await catalog(call)).values()].map(c=>({nmID:c.nmID,sku:c.vendorCode,subject:c.subjectName,status:classify(c),version:fingerprint(c)}));
}
export async function applyReviewed(call,selected){
 if(!selected.length||selected.length>100||new Set(selected.map(x=>x.nmID)).size!==selected.length)throw Error('Invalid batch');
 const current=await catalog(call);
 const payload=selected.map(x=>{
  const c=current.get(x.nmID);
  if(x.status!=='candidate'||!c||x.version!==fingerprint(c))throw Error('Changed card');
  return updateBody(c);
 });
 await call('cards/update',payload);
 const after=await catalog(call);
 return selected.map(({nmID})=>({nmID,verified:classify(after.get(nmID))==='marked'}));
}
