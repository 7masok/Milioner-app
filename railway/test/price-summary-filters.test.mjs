import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {decorateWbPriceRangeRows} from '../src/wb-price-ads.js';

const source=readFileSync(new URL('../../prices-v1.js',import.meta.url),'utf8');
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const css=readFileSync(new URL('../../ads-bordeaux.css',import.meta.url),'utf8');
function fixture(){
 const buttons=['all','discount','missing','noRange','noStop'].map(name=>({dataset:{priceSummary:name},label:{},querySelector(){return this.label},setAttribute(key,value){this[key]=value}}));
 const elements=Object.fromEntries(['pricePositionCount','priceDiscountCount','priceMissingCount','priceNoRangeCount','priceNoStopCount','priceSelectedCount'].map(id=>[id,{}]));
 let fetches=0;
 const ctx={window:{},KEY:'fixture',localStorage:{getItem:()=>null,setItem(){}},document:{getElementById:id=>elements[id]||null,querySelectorAll:()=>buttons},fetch:()=>{fetches++;throw Error('No extra request')}};
 vm.runInNewContext(source.replace(/\}\)\(\);\s*$/,'window.fixture={set(m,rows){priceUi.market=m;priceUi.summaryFilter="all";resetPriceSummaryModes();priceUi.q="";priceUi.groupId="";priceUi.groupFilter="all";priceCache.set(m,{rows});paintPrices()},visible:priceVisibleRows,selection:priceSelection,counts:priceSummaryCounts,update:updatePriceRangeSnapshot,ui:priceUi};})();'),ctx);
 return {ctx,buttons,elements,api:ctx.window,fixture:ctx.window.fixture,get fetches(){return fetches}};
}
const items=[
 {market:'WB2',remoteId:'1',name:'Sample A',price:500,discount:10,priceRangeEnabled:true,groupImtId:'123'},
 {market:'WB2',remoteId:'2',name:'Sample B',price:400,discount:0,priceRangeEnabled:false,groupImtId:'123'},
 {market:'WB2',remoteId:'3',name:'Sample C',price:0,finalPrice:0,priceRangeEnabled:false,groupImtId:'124'},
 {market:'WB2',remoteId:'4',name:'Sample D',price:300,discount:5,priceRangeEnabled:true,groupImtId:'124',promoStop:{enabled:true}}
];
const ids=f=>Array.from(f.fixture.visible(),x=>x.row.remoteId);
test('summary chips filter cached rows, count against the same search/group scope, and limit selected items',()=>{
 const f=fixture(),a=f.api;
 f.fixture.set('WB2',items.map(x=>({...x})));
 assert.deepEqual(Array.from(f.buttons,b=>b['aria-pressed']),['true','false','false','false','false']);
 assert.deepEqual(Object.values(f.elements).slice(0,4).map(e=>e.textContent),['4','2','1','2']);
 a.priceSelectAllVisible(true);assert.equal(f.fixture.selection().size,4);
 a.priceSetSummaryFilter('noRange');assert.deepEqual(ids(f),['2','3']);assert.deepEqual(Array.from(f.fixture.selection()),['2','3']);
 assert.equal(f.buttons[3]['aria-pressed'],'true');assert.equal(f.elements.priceNoRangeCount.textContent,'2');
 a.priceSetSummaryFilter('discount');assert.deepEqual(ids(f),['1','4']);assert.equal(f.fixture.selection().size,0);
 a.priceSetSummaryFilter('missing');assert.deepEqual(ids(f),['3']);
 a.priceSetSummaryFilter('all');assert.deepEqual(ids(f),['1','2','3','4']);
 a.priceSetGroup('123');assert.deepEqual(ids(f),['1','2']);assert.deepEqual(Object.values(f.elements).slice(0,4).map(e=>e.textContent),['2','1','0','1']);
 a.priceSearch('Sample B');assert.equal(f.elements.pricePositionCount.textContent,'1');assert.equal(f.elements.priceNoRangeCount.textContent,'1');
 a.priceSearch('');a.priceSetGroup('');a.priceSetSummaryFilter('noStop');assert.deepEqual(ids(f),['1','2','3']);assert.equal(f.elements.priceDiscountCount.textContent,'2');assert.equal(f.elements.priceNoStopCount.textContent,'3');
 assert.equal(f.fetches,0);
});
test('confirmed range save removes it from the no-range filter immediately; unknown is never missing',()=>{
 const f=fixture(),a=f.api;
 f.fixture.set('WB2',items.map(x=>({...x})));
 a.priceSetSummaryFilter('noRange');a.priceSelectAllVisible(true);
 assert.equal(f.fixture.update('WB2','2',{enabled:true,min:100,max:500}),true);
 assert.deepEqual(ids(f),['3']);assert.deepEqual(Array.from(f.fixture.selection()),['3']);assert.equal(f.elements.priceNoRangeCount.textContent,'1');
 f.fixture.set('WB2',[{...items[0],priceRangeEnabled:null},items[1]]);
 assert.equal(f.elements.priceNoRangeCount.textContent,'—');a.priceSetSummaryFilter('noRange');assert.deepEqual(ids(f),['2']);
 f.fixture.set('Kaspi',[{...items[0],market:'Kaspi'}]);assert.equal(f.buttons[3].hidden,true);a.priceSetSummaryFilter('noRange');assert.deepEqual(ids(f),['1']);
 assert.equal(f.fetches,0);
});
test('server decorates the existing WB price response with one scoped read, no per-article or WB request',async()=>{
 const calls=[],db={query:async(sql,args)=>{calls.push({sql,args});return {rows:[{nm:1},{nm:4}]}}};
 const rows=await decorateWbPriceRangeRows(db,'WB2',items);
 assert.equal(calls.length,1);assert.deepEqual(calls[0].args,['WB2']);assert.match(calls[0].sql,/FROM wb_price_ads WHERE market=\$1 AND enabled/);
 assert.deepEqual(rows.map(r=>r.priceRangeEnabled),[true,false,false,true]);
 const absent={query:async()=>{throw Object.assign(Error('not created'),{code:'42P01'})}};
 assert.deepEqual((await decorateWbPriceRangeRows(absent,'WB',items)).map(r=>r.priceRangeEnabled),[false,false,false,false]);
 const transient={query:async()=>{throw Error('DB unavailable')}};
 assert.deepEqual((await decorateWbPriceRangeRows(transient,'WB',items)).map(r=>r.priceRangeEnabled),[null,null,null,null]);
 assert.deepEqual(await decorateWbPriceRangeRows(db,'WB2',[]),[]);assert.equal(calls.length,1);
});
test('five accessible summary buttons with a horizontal overflow strip and clear selected style',()=>{
 for(const key of ['all','discount','missing','noRange','noStop'])assert.match(html,new RegExp('<button[^>]*data-price-summary="'+key+'"[^>]*aria-pressed='));
 assert.match(css,/\.price-summary\{[^}]*overflow-x:auto/);
 assert.match(css,/\.price-summary \.card\[aria-pressed=true\]/);
 assert.match(html,/Без диап\./);
});

