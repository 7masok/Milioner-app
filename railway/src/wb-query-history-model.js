const DAY=86400000;
export function queryDay(now=Date.now()) {return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Almaty',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(now));}
export function shiftDay(day,n){return new Date(Date.parse(day+'T00:00:00Z')+n*DAY).toISOString().slice(0,10);}
export function queryRule(value={}){
 const basis=value.basis??'views',minSamples=Number(value.minSamples??100),minCartPercent=Number(value.minCartPercent??1);
 const clickMinViews=Number(value.clickMinViews??100),minClickPercent=Number(value.minClickPercent??1);
 const validCount=n=>Number.isSafeInteger(n)&&n>=1&&n<=10000000;
 const immunityViews=value.immunityViews??1000;
 if(!validCount(immunityViews))throw Object.assign(Error('Иммунитет от 1 до 10 000 000 показов'),{status:400});
 if(value.mode==='counts'){
  if(![value.clickMinViews,value.minSamples].every(validCount)||![value.minClicks,value.minCarts].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=10000000))
   throw Object.assign(Error('Показы от 1, клики и корзины от 0. Только целые числа до 10 000 000.'),{status:400});
  return {immunityViews,mode:'counts',basis:'views',clickMinViews,minSamples,minClicks:value.minClicks,minCarts:value.minCarts,autoExclude:value.autoExclude===true};
 }
 const validPercent=n=>Number.isFinite(n)&&n>=0&&n<=100;
 if(!['views','clicks'].includes(basis)||!validCount(minSamples)||!validPercent(minCartPercent)||!validCount(clickMinViews)||!validPercent(minClickPercent))throw Object.assign(Error('Пороги количества — целые числа от 1 до 10 000 000. Проценты — от 0 до 100.'),{status:400});
 return {immunityViews,basis,minSamples,minCartPercent,clickEnabled:value.clickEnabled===true,clickMinViews,minClickPercent,autoExclude:value.autoExclude===true};
}
// Merge only the fields supplied by a mass edit. Legacy percentages are not
// silently translated into count-per-completed-block thresholds.
export function patchBulkQueryRule(current,patch){
 const error=message=>Object.assign(Error(message),{status:400});
 const countKeys=['clickMinViews','minClicks','minSamples','minCarts'];
 const allowedKeys=[...countKeys,'immunityViews','autoExclude'];
 if(!patch||typeof patch!=='object'||Array.isArray(patch)||!Object.keys(patch).length||Object.keys(patch).some(k=>!allowedKeys.includes(k)))throw error('Укажите настройки запросов.');
 for(const [key,value] of Object.entries(patch)){
  if(key==='autoExclude'){if(typeof value!=='boolean')throw error('Неверная настройка автоисключения.');continue;}
  const min=['minClicks','minCarts'].includes(key)?0:1;
  if(!Number.isSafeInteger(value)||value<min||value>10000000)throw error('Проверьте целые пороги запросов.');
 }
 const rule=queryRule(current);
 const countEdit=countKeys.some(k=>Object.hasOwn(patch,k));
 if(rule.mode!=='counts'&&countEdit){
  if(!countKeys.every(k=>Object.hasOwn(patch,k)))throw error('Для кампании со старыми процентными порогами укажите все четыре поля кликов и корзин.');
  return queryRule({...rule,...patch,mode:'counts',basis:'views'});
 }
 return queryRule({...rule,...patch});
}
export function queryVerdict(row,rule){
 if(!(row.orders>0||row.orderCount>0))return evaluate(row,rule);
 if(row.views==null||row.orderViews==null||row.orders!==row.orderCount||row.views<row.orderViews)
   return {state:'unknown'};
 const views=row.views-row.orderViews,remaining=(rule.immunityViews??1000)-views;
 const delta=(value,base)=>value==null||base==null||value<base?null:value-base;
 const verdict=evaluate({views,clicks:delta(row.clicks,row.orderClicks),cartAdds:delta(row.cartAdds,row.orderCarts)},rule);
 return {...verdict,...(remaining>0?{state:'immune',remaining}:{}),sinceOrder:views};
}
function evaluate(row,rule){
 const samples=row[rule.basis]??null,carts=row.cartAdds;
 const percent=samples>0&&carts!=null?Number(carts)/samples*100:null;
 const clickPercent=row.views>0&&row.clicks!=null?Number(row.clicks)/row.views*100:null;
 if(rule.mode==='counts'){
  const checks=[[rule.clickMinViews,rule.minClicks,row.clicks,'poorClicks'],[rule.minSamples,rule.minCarts,carts,'poor']].filter(x=>x[1]>0);
  // Count-mode minima apply to every completed block of impressions.
  // A partial block does not increase the minimum (1/200: 399→1, 400→2).
  const failed=checks.find(([v,min,count])=>samples>=v&&count!=null&&count<Math.floor(samples/v)*min);
  const nextAt=checks.filter(([v])=>v>samples).sort((a,b)=>a[0]-b[0])[0]?.[0];
  const state=failed?failed[3]:samples==null||!checks.length?'unknown':nextAt?'collecting':checks.some(x=>x[2]==null)?'unknown':'good';
  return {state,percent,samples,clickPercent,nextAt};
 }
 let state='unknown';
 if(rule.clickEnabled&&row.views>=rule.clickMinViews&&clickPercent!=null&&clickPercent<rule.minClickPercent)state='poorClicks';
 else if(samples!=null&&carts!=null)state=samples<rule.minSamples?'collecting':percent<rule.minCartPercent?'poor':'good';
 return {state,percent,samples,clickPercent};
}
export function canAutoExclude(row,rule){
 if(!rule.autoExclude||row.orders==null)return false;
 return ['poor','poorClicks'].includes(queryVerdict(row,rule).state);
}
// Stable, disjoint 7-day segments remain short enough to refresh inside the WB horizon.
export function queryWindows(first,today){
 const out=[];let from=first;
 while(from<=today){const end=shiftDay(from,6);out.push({from,to:end<today?end:today});from=shiftDay(end,1);}
 return out;
}
export function normalizeQueryStats(data,campaignId,nmId){
 if(!data||!Array.isArray(data.stats))throw Error('WB вернул неизвестный формат статистики запросов');
 const records=data.stats.filter(x=>Number(x.advert_id)===Number(campaignId)&&Number(x.nm_id)===Number(nmId));
 if(records.length!==1)throw Error('WB не вернул однозначную группу запросов для кампании и артикула');
 const rows=records[0]?.stats??[];if(!Array.isArray(rows))throw Error('WB вернул неизвестный список запросов');
 const seen=new Set(),number=(v,integer=true)=>{if(v===null||v===undefined)return null;const n=Number(v);if(!Number.isFinite(n)||n<0||(integer&&!Number.isSafeInteger(n)))throw Error('Некорректный счётчик WB');return n;};
 return rows.map(x=>{const query=String(x.norm_query??'').trim();if(!query||query.length>2000||seen.has(query))throw Error('Некорректный или повторный запрос WB');seen.add(query);return {query,views:number(x.views),clicks:number(x.clicks),cartAdds:number(x.atbs),orders:number(x.orders),spend:number(x.spend,false),currency:String(x.currency??'')};});
}

