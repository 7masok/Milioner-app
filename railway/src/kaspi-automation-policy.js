export const optedIn = (settings, row) =>
  settings.kaspiAutomationCampaigns?.[row.accountId+':'+row.campaignId] === true;

export function weeklyDecision(before, after, bid) {
  const delta=Number.isFinite(before)&&Number.isFinite(after)?Math.round((after-before)*100)/100:null;
  if(delta===null) return {delta,bid,reason:'Нет сопоставимых данных'};
  if(delta<0) return {delta,bid:Math.max(3,Math.round((bid-3)*100)/100),reason:'Прибыль снизилась'};
  if(after<0) return {delta,bid,reason:'Прибыль остаётся в минусе'};
  if(delta>0 && after>0) return {delta,bid:Math.round((bid+3)*100)/100,reason:'Прибыль выросла'};
  return {delta,bid,reason:'Ставку оставляем'};
}

// Upper delivery rates for a single-unit order below 5,000 ₸ (2026 including VAT).
// Larger orders require verified destination/method/weight inputs.
export function kaspiDelivery2026(price){
  const base=price<1000?49.14:price<3000?149.14:price<5000?199.14:null;
  return base===null?null:Math.round(base*116)/100;
}
export function pricePlan(row) {
  const {price:p,stock,metrics:m}=row;
  if(!(stock>0&&Number.isFinite(p)&&p>0&&m.cost>0&&Number.isFinite(m.automationFeeRate)&&m.automationFeeRate>=0&&m.automationFeeRate<1
    &&Number.isFinite(m.automationAdUnit)&&m.automationAdUnit>=0&&Number.isFinite(m.automationSpend)&&m.automationSpend>=0))return null;
  const currentDelivery=kaspiDelivery2026(p);
  if(currentDelivery===null)return null;
  const discount=m.orders===0 && m.totalQty===0 && m.bid===3 && Number.isFinite(m.score) && m.score<3;
  if(!discount && !(m.totalQty>0&&m.totalProfit>0))return null;
  const target=discount?Math.ceil(p*.9):Math.floor(p*1.1);
  const ad=discount?Math.max(m.automationAdUnit,m.automationSpend,m.bid):m.automationAdUnit;
  const margin=(price,delivery)=>price*(1-m.automationFeeRate)-m.cost-delivery-ad;
  const options=discount?[[1,999],[1000,2999],[3000,4999]].map(([low,high])=>{
    const delivery=kaspiDelivery2026(low);
    const floor=Math.ceil((m.cost+delivery+ad+100)/(1-m.automationFeeRate)-1e-9);
    const candidate=Math.max(low,floor,target);
    return candidate<=high&&candidate<p?candidate:null;
  }).filter(Number.isFinite):[target,...[999,2999,4999].filter(x=>x>=p&&x<=target)];
  const priceChoices=options.filter(next=>next!==p&&kaspiDelivery2026(next)!==null
    && margin(next,kaspiDelivery2026(next))>=100-1e-8
    && (discount||margin(next,kaspiDelivery2026(next))>margin(p,currentDelivery)));
  if(!priceChoices.length)return null;
  const nextPrice=discount?Math.min(...priceChoices):priceChoices.sort((a,b)=>margin(b,kaspiDelivery2026(b))-margin(a,kaspiDelivery2026(a)))[0];
  return {...row,nextPrice,discount};
}

// A sale line belongs to exactly one decision total: its own product, or the
// uniquely credited ad product. Leave accounting totals unchanged.
export function allocateAssisted(campaigns, orders) {
  const claims=new Map(), adjustment=new Map(), unknown=new Set();
  const add=(id, amount)=>adjustment.set(id,(adjustment.get(id)||0)+amount);
  for(const campaign of campaigns)for(const row of campaign.products.values()){
    const id=row.productId==null?null:String(row.productId);
    const canonical=new Set();
    let received=0;
    for(const code of new Set(row.lines.flatMap(line=>line.orderCodes||[]).map(String))){
      if(!orders.has(code)){if(id)unknown.add(id);continue;}
      const order=orders.get(code);
      if(!order){received++;continue;}
      canonical.add(order);
      if(!claims.has(order))claims.set(order,new Set());
      claims.get(order).add(id);
    }
    if(id && row.lines.reduce((n,line)=>n+(Number(line.orders)||0),0)>received+canonical.size)unknown.add(id);
  }
  for(const [order, advertiserIds] of claims){
    const ids=[...advertiserIds];
    const lines=order.lines||[];
    if(ids.length!==1||!ids[0]||!lines.length||lines.some(line=>!line.productId||line.unknownCost||!Number.isFinite(line.profit))){
      for(const id of ids)if(id)unknown.add(id);
      for(const line of lines)if(line.productId)unknown.add(String(line.productId));
      continue;
    }
    for(const line of lines){
      const source=String(line.productId);
      if(source===ids[0])continue;
      add(ids[0],line.profit);
      add(source,-line.profit);
    }
  }
  return {adjustment,unknown};
}