test('one button toggles each pair, updates label and count without extra requests',()=>{
 const f=fixture(),a=f.api;f.fixture.set('WB2',items.map(x=>({...x})));
 const [all,discount,price,range]=f.buttons;
 a.priceSetSummaryFilter('discount');assert.deepEqual(ids(f),['1','4']);assert.equal(discount.label.textContent,'Со скидкой');assert.equal(discount['aria-pressed'],'true');
 a.priceSelectAllVisible(true);a.priceSetSummaryFilter('discount');assert.deepEqual(ids(f),['2','3']);assert.equal(discount.label.textContent,'Без скидки');assert.equal(f.fixture.selection().size,0);assert.equal(f.elements.priceDiscountCount.textContent,'2');
 a.priceSetSummaryFilter('discount');assert.deepEqual(ids(f),['1','4']);assert.equal(discount.label.textContent,'Со скидкой');
 a.priceSetSummaryFilter('missing');assert.deepEqual(ids(f),['3']);assert.equal(price.label.textContent,'Без цены');assert.equal(f.elements.priceMissingCount.textContent,'1');
 a.priceSetSummaryFilter('missing');assert.deepEqual(ids(f),['1','2','4']);assert.equal(price.label.textContent,'С ценой');assert.equal(f.elements.priceMissingCount.textContent,'3');
 a.priceSetSummaryFilter('noRange');assert.deepEqual(ids(f),['2','3']);assert.equal(range.label.textContent,'Без диап.');
 a.priceSetSummaryFilter('noRange');assert.deepEqual(ids(f),['1','4']);assert.equal(range.label.textContent,'С диап.');assert.equal(f.elements.priceNoRangeCount.textContent,'2');
 a.priceSetSummaryFilter('all');assert.deepEqual(ids(f),['1','2','3','4']);assert.equal(all['aria-pressed'],'true');assert.equal(range['aria-pressed'],'false');
 a.priceSetSummaryFilter('noRange');assert.deepEqual(ids(f),['1','4']);assert.equal(range.label.textContent,'С диап.');
 assert.equal(f.fixture.update('WB2','1',{enabled:false,min:100,max:500}),true);assert.deepEqual(ids(f),['4']);assert.equal(f.elements.priceNoRangeCount.textContent,'1');
 a.priceSetSummaryFilter('noRange');assert.deepEqual(ids(f),['1','2','3']);assert.equal(f.elements.priceNoRangeCount.textContent,'3');
 assert.equal(f.fetches,0);
});
test('unknown range is excluded from both pair modes; changing market resets pair modes',()=>{
 const f=fixture(),a=f.api;
 f.fixture.set('WB2',[{...items[0],priceRangeEnabled:null},items[1],items[3]]);
 a.priceSetSummaryFilter('noRange');assert.deepEqual(ids(f),['2']);assert.equal(f.elements.priceNoRangeCount.textContent,'—');
 a.priceSetSummaryFilter('noRange');assert.deepEqual(ids(f),['4']);assert.equal(f.elements.priceNoRangeCount.textContent,'—');
 f.fixture.set('Kaspi',[{...items[0],market:'Kaspi'}]);assert.equal(f.buttons[3].hidden,true);
 f.fixture.set('WB2',items);assert.equal(f.buttons[3].label.textContent,'Без диап.');assert.equal(f.buttons[0]['aria-pressed'],'true');
 assert.equal(f.fetches,0);
});

