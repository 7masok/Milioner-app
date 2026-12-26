// One dedicated campaign per cabinet and article. Never adopt an unrelated advert.
export const campaignName=(p,n)=>[...String(p?.sku||'').trim()].slice(0,100).join('')||'Цена · '+n;
export function bounds(input){
 const cents=v=>typeof v==='number'&&Number.isFinite(v)&&v>0&&v<=1e7&&Math.abs(v*100-Math.round(v*100))<1e-5?Math.round(v*100):0;
 const lo=cents(input?.min),hi=cents(input?.max);
 if(!lo||hi<lo||typeof input.enabled!=='boolean')throw Object.assign(Error('Укажите диапазон цен от и до в рублях'),{status:400});
 return {lo,hi,enabled:input.enabled};
}
// Percent bounds are stored separately so existing ruble rules never change
// their meaning until explicitly saved as a discount range.
function discountPercentBounds(input){
 const bps=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=99&&Math.abs(v*100-Math.round(v*100))<1e-5?Math.round(v*100):null;
 const discountLo=bps(input?.discountMin),discountHi=bps(input?.discountMax);
 if(discountLo===null||discountHi===null||discountLo>discountHi||input.enabled!==true)
   throw Object.assign(Error('Укажите диапазон скидки от 0 до 99%'),{status:400});
 return {discountLo,discountHi};
}
export function discountBounds(input,p){
 const {discountLo,discountHi}=discountPercentBounds(input);
 const base=Number(p?.price),baseMax=Number(p?.priceMax||base);
 if(!Number.isFinite(base)||base<=0||!Number.isFinite(baseMax)||baseMax<base||baseMax>1e7)
   throw Object.assign(Error('Нет базовой цены WB для диапазона'),{status:400});
 // Retain ruble compatibility for older clients; the worker uses percent bounds.
 const lo=Math.max(1,Math.round(base*(10000-discountHi)/100));
 const hi=Math.max(lo,Math.round(baseMax*(10000-discountLo)/100));
 return {lo,hi,discountLo,discountHi};
}
export function discountProjection(r,p){
 if(r?.discount_lo!=null&&r?.discount_hi!=null)return {discountMin:Number(r.discount_lo)/100,discountMax:Number(r.discount_hi)/100,legacyRange:false};
 if(!r||!(Number(r.lo)>0)||!(Number(r.hi)>=Number(r.lo)))return {discountMin:null,discountMax:null,legacyRange:false};
 const base=Number(p?.price),baseMax=Number(p?.priceMax||base);
 if(!Number.isFinite(base)||base<=0||!Number.isFinite(baseMax)||baseMax<base)return {discountMin:null,discountMax:null,legacyRange:true};
 // All sizes must have fitted the legacy ruble range. Round inward; if no
 // representable discount fits, let the owner choose rather than invent a rule.
 const lo=Math.max(0,Math.ceil(10000-Number(r.hi)*100/baseMax-1e-8));
 const hi=Math.min(9900,Math.floor(10000-Number(r.lo)*100/base+1e-8));
 return lo<=hi?{discountMin:lo/100,discountMax:hi/100,legacyRange:true}:{discountMin:null,discountMax:null,legacyRange:true};
}
export function priceReason(r,p,at){
 if(!r.enabled)return 'Выключено';
 if(!p||p.currency!=='RUB'||!(p.finalPrice>0)||!(Number(at)>Date.now()-70*60000))return 'Нет свежей цены WB';
 if(r.discount_lo!=null||r.discount_hi!=null){
   if(r.discount_lo==null||r.discount_hi==null||typeof p.discount!=='number'||!Number.isFinite(p.discount)||p.discount<0||p.discount>99||!(p.price>0))return 'Нет свежей цены WB';
   const discount=Math.round(p.discount*100);
   return discount>=Number(r.discount_lo)&&discount<=Number(r.discount_hi)?'':'Цена вне диапазона';
 }
 const min=Math.round(p.finalPrice*100),max=Math.round((p.finalPriceMax||p.finalPrice)*100);
 return min>=r.lo&&max<=r.hi?'':'Цена вне диапазона';
}
// Read range presence from the same persisted rules used by the controller.
// Missing table means no rules yet; a transient DB failure is unknown, not all missing.
export async function decorateWbPriceRangeRows(db,market,rows){
 if(!rows.length)return rows;
 let configured;
 try{
   const result=await db.query('SELECT nm FROM wb_price_ads WHERE market=$1 AND enabled AND lo>0 AND hi>=lo',[market]);
   configured=new Set(result.rows.map(row=>String(row.nm)));
 }catch(error){
   if(error?.code==='42P01')configured=new Set();
   else return rows.map(row=>({...row,priceRangeEnabled:null}));
 }
 return rows.map(row=>({...row,priceRangeEnabled:row.remoteId==null||row.remoteId===''?null:configured.has(String(row.remoteId))}));
}
export async function setMinimum(call,id,nm){
 const data=await call('/api/advert/v1/bids/min','POST',{advert_id:id,nm_ids:[nm],payment_type:'cpm',placement_types:['combined']});
 const bid=data?.bids?.find(b=>Number(b.nm_id)===nm)?.bids?.find(b=>b.type==='combined');
 if(!Number.isSafeInteger(bid?.value)||bid.value<=0)throw Error('WB не вернул минимум ставки');
 await call('/api/advert/v1/bids','PATCH',{bids:[{advert_id:id,nm_bids:[{nm_id:nm,bid_kopecks:bid.value,placement:'combined'}]}]});
 return bid.value/100+' '+(bid.currency||'');
}
export async function manualBids(call,id,nm){
 const data=await call('/api/advert/v1/bids/min','POST',{advert_id:id,nm_ids:[nm],payment_type:'cpm',placement_types:['search','recommendation']});
 const values=data?.bids?.find(b=>Number(b.nm_id)===nm)?.bids;
 const bids=['search','recommendations'].map(placement=>{
   const bid=values?.find(b=>b.type===placement||(placement==='recommendations'&&b.type==='recommendation'));
   if(!Number.isSafeInteger(bid?.value)||bid.value<=0||!bid.currency)throw Error('Нет минимума WB для обеих зон');
   return {nm_id:nm,bid_kopecks:bid.value,placement,currency:bid.currency};
 });
 if(bids[0].currency!==bids[1].currency)throw Error('Разные валюты ставок WB');
 const result=await call('/api/advert/v1/bids','PATCH',{bids:[{advert_id:id,nm_bids:bids.map(({currency,...b})=>b)}]});
 const saved=result?.bids?.find(b=>Number(b.advert_id)===id)?.nm_bids;
 if(!bids.every(b=>saved?.some(v=>Number(v.nm_id)===nm&&v.placement===b.placement&&v.bid_kopecks===b.bid_kopecks)))throw Error('WB не подтвердил обе минимальные ставки');
 return {currency:bids[0].currency,label:'Поиск '+bids[0].bid_kopecks/100+' · рекомендации '+bids[1].bid_kopecks/100+' '+bids[0].currency};
}
const refused=note=>/creating CPM campaigns with unified bid is not available/i.test(note||'');
const rejection='WB отклонил создание кампании с единой ставкой за показы. Автоповтор отключён.';
// An old binding can be retired explicitly if the fresh, complete list of
// manageable WB campaigns no longer contains its ID. An error or stale list
// is not evidence of retirement; a still-running local rule is never eligible.
export function absentFromManageableList(snapshot,id,now=Date.now()){
 const at=Number(snapshot?.listAt);
 return Number.isSafeInteger(id)&&id>0&&at>now-70*60000&&at<=now&&
   !snapshot?.listDelay?.message&&Array.isArray(snapshot?.campaigns)&&
   !snapshot.campaigns.some(c=>Number(c.id)===id);
}
export function priceAds({db,api,check,status,profile,choices=async()=>[],states=async()=>new Map(),absentBinding=async()=>false}){
 let ready;
 async function query(sql,args){
   ready??=db.query(`CREATE TABLE IF NOT EXISTS wb_price_ads(
    market text,nm bigint,lo integer,hi integer,enabled boolean,cid bigint,creating boolean default false,
    running boolean default false,bid text default '',note text default '',retry bigint default 0,
    PRIMARY KEY(market,nm), UNIQUE(market,cid))`).then(()=>db.query(`ALTER TABLE wb_price_ads ADD COLUMN IF NOT EXISTS manual_cpm boolean DEFAULT false, ADD COLUMN IF NOT EXISTS funding text DEFAULT '', ADD COLUMN IF NOT EXISTS discount_lo integer, ADD COLUMN IF NOT EXISTS discount_hi integer`)).catch(e=>{ready=null;throw e});
   await ready;
   return (await db.query(sql,args)).rows;
 }
 const records=m=>query('SELECT * FROM wb_price_ads WHERE market=$1',[m]);
 const managed=async(m,id)=>(await query('SELECT 1 FROM wb_price_ads WHERE market=$1 AND cid=$2',[m,id])).length>0;
 const read=async(m,n)=>(await query('SELECT *,xmin::text AS version FROM wb_price_ads WHERE market=$1 AND nm=$2',[m,n]))[0];
 async function prices(m){
   const [row]=await query('SELECT payload,fetched_at FROM wb_price_snapshots WHERE market=$1',[m]);
   return {at:row?.fetched_at,items:new Map((row?.payload?.rows||[]).map(p=>[Number(p.remoteId),p]))};
 }
 // Read-only projection for the campaign list, using the same seller-price
 // snapshot and inclusive bounds as the controller. Never call WB here.
 async function displayStatuses(m){
   const rows=(await records(m)).filter(r=>r.enabled&&Number(r.cid)>0);
   if(!rows.length)return new Map();
   const {items,at}=await prices(m);
   return new Map(rows.map(r=>[Number(r.cid),{
     enabled:true,reason:priceReason(r,items.get(Number(r.nm)),at),
     running:!!r.running,note:String(r.note||''),...(Number(r.retry)>Date.now()&&String(r.note||'').startsWith('Пауза не подтверждена')?{retryAt:Number(r.retry)}:{})
   }]));
 }
 const duplicateKey=list=>list.map(c=>c.id).sort((a,b)=>a-b).join(',');
 async function replaceable(m,r,list){
   const id=Number(r?.cid);
   if(!list||!id||r.running||r.creating)return false;
   const observed=list.find(c=>c.id===id);
   return observed?!observed.active:await absentBinding(m,id);
 }
 async function apply(r,p,at,confirmed,observedStatus){
   const m=r.market,n=Number(r.nm),args=[m,n];
   const update=(sql,...values)=>query('UPDATE wb_price_ads SET '+sql+' WHERE market=$1 AND nm=$2',args.concat(values));
   const call=(path,method='GET',body)=>api(m,path,method,body);
   let id=Number(r.cid);
   const reason=priceReason(r,p,at);
   // WB can be started outside Warehouse. Treat its observed active status as
   // running even when our persisted flag is false. Never start it twice.
   const observedActive=Number(observedStatus)===9;
   const running=Boolean(r.running)||observedActive;
   if(Number(r.retry)>Date.now()&&!(reason&&running&&!String(r.note||'').startsWith('Пауза')))return;
   try{
     if(!id&&r.enabled){
       if(refused(r.note)){
         await update('enabled=false,creating=false,retry=0');return;
       }
       if(r.creating)return;
       const duplicate=duplicateKey(await choices(m,n));
       if(duplicate&&duplicate!==confirmed){
         await update('enabled=false,retry=0,note=$3','Уже есть реклама. Выберите кампанию или подтвердите создание новой.');
         return;
       }
       const claimed=await query('UPDATE wb_price_ads SET creating=true,note=$3 WHERE market=$1 AND nm=$2 AND NOT creating AND cid IS NULL AND enabled RETURNING nm',[m,n,'Ожидаем подтверждения создания от WB']);
       if(!claimed.length)return;
       try{
         id=Number(await call('/adv/v2/seacat/save-ad','POST',{name:campaignName(p,n),nms:[n],bid_type:r.manual_cpm?'manual':'unified',payment_type:'cpm',...(r.manual_cpm?{placement_types:['search','recommendations']}:{})}));
         if(!Number.isSafeInteger(id)||id<=0)throw Error('WB не подтвердил номер кампании');
       }catch(e){
         if(r.manual_cpm&&[400,401,403].includes(e.status)){
           await update('enabled=false,creating=false,retry=0,note=$3',String(e.message).slice(0,240));return;
         }
         if(refused(e.message)){
           await update('enabled=false,creating=false,retry=0,note=$3',String(e.message).slice(0,300));return;
         }
         if([400,401,403,429].includes(e.status))await update('creating=false');
         else throw Error('Создание не подтверждено. Проверьте «Рекламу». Повтор заблокирован от дублей');
         throw e;
       }
       await update('cid=$3,creating=false',id);
     }
     if(reason){
       if(id&&running){
         await call('/adv/v0/pause?id='+id);
         await update('running=false,retry=0');
         await status(m,id,11);
         console.info('WB price ads pause confirmed',m,id,reason);
       }
       if(reason!==r.note)await update('note=$3',reason);
       return;
     }
     if(running){
       if(observedActive&&!r.running)await update("running=true,note='Запущена',retry=0");
       return;
     }
     const blocked=await check(m,id,n,p);
     if(blocked){if(blocked!==r.note)await update('note=$3',blocked);return;}
     const manual=r.manual_cpm?await manualBids(call,id,n):null;
     const bid=manual?.label||await setMinimum(call,id,n);
     const latest=await read(m,n),current=await prices(m);
     if(priceReason(latest,current.items.get(n),current.at))return;
     if(manual){
       if(latest.funding?.startsWith('Проверить'))throw Error('Проверьте пополнение в WB. Повтор отключён');
       await update('bid=$3',bid);
       const budget=await call('/api/advert/v2/budget','POST',{advertIds:[id]});
       const available=budget?.adverts?.find(a=>Number(a.advertId)===id);
       if(available?.currency!==manual.currency||!Number.isFinite(available.total))throw Error('WB не подтвердил бюджет');
       if(available.total<=0){
         await update("note=$3,retry=$4",'Ожидаем ручного пополнения в WB',Date.now()+300000);
         return;
       }
     }
     const refreshed=await prices(m),currentRule=await read(m,n);
     if(!currentRule||Number(currentRule.cid)!==id||priceReason(currentRule,refreshed.items.get(n),refreshed.at)||await check(m,id,n,p))return;
     await call('/adv/v0/start?id='+id);
     await update("running=true,bid=$3,note='Запущена',retry=0",bid);
     await status(m,id,9);
   }catch(e){
     const note=e.status===429?'Лимит WB · повтор автоматически':String(e.message).slice(0,180);
     const retryAt=Number(e.retryAt)||Date.now()+900000;
     await update('note=$3,retry=$4',reason&&running?'Пауза не подтверждена · '+note:note,retryAt);
     if(reason&&running)console.warn('WB price ads pause pending',m,id,Number(e.status)||0,new Date(retryAt).toISOString());
   }
 }
 const jobs=new Map();
 function serial(m,fn){
   const job=(jobs.get(m)||Promise.resolve()).catch(()=>{}).then(fn);
   jobs.set(m,job);return job;
 }
 const run=m=>serial(m,async()=>{
   const rows=(await records(m)).filter(r=>r.enabled||r.running);
   if(!rows.length)return;
   const [{items,at},observed]=await Promise.all([prices(m),states(m)]);
   const running=r=>Boolean(r.running)||Number(observed.get(Number(r.cid)))===9;
   for(const row of rows.sort((a,b)=>Number(running(b))-Number(running(a))))await apply(row,items.get(Number(row.nm)),at,undefined,observed.get(Number(row.cid)));
 });
 // Bulk edits existing, enabled, bound rules only. No automatic creation,
 // rebind, activation, or extra WB calls; the regular controller applies them.
 async function handleBulk(req,res){
   const m=req.params.market,body=req.body||{};
   const invalid=message=>Object.assign(Error(message),{status:400});
   if(!['WB','WB2'].includes(m)||profile==='WB3'&&m!=='WB')throw invalid('Проверьте магазин');
   if(body.confirm!==true||!Array.isArray(body.remoteIds)||!body.remoteIds.length||body.remoteIds.length>5000)
     throw invalid('Выберите товары и подтвердите изменение диапазона');
   const ids=[...new Set(body.remoteIds.map(id=>(typeof id==='string'&&/^\d+$/.test(id)||typeof id==='number')?Number(id):NaN))];
   if(ids.some(n=>!Number.isSafeInteger(n)||n<=0))throw invalid('Проверьте артикулы');
   const input={enabled:true,discountMin:body.discountMin,discountMax:body.discountMax};
   const {discountLo,discountHi}=discountPercentBounds(input);
   return serial(m,async()=>{
     const [{items},rows]=await Promise.all([prices(m),records(m)]);
     const existing=new Map(rows.map(r=>[Number(r.nm),r]));
     const candidates=[],skipped=[];
     for(const n of ids){
       const r=existing.get(n),p=items.get(n);
       if(!r?.enabled||!(Number(r.cid)>0)||r.creating){skipped.push({remoteId:String(n),reason:'Нет настроенного диапазона рекламы'});continue;}
       if(!p||p.currency!=='RUB'){skipped.push({remoteId:String(n),reason:'Нет цены WB в рублях'});continue;}
       try{const {lo,hi}=discountBounds(input,p);candidates.push({n,lo,hi,cid:Number(r.cid)});}
       catch(error){skipped.push({remoteId:String(n),reason:error.message});}
     }
     const changed=candidates.length?await query(`UPDATE wb_price_ads AS a
       SET lo=v.lo,hi=v.hi,discount_lo=$2,discount_hi=$3,retry=0
       FROM unnest($4::bigint[],$5::integer[],$6::integer[],$7::bigint[]) AS v(nm,lo,hi,cid)
       WHERE a.market=$1 AND a.nm=v.nm AND a.cid=v.cid AND a.enabled AND NOT a.creating
       RETURNING a.nm`,[m,discountLo,discountHi,candidates.map(v=>v.n),candidates.map(v=>v.lo),candidates.map(v=>v.hi),candidates.map(v=>v.cid)]):[];
     const applied=changed.map(r=>String(r.nm)),done=new Set(applied);
     for(const v of candidates)if(!done.has(String(v.n)))skipped.push({remoteId:String(v.n),reason:'Настройка изменилась. Проверьте карточку'});
     return res.json({ok:true,applied,skipped});
   });
 }
 async function handle(req,res){
   const m=req.params.market,n=Number(req.params.nm);
   if(!['WB','WB2'].includes(m)||profile==='WB3'&&m!=='WB'||!Number.isSafeInteger(n)||n<=0)return res.status(400).json({error:'Проверьте магазин и артикул'});
   if(req.method==='PUT'&&req.body?.renameToSku===true)return serial(m,async()=>{
     const row=await read(m,n),product=(await prices(m)).items.get(n);
     const id=Number(row?.cid),name=campaignName(product,n);
     if(!Number.isSafeInteger(id)||id<=0||req.body.id!==id||!product?.sku?.trim()||req.body.name!==name)
       throw Object.assign(Error('Проверьте артикул и номер кампании'),{status:409});
     await api(m,'/adv/v0/rename','POST',{advertId:id,name});
     return res.json({ok:true,id,name});
   });
   if(req.method==='PUT')await serial(m,async()=>{
     const {items,at}=await prices(m),p=items.get(n);
     if(req.body.enabled===true&&(!p||p.currency!=='RUB'))throw Object.assign(Error('Нет цены WB в рублях'),{status:400});
     if(req.body.enabled===false){
       await query('UPDATE wb_price_ads SET enabled=false,retry=0 WHERE market=$1 AND nm=$2',[m,n]);
     }else{
       const percent=Object.hasOwn(req.body,'discountMin')||Object.hasOwn(req.body,'discountMax');
       const {lo,hi,discountLo=null,discountHi=null}=percent?discountBounds(req.body,p):bounds(req.body);
       const current=await read(m,n);
       if(!current?.cid&&req.body.campaignId==null&&!current?.creating){
         const duplicates=duplicateKey(await choices(m,n));
         if(duplicates&&(req.body.retryVersion!=null||duplicates!==req.body.confirmDuplicate))
           throw Object.assign(Error('У товара уже есть реклама. Обновите список и подтвердите выбор.'),{status:409});
       }
       if(req.body.manualCpm===true){
         if(current?.cid||current?.creating||current?.enabled||req.body.campaignId!=null||
             (current?.version||null)!==req.body.version)throw Object.assign(Error('Обновите статус кампании'),{status:409});
         const changed=await query(`INSERT INTO wb_price_ads AS a(market,nm,lo,hi,enabled,manual_cpm,discount_lo,discount_hi) VALUES($1,$2,$3,$4,true,true,$6,$7)
           ON CONFLICT(market,nm) DO UPDATE SET enabled=true,manual_cpm=true,lo=$3,hi=$4,discount_lo=$6,discount_hi=$7,note='',retry=0
           WHERE a.xmin::text=$5 AND a.cid IS NULL AND NOT a.creating AND NOT a.enabled RETURNING nm`,[m,n,lo,hi,req.body.version,discountLo,discountHi]);
         if(!changed.length)throw Object.assign(Error('Обновите карточку'),{status:409});
       }else if(req.body.campaignId!=null){
         const id=Number(req.body.campaignId);
         const list=await choices(m,n),target=list.find(c=>c.id===id&&!c.blocked);
         const old=Number(current?.cid);
         if(current?.creating||!Number.isSafeInteger(id)||id<=0||!target||await managed(m,id))
           throw Object.assign(Error('Кампания недоступна для привязки. Обновите список.'),{status:409});
         if(old&&(req.body.replaceId!==old||req.body.version!==current.version||
           !await replaceable(m,current,list)))
           throw Object.assign(Error('Проверьте статус старой кампании. Для замены она должна быть остановлена в WB.'),{status:409});
         const bound=await query(`INSERT INTO wb_price_ads AS a(market,nm,lo,hi,enabled,cid,manual_cpm,running,note,discount_lo,discount_hi)
          VALUES($1,$2,$3,$4,true,$5,$6,$7,CASE WHEN $7 THEN 'Запущена' ELSE '' END,$10,$11)
          ON CONFLICT(market,nm) DO UPDATE SET enabled=true,cid=$5,lo=$3,hi=$4,discount_lo=$10,discount_hi=$11,note=excluded.note,retry=0,
            manual_cpm=$6,running=$7,bid='',funding=''
          WHERE NOT a.creating AND (a.cid IS NULL AND $8::bigint IS NULL OR
            a.cid=$8 AND a.xmin::text=$9 AND NOT a.running) RETURNING cid`,
          [m,n,lo,hi,id,!!target.manual,!!target.active,old||null,current?.version||null,discountLo,discountHi]);
         if(!bound.length)throw Object.assign(Error('Кампания уже привязана'),{status:409});
       }else if(req.body.retryVersion!=null){
         if(!refused(current?.note)||current.version!==req.body.retryVersion||
            current.cid||current.creating||current.enabled||(await choices(m,n)).length)
           throw Object.assign(Error('Обновите статус и проверьте доступные кампании WB'),{status:409});
         const changed=await query(`UPDATE wb_price_ads SET enabled=true,lo=$3,hi=$4,discount_lo=$6,discount_hi=$7,note='',retry=0
           WHERE market=$1 AND nm=$2 AND xmin::text=$5 AND cid IS NULL AND NOT creating AND NOT enabled RETURNING nm`,
           [m,n,lo,hi,current.version,discountLo,discountHi]);
         if(!changed.length)throw Object.assign(Error('Статус изменился. Обновите карточку'),{status:409});
       }else{
       if(!current?.cid&&refused(current?.note))throw Object.assign(Error(rejection),{status:409});
       await query(`INSERT INTO wb_price_ads(market,nm,lo,hi,enabled,discount_lo,discount_hi) VALUES($1,$2,$3,$4,true,$5,$6)
         ON CONFLICT(market,nm) DO UPDATE SET enabled=true,lo=$3,hi=$4,discount_lo=$5,discount_hi=$6,retry=0`,[m,n,lo,hi,discountLo,discountHi]);
       }
     }
     const row=await read(m,n);
     if(row)await apply(row,p,at,req.body.confirmDuplicate,(await states(m)).get(Number(row.cid)));
   });
   const r=await read(m,n);
   const blocked=!r?.cid&&refused(r?.note);
   const list=r?.creating?[]:await choices(m,n).catch(()=>null);
   const available=(list||[]).filter(c=>!c.blocked&&c.id!==Number(r?.cid));
   const unavailable=(list||[]).filter(c=>c.blocked&&c.id!==Number(r?.cid)).map(c=>'№ '+c.id+' · '+c.blocked);
   const duplicate=!r?.cid&&list?duplicateKey(list):'';
   const canReplace=await replaceable(m,r,list).catch(()=>false);
   const projection=discountProjection(r,r?.discount_lo==null&&r?.lo!=null?(await prices(m)).items.get(n):undefined);
   res.json({ok:true,...projection,unavailable,duplicate,canReplace,listUnavailable:!list,manual:!!r?.manual_cpm,version:r?.version||null,creating:!!r?.creating,funding:r?.funding,blocked,retryVersion:blocked&&!r.creating&&!r.enabled?r.version:null,available,enabled:!blocked&&!!r?.enabled,min:r?.lo/100||null,max:r?.hi/100||null,id:r?.cid,bid:r?.bid,note:blocked?rejection:r?.note,running:r?.running});
 }
 async function paused(m,id){
   await query("UPDATE wb_price_ads SET running=false,note='Пауза',retry=0 WHERE market=$1 AND cid=$2 AND running",[m,id]);
 }
 return {handle,handleBulk,managed,records,run,paused,displayStatuses};
}
