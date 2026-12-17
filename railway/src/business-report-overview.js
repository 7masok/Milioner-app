import {createBusinessReportRuntime} from './business-report-runtime.js';

const DAY=86400000,OFFSET=18000000;
export function preparedOverviewRange(period,start,now=Date.now()){
 if(!['month','year'].includes(period)||!Number.isSafeInteger(start)||start<=0||start>now||(start+OFFSET)%DAY)return null;
 const d=new Date(start+OFFSET),y=d.getUTCFullYear(),m=d.getUTCMonth();
 if(d.getUTCDate()!==1||(period==='year'&&m!==0))return null;
 const from=Date.UTC(y-(period==='year'?1:0),m-(period==='month'?1:0),1)-OFFSET;
 const end=Date.UTC(y+(period==='year'?1:0),m+(period==='month'?1:0),1)-OFFSET;
 return {from,to:Math.min(end,Math.floor((now+OFFSET)/DAY)*DAY-OFFSET+DAY)};
}

// Only prepared day payloads reach this projection. Reuse the shipped reporting formulas.
export function projectPreparedOverview({period,start,days,markets,starts,now=Date.now()}){
 if(!preparedOverviewRange(period,start,now))return null;
 const market=markets.length===1?markets[0]:'all';
 return createBusinessReportRuntime({state:{settings:{reportStoreStarts:starts}},market,now}).overview({period,start,days,markets});
}
