import {createHash} from 'node:crypto';
import {pool} from './db.js';
import {REPORT_HISTORY_FROM} from './report-history-range.js';
export const REPORT_DAY=86400000,REPORT_MARKETS=['Kaspi','WB','WB2','Ozon'];
const HOUR=3600000,ALMATY_OFFSET=5*HOUR;
export const reportMidnight=t=>Math.floor((t+ALMATY_OFFSET)/REPORT_DAY)*REPORT_DAY-ALMATY_OFFSET;
export const REPORT_SLOT=12*HOUR;
// Slots: 09:00 and 21:00 in Almaty, independent of the Railway host timezone.
export const reportSlotAt=t=>Math.floor((t+ALMATY_OFFSET-9*HOUR)/REPORT_SLOT)*REPORT_SLOT+9*HOUR-ALMATY_OFFSET;
export const nextReportSlot=t=>reportSlotAt(t)+REPORT_SLOT;
export const recentReportRange=(end,now)=>end>reportMidnight(now)-7*REPORT_DAY;

let ready;
export function ensureBusinessReportJobs(){return ready ||= pool.query(`CREATE TABLE IF NOT EXISTS business_report_jobs (
 job_key TEXT PRIMARY KEY,market TEXT NOT NULL,range_from BIGINT NOT NULL,range_to BIGINT NOT NULL,
 priority INTEGER NOT NULL DEFAULT 0,next_at BIGINT NOT NULL DEFAULT 0,started_at BIGINT NOT NULL DEFAULT 0,
 completed_at BIGINT NOT NULL DEFAULT 0,source_revision TEXT NOT NULL DEFAULT '',last_error TEXT NOT NULL DEFAULT ''
)`).catch(e=>{ready=null;throw e})}
export async function queueBusinessReports(market,from,to,{client=pool,now=Date.now(),priority=1}={}){
 await ensureBusinessReportJobs();
 for(const m of market==='all'?REPORT_MARKETS:[market]){
  if(!REPORT_MARKETS.includes(m))continue;
  const first=priority<2?REPORT_HISTORY_FROM+Math.floor((from-REPORT_HISTORY_FROM)/(28*REPORT_DAY))*28*REPORT_DAY:from;
  for(let start=first;start<to;start+=28*REPORT_DAY){const end=Math.min(to,start+28*REPORT_DAY),due=priority<3&&recentReportRange(end,now)?Math.max(reportMidnight(now)+9*HOUR,reportSlotAt(now)):now;
   await client.query(`INSERT INTO business_report_jobs(job_key,market,range_from,range_to,priority,next_at) VALUES($1,$2,$3,$4,$5,$6)
    ON CONFLICT(job_key) DO UPDATE SET range_to=GREATEST(business_report_jobs.range_to,excluded.range_to),priority=GREATEST(business_report_jobs.priority,excluded.priority),
    next_at=CASE WHEN excluded.range_to>business_report_jobs.range_to AND business_report_jobs.priority<3 AND business_report_jobs.last_error='' THEN excluded.next_at ELSE business_report_jobs.next_at END
    WHERE excluded.range_to>business_report_jobs.range_to OR excluded.priority>business_report_jobs.priority`,[m+':'+start,m,start,end,priority,due]);
  }
 }
}
export async function wakeBusinessReportRepairs(client,now){
 const [kaspi,ozon]=await Promise.all([
  client.query("SELECT payload->'repairRevisions' AS repairs FROM kaspi_order_history_state WHERE id=1"),
  client.query("SELECT payload->'postings'->'reconciliation' AS repairs FROM ozon_fbo_cache")
 ]);
 const changes=(kaspi.rows[0]?.repairs||[]).map(repair=>({...repair,market:'Kaspi'}));
 for(const {repairs} of ozon.rows)for(const days of [repairs?.repairedDays,repairs?.recalculatedDays]){
  for(const [day,at] of Object.entries(days||{})){
   const from=Date.parse(day+'T00:00:00+05:00');
   changes.push({market:'Ozon',from,to:from+REPORT_DAY,at});
  }
 }
 const ranges=changes.map(r=>({...r,from:Number(r.from),to:Number(r.to),at:Number(r.at)}))
  .filter(r=>r.from>0&&r.to>r.from&&r.at>0&&r.at<=now);
 if(!ranges.length)return;
 await client.query(`UPDATE business_report_jobs job SET next_at=LEAST(job.next_at,$2),priority=3
  WHERE priority<3 AND EXISTS (
   SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS repair(market text,"from" bigint,"to" bigint,at bigint)
   WHERE job.market=repair.market AND job.range_from<repair."to" AND job.range_to>repair."from"
     AND GREATEST(job.started_at,job.completed_at)<repair.at
  )`,[JSON.stringify(ranges),now]);
}
export async function readBusinessPreparation(client,market,range){
 await ensureBusinessReportJobs();
 const markets=market==='all'?REPORT_MARKETS:[market],from=range.from,to=range.to;
 const [jobs,records]=await Promise.all([
  client.query('SELECT range_from,range_to,completed_at,started_at,next_at,last_error FROM business_report_jobs WHERE market=ANY($1::text[]) AND range_from<$3 AND range_to>$2',[markets,from,to]),
  client.query(`SELECT payload->>'market' AS market,(payload->'bounds'->>'start')::bigint AS start,generated_at,
   (COALESCE((payload->>'ordersReady')::boolean,false) OR NOT COALESCE((payload->>'pending')::boolean,false)) AND jsonb_array_length(COALESCE(payload->'ordersPartialMarkets','[]'::jsonb))=0 AS orders_ready,
   NOT COALESCE((payload->>'pending')::boolean,false) AND jsonb_array_length(COALESCE(payload->'summary'->'missingMarkets','[]'::jsonb))=0 AND NOT COALESCE((payload->'summary'->>'partialOzonHistory')::boolean,false) AS finance_ready
   FROM business_dashboard_cache WHERE cache_key LIKE 'base:%' AND payload->>'serverPrepared'='true' AND payload->>'market'=ANY($1::text[]) AND (payload->'bounds'->>'start')::bigint >=$2 AND (payload->'bounds'->>'start')::bigint <$3`,[markets,from,to])
 ]);
 const byDay=new Map();for(const r of records.rows){const day=byDay.get(Number(r.start))||new Map();day.set(r.market,r);byDay.set(Number(r.start),day)}
 const byMarket=markets.map(market=>({market,orders:0,finance:0}));
 for(const day of byDay.values())for(const totals of byMarket){
  const row=day.get(totals.market);
  if(row?.orders_ready)totals.orders++;
  if(row?.finance_ready)totals.finance++;
 }
 let saved=0,orders=0,finance=0;const savedDays=[],orderDays=[],financeDays=[];for(let start=from;start<to;start+=REPORT_DAY){const rows=markets.map(m=>byDay.get(start)?.get(m));if(rows.every(Boolean)){saved++;savedDays.push(start)}if(rows.every(r=>r?.orders_ready)){orders++;orderDays.push(start)}if(rows.every(r=>r?.finance_ready)){finance++;financeDays.push(start)}}
 const errors=jobs.rows.filter(j=>j.last_error),working=jobs.rows.some(j=>(!Number(j.started_at)||Number(j.started_at)>Number(j.completed_at))&&!j.last_error);
 return {serverManaged:true,from,to,total:Math.ceil((to-from)/REPORT_DAY),saved,savedDays,orders,finance,orderDays,financeDays,byMarket,status:errors.length?'retry':working?'loading':orders<Math.ceil((to-from)/REPORT_DAY)||finance<Math.ceil((to-from)/REPORT_DAY)?'waiting':'ready',
  nextAt:jobs.rows.length?Math.min(...jobs.rows.map(j=>Number(j.next_at)||0)):0,error:errors.length?'Сервер повторит расчёт автоматически':'',
  revisions:byMarket.map(({market})=>({market,hash:createHash('sha256').update(JSON.stringify(records.rows.filter(r=>r.market===market).map(r=>[Number(r.start),Number(r.generated_at)]).sort((a,b)=>a[0]-b[0]))).digest('hex')}))};
}