// CPC requires WB's daily query endpoint. Aggregate only the exact campaign/item
// and requested disjoint segment; never mix duplicate days or unknown currency.
export function normalizeDailyQueryStats(data,campaignId,nmId,from,to){
 if(!Array.isArray(data?.items))throw Error('WB не подтвердил дневную статистику запросов');
 const groups=data.items.filter(x=>Number(x.advertId)===Number(campaignId)&&Number(x.nmId)===Number(nmId));
 if(groups.length!==1||!Array.isArray(groups[0].dailyStats))throw Error('WB не вернул однозначную дневную группу запросов');
 const seen=new Set(),totals=new Map();
 for(const item of groups[0].dailyStats){
  const date=String(item.date||'').slice(0,10),stat=item.stat;
  if(!stat||!/^\d{4}-\d{2}-\d{2}$/.test(date)||date<from||date>to)throw Error('Некорректная дата запроса WB');
  const row=normalizeQueryStats({stats:[{advert_id:campaignId,nm_id:nmId,stats:[{...stat,norm_query:stat.normQuery,spend:stat.currency?stat.spend:null}]}]},campaignId,nmId)[0];
  const key=date+'|'+row.query;if(seen.has(key))throw Error('Повтор дневного запроса WB');seen.add(key);
  const old=totals.get(row.query);if(!old){totals.set(row.query,row);continue;}
  for(const k of ['views','clicks','cartAdds','orders','spend'])old[k]=old[k]==null||row[k]==null?null:old[k]+row[k];
  if(old.currency!==row.currency){old.currency='';old.spend=null;}
 }
 return [...totals.values()];
}
