import test from 'node:test';
import assert from 'node:assert/strict';
import {preparedOverviewRange} from '../src/business-report-overview.js';
import {preparedOverviewResponse} from '../src/business-dashboard-cache.js';
import {createBusinessReportRuntime} from '../src/business-report-runtime.js';
import {reportRefreshDelay} from '../src/business-report-worker.js';
const day=86400000,at=(s)=>Date.parse(s+'T00:00:00+05:00');
const start=at('2026-12-01'),now=at('2026-12-18'),year=at('2026-01-01');
async function sourceDay(from=start){
 const order={id:'a',status:'COMPLETED',creationDate:from,completionDate:from+3600000,totalPrice:1000,lines:[{entryId:'e',merchantCode:'s',quantity:2,totalPrice:1000}]};
 const state={settings:{},products:[{id:'p',kaspi:'s',cost:100}],sales:[],purchases:[],kaspiOrderFeed:[],kaspiAdExpenses:[]};
 const r=createBusinessReportRuntime({state,market:'Kaspi',now,readApi:async()=>({ok:true,orders:[order],returns:[]})});
 const unitProfit=await r.forecast();
 return (await r.calculate({from,to:from+day,unitProfit,orders:[{market:'Kaspi',orderId:'a',entryId:'e',creationDate:from,status:'COMPLETED',qty:2,totalPrice:1000,productId:'p'}]}))[0];
}
test('month overview includes all four measures from saved days without fetching sources', async()=>{
 const model=(preparedOverviewResponse('month',start,['Kaspi'],[{days:[{day:await sourceDay(),generatedAt:now}],starts:{}}],now)).snapshot;
 assert.equal(model.bounds.start,start);
 assert.equal(model.orders.amount,1000);
 assert.equal(model.summary.revenue,1000);
 assert.ok(model.orders.profit>0);
 assert.ok(model.summary.profit>0);
 assert.equal(model.yesterday.unavailable,true);
 assert.equal(model.storeSelection,'Kaspi');
});
test('year retains partial known months, both years, and does not send daily records',async()=>{
 const saved=await Promise.all([sourceDay(),sourceDay(at('2025-12-01'))]);
 const model=preparedOverviewResponse('year',year,['Kaspi'],[{days:saved.map(day=>({day,generatedAt:now})),starts:{}}],now).snapshot;
 assert.equal(model.bounds.start,year);
 assert.equal(model.orders.amount,1000);
 assert.equal(model.yesterday.orders.amount,1000);
 assert.equal(model.summary.revenue,1000);
 assert.ok(model.summary.profit>0);
 assert.equal(model.buckets.length,12);
 assert.equal(model.events,undefined);
});
test('archive bounds and refresh slots stay in Almaty',()=>{
 assert.deepEqual(preparedOverviewRange('month',start,now),{from:at('2026-11-01'),to:now+day});
 assert.equal(preparedOverviewRange('month',start+day,now),null);
 const hour=3600000;
 assert.equal(reportRefreshDelay(now+day,now,false),9*hour);
 assert.equal(reportRefreshDelay(now+day,now+9*hour,true),12*hour);
 assert.equal(reportRefreshDelay(now-2*day,now+21*hour,false),12*hour);
 assert.equal(reportRefreshDelay(now-30*day,now,true),9*hour);
 assert.equal(reportRefreshDelay(now-30*day,now,false),7*day);
});
