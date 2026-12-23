import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
test('WB group toggles locally and remembers per market without rebuilding forms',()=>{
 const start=html.indexOf('function toggleWbAdGroup(');
 const ctx={adsMarket:'WB2',wbAdOpenGroups:new Set(['WB:g']),rememberWbAdOpenGroups(){calls++}};
 let calls=0;
 vm.runInNewContext(html.slice(start,html.indexOf('\n}',start)+2),ctx);
 const body={hidden:true},arrow={},button={closest:()=>({querySelector:()=>body}),setAttribute(k,v){this[k]=v},querySelector:()=>arrow};
 for(const open of [true,false]){
  ctx.toggleWbAdGroup('g',button);
  assert.equal(body.hidden,!open);
  assert.equal(button['aria-expanded'],String(open));
  assert.equal(arrow.textContent,open?'⌃':'⌄');
  assert.equal(ctx.wbAdOpenGroups.has('WB2:g'),open);
  assert.ok(ctx.wbAdOpenGroups.has('WB:g'));
 }
 assert.equal(calls,2);
});

test('campaign card shows price-range badge without changing WB status or safety labels',()=>{
 const context={adsIsoDateOffset:()=> '2026-12-23'};
 const a=html.indexOf('function adsPriceRangeBadge(');
 const b=html.indexOf('function adsFilter(',a);
 vm.runInNewContext(html.slice(a,b),context);
 const priceRule={enabled:true,reason:'Цена вне диапазона',running:false,note:'Цена вне диапазона'};
 const row={status:11,priceRule};
 assert.equal(context.adsPriceRangeBadge(row),'Пауза по диапазону');
 assert.equal(context.adsPriceRangeBadge({...row,status:4}),'Пауза по диапазону');
 assert.equal(context.adsPriceRangeBadge({...row,status:4,priceRule:{...priceRule,note:''}}),'Пауза по диапазону');
 assert.equal(context.adsPriceRangeBadge({...row,priceRule:{...priceRule,note:'Пауза'}}),'Пауза по диапазону');
 assert.equal(context.adsPriceRangeBadge({...row,status:9}),'Вне диапазона · ждём паузу');
 assert.match(context.adsPriceRangeBadge({...row,status:9,priceRule:{...priceRule,retryAt:Date.now()+60000}}),/^Вне диапазона · повтор паузы \d{2}:\d{2}$/);
 for(const rule of [{manualPaused:true},{stockPaused:true},{weekPaused:true},{autoPaused:true,autoPausedDay:'2026-12-23'}]){
  assert.equal(context.adsPriceRangeBadge({...row,rule}),'');
  assert.equal(context.adsPriceRangeBadge({...row,status:4,rule}),'');
 }
 assert.equal(context.adsPriceRangeBadge({...row,priceRule:{...priceRule,running:true}}),'');
 assert.equal(context.adsPriceRangeBadge({...row,priceRule:{...priceRule,reason:'Нет свежей цены WB'}}),'');
 assert.equal(context.adsPriceRangeBadge({...row,priceRule:{...priceRule,reason:''}}),'');
 assert.equal(context.adsPriceRangeBadge({status:11}),'');
 assert.equal(context.adsAutoStartLabel(row,'2026-12-23',false),'Реклама по цене');
 assert.equal(context.adsAutoStartLabel({...row,rule:{manualPaused:true}},'2026-12-23',false),'Автозапуск выключен вручную');
 assert.match(html,/const priceBadge=adsPriceRangeBadge\(row\)/);
 assert.match(html,/wb-ad-price-status">\$\{esc\(priceBadge\)\}/);
});
