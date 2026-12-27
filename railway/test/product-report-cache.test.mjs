import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {PRODUCT_REPORT_VERSION,attachProductReportOrders,aggregateProductReportDays,validProductReportDay,saveProductReportDays,validProductReportRange} from '../src/product-report-cache.js';
const DAY=86400000,FROM=Date.parse('2026-07-01T00:00:00+05:00');
const buyouts=(qty,profit,known=true)=>({qty,profit,ads:2,detail:{revenue:100,cost:known?10:null,fees:20,fbo:0,profitKnown:known,estimated:!known,adsKnown:true}});
const payload=(day,qty,profit,known=true)=>({day,coverage:'ready',orderCoverage:'ready',rows:[{productId:'p',orderedQty:qty+1,buyouts:buyouts(qty,profit,known)}]});
const entry=(p,t=FROM+5*DAY)=>({payload:p,generated_at:t});
test('daily product snapshots sum each day once, allow corrections, and distinguish partial and unknown',()=>{
 const rows=[entry(payload(FROM,2,40)),entry(payload(FROM,3,60),FROM+6*DAY),entry(payload(FROM+DAY,1,25)),entry(payload(FROM+2*DAY,1,99,false))];
 const out=aggregateProductReportDays(rows,'WB',FROM,FROM+4*DAY);
 assert.equal(out.days,3);assert.equal(out.coverage,'partial');assert.equal(out.orderCoverage,'partial');
 assert.equal(out.rows[0].buyouts.qty,5);assert.equal(out.rows[0].buyouts.profit,85);
 assert.equal(out.rows[0].buyouts.detail.cost,null);assert.equal(out.rows[0].buyouts.detail.estimated,true);
 assert.equal(out.rows[0].orderedQty,8);assert.equal(out.rows[0].buyouts.detail.profitKnown,true);
});
test('original orders are captured by creation day, including known orders without a buyout',()=>{
 const days=[payload(FROM,2,40),payload(FROM+DAY,1,20)].map(d=>({...d,rows:d.rows.map(({orderedQty,...r})=>r)}));
 const series={rows:[{market:'WB',productId:'new',day:'2026-07-01',qty:4},{market:'WB',productId:'p',day:'2026-07-02',qty:3},{market:'WB2',productId:'new',day:'2026-07-01',qty:999}],history:[{market:'WB',ranges:[{from:FROM,to:FROM+DAY}]}]};
 const out=attachProductReportOrders(days,series,'WB',FROM+3*DAY);
 assert.equal(out[0].orderCoverage,'ready');assert.equal(out[1].orderCoverage,'partial');
 assert.deepEqual(out[0].rows.find(r=>r.productId==='new'),{productId:'new',orderedQty:4});
 assert.ok(out.every(validProductReportDay));
 const aggregated=aggregateProductReportDays(out.map(x=>entry(x)),'WB',FROM,FROM+2*DAY);
 assert.equal(aggregated.rows.find(r=>r.productId==='new').orderedQty,4);
 assert.equal(aggregated.rows.find(r=>r.productId==='p').buyouts.qty,3);
});
test('database daily upsert is idempotent and a newer correction replaces only matching store and day',async()=>{
 const db=new PGlite();try{
  await db.exec('CREATE TABLE product_report_days(market text,day bigint,version text,payload jsonb,generated_at bigint, PRIMARY KEY(market,day))');
  assert.ok(await saveProductReportDays(db,'WB',[payload(FROM,2,40)],FROM+DAY));
  assert.ok(await saveProductReportDays(db,'WB',[payload(FROM,2,40)],FROM+DAY));
  assert.ok(await saveProductReportDays(db,'WB2',[payload(FROM,7,140)],FROM+DAY));
  await saveProductReportDays(db,'WB',[payload(FROM,3,55)],FROM+2*DAY);
  await saveProductReportDays(db,'WB',[payload(FROM,1,10)],FROM+DAY);
  await saveProductReportDays(db,'WB',[payload(FROM+DAY,1,20)],FROM+3*DAY);
  const {rows}=await db.query('SELECT * FROM product_report_days ORDER BY market,day');
  assert.equal(rows.length,3);assert.ok(rows.every(r=>r.version===PRODUCT_REPORT_VERSION));
  assert.equal(aggregateProductReportDays(rows.filter(r=>r.market==='WB'),'WB',FROM,FROM+2*DAY).rows[0].buyouts.profit,75);
  assert.equal(rows.find(r=>r.market==='WB2').payload.rows[0].buyouts.profit,140);
 }finally{await db.close()}
});
test('prepared period bounds are timezone aligned and finite',()=>{
 assert.equal(validProductReportRange(FROM,FROM+DAY,FROM+DAY),true);
 assert.equal(validProductReportRange(FROM+1,FROM+DAY,FROM+DAY),false);
 assert.equal(validProductReportRange(FROM,FROM+4*DAY,FROM+DAY),false);
});
