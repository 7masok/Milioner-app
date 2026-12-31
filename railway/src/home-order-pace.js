// Read-only year-to-date-time baseline from already prepared order events.
// Missing or unfinished days are never counted as zero.
export const PACE_DAY=86400000,PACE_DAYS=365,PACE_MINUTES=1440;
const OFFSET=18000000;
export const paceMidnight=now=>Math.floor((now+OFFSET)/PACE_DAY)*PACE_DAY-OFFSET;
export function paceMarkets(value,allowed){
 const out=String(value||'').split(',').filter(Boolean);
 return out.length&&out.every(x=>allowed.includes(x))&&new Set(out).size===out.length?out:null;
}
export function paceDayPart(part,market,today,{amountComparable=true}={}){
 const opening=Date.parse((part?.starts?.[market]||'')+'T00:00:00+05:00');
 const source=new Map((part?.days||[]).map(row=>[row.day?.bounds?.start,row]));
 const days=[];
 for(let day=today-PACE_DAYS*PACE_DAY;day<today;day+=PACE_DAY){
  if(Number.isFinite(opening)&&day+PACE_DAY<=opening){days.push([day,[]]);continue}
  const row=source.get(day),d=row?.day;
  if(!d||row.generatedAt<day+PACE_DAY||d.bounds?.end!==day+PACE_DAY||d.ordersReady!==true||d.ordersPartialMarkets?.length||d.beforeOpening||!Array.isArray(d.events))continue;
  const minutes=new Map();let qty=0,amount=0,valid=true;
  for(const e of d.events){
   if(!Array.isArray(e)||!Number.isFinite(e[0])||e[0]<day||e[0]>=day+PACE_DAY||!Number.isFinite(e[1])||e[1]<0||!Number.isFinite(e[2])||e[2]<0){valid=false;break}
   const i=Math.floor((e[0]-day)/60000),v=minutes.get(i)||[i,0,0];v[1]+=e[2];v[2]+=e[1];minutes.set(i,v);qty+=e[2];amount+=e[1];
  }
  if(!valid||!Number.isFinite(d.orders?.qty)||!Number.isFinite(d.orders?.amount)||Math.abs(qty-d.orders.qty)>1e-6||Math.abs(amount-d.orders.amount)>.01)continue;
  days.push([day,[...minutes.values()].map(([i,q,a])=>[i,q,amountComparable||q===0?a:null])]);
 }
 return {market,today,days};
}
export function paceCurve(parts,markets,today){
 const expected=today-PACE_DAYS*PACE_DAY;
 const maps=parts.map(part=>new Map(part?.today===today?part.days:[]));
 const qty=new Array(PACE_MINUTES).fill(0),amount=new Array(PACE_MINUTES).fill(0);
 let days=0,amountKnown=true;
 const year={days:0,qty:0,amount:0,amountPartial:false};
 for(let day=expected;day<today;day+=PACE_DAY){
  if(maps.length!==markets.length||!maps.length||!maps.every(map=>map.has(day)))continue;
  days++;
  const inYear=day>expected;if(inYear)year.days++;
  for(const map of maps)for(const [minute,q,a] of map.get(day)){
   qty[minute]+=q;if(a===null)amountKnown=false;else amount[minute]+=a;
   if(inYear){year.qty+=q;if(a===null)year.amountPartial=true;else year.amount+=a;}
  }
 }
 for(let i=1;i<PACE_MINUTES;i++){qty[i]+=qty[i-1];amount[i]+=amount[i-1]}
 return {ok:true,today,markets,days,expectedDays:PACE_DAYS,year,qty:days?qty.map(x=>x/days):null,amount:days&&amountKnown?amount.map(x=>x/days):null};
}