test('the stop pair counts disabled and absent stops, includes restoring in protected, and ignores range availability',()=>{
 const f=fixture(),a=f.api;
 f.fixture.set('WB2',[{...items[0],priceRangeEnabled:null,promoStop:null},{...items[1],promoStop:{enabled:false}},{...items[2],promoStop:{enabled:false,restoring:true}},items[3]]);
 const stop=f.buttons[4];
 assert.equal(f.elements.priceNoStopCount.textContent,'2');
 a.priceSetSummaryFilter('noStop');assert.deepEqual(ids(f),['1','2']);assert.equal(stop.label.textContent,'Без стопа');
 a.priceSelectAllVisible(true);a.priceSetSummaryFilter('noStop');assert.deepEqual(ids(f),['3','4']);assert.equal(stop.label.textContent,'Со стопом');assert.equal(f.elements.priceNoStopCount.textContent,'2');assert.equal(f.fixture.selection().size,0);
 a.priceSetSummaryFilter('all');assert.deepEqual(ids(f),['1','2','3','4']);
 f.fixture.set('Kaspi',[{...items[0],market:'Kaspi'}]);assert.equal(stop.hidden,true);a.priceSetSummaryFilter('noStop');assert.deepEqual(ids(f),['1']);
 assert.equal(f.fetches,0);
 assert.doesNotMatch(html,/id="priceWithoutStop"/);
});
