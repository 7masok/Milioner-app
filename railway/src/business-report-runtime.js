// The server uses the shipped calculation functions, without running UI startup,
// timers, renderers or browser initialization. Marketplace I/O is GET-only and
// supplied by the worker from a PostgreSQL read snapshot.
import {allocateAssisted} from './kaspi-automation-policy.js';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {parse} from 'acorn';
const root=new URL('../../',import.meta.url);
let definitions;
function calculationDefinitions(){
 if(definitions)return definitions;
 const out=new Map();
 function collect(body,source){for(const n of body){
  if(n.type==='FunctionDeclaration'&&n.id)out.set(n.id.name,{code:source.slice(n.start,n.end),function:true});
  else if(n.type==='VariableDeclaration'){for(const d of n.declarations)if(d.id.type==='Identifier'&&d.init)out.set(d.id.name,{code:source.slice(d.init.start,d.init.end)});}
  else if(n.type==='ExpressionStatement'&&n.expression.type==='AssignmentExpression'){
   const a=n.expression;if(a.left.type==='MemberExpression'&&a.left.object.name==='window'&&['loadBusinessMarketplaceDaily','loadOzonBusinessDaily','loadOzonProductOrderSeries','kaspiAdsBreakdown'].includes(a.left.property.name))out.set(a.left.property.name,{code:source.slice(a.right.start,a.right.end)});
  }
  if(n.type==='TryStatement')collect(n.block.body,source);
  if(n.type==='ExpressionStatement'&&n.expression.type==='CallExpression'&&['FunctionExpression','ArrowFunctionExpression'].includes(n.expression.callee.type)&&n.expression.callee.body.type==='BlockStatement')collect(n.expression.callee.body.body,source);
 }}
 for(const name of ['index.html','kaspi-status-compat-v1.js','kaspi-report-v2.js','kaspi-ads-v2-original.js','business-dashboard-v1.js']){
  const raw=readFileSync(new URL(name,root),'utf8'),source=name==='index.html'?raw.match(/<script>\s*([\s\S]*?)<\/script>/)[1]:raw;
  collect(parse(source,{ecmaVersion:'latest',sourceType:'script'}).body,source);
 }
 return definitions=out;
}
export function createBusinessReportRuntime({state,market,readApi,now=Date.now(),forecastMarkets=[market],readOzonAds=null}){
 const storage=new Map(),offset=18000000,Clock=class extends Date{
  constructor(...args){super(args.length>1?Date.UTC(...args)-offset:args.length?args[0]:now)}static now(){return now}
  getTimezoneOffset(){return -300}
 };
 for(const part of ['FullYear','Month','Date','Day','Hours','Minutes','Seconds','Milliseconds'])Clock.prototype['get'+part]=function(){return new Date(this.getTime()+offset)['getUTC'+part]()};
 for(const part of ['FullYear','Month','Date','Hours','Minutes','Seconds','Milliseconds'])Clock.prototype['set'+part]=function(...args){const d=new Date(this.getTime()+offset),value=d['setUTC'+part](...args)-offset;this.setTime(value);return value};
 const ctx={state,Date:Clock,Intl,Map,Set,WeakMap,JSON,URL,AbortController,console,
  MILLIONER_API:'https://report.internal',localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,String(v))},
  sessionStorage:{getItem:()=>null,setItem(){}},document:{readyState:'loading',getElementById:()=>null,querySelector:()=>null,querySelectorAll:()=>[],addEventListener(){}},
  setTimeout:fn=>setImmediate(fn),clearTimeout:clearImmediate,location:{origin:'https://report.internal',hostname:'report.internal',protocol:'https:',pathname:'/'},
  apiJson:async url=>readApi(new URL(url).pathname+new URL(url).search),getReportMarket:()=>market,
  financialSales:()=>state.sales||[],readPreparedOzonAds:readOzonAds,reportPeriod:0,reportCustomFrom:'',reportCustomTo:'',
 };
 ctx.window=ctx;vm.createContext(ctx,{codeGeneration:{strings:false,wasm:false}});
 const defs=new Map(calculationDefinitions());
 const adsNames=new Set(['DAY','OFFSET','LIMIT','countKeys','iso','dayStart','number','sum','format','value','cash','hasActivity','kaspiSkus','warehouseUnitCost','testPriceTerms','automaticExposureStart','testEnd','active','baselineStart','experimentWindow','coverageIncludes','campaignRows','campaignMetrics','productTotal','targetCpc','bidHistory','weeklyBid','minBid','tests','bidLimit','testProfit']);
 function loadAdsCalculations(){
  const adsSource=readFileSync(new URL('kaspi-campaign-workbench.js',root),'utf8');
  const body=parse(adsSource,{ecmaVersion:'latest'}).body[0].expression.callee.body.body;
  for(const node of body){
   if(node.type==='FunctionDeclaration'&&adsNames.has(node.id.name))vm.runInContext(adsSource.slice(node.start,node.end),ctx);
   if(node.type==='VariableDeclaration')for(const d of node.declarations)if(adsNames.has(d.id.name))
    Object.defineProperty(ctx,d.id.name,{configurable:true,writable:true,value:vm.runInContext('('+adsSource.slice(d.init.start,d.init.end)+')',ctx)});
  }
 }

 for(const [name,def]of defs){if(Object.hasOwn(ctx,name))continue;
  let initialized=false,value,evaluating=false;
  Object.defineProperty(ctx,name,{configurable:true,enumerable:true,get(){if(!initialized){if(evaluating)throw Error('Report dependency cycle: '+name);evaluating=true;try{value=vm.runInContext('('+def.code+')',ctx,{timeout:1000});initialized=true}finally{evaluating=false}}return value},set(next){value=next;initialized=true}});
 }
 // No network or business write capability is available in this context.
 ctx.save=()=>{throw Error('Report calculations cannot save warehouse data')};ctx.fetch=()=>{throw Error('Report calculations cannot access the network')};
 return {
  overview({period,start,days,markets}){
   ctx.BUSINESS_SUPPORTED_MARKETS=new Set(markets);
   ctx.businessMarket=market;
   ctx.businessOpeningSignature=ctx.businessOpeningKey(state.settings.reportStoreStarts,market);
   ctx.businessServerManaged=true;
   ctx.businessPreparedOverview=true;
   ctx.businessDaysHydrated=true;
   for(const row of days)ctx.businessDays.set(row.day.bounds.start,{data:row.day,at:row.generatedAt});
   const chosen=new Date(start+offset),today=new Date(now+offset);
   const yearOffset=chosen.getUTCFullYear()-today.getUTCFullYear();
   const selected=period==='year'?yearOffset:yearOffset*12+chosen.getUTCMonth()-today.getUTCMonth();
   return ctx.businessModelFromDays(period,selected);
  },
  async kaspiAdvertising({from,to,confirmedDays,bidChanges,test,priceOrderHistory=false}){
   ctx.confirmedAdDays=new Set(confirmedDays);ctx.bidChanges=bidChanges;ctx.emptyTests={};
   loadAdsCalculations();
   const range={from,to};
   const recentRange={from:ctx.iso(ctx.dayStart(to)-29*86400000),to};
   const fullWeek=ctx.dayStart(to)-ctx.dayStart(from)===6*86400000;
   const start=test?ctx.dayStart(from):Math.min(ctx.dayStart(recentRange.from),ctx.dayStart(from)-(fullWeek?28:0)*86400000);
   const readOrders=(lo,hi)=>readApi('/api/orders?market=Kaspi&history=1&adOrderCoverage=1&limit=15000&after='+lo+'&before='+hi);
   if(test&&Number.isFinite(test.exposureStartAt)&&Number.isFinite(test.baselineStartAt)){
    // Distinct windows avoid pulling the intervening stage into the history cap.
    const compare=async start=>{
     const orders=await readOrders(start,start+test.days*86400000);
     const result=ctx.kaspiAdOrderModel(orders,{from:ctx.iso(start),to:ctx.iso(start+(test.days-1)*86400000)});
     if(result.automationIncomplete??result.incomplete)return null;
     const item=ctx.prod(test.productId);
     const knownCodes=[test.advertisingSku,item?.kaspi,...(Array.isArray(item?.kaspiAliases)?item.kaspiAliases:[])].filter(Boolean).map(String);
     if(result.automationIssues?.unmatchedAdRows?.some(row=>knownCodes.includes(String(row.sku))))return null;
     const row=result.products.find(row=>String(row.productId)===String(test.productId));
     if(row?.unknownCost)return null;
     return {profit:row?.profit??0,orders:row?.orderCount??0};
    };
    const before=await compare(test.baselineStartAt),after=await compare(test.exposureStartAt);
    const item=ctx.prod(test.productId),cost=ctx.warehouseUnitCost(item);
    return before&&after?{before:before.profit,after:after.profit,beforeOrders:before.orders,afterOrders:after.orders,basis:'orders',
      priceTerms:{cost,automationFeeRate:item?ctx.rateForName(item.name)/100+.0095+.0008:null}}:null;
   }
   const orders=await readOrders(start,ctx.dayStart(to)+86400000);
   if(test){
    ctx.data={orders};
    return ctx.testProfit(test,now);
   }
   const model=ctx.kaspiAdOrderModel(orders,range);
   const finance=model.historyIncomplete?null:{byCode:model.byCode};
   const totals={...model,byProduct:new Map(model.products.filter(row=>row.productId).map(row=>[String(row.productId),row]))};
   const recent=ctx.kaspiAdOrderModel(orders,recentRange);
   const recentTotals={...recent,byProduct:new Map(recent.products.filter(row=>row.productId).map(row=>[String(row.productId),row]))};
   const priceOrders=priceOrderHistory?ctx.kaspiAdOrderModel(orders,{from:ctx.iso(ctx.dayStart(to)-27*86400000),to}):null;
   const priceOrderCounts=priceOrders&&!priceOrders.orderHistoryIncomplete
     ?new Map(priceOrders.products.filter(row=>row.productId).map(row=>[String(row.productId),row.orderCount])):null;
   const campaigns=ctx.campaignRows(state.kaspiAdExpenses||[],from,to,ctx.kaspiAdsMatchProduct,to);
   const claims=new Map();
   for(const campaign of campaigns)for(const row of campaign.products.values())for(const code of new Set(row.lines.flatMap(line=>line.orderCodes||[]))){
    const key=code+'|'+row.productId;claims.set(key,(claims.get(key)||0)+1);
   }
   const products=new Map([...totals.byProduct].map(([productId,row])=>[productId,{
     productId,name:row.name,orderCount:row.orderCount,qty:row.qty,spend:row.ads,profit:row.unknownCost?null:row.profit
   }]));
   const adLines=[];
   const byProduct=new Map();
   for(const campaign of campaigns)for(const row of campaign.products.values()){
     adLines.push(...row.lines);
     if(!row.productId)continue;
     const list=byProduct.get(row.productId)||[];
     list.push(...row.lines);
     byProduct.set(row.productId,list);
     if(!products.has(row.productId))products.set(row.productId,{productId:row.productId,name:row.name,orderCount:0,qty:0,profit:null});
   }
   const funnel=lines=>({views:ctx.sum(lines,'views'),clicks:ctx.sum(lines,'clicks'),orders:ctx.sum(lines,'orders')});
   for(const [productId,lines] of byProduct){
    const bids=[...new Set(lines.map(line=>ctx.number(line.bid)).filter(bid=>bid>=3))].sort((a,b)=>a-b);
    Object.assign(products.get(productId),funnel(lines),bids.length?{bids}:{});
   }
   const {adjustment,unknown}=allocateAssisted(campaigns,model.byCode);
   const automationIssues={...model.automationIssues,globalReasons:[...model.automationIssues.globalReasons]};
   // If an unlinked advertiser claims an order whose composition cannot be
   // identified, assisted profit cannot be isolated to the affected products.
   for(const campaign of campaigns)for(const row of campaign.products.values()){
    if(row.productId)continue;
    const codes=[...new Set(row.lines.flatMap(line=>line.orderCodes||[]).map(String))];
    const canonical=new Set(codes.filter(code=>model.byCode.has(code)&&model.byCode.get(code)).map(code=>model.byCode.get(code)));
    const cancelled=codes.filter(code=>model.byCode.has(code)&&!model.byCode.get(code)).length;
    if(codes.some(code=>!model.byCode.has(code))||row.lines.reduce((n,line)=>n+(Number(line.orders)||0),0)>canonical.size+cancelled){
     if(!automationIssues.globalReasons.includes('Не определены заказы непривязанной рекламы'))
       automationIssues.globalReasons.push('Не определены заказы непривязанной рекламы');
    }
   }
   const automationIncomplete=automationIssues.globalReasons.length>0;
   for(const [id,row] of products){
    const adjustmentValue=adjustment.get(id)||0;
    row.assistedProfitAdjustment=adjustmentValue;
    row.automationHold=automationIncomplete?automationIssues.globalReasons.join('; '):unknown.has(id)?'Не определена прибыль рекламного заказа':!Number.isFinite(row.profit)?'Не определена себестоимость или прибыль товара':null;
    row.automationProfit=row.automationHold?null:row.profit+adjustmentValue;
   }
   const weeklyTotals={
    basis:'orders',orderCount:model.orderCount,qty:model.qty,revenue:model.revenue,spend:model.adsDateMissing?null:model.spend,
    profit:model.profit,...funnel(adLines),products:[...products.values()],automationIssues
   };
   if(fullWeek){
    weeklyTotals.averageHistory=[];
    for(let i=1;i<=4;i++){
     const startDay=ctx.dayStart(from)-i*7*86400000;
     if(!Array.from({length:7},(_,day)=>ctx.iso(startDay+day*86400000)).every(day=>ctx.confirmedAdDays.has(day)))continue;
     const prior={from:ctx.iso(startDay),to:ctx.iso(startDay+6*86400000)};
     const history=ctx.kaspiAdOrderModel(orders,prior);
     if(history.incomplete)continue;
     weeklyTotals.averageHistory.push({from:prior.from,products:history.products.filter(row=>row.productId&&!row.unknownCost)
       .map(row=>[String(row.productId),row.profit])});
    }
   }
   return {campaigns:campaigns.filter(campaign=>campaign.latest),allCampaigns:campaigns,weeklyTotals,priceOrderCounts,incomplete:totals.incomplete,automationIncomplete,automationIssues,
    priceTerms(productId){
     const item=ctx.prod(productId),cost=ctx.warehouseUnitCost(item);
     if(!item||!(cost>0))return {};
     // Same commission, Kaspi Pay and tax calculation as the order report.
     return {cost,automationFeeRate:ctx.rateForName(item.name)/100+.0095+.0008};
    },
    metrics(row,campaign,current){
     const metrics=ctx.campaignMetrics(row,finance,claims);
     const history=ctx.bidHistory(row,campaign,finance,claims,from,to);
     if(current.orders!==metrics.orders||!Number.isFinite(current.spend)||Math.abs(current.spend-row.spend)>.01){delete metrics.profit;delete metrics.matchedOrders;delete metrics.maxCpc;}
     if(current.clicks!==metrics.clicks)delete metrics.maxCpc;
     Object.assign(metrics,ctx.productTotal(row.productId,totals));
     for(const key of ['views','clicks','orders','bid','score'])if(Number.isFinite(current[key]))metrics[key]=current[key];
     const item=ctx.prod(row.productId),cost=ctx.warehouseUnitCost(item);
     const rates=metrics.feeRate!=null?metrics:ctx.productTotal(row.productId,recentTotals);
     const decisionMetrics=metrics.totalProfit<0&&!metrics.totalPreliminary
      ? {...metrics,profit:Math.min(metrics.profit??0,metrics.totalProfit)} : metrics;
     return {...metrics,cost,automationFeeRate:rates.feeRate,automationAdUnit:rates.adUnit,
      automationSpend:Number.isFinite(metrics.ads)?metrics.ads:row.spend,...ctx.testPriceTerms(cost,rates.feeRate==null?null:rates),
      bidProposal:ctx.weeklyBid({...decisionMetrics,productId:row.productId,weekStart:ctx.dayStart(to)+86400000},history)};
    }};
  },
  async forecast(days=30){
   const end=Math.floor((now+18000000)/86400000)*86400000-18000000+86400000,range={from:new Date(end-days*86400000+18000000).toISOString().slice(0,10),to:new Date(end-1+18000000).toISOString().slice(0,10)},rows=[],incompleteSources=[];
   for(const source of forecastMarkets){try{
    if(source==='Kaspi'){const model=ctx.buildModel(await ctx.loadKaspiOrders(0,{range}),0,range);for(const x of model.rows)if(x.productId)rows.push([String(x.productId),Number(x.qty)||0,Number(x.profit)||0,source]);}
    else if(source==='Ozon'){const model=ctx.ozonSummaryFrom(await ctx.loadOzonProfitData(),0,null,range);for(const x of model.products||[])if(x.productId)rows.push([String(x.productId),Math.max(0,Number(x.qty)||0),Number(x.profit)||0,source]);}
    else {const model=await ctx.loadWbModel(source,0,{range});for(const x of model.products||[]){const pid=ctx.wbLiveProductId(source,x);if(pid)rows.push([pid,Math.max(0,Number(x.saleQty??x.qty)||0),(Number(x.netBeforeCost)||0)-ctx.wbReportProductCost(x,pid,source,0,range).cost,source]);}}
   }catch{incompleteSources.push(source)}}
   const totals=new Map();for(const [pid,qty,profit,source]of rows){const x=totals.get(pid)||{qty:0,profit:0,sources:{}};x.qty+=qty;x.profit+=profit;const part=x.sources[source]||{qty:0,profit:0};part.qty+=qty;part.profit+=profit;x.sources[source]=part;totals.set(pid,x)}const result=new Map([...totals].map(([pid,x])=>[pid,{...x,unitProfit:x.qty?x.profit/x.qty:0}]));result.incompleteSources=incompleteSources;return result;
  },
  async auditBuyerTransit(orders,days){
   state.wbOrderFeed=orders;
   const stats=await this.forecast(days),snapshot=ctx.marketplaceToBuyerSnapshot();
   const forecast=ctx.marketplaceToBuyerProfitSummary(stats,snapshot);
   return {outstanding:snapshot.orderUnits,priced:forecast.knownUnits,unpriced:forecast.missingUnits,
    deliveredByStatistics:orders.filter(order=>order.buyerTransitClosed===true).reduce((sum,order)=>sum+(Number(order.qty)||0),0),
    positive:Math.round(forecast.positive),negative:Math.round(forecast.negative),net:forecast.total===null?null:Math.round(forecast.total),
    financeReady:!stats.incompleteSources.length};
  },
  async productOzonOrders(range){return ctx.loadOzonProductOrderSeries(range)},
  async calculate({from,to,orders,ozonFeed=[],unitProfit=new Map(),partialMarkets=[],productSink=null}){
   state.settings||={};state.settings.reportMarket=market;state.ozonOrderFeed=ozonFeed;
   ctx.reportCustomFrom=new Date(from+18000000).toISOString().slice(0,10);ctx.reportCustomTo=new Date(to-1+18000000).toISOString().slice(0,10);
   ctx.allMarketUnitProfit30=unitProfit;ctx.businessSyncMarket();
   const range={from:new Date(from+18000000).toISOString().slice(0,10),to:new Date(to-1+18000000).toISOString().slice(0,10)};
   const summaries=await ctx.loadBusinessMarketplaceDaily(range,{market,includeProducts:Boolean(productSink)}),groups=ctx.businessOrderGroups({start:from,end:to},orders),days=[];
   for(let start=from;start<to;start+=86400000){const day=new Date(start+18000000).toISOString().slice(0,10),entry=summaries.find(r=>r.day===day),summary=entry?.summary;if(!summary)throw Error('Нет дневной основы '+day);
    const result=ctx.businessMakeDay(start,groups,summary);result.ordersPartialMarkets=partialMarkets;days.push(JSON.parse(JSON.stringify(result)));
    if(productSink){const rows=(entry.productRows||[]).filter(([,sources])=>sources[market]).map(([productId,sources])=>({productId,buyouts:sources[market]}));
     productSink.push(JSON.parse(JSON.stringify({day:start,coverage:entry.productCoverage?.[market]||'missing',rows})));
    }
   }
   return days;
  }
 };
}