// The mandatory route uses actual orders, independent of ad traffic.
export function mandatoryPricePlan(row, orderCount, inStockDays, reject=()=>{}) {
  const {price,stock,metrics:{cost,automationFeeRate:fee}}=row;
  if(!Number.isSafeInteger(orderCount)||orderCount<0||orderCount>=4){reject('mandatory-order-count');return null;}
  if(inStockDays!==28){reject('mandatory-stock-history');return null;}
  if(!(stock>0&&price>0&&cost>0&&Number.isFinite(fee)&&fee>=0&&fee<1)){reject('mandatory-price-cost-or-fee-missing');return null;}
  const minProfit=Math.max(100,cost/2);
  for(const [low,high] of [[1,999],[1000,2999],[3000,4999]]){
    const nextPrice=Math.max(low,Math.ceil((cost+minProfit+kaspiDelivery2026(low))/(1-fee)-1e-9));
    if(nextPrice>high)continue;
    if(nextPrice>=price){reject('mandatory-price-already-at-floor');return null;}
    return {...row,nextPrice,discount:true,orderCount,minProfit};
  }
  reject('mandatory-no-safe-price-band');return null;
}

export function randomPricePlan(row, orderCount, reject=()=>{}) {
  const {price,stock,metrics:{cost,automationFeeRate:fee}}=row;
  if(!Number.isSafeInteger(orderCount)||orderCount<4){reject('random-order-count');return null;}
  if(!(stock>0&&price>0&&cost>0&&Number.isFinite(fee)&&fee>=0&&fee<1)){reject('random-price-cost-or-fee-missing');return null;}
  const discount=orderCount<=10;
  const raised=Math.floor(price*1.1+1e-9);
  const crossesDelivery=!discount&&price===999;
  const nextPrice=discount?Math.ceil(price*.9-1e-9)
    :crossesDelivery?Math.round(price*1.2):price<999?Math.min(raised,999):raised;
  const delivery=kaspiDelivery2026(nextPrice), previousDelivery=kaspiDelivery2026(price);
  if(nextPrice===price){reject('random-price-unchanged');return null;}
  if(delivery===null||previousDelivery===null){reject('random-unverified-delivery-band');return null;}
  const margin=nextPrice*(1-fee)-cost-delivery, minProfit=Math.max(100,cost/2);
  if(margin<minProfit-1e-8){reject('random-insufficient-margin');return null;}
  if(!discount&&margin<=price*(1-fee)-cost-previousDelivery){reject('random-raise-does-not-increase-margin');return null;}
  return {...row,nextPrice,discount,orderCount,priceTestKind:'random',...(crossesDelivery?{crossesDelivery:true}:{})};
}

// The other side is always relative to the original price, never to +10%.
export function oppositePricePlan(base, terms) {
  const cost=terms?.cost, fee=terms?.automationFeeRate;
  if(!(Number.isFinite(base)&&base>0&&cost>0&&Number.isFinite(fee)&&fee>=0&&fee<1))return null;
  const price=Math.ceil(base*.9-1e-9);
  const delivery=kaspiDelivery2026(price);
  return price<base&&delivery!==null&&price*(1-fee)-cost-delivery>=Math.max(100,cost/2)-1e-8?price:null;
}

export function priceCycleChoice(test,outcome,lower) {
  if(!Number.isFinite(outcome?.before)||!Number.isFinite(outcome?.after))return null;
  const base=test.cycleBase?.price??test.before;
  if(Math.round(outcome.after*100)>=Math.round(outcome.before*100))return {price:test.after,reason:'net-profit-kept'};
  if(!test.cycleBase&&!test.crossesDelivery&&test.after>base&&lower!=null)return {price:lower,reason:'test-opposite-price'};
  return {price:base,reason:'net-profit-restored'};
}

export function priceCycleRetestBlocked(test,row,orders,cleanWindowStart) {
  const guard=test?.retestGuard;
  if(!guard||row.price!==guard.price)return false;
  if(row.metrics.cost>0&&guard.cost>0&&row.metrics.cost!==guard.cost)return false;
  if(Number.isFinite(guard.fee)&&Number.isFinite(row.metrics.automationFeeRate)&&row.metrics.automationFeeRate!==guard.fee)return false;
  // Wait until the comparison window no longer includes either test. Require
  // material movement in real order count, not one extra order or ad clicks.
  return !(cleanWindowStart>=guard.at&&Number.isSafeInteger(guard.orders)&&Number.isSafeInteger(orders)
    &&Math.abs(orders-guard.orders)>=Math.max(4,Math.ceil(guard.orders*.5)));
}

export function dailyPriceAttempt(day,prior,now) {
  const attempt=prior?.day===day?Math.min(4,(prior.attempt||0)+1):1;
  return {day,attempt,retryAt:now+[5,15,30,60][attempt-1]*60000};
}
