(function () {
  'use strict';

  const DAY = 86400000;
  const OFFSET = 5 * 3600000;
  const LIMIT = 15000;
  const countKeys = ['views', 'clicks', 'carts', 'orders'];
  const actions = {
    lower: 'Снизить ставку', raise: 'Можно поднять', price: 'Тест цены',
    margin: 'Проверить маржу', watch: 'Мало данных', keep: 'Оставить', unknown: '', test: 'В тесте', card: 'Проверить карточку', unadvertised: '',
  };
  const iso = at => new Date(at + OFFSET).toISOString().slice(0, 10);
  const dayStart = day => Date.parse(day + 'T00:00:00+05:00');
  const number = x => x != null && x !== '' && Number.isFinite(Number(x)) ? Number(x) : null;
  const sum = (rows, key) => rows.every(row => number(row[key]) !== null)
    ? rows.reduce((total, row) => total + Number(row[key]), 0) : null;
  const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
  const compactFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits:1 });
  const value = (x, suffix = '') => x == null ? '—' : format.format(x) + suffix;
  const cash = x => value(x, ' ₸');
  const compact = x => x == null ? '—' : Math.abs(x) >= 1e6 ? compactFormat.format(x/1e6)+'млн' : Math.abs(x) >= 1000 ? compactFormat.format(x/1000)+'к' : compactFormat.format(x);
  const hasActivity = line => Number(line.amount) > 0 || countKeys.some(key => Number(line[key]) > 0);
  const kaspiSkus = item => [item.kaspi,...(Array.isArray(item.kaspiAliases)?item.kaspiAliases:[])];
  const missingTestCost = 'Укажи себестоимость товара в «Товарах». Сейчас она равна нулю или не указана, поэтому снижение цены для теста заблокировано.';
  function warehouseUnitCost(item) {
    if (!item) return null;
    const cost = number(typeof productDisplayCost === 'function' ? productDisplayCost(item) : item.cost);
    return cost > 0 ? cost : null;
  }

  function testPriceTerms(cost, rates) {
    if (cost == null || !rates) return {};
    const testProfitFloor = Math.max(100, cost * .5);
    return {testProfitFloor, testPriceFloor:Math.ceil((cost + rates.deliveryUnit + testProfitFloor)/(1-rates.feeRate))};
  }
  const automaticExposureStart = t => dayStart(iso(t.fetchedAt||t.startedAt))+DAY;
  const testEnd = t => Math.min((t.automatic?automaticExposureStart(t):t.weekly ? Math.ceil((t.startedAt+OFFSET)/DAY)*DAY-OFFSET : t.startedAt)
    + t.days * DAY, t.stoppedAt || Infinity);
  const active = (t, at) => !!t && at >= t.startedAt && !t.decision && !t.stoppedAt && (t.automatic||at < testEnd(t));
  const baselineStart = t => t.automatic?(t.cycleBase?.start??t.deliveryBaseline?.start??dayStart(iso(t.startedAt))-t.days*DAY):t.startedAt - Math.ceil(t.days / 7) * 7 * DAY;
  function experimentWindow(t,at){
    const baseline=baselineStart(t);
    if(t.automatic){
      const start=automaticExposureStart(t);
      const end=t.exposureTracked&&!t.fetchedAt?start:Math.max(start,Math.min(dayStart(iso(at)),dayStart(iso(testEnd(t)))));
      return {baseline,start,end,baselineEnd:baseline+end-start,day:Math.min(t.days,(end-start)/DAY)};
    }
    const end=Math.min(testEnd(t),at);
    return {baseline,start:t.startedAt,end,baselineEnd:baseline+end-t.startedAt,
      day:Math.max(1,Math.min(t.days,Math.floor((Math.max(t.startedAt,end-1)-t.startedAt)/DAY)+1))};
  }

  function coverageIncludes(data, from, to) {
    const c = data?.historyCoverage?.find(row => row.market === 'Kaspi');
    return !!c && Number(c.from) > 0 && c.from <= from && Math.max(c.to||0,c.liveTo||0)>=to
      && ![...(c.gaps || []), ...(c.repairs || [])].some(g => g.from < to && g.to > from);
  }

  function cancelledAdOrder(row) {
    return ['CANCELLED','CANCELLING','RETURNED','KASPI_DELIVERY_RETURN_REQUESTED'].includes(String(row.status).toUpperCase());
  }

  function experiment(t, snapshot, at) {
    const {baseline,start,end,baselineEnd,day}=experimentWindow(t,at);
    if(t.automatic&&end<=start)return {before:null,after:null,observedAfter:null,percent:null,day};
    const before = new Set(), after = new Set();
    for (const row of snapshot?.orders || []) {
      if (row.market !== 'Kaspi' || cancelledAdOrder(row) || String(row.orderedProductId || row.productId || '') !== t.productId) continue;
      const when = Number(row.creationDate);
      const key = String(row.orderId || row.code || '');
      if (!key) continue;
      if (when >= baseline && when < baselineEnd) before.add(key);
      if (when >= start && when < end) after.add(key);
    }
    const compare = snapshot?.orders?.length < LIMIT
      && coverageIncludes(snapshot, baseline, baselineEnd);
    const complete = compare && coverageIncludes(snapshot, start, end);
    return {
      before: compare ? before.size : null,
      after: complete || compare && after.size > 0 ? after.size : null,
      observedAfter: after.size || null,
      percent: compare && (complete || after.size > 0) && before.size > 0 ? Math.round((after.size / before.size - 1) * 100) : null,
      day,
    };
  }

  function campaignRows(batches, from, to, match, confirmed = '') {
    const campaigns = new Map(), snapshots = new Set(), nativeBySource = new Map();
    const ordered = [...batches].sort((a, b) => Number(b.importedAt) - Number(a.importedAt));
    let latestReport = confirmed;
    for (const batch of ordered) {
      const match = /^kaspi-auto-(\d+)-(\d+)-\d{4}-\d{2}-\d{2}$/.exec(String(batch.id));
      if ((match || batch.campaignId) && batch.fromDate <= to && batch.fromDate > latestReport) latestReport = batch.fromDate;
      if (!match || !batch.sourceKey) continue;
      const native = nativeBySource.get(batch.sourceKey) || new Set();
      native.add(match[1] + ':' + match[2]);
      nativeBySource.set(batch.sourceKey, native);
    }
    for (const batch of ordered) {
      const [, account, nativeId] = /^kaspi-auto-(\d+)-(\d+)-\d{4}-\d{2}-\d{2}$/.exec(String(batch.id)) || [];
      const campaignId = batch.campaignId || nativeId;
      const manual = !campaignId;
      const mapped = nativeBySource.get(batch.sourceKey);
      const key = manual ? (mapped?.size === 1 ? [...mapped][0] : 'manual:' + (batch.sourceKey || batch.campaignName || batch.fileName || batch.id))
        : String(batch.accountId || account || '') + ':' + campaignId;
      if (!campaigns.has(key)) campaigns.set(key, {
        key, manual: true, name: batch.campaignName || batch.fileName || 'Кампания Kaspi', products: new Map(), spend: 0, hasDay: false, latest: false,
      });
      const campaign = campaigns.get(key);
      if (!manual) {
        if (campaign.manual) campaign.name = batch.campaignName || campaign.name;
        campaign.manual = false;
      }
      const covered = new Set();
      for (const line of batch.lines || []) {
        const day = line.date || batch.fromDate;
        if (!(day >= from && day <= to)) continue;
        const id = JSON.stringify([key, day]);
        if (snapshots.has(id)) continue;
        if (!manual && day === latestReport && hasActivity(line)) campaign.latest = true;
        const sku = String(line.sku || '').trim();
        const product = match(line, batch.id);
        const linkKey = kaspiAdLinkKey(line, batch.id);
        const productId = product ? String(product.id) : '';
        const productKey = linkKey || (productId ? 'product:' + productId : 'name:' + (line.name || 'Неизвестный товар'));
        let row = campaign.products.get(productKey);
        if (!row) {
          row = { productId, sku, linkKey, name: product?.name || 'Нет привязки · '+(sku || 'без артикула'), sourceName:line.name || '', lines: [], last: null };
          campaign.products.set(productKey, row);
        }
        if (day >= from && day <= to) {
          const dated = {...line, day};
          row.lines.push(dated);
          row.spend = (row.spend || 0) + (Number(line.amount) || 0);
          campaign.spend += Number(line.amount) || 0;
          campaign.hasDay = true;
          if (!row.last || day > row.last.day) row.last = dated;
        }
        covered.add(id);
      }
      if (batch.lines?.length || !manual) {
        const start = Math.max(dayStart(from), dayStart(batch.fromDate));
        const end = Math.min(dayStart(to), dayStart(batch.toDate || batch.fromDate));
        for (let d = start; d <= end; d += DAY) covered.add(JSON.stringify([key,iso(d)]));
      }
      if (!batch.lines?.length && batch.fromDate >= from && (batch.toDate || batch.fromDate) <= to && batch.fromDate) {
        const id = JSON.stringify([key, batch.fromDate, batch.toDate || batch.fromDate, 'total']);
        const hasOverlap = [...covered].some(day => snapshots.has(day));
        if (!hasOverlap && !snapshots.has(id)) {
          snapshots.add(id);
          campaign.spend += Number(batch.amount) || 0;
          campaign.hasDay = true;
          if (Number(batch.amount) > 0) campaign.hasUnallocated = true;
          if (!manual && batch.fromDate === latestReport && Number(batch.amount) > 0) campaign.latest = true;
        }
      }
      for (const id of covered) snapshots.add(id);
    }
    return [...campaigns.values()].filter(c => c.hasDay || c.latest)
      .sort((a, b) => b.spend - a.spend || a.name.localeCompare(b.name, 'ru'));
  }

  function campaignMetrics(row, finance, claims) {
    if (!row.lines.length) return {};
    const out = Object.fromEntries(countKeys.map(k => [k, sum(row.lines, k)]));
    out.cpc = out.clicks > 0 ? row.spend / out.clicks : null;
    out.partial = {};
    for (const key of countKeys) {
      const known = row.lines.filter(line => number(line[key]) !== null);
      if (known.length && known.length < row.lines.length) out.partial[key] = sum(known, key);
    }
    out.score = number(row.last?.score);
    out.bid = number(row.last?.bid);
    out.averageBid = number(row.last?.averageBid);
    const withRefs = row.lines.every(line => Number.isSafeInteger(line.orders)
      && Array.isArray(line.orderCodes) && line.orders === line.orderCodes.length);
    const codes = [...new Set(row.lines.flatMap(line => line.orderCodes || []))];
    if (!withRefs || !row.productId || !finance || codes.some(code => claims.get(code + '|' + row.productId) !== 1)) return out;

    let margin = 0, matchedOrders = 0;
    for (const code of codes) {
      if (!finance.byCode.has(code)) return out;
      const order = finance.byCode.get(code);
      if (order===null) continue;
      const lines = order.lines.filter(line => String(line.productId) === row.productId);
      if (!lines.length || lines.some(line => line.unknownCost)) return out;
      margin += lines.reduce((total, line) => total + line.profit, 0);
      matchedOrders++;
    }
    out.matchedOrders = matchedOrders;
    out.profit = margin - row.spend;
    if (matchedOrders > 0 && out.clicks > 0) out.maxCpc = Math.max(0, margin / out.clicks);
    return out;
  }

  function productTotal(productId, totals) {
    if (!productId) return {profitReason:'Привяжи товар склада, чтобы увидеть его прибыль.'};
    if (!totals) return {profitReason:'История заказов Kaspi пока недоступна.'};
    const row=totals.byProduct.get(String(productId));
    if (row?.unknownCost) return {totalQty:number(row.orderCount??row.qty),profitReason:'Для части заказов неизвестна себестоимость товара.'};
    if (totals.historyIncomplete && !(number(row?.qty)>0)) return {profitReason:'История заказов за этот период неполная.'};
    if (!row) return totals.incomplete ? {profitReason:'Есть заказы или рекламные расходы без привязки к товару.'} : {totalProfit:0,totalQty:0};
    const qty=number(row.qty), revenue=number(row.revenue), costs=number(row.cost), fees=number(row.fees);
    const delivery=number(row.delivery), ads=number(row.ads);
    const result={totalProfit:number(row.profit),totalQty:number(row.orderCount??qty),totalPreliminary:totals.incomplete,
      historyIncomplete:totals.historyIncomplete, ads};
    if (!(qty>0&&revenue>0&&costs>0&&fees>=delivery&&delivery>=0&&ads>=0)
      || fees===null || delivery===null || ads===null) return result;
    const feeRate=(fees-delivery)/revenue;
    if (!(feeRate>=0&&feeRate<1)) return result;
    const costUnit=costs/qty, deliveryUnit=delivery/qty, adUnit=ads/qty;
    return {...result,costUnit,deliveryUnit,feeRate,feeUnit:fees/qty,adUnit,
      beforeAds:(revenue-costs-fees)/qty,
      baseFloor:Math.ceil((costUnit+deliveryUnit)/(1-feeRate)),
      adFloor:Math.ceil((costUnit+deliveryUnit+adUnit)/(1-feeRate))};
  }

  function totalProducts(products) {
    const unique=new Map();
    for (const entry of products) {
      if (!entry.row.productId) return null;
      unique.set(entry.row.productId,entry.m);
    }
    return unique.size?sum([...unique.values()],'totalProfit'):null;
  }

  const reviewActions = new Set(['lower','raise','price','margin','card']);
  const minBid = 3;
  const lowScore = m => m.score != null && m.score < 7;
  const targetCpc = m => m.maxCpc == null ? null : Math.floor(m.maxCpc*.85*100)/100;
  function advice(m, row, item, test, at) {
    if (active(test, at)) return 'test';
    if (!item || !row.lines.length) return 'unknown';
    if (m.baseFloor != null && (m.beforeAds <= 0 || m.price > 0 && m.price <= m.baseFloor)) return 'margin';
    if (m.clicks >= 30 && m.profit != null && m.profit < 0 && m.matchedOrders > 0) return 'lower';
    if (row.spend > 0 && m.orders === 0 && (m.clicks >= 30 || m.beforeAds > 0 && row.spend >= 3*m.beforeAds)) return 'lower';
    if (m.views >= 500 && m.clicks != null && m.clicks / m.views < 0.01) return 'card';
    if (!m.historyIncomplete && m.clicks >= 30 && m.orders > 0 && m.orders/m.clicks < .02 && lowScore(m) && m.adFloor != null && m.adFloor+1 < m.price) return 'price';
    if (m.totalProfit < 0 || row.spend > 0 && m.orders === 0) return 'watch';
    if (!m.totalPreliminary && m.score >= 7 && m.matchedOrders >= 5 && m.profit > 0 && targetCpc(m) > m.bid
      && m.bid >= minBid && m.averageBid > m.bid && m.views > 0 && m.views < 500 && productAvailableStock(item) > 0) return 'raise';
    return m.clicks >= 30 && m.profit != null && m.profit >= 0 ? 'keep' : 'unknown';
  }

  function bidHistory(row, campaign, finance, claims, from, to) {
    const [accountId,campaignId] = campaign.key.split(':');
    const changes = bidChanges.filter(x=>x.accountId===accountId && x.campaignId===campaignId && x.sku===row.sku);
    const byDay = new Map();
    for (const line of row.lines) {
      if (line.day < from || line.day > to) continue;
      if (!byDay.has(line.day)) byDay.set(line.day, []);
      byDay.get(line.day).push(line);
    }
    const byBid = new Map();
    const priceTest = tests()[row.productId];
    let excluded = 0;
    for (const [day,lines] of byDay) {
      const reported=number(lines[0].bid);
      const testedPrice=priceTest && day>=iso(baselineStart(priceTest)) && day<=iso(testEnd(priceTest));
      if (lines.length!==1 || !(reported>=minBid) || testedPrice || changes.some(x=>iso(x.at)===day)) {
        excluded++;
        continue;
      }
      if (!byBid.has(reported)) byBid.set(reported, []);
      byBid.get(reported).push(lines[0]);
    }
    const rows = [...byBid].map(([bid,lines])=>{
      const spend=sum(lines,'amount'), clicks=sum(lines,'clicks'), views=sum(lines,'views');
      const metrics=spend==null ? {} : campaignMetrics({...row,lines,spend},finance,claims);
      return {bid,days:lines.length,spend,clicks,views,cpc:clicks>0 && spend!=null ? spend/clicks : null,
        matchedOrders:metrics.matchedOrders,profitDay:metrics.profit==null ? null : metrics.profit/lines.length};
    });
    const best=rows.filter(x=>x.days>=7 && x.matchedOrders>=5 && x.profitDay>0)
      .sort((a,b)=>b.profitDay-a.profitDay || a.bid-b.bid)[0];
    return {rows,excluded,best,changes};
  }

  function bidHistoryHtml(history) {
    if (!history) return '';
    const {rows,excluded,best,changes}=history;
    return '<details class="kaw-bid-history"><summary>История ставок'+(best?' · выгоднее '+cash(best.bid):'')+'</summary>'
      + (rows.length ? rows.sort((a,b)=>a.bid-b.bid).map(x=>'<div class="kaw-note"><b>'+cash(x.bid)
        + (x===best?' · лучшая по доступным данным':'')+'</b> · дней '+x.days
        +' · показы/день '+value(x.views==null?null:x.views/x.days)+' · клики/день '+value(x.clicks==null?null:x.clicks/x.days)
        +' · расход '+cash(x.spend)+' · клик '+cash(x.cpc)+' · заказы '+value(x.matchedOrders)+' · прибыль/день '+cash(x.profitDay)+'</div>').join('')
        : '<div class="kaw-note">За этот период нет дневных отчётов с указанной ставкой.</div>')
      + (excluded?'<div class="kaw-note">Дней вне сравнения (тест цены, смена или неизвестная ставка): '+excluded+'.</div>':'')
      + changes.slice(-5).reverse().map(x=>'<div class="kaw-note">'+dateTime.format(x.at)+' · подтверждена ставка '+cash(x.bid)+'</div>').join('')
      + '</details>';
  }

  function weeklyBid(m, history) {
    if (!(m.bid>=minBid) || history.changes.some(x=>x.at>=m.weekStart)) return null;
    const failedThirty=state.settings?.kaspiCapBidTests?.[m.productId]?.some(test=>
      test.kind==='first30' && test.decision?.reason==='restored');
    if(failedThirty){
      if(m.totalPreliminary||!(m.profit<0||m.totalProfit<0))return null;
      if(m.bid===minBid)return {text:'Реклама в минусе при 3 ₸. Проверь паузу или цену.'};
      const bid=Math.max(minBid,Math.round((m.bid-3)*100)/100);
      return {bid,text:'После неудачного теста 30 ₸ снижаем ставку постепенно: '+cash(m.bid)+' → '+cash(bid)+'.'};
    }
    const scoreBelowTarget=m.score!=null && m.score<10;
    if (m.profit<0 || scoreBelowTarget) {
      if (m.bid===minBid) return m.profit<0 ? {text:'Реклама в минусе при 3 ₸. Проверь паузу.'} : null;
      const rollback=history.best?.bid;
      const cap=targetCpc(m);
      const next=Math.max(minBid,Math.round((m.bid-3)*100)/100);
      const bid=scoreBelowTarget ? next : rollback>=minBid && rollback<m.bid && rollback<=Math.min(cap ?? 0,bidLimit())
        ? rollback : Math.min(next,bidLimit());
      return {bid,text:(m.profit<0?'Расчётный убыток по рекламным заказам.':'Оценка ниже 10.')+' Ставка '+cash(m.bid)+' → '+cash(bid)+'.'};
    }
    if (!(m.profit>0 && m.matchedOrders>=5 && m.score===10)) return null;
    const ceiling=Math.min(targetCpc(m) ?? 0, bidLimit());
    if (!(ceiling>=minBid)) return null;
    const tried30=m.bid>=30 || history.changes.some(x=>x.bid===30) || history.rows.some(x=>x.bid===30);
    if(!tried30&&ceiling>=30)return {testBid:30,text:'Ставка 30 ₸ возможна как отдельный тест на 14 дней.'};
    const bid=Math.min(ceiling,m.bid+3);
    if (bid<=m.bid || (tried30 && !(m.views>0 && m.views<500))) return null;
    return {bid,text:'Оценка 10, рекламные заказы в плюсе по расчёту. Ставка '+cash(m.bid)+' → '+cash(bid)+'. Потолок '+cash(ceiling)+'.'};
  }

  const css = document.createElement('style');
  css.textContent = `
    .kaw { --ka-ink:#171826; --ka-muted:#5e6176; --ka-border:#e5e6ef; --ka-violet:#6743cf; color:var(--ka-ink); }
    .kaw-toolbar { display:flex; gap:7px; overflow-x:auto; padding:2px 0 7px; align-items:center; scrollbar-width:thin; }
    .kaw-toolbar > * { flex:none; white-space:nowrap; }
    .kaw-toolbar button { border:1px solid var(--ka-border); border-radius:9px; min-height:36px; padding:4px 11px; background:white; color:var(--ka-ink); font:inherit; font-size:12px; }
    .kaw-toolbar button[aria-pressed="true"] { background:#eee8ff; color:#4b2ca2; border-color:#d9caff; font-weight:700; }
    .kaw-controls { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:6px; margin:0 0 7px; }
    .kaw-controls > :only-child { grid-column:1/-1; }
    .kaw-choice { min-width:0; max-width:100%; min-height:40px; border:1px solid var(--ka-border); border-radius:10px; background:#fff; color:var(--ka-ink); padding:0 8px; font:inherit; font-size:13px; }
    .kaw-search-row .kaw-search { width:100%; margin:0; }
    .kaw-report-help { margin:3px 0 7px; color:#595469; font-size:12px; }
    .kaw-report-help summary { cursor:pointer; padding:5px 0; }
    .kaw-overview { display:flex; justify-content:space-between; align-items:center; gap:8px; padding:9px 10px; margin:3px 0 7px; background:#f3efff; border-radius:10px; font-size:12px; }
    .kaw-note { color:var(--ka-muted); font-size:11px; margin:5px 0; }
    .kaw-campaign { background:white; border:1px solid var(--ka-border); border-radius:10px; margin:5px 0; }
    .kaw summary { list-style:none; cursor:pointer; }
    .kaw summary::-webkit-details-marker { display:none; }
    .kaw-row { display:flex; gap:8px; align-items:center; padding:8px 9px; min-height:39px; font-size:12px; }
    .kaw-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .kaw-money { flex:none; white-space:nowrap; }
    .kaw-negative { color:#a12639; }
    .kaw-positive { color:#166744; }
    .kaw-search { width:100%; margin:2px 0 7px; padding:8px 10px; min-height:37px; border:1px solid var(--ka-border); border-radius:9px; font:inherit; }
    .kaw-caret { flex:none; color:var(--ka-muted); }
    .kaw details[open] > summary .kaw-caret { transform:rotate(180deg); }
    .kaw-product { border-top:1px solid var(--ka-border); margin-left:9px; }
    .kaw-product-summary.has-stats,.kaw-campaign-summary { display:grid; grid-template-columns:minmax(0,1.5fr) repeat(6,minmax(0,1fr)) 8px; gap:4px; height:46px; min-height:46px; box-sizing:border-box; }
    .kaw-campaign-summary { height:auto; margin-left:9px; }
    .kaw-campaign-summary .kaw-name { display:flex; flex-direction:column; gap:2px; font-size:11px; }
    .kaw-campaign-summary .kaw-name small { font-size:9px; color:var(--ka-muted); overflow:hidden; text-overflow:ellipsis; }
    .kaw-sort { display:flex; flex-direction:column; align-items:center; justify-content:center; width:100%; min-width:0; min-height:32px; padding:2px 0; border:1px solid var(--ka-border); border-radius:5px; background:#fff; color:var(--ka-muted); font:inherit; font-size:9px; cursor:pointer; }
    .kaw-sort[aria-pressed="true"] { background:#eee8ff; border-color:#d9caff; color:#4b2ca2; font-weight:700; }
    .kaw-product-summary.has-stats { padding-block:5px; }
    .kaw-product-summary .kaw-name { font-size:10px; line-height:1.15; white-space:normal; overflow-wrap:anywhere; }
    .kaw-product-summary .kaw-name > b { display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
    .kaw-product-summary.kaw-needs-link,.kaw-product-summary:has(.kaw-stock-zero) { height:auto; }
    .kaw .kaw-stock-zero { display:inline-block; max-width:100%; color:#852b19; background:#ffeadf; border-radius:4px; padding:2px 4px; font-size:10px; font-weight:650; line-height:1.2; }
    .kaw-product-summary .kaw-unlinked { color:#814300; background:#fff0d1; padding:2px 3px; border-radius:4px; }
    .kaw-unlinked > small { display:block; font-size:9px; font-weight:700; }
    .kaw-product-summary .kaw-unlinked > b { -webkit-line-clamp:2; }
    .kaw-product-summary .kaw-name.kaw-testing > b { color:#1854a1; }
    .kaw-bid-history { margin-block:6px; }
    .kaw-history-link { color:var(--ka-violet); background:none; border:0; padding:5px 0; font-size:12px; text-align:left; }
    .kaw-week-card { padding:8px; border-top:1px solid var(--ka-line); }
    .kaw-week-card h4 { margin:0 0 4px; font-size:13px; }
    .kaw-week-card .kaw-note { overflow-wrap:anywhere; }
    .kaw-weekly-body { padding:0 10px 10px; }
    #adsKaspiPanel,#kaspiAdsCanvas { min-inline-size:0;max-inline-size:100%; }
    #kaspiAdsCanvas { width:100%; }
    .kaw-week-now { display:block;color:#62558d;font-weight:700; }
    .kaw-profit-header>b { min-width:0;overflow-wrap:anywhere; }
    #adsKaspiPanel.kaw-profit-full { position:fixed!important;margin:0;inset:0;z-index:1500;overflow:auto;padding:max(10px,env(safe-area-inset-top)) max(10px,env(safe-area-inset-right)) max(12px,env(safe-area-inset-bottom)) max(10px,env(safe-area-inset-left));background:var(--ka-bg,#fff); }
    .kaw-profit-item { border:1px solid var(--ka-border);border-radius:12px;margin:8px 0;overflow:hidden; }
    .kaw-profit-item>summary { display:grid;grid-template-columns:minmax(24px,auto) minmax(0,1fr) auto auto auto;gap:8px;align-items:center;padding:11px 8px;cursor:pointer;font-size:13px; }
    .kaw-profit-rank { display:grid;justify-items:center;gap:2px;color:var(--ka-muted);line-height:1.15;font-variant-numeric:tabular-nums; }
    .kaw-profit-rank small { font-size:.82em;white-space:nowrap; }
    .kaw-week-rank { display:flex;gap:3px;flex-wrap:wrap;align-items:baseline;margin-top:3px;color:var(--ka-muted);font-variant-numeric:tabular-nums; }
    .kaw-week-rank b,.kaw-week-rank span { white-space:nowrap; }

    .kaw-profit-name { min-width:0; }
    .kaw-test-meter { --ka-test-fill:0%;border-radius:5px;background:linear-gradient(90deg,#e2edfc 0 var(--ka-test-fill),#f6f9fe var(--ka-test-fill) 100%);color:#172b3a; }
    .kaw-test-badge { display:table;margin-top:3px;padding:2px 4px;font-size:.8em;font-weight:650; }
    .kaw-test-cell { padding:2px;align-self:stretch; }
    .kaw-test-cell .kaw-test-price { display:block;font-weight:700; }
    .kaw-test-cell .kaw-test-label { display:block;margin-top:1px; }

    .kaw-profit-item.kaw-profit-out { border-color:#e3b867; }
    .kaw-profit-item.kaw-profit-out>summary { background:#fff4d9; }
    .kaw-auto-settings { margin:8px 0;padding:9px;border:1px solid var(--ka-border);border-radius:9px; }
    .kaw-auto-settings summary { font-weight:650;font-size:13px; }
    .kaw-test-daily { padding:6px 0;border-bottom:1px solid var(--ka-border); }
    .kaw-test-daily small { display:block;color:var(--ka-muted); }
    .kaw-test-past { margin-top:7px; }
    .kaw-auto-campaign { display:flex;justify-content:space-between;gap:8px;align-items:center;border-top:1px solid var(--ka-border);padding:5px 0; }
    .kaw-auto-campaign button { min-height:36px;border-radius:8px;border:1px solid var(--ka-border);background:white; }
    .kaw-auto-campaign button[aria-pressed="true"] { background:#e5f6eb;color:#196c40;border-color:#acd9b9; }
    .kaw-profit-control { display:flex;gap:8px;align-items:center;margin:8px 0; }
    .kaw-profit-control button { flex:none;min-height:38px;padding:4px 10px;border:1px solid var(--ka-border);border-radius:9px;background:#fff;color:var(--ka-ink);font:inherit;font-size:12px; }
    .kaw-profit-control input { flex:1;min-width:0;box-sizing:border-box; }
    .kaw-profit-item>summary b { overflow-wrap:anywhere; }
    .kaw-profit-item>summary span { white-space:nowrap; }
    .kaw-change.up { color:#197345;font-weight:700; }
    .kaw-change.down { color:#ac2934;font-weight:700; }
    .kaw-profit-scroll { max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:thin; }
    .kaw-profit-scroll:focus-visible { outline:2px solid var(--ka-violet);outline-offset:-2px; }
    .kaw-profit-grid { padding:0 6px 6px;min-width:920px; }
    .kaw-profit-swipe { padding:0 8px;margin:5px 0;color:var(--ka-muted);font-size:11px; }
    @media (min-width:980px) { .kaw-profit-swipe { display:none; } }
    @media (max-width:819px) {
      .kaw-profit-item>summary { grid-template-columns:minmax(22px,auto) minmax(0,1fr) auto auto auto;gap:4px;font-size:11px;padding:8px 5px; }
      .kaw-profit-item>summary span { white-space:normal; }
      .kaw-profit-item>summary>span:last-child { max-inline-size:5em;overflow-wrap:anywhere; }
    }
    .kaw-profit-header,.kaw-profit-week { display:grid;grid-template-columns:76px minmax(68px,1.2fr) repeat(8,minmax(43px,1fr)) repeat(2,minmax(65px,1.2fr));gap:5px; }
    .kaw-profit-header { padding:6px 7px 6px 10px;color:var(--ka-muted);font-size:11px; }
    .kaw-profit-week { --ka-week-bg:#fff;padding:7px;margin:4px 0;border-inline-start:3px solid var(--ka-border);background:var(--ka-week-bg);font-size:12px; }
    .kaw-profit-week.up { --ka-week-bg:#edf7f0;border-inline-start-color:#279964; }
    .kaw-profit-week.down { --ka-week-bg:#fbefef;border-inline-start-color:#bd454d; }
    .kaw-profit-header>:first-child,.kaw-profit-week>:first-child { position:sticky;inset-inline-start:0;z-index:1;background:var(--ka-week-bg,#fff);box-shadow:5px 0 4px -4px #17203340; }
    .kaw-profit-week div { overflow-wrap:anywhere;min-width:0; }
    .kaw-profit-week div>small:first-child { display:none; }
    .kaw-profit-provisional { display:block;color:var(--ka-muted);font-size:10px;font-style:normal; }
    .kaw-profit-event { display:block; }
    .kaw-weekly-table { width:100%; border-collapse:collapse; font-size:12px; font-variant-numeric:tabular-nums; }
    .kaw-weekly-table th,.kaw-weekly-table td { padding:5px 2px; text-align:right; border-bottom:1px solid var(--ka-border); }
    .kaw-weekly-table th:first-child { text-align:left; }
    .kaw-weekly-table thead th { font-size:10px; color:var(--ka-muted); }
    .kaw-weekly-item { padding:8px 0; border-top:1px solid var(--ka-border); overflow-wrap:anywhere; }
    .kaw-weekly-title { display:flex; align-items:baseline; justify-content:space-between; gap:8px; font-size:13px; }
    .kaw-weekly-title .kaw-history-link { flex:none; min-height:32px; padding-inline:8px; }
    .kaw-weekly-decision > summary { padding-block:6px; font-size:11px; color:var(--ka-muted); }
    .kaw-weekly-item p,.kaw-weekly-body p { margin:4px 0; }
    .kaw-weekly-filters { flex-wrap:wrap; overflow:visible; padding-block:8px; }
    .kaw-testing > small { display:block; font-size:8px; color:#1854a1; }
    .kaw-product-summary .kaw-testing > b { -webkit-line-clamp:2; }
    .kaw-product-summary .kaw-name.kaw-review > b { color:#a12639; }
    .kaw-product-summary .kaw-name.kaw-cost-error > b { color:#a12639; -webkit-line-clamp:3; }
    .kaw-product[open] > .kaw-product-summary.has-stats { height:auto; }
    .kaw-product[open] > .kaw-product-summary .kaw-name > b { display:block; }
    .kaw-product-summary.has-stats .kaw-cell { min-width:0; width:100%; padding-inline:3px; }
    .kaw-product-summary.has-stats .kaw-cell > b { max-width:100%; overflow:hidden; text-overflow:ellipsis; }
    .kaw-cell { display:flex; flex-direction:column; align-items:center; justify-content:center; min-height:30px; padding:2px 4px; border-radius:5px; background:#f5f5f8; white-space:nowrap; font-variant-numeric:tabular-nums; line-height:1.15; }
    .kaw-cell > small { color:var(--ka-muted); font-size:9px; }
    .kaw-cell > b { font-size:11px; }
    .kaw-cell.kaw-bid { color:#4b2ca2; background:#eee8ff; border:1px solid #d9caff; font:inherit; cursor:pointer; min-width:40px; }
    .kaw-cell.kaw-bid:disabled { opacity:.6; cursor:default; }
    .kaw-cell.kaw-bid small { color:inherit; }
    .kaw-panel { padding:0 9px 8px; }
    .kaw-metrics { display:flex; gap:9px 13px; flex-wrap:wrap; margin:4px 0 7px; font-size:11px; color:var(--ka-muted); }
    .kaw-metrics b { color:var(--ka-ink); }
    .kaw-form { display:flex; align-items:end; gap:6px; margin:7px 0; overflow:auto; padding-bottom:4px; }
    .kaw-form label { flex:none; font-size:11px; color:var(--ka-muted); }
    .kaw-form input,.kaw-form select { display:block; width:76px; margin-top:3px; height:37px; border:1px solid var(--ka-border); border-radius:8px; padding:4px 5px; font-size:13px; background:white; }
    .kaw-form button { flex:none; white-space:nowrap; }
    .kaw-link-form { display:grid; gap:6px; margin:6px 0; }
    .kaw-link-results { max-height:190px; overflow:auto; display:grid; gap:2px; }
    .kaw-link-results button { text-align:left; min-height:38px; padding:6px 8px; background:#f5f5f8; border:1px solid transparent; border-radius:5px; }
    .kaw-link-results button[aria-pressed="true"] { border-color:var(--ka-violet); background:#eee8ff; }
    .kaw-link-form button:disabled { opacity:.55; }
  `;
  document.head.append(css);

  let days = 30, mode = 'profit', rendered = false, history = false;
  let sortKey = 'spend', sortDirection = 'desc', weeklyFilter='all';
  let weeklyProduct = null;
  const sortLabels = {spend:'Расход',clicks:'Клики',orders:'Заказы',bid:'Ставка',price:'Цена',profit:'Прибыль'};
  let data = null, pending = '', failure = false, linkVersion = 0;
  let reportCache = null, search = '', catalogLimit = 50, paint = null;
  let confirmedAdDays = new Set(), bidChanges = [], bidObservations = [];
  const dateTime = new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Almaty',day:'numeric',month:'numeric',hour:'2-digit',minute:'2-digit'});
  const weekDate = new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Almaty',day:'numeric',month:'short'});
  const expanded = new Set(), productExpanded = new Set(), forms = new Set(), detailBodies = new Map();
  const bidRows = new Map(), bidValues = new Map(), bidForms = new Set();
  const priceRows = new Map(), priceForms = new Set(), priceChanges = new Map();
  let priceSnapshot = new Map(), priceRequest = null, priceReadAt = 0, priceError = '';
  const productStats = new Map();
  let statsVersion = 0;
  const emptyTests = {};
  const tests = () => state.settings.kaspiPriceTests || emptyTests;
  const bidLimit = () => number(state.settings.kaspiWeeklyBidLimit) ?? 30;
  const priceChange = id => state.settings.kaspiWeeklyPriceDraft?.productId===id
    ? state.settings.kaspiWeeklyPriceDraft : priceChanges.get(id);
  const root = () => document.getElementById('kaspiCampaignWorkbench');

  let identityReadAt=0,identityPending=false,identityTimer=null;
  function readIdentities(){
    if(typeof adsApi!=='function'||identityPending||Date.now()-identityReadAt<60000)return;
    identityPending=true;identityReadAt=Date.now();
    adsApi('/api/kaspi-marketing/identities').then(snapshot=>{
      if(!Array.isArray(snapshot.items))return;
      const codes=new Map(snapshot.items.map(row=>[String(row.productCode),row.merchantSkus]));
      let changed=false;
      const batches=(state.kaspiAdExpenses||[]).map(batch=>({...batch,lines:(batch.lines||[]).map(line=>{
        const merchants=codes.get(String(line.sku));
        if(!merchants || JSON.stringify(line.kaspiMerchantSkus)===JSON.stringify(merchants))return line;
        changed=true;return {...line,kaspiMerchantSkus:merchants};
      })}));
      if(changed){state.kaspiAdExpenses=batches;reportCache=null;data=null;draw();}
      if(snapshot.pending>0&&!identityTimer)identityTimer=setTimeout(()=>{
        identityTimer=null;identityReadAt=0;if(root()&&!root().closest('[hidden]'))readIdentities();
      },15000);
    }).catch(()=>{}).finally(()=>{identityPending=false});
  }

  function readPrices() {
    if (!window.kaspiAdvertisingPrices || priceRequest || Date.now()-priceReadAt<2*60000) return;
    priceReadAt=Date.now();
    priceRequest=window.kaspiAdvertisingPrices.load().then(snapshot=>{
      if (!Array.isArray(snapshot.rows)) throw Error('Не удалось загрузить цены Kaspi.');
      priceSnapshot=new Map(snapshot.rows.map(row=>[String(row.productId),number(row.price)]));
      priceError='';
    }).catch(error=>{priceError=error.message || 'Не удалось загрузить цены Kaspi.';})
      .finally(()=>{priceRequest=null;statsVersion++;draw(false);});
  }

  const statsKey = (campaign,from,to) => JSON.stringify([campaign.key,from,to]);
  function readProductStats(campaigns,from,to) {
    if (typeof adsApi!=='function') return;
    for (const campaign of campaigns) {
      const native=/^([0-9]+):([0-9]+)$/.exec(campaign.key);
      if (!native) continue;
      const key=statsKey(campaign,from,to), cached=productStats.get(key), at=Date.now();
      if (cached && (cached.pending || at-cached.updatedAt<5*60000)) continue;
      const record={accountId:native[1],campaignId:native[2],pending:true,updatedAt:at,items:cached?.items};
      productStats.set(key,record);
      const query=new URLSearchParams({accountId:native[1],campaignId:native[2],from,to});
      adsApi('/api/kaspi-marketing/products?'+query).then(snapshot=>{
        if (snapshot.accountId!==native[1] || snapshot.campaignId!==native[2] || snapshot.from!==from
          || snapshot.to!==to || !Array.isArray(snapshot.products)) throw Error('Не совпал период статистики Kaspi.');
        record.items=new Map(snapshot.products.map(row=>[String(row.sku),row]));
        record.error='';
      }).catch(error=>{record.error=error.message || 'Не удалось загрузить показатели Kaspi.';})
        .finally(()=>{
          record.pending=false;
          record.updatedAt=Date.now();
          statsVersion++;
          draw(false);
        });
    }
  }

  function readAnalytics(from, to, list, at) {
    const activeOrRecent = Object.values(list).filter(t => t?.startedAt > 0 && at - t.startedAt < 90 * DAY);
    const earliest = Math.min(dayStart(from), ...activeOrRecent.map(test=>dayStart(iso(baselineStart(test)))));
    const key = JSON.stringify([from, to, earliest, Math.floor(at / 300000), linkVersion]);
    if (pending === key || data?.key === key) return;
    pending = key;
    const end=activeOrRecent.length?at:dayStart(to)+DAY;
    const query = new URLSearchParams({market:'Kaspi',after:Math.floor(earliest),before:Math.floor(end),limit:LIMIT,history:1,adOrderCoverage:1});
    Promise.resolve().then(async()=>{
      const orders=await apiJson(MILLIONER_API+'/api/orders?'+query);
      const model=await window.kaspiAdOrderModel?.(orders,{from,to});
      if (pending !== key) return;
      const finance=model&&!model.historyIncomplete?{byCode:model.byCode}:null;
      const totals=model&&{...model,byProduct:new Map(model.products.filter(row=>row.productId).map(row=>[String(row.productId),row]))};
      data={key,from,to,orders,finance,totals};
      failure=false;
    }).catch(()=>{
      if(pending!==key)return;
      data={key,from,to,orders:null,finance:null,totals:null};
      failure=true;
    }).finally(()=>{
      if(pending===key){pending='';draw(false)}
    });
  }

  function experimentLabel(t, at) {
    const result = experiment(t, data?.orders, at);
    if (result.after == null) return result.observedAfter == null ? 'Ждём данные заказов' : result.observedAfter + ' заказов видно';
    return 'Заказы: '+result.before+' → '+result.after+(result.percent==null?'':' · '+(result.percent>0?'+':'')+result.percent+'%');
  }

  function testProfit(t, at) {
    const snapshot=data?.orders;
    if (!snapshot?.orders || snapshot.orders.length>=LIMIT || typeof window.kaspiAdOrderModel!=='function') return null;
    const measured=t.automatic?experimentWindow(t,at):null;
    const testStart=measured?.start??Math.ceil((t.startedAt+OFFSET)/DAY)*DAY-OFFSET;
    const end=measured?.end??Math.min(dayStart(iso(at)),t.weekly&&!t.stoppedAt?testStart+t.days*DAY:dayStart(iso(testEnd(t))));
    if(end<=testStart)return null;
    const beforeStart=dayStart(iso(baselineStart(t)));
    function profit(from,until){
      if(!coverageIncludes(snapshot,from,until))return null;
      for(let d=from;d<until;d+=DAY)if(!confirmedAdDays.has(iso(d)))return null;
      const model=window.kaspiAdOrderModel(snapshot,{from:iso(from),to:iso(until-DAY)});
      if(!model||(model.automationIncomplete??model.incomplete))return null;
      const item=prod(t.productId);
      const codes=[t.advertisingSku,...(item?kaspiSkus(item):[])].filter(Boolean).map(String);
      if(model.automationIssues?.unmatchedAdRows?.some(row=>codes.includes(String(row.sku))))return null;
      const row=model.products.find(row=>String(row.productId)===String(t.productId));
      if(row?.unknownCost)return null;
      return {profit:(row?row.profit:0)/((until-from)/DAY),orders:row?.orderCount??0};
    }
    const before=profit(beforeStart,beforeStart+end-testStart),after=profit(testStart,end);
    return before==null||after==null?null:{before:before.profit,after:after.profit,beforeOrders:before.orders,afterOrders:after.orders,basis:'orders'};
  }

  function linkCandidates(query) {
    const needle = query.trim().toLowerCase();
    return state.products.filter(item =>
      !String(item.id).startsWith('inferno:') && item.kind !== 'variant-group'
      && (typeof window.isWarehouseCatalogProduct !== 'function' || window.isWarehouseCatalogProduct(item))
      && [item.name,...kaspiSkus(item)].some(field => String(field || '').toLowerCase().includes(needle)))
      .sort((a,b) => a.name.localeCompare(b.name,'ru'));
  }

  function linkOptions(query, current = '') {
    const candidates = linkCandidates(query);
    const listed = candidates.slice(0,50);
    const selected = current && candidates.find(item => String(item.id) === current);
    if (selected && !listed.includes(selected)) listed.unshift(selected);
    if (!listed.length) return '<div class="kaw-note">Товары не найдены</div>';
    return listed.map(item => {
      const id=String(item.id), sku=kaspiSkus(item).find(Boolean);
      return '<button type="button" data-ka-link-pick="'+esc(id)+'" aria-pressed="'+(id===current)+'">'
        +esc(item.name + (sku ? ' · '+sku : ''))+'</button>';
    }).join('')+(candidates.length>50?'<div class="kaw-note">Уточни поиск, чтобы увидеть остальные товары.</div>':'');
  }

  function linkEditor(row, item) {
    const links=state.settings.kaspiAdProductLinks;
    const manual=row.linkKey && links && Object.hasOwn(links,row.linkKey);
    if (!row.linkKey || (item && !manual)) return '';
    const selected=manual ? row.productId : '';
    return '<form class="kaw-link-form" data-ka-link-form="'+esc(row.linkKey)+'">'
      +'<input type="search" class="kaw-search" data-ka-link-search aria-label="Поиск товара склада" placeholder="Название или артикул">'
      +'<input type="hidden" name="product" value="'+esc(selected)+'">'
      +'<div class="kaw-link-results" data-ka-link-results aria-label="Товары склада">'+linkOptions('',selected)+'</div>'
      +'<div class="kaw-toolbar"><button type="submit" data-ka-link-confirm'+(selected?'':' disabled')+'>Привязать</button>'
      +(manual ? '<button type="submit" value="remove">Снять ручную привязку</button>' : '')
      +'</div></form>';
  }

  function insufficientAdvice(m, row) {
    if (!row.spend && m.clicks === 0) return 'За выбранный период у этой рекламы нет расхода и кликов. Минус в общей прибыли сам по себе не говорит, что нужно менять ставку.';
    if (m.orders == null) return 'В выгрузке за выбранный период нет полного числа рекламных заказов. После обновления статистики рекомендация пересчитается.';
    if (m.orders === 0) return 'Рекламных заказов пока нет. По текущему расходу и кликам ещё рано менять ставку или цену.';
    if (m.profit == null) return 'Пока не удалось связать рекламные заказы с товарами и их себестоимостью.';
    return 'Подтверждённых кликов и заказов пока мало для рекомендации по цене или ставке.';
  }

  function weeklyProductButton(id, label='История по неделям', name='') {
    return '<button class="kaw-history-link" type="button" data-ka-weekly-product="'+esc(id)+'" data-ka-weekly-name="'+esc(name)+'">'+label+'</button>';
  }

  function productBody(row, m, kind, t, at) {
    const item = prod(row.productId), running = active(t, at);
    const metric = key => m[key] == null && m.partial?.[key] != null ? value(m.partial[key]) + '*' : value(m[key]);
    const metrics = [
      ['Расход', cash(row.lines.length ? row.spend : null)], ['Показы', metric('views')],
      ['Клики', metric('clicks')], ['Корзины', metric('carts')], ['Рекл. заказы', metric('orders')],
      ['Заказы сверены', value(m.matchedOrders)], ['Цена клика', cash(m.cpc)], ['Окупается до', cash(m.maxCpc)], ['Оценка Kaspi', value(m.score)],
    ];
    if (m.totalProfit != null) metrics.push(['Расчёт по всем заказам Kaspi','≈ '+cash(m.totalProfit)]);
    if (m.totalQty != null) metrics.push(['Все заказы',value(m.totalQty)]);
    if (m.profit != null) metrics.push(['Расчёт по рекламным заказам',cash(m.profit)]);
    if (m.bid != null) metrics.push(['Ставка', cash(m.bid)]);
    if (m.costUnit != null) metrics.push(['Себестоимость / шт.',cash(m.costUnit)],
      ['Комиссии и доставка / шт.',cash(m.feeUnit)],['Реклама / шт.',cash(m.adUnit)],
      ['До рекламы / шт.',cash(m.beforeAds)],['Цена без убытка с рекламой ≈',cash(m.adFloor)]);
    const target=targetCpc(m);
    const reason = {
      lower: m.orders === 0
        ? 'Расход уже есть, рекламных заказов — 0. Сначала снизь ставку или поставь товар на паузу. Для расчёта окупаемости нужны рекламные заказы.'
        : target==null ? 'Расход выше расчётной маржи рекламных заказов. Снизь ставку небольшим шагом и сравни заказы и расход.'
        : target>=minBid ? (m.bid > target
          ? 'Протестируй ставку до '+cash(target)+'. Сравни фактическую цену клика и число заказов после изменения.'
          : 'Текущая ставка уже в расчётном диапазоне. Проверь расход и заказы за период после последнего изменения ставки.')
        : 'Расчётный порог ниже минимальной ставки Kaspi. Рассмотри паузу и проверь маржу.',
      raise: 'Можно протестировать ставку до '+cash(Math.min(Math.floor(m.bid*1.1*100)/100,target))+'. Следи за фактической ценой клика и заказами.',
      margin: 'Проверь себестоимость, доставку и цену. Маржа до рекламы исчерпана по заказам или при текущей цене. Снижение цены усилит убыток.',
      price: 'Сравни цену с конкурентами. Если она выше рынка, можно протестировать снижение с запасом выше расчётной цены без убытка.',
      card: 'Товар часто видят, но редко открывают. Начни с главного фото и цены в выдаче.',
      watch: insufficientAdvice(m,row),
      unknown: row.lines.length && m.orders == null ? 'В выгрузке нет полной статистики рекламных заказов.'
        : row.lines.length && !m.profitReason && m.profit == null ? 'Окупаемость рекламных заказов пока не подтверждена.' : '',
      unadvertised: row.sku ? 'Артикул Kaspi · '+row.sku : '',
    }[kind];
    const scoreNote=lowScore(m)
      ? 'Оценка конверсии ниже 7. Проверь фото, описание, отзывы и цену у конкурентов. Снижать цену имеет смысл при запасе маржи.'
      : m.score>=7 ? 'Оценка конверсии в высокой категории Kaspi (7–10).' : '';
    const outcome = t ? testProfit(t,at) : null;
    const appliedDecision=t?.decision;
    const decision = appliedDecision
      ? appliedDecision.inconclusive ? 'Тест без достоверного результата.'
        : appliedDecision.applied ? 'Выигравшая цена в прайсе · '+cash(appliedDecision.winner) : 'После теста цена изменена вручную.'
      : t?.automatic && !running && !t.stoppedAt ? 'Ждём подтверждённые данные для сравнения.'
      : t?.weekly && !running && !t.stoppedAt && outcome
      ? (outcome.after>outcome.before?'Оставить '+cash(t.after):'Вернуть '+cash(t.before)) : '';
    const measured=t?experimentWindow(t,at):null;
    const testLabel=t?.automatic&&running?(t.exposureTracked&&!t.fetchedAt?'Ждёт прайс':(t.restoredAt||measured.day>=t.days)?'Сверка · '+t.days+'/'+t.days:'Полных дней '+measured.day+'/'+t.days+' · Тест цены'):running?'День '+measured.day+'/'+t.days+' · Тест цены':'Тест завершён';
    const dates=measured&&measured.end>measured.start?'До: '+iso(measured.baseline)+' — '+iso(measured.baselineEnd-1)+' · После: '+iso(measured.start)+' — '+iso(measured.end-1):'Ожидание первого полного дня';
    const testInfo = t
      ? '<div class="kaw-note"><b>'+testLabel+' · '+ cash(t.before) + ' → ' + cash(t.after) + '</b> · ' + esc(experimentLabel(t, at))
        + ' · все заказы Kaspi, предварительно</div><div class="kaw-note">'+dates+'</div><div class="kaw-note">'+(outcome
          ? 'Прогноз по заказам после рекламы в день · ≈ '+cash(outcome.before)+' → ≈ '+cash(outcome.after)+' (полные дни). Изменение: '+(outcome.after-outcome.before>0?'+':'')+cash(outcome.after-outcome.before)+'/день'
          : 'Сравнение появится после сверки полных дней заказов и расходов.')+'</div>' : '';
    const priceMismatch=running && !t.restoredAt && number(m.price)>0 && Math.abs(m.price-t.after)>.005
      ? '<div class="kaw-note" role="status">В прайсе склада '+cash(m.price)+', в тесте '+cash(t.after)+'. Проверь цену в Kaspi. Если она ещё не изменилась, заверши тест и начни заново после применения новой цены.</div>' : '';
    const change=priceChange(row.productId);
    const form = item && !m.costError && forms.has(row.productId) && !running ? '<form class="kaw-form" data-ka-test="'+esc(row.productId)+'">'
      + '<label>Было, ₸<input required type="number" name="before" min="1" step="0.01"'+(change?.weekly?' readonly':'')+' value="'+(change?.before ?? m.price ?? '')+'"></label>'
      + '<label>Стало, ₸<input required type="number" name="after" min="1" step="0.01"'+(change?.weekly?' readonly':'')+' value="'+(change?.after ?? '')+'"></label>'
      + '<label>Дней<input required type="number" name="days" min="1" max="60"'+(change?.weekly?' readonly':'')+' value="'+(change?.weekly?(change.days||7):14)+'"></label>'
      + '<button class="btn dark" type="submit">Начать</button></form><div class="kaw-note">Цена передаётся через прайс Kaspi. Начни тест после обновления цены в магазине. «Было» — прежняя цена, «Стало» — новая. Кнопка «Начать» не меняет цену.</div>' : '';
    const experimentProposal = m.weeklyPrice && !m.costError ? '<div class="kaw-note"><b>Тест на 14 дней · '+cash(m.price)+' → '+cash(m.weeklyPrice)
      +' · ≥'+cash(m.testProfitFloor)+' до рекламы</b></div><div class="kaw-note">Себестоимость на складе '+cash(m.testCost)+' за шт. Минимальная прибыль — 50% себестоимости, от 100 ₸ после комиссии и доставки.</div>' : '';
    const bidProposal = m.weeklyBid ? '<div class="kaw-note"><b>'+esc(m.weeklyBid.text)+'</b></div>' : '';
    const controls = item && (running || !m.costError && !change?.weekly) ? '<div class="kaw-toolbar"><button type="button" data-ka-'+(running ? 'finish' : 'open-test')+'="'+esc(row.productId)+'">'+(running ? 'Завершить тест' : 'Тест цены')+'</button></div>' : '';
    const identity = row.lines.length ? '<div class="kaw-note">Код рекламы Kaspi · '+esc(row.sku || 'не указан')+'</div>'+(row.last?.kaspiMerchantSkus?.length?'<div class="kaw-note">Артикул продавца · '+row.last.kaspiMerchantSkus.map(esc).join(', ')+'</div>':'')
      +(!item?'<div class="kaw-note">Нет совпадения со складским товаром. Название в выгрузке · '+esc(row.sourceName || 'не указано')+'</div>':'') : '';
    return identity+linkEditor(row,item)+(row.lines.length ? '<div class="kaw-metrics">'+metrics.map(([label, x])=>'<span>'+label+' <b>'+x+'</b></span>').join('')
      + '</div>' : '')+(Object.keys(m.partial || {}).length ? '<div class="kaw-note">* Сумма по дням с доступными данными.</div>' : '')
      +(m.totalPreliminary?'<div class="kaw-note">Прогноз предварительный: часть заказов или расходов ещё не учтена.</div>':'')
      +(m.historyIncomplete?'<div class="kaw-note">В прогнозе только загруженные заказы. История за период неполная.</div>':'')
      +(m.costError?'<div class="kaw-note kaw-negative" role="status">'+missingTestCost+'</div>':'')
      +(m.profitReason?'<div class="kaw-note">'+esc(m.profitReason)+'</div>':'')
      +(reason?'<div class="kaw-note"><b>'+esc(actions[kind]||'')+'</b> '+esc(reason)+'</div>':'')
      +(scoreNote?'<div class="kaw-note">'+esc(scoreNote)+'</div>':'')+experimentProposal+bidProposal+testInfo+(decision?'<div class="kaw-note"><b>'+decision+'</b></div>':'')+priceMismatch+controls+form+bidHistoryHtml(m.bidHistory)
      +(item?weeklyProductButton(row.productId):'');
  }

  function productCells(row, campaign, m, key) {
    const cell = (label, description, metric, partial = false) =>
      '<span class="kaw-cell '+(label.startsWith('Прогноз')?tone(metric):'')+'" title="'+esc(description+' · '+value(metric)+(partial?' (доступные дни)':''))+'">'
      +'<small>'+label+'</small><b>'+compact(metric)+(partial?'*':'')+'</b></span>';
    const count = key => m[key] ?? m.partial?.[key];
    const native = campaign.latest && !active(tests()[row.productId],Date.now()) && /^([0-9]+):([0-9]+)$/.exec(campaign.key);
    const currentBid = bidValues.has(key) ? bidValues.get(key) : m.bid;
    if (native && row.sku) bidRows.set(key,{accountId:native[1],campaignId:native[2],sku:row.sku,bid:currentBid,productId:row.productId});
    const bid = native && row.sku
      ? '<button type="button" class="kaw-cell kaw-bid" data-ka-bid="'+esc(key)+'"'
        +' aria-label="'+esc('Изменить ставку за клик · '+row.name)+'">'
        +'<small>Ставка ✎</small><b>'+value(currentBid)+'</b></button>'
      : cell('Ставка','Ставка за клик, ₸',m.bid);
    const priceLocked=active(tests()[row.productId],Date.now());
    const warehousePrice=number(prod(row.productId)?.kaspiPrice);
    m.price=number(m.price) ?? (warehousePrice>0?warehousePrice:priceSnapshot.get(row.productId)) ?? null;
    if (row.productId) priceRows.set(key,{productId:row.productId,price:m.price,weeklyPrice:m.weeklyPrice,
      rates:m.weeklyPrice?{deliveryUnit:m.deliveryUnit,feeRate:m.feeRate}:null,
      sku:kaspiSkus(prod(row.productId) || {}).find(sku=>String(sku || '').trim()) || ''});
    const price = row.productId
      ? '<button type="button" class="kaw-cell kaw-bid" data-ka-price="'+esc(key)+'"'+(priceLocked?' disabled':'')
        +' title="'+(priceLocked?'Идёт тест цены':'Изменить цену в прайсе Kaspi')+'" aria-label="'+esc('Изменить цену · '+row.name)+'">'
        +'<small>Цена ✎</small><b>'+compact(m.price)+'</b></button>'
      : cell('Цена','Цена прайса Kaspi, ₸',null);
    if (!row.lines.length) return price;
    return cell('Расход','Расход, ₸',row.spend)
      + cell('Клики','Клики',count('clicks'),m.clicks == null && count('clicks') != null)
      + cell('Заказы','Рекламные заказы',count('orders'),m.orders == null && count('orders') != null)
      + bid+price+cell('Прогноз ≈',m.totalProfit == null ? (m.profitReason || 'Заказы загружаются') : 'Прогноз по заказам товара в Kaspi за период после всех расходов и всей рекламы, по расчётным тарифам',m.totalProfit,!!m.totalPreliminary);
  }

  function stockBadge(item) {
    if(!item || typeof productAvailableStock!=='function' || !kaspiSkus(item).some(Boolean))return '';
    if(productAvailableStock(item)!==0)return '';
    return '<small class="kaw-stock-zero">Нет в наличии</small>';
  }

  function renderProduct(row, campaign, m, kind, t, at) {
    const key = campaignProductKey(row,campaign);
    const open = productExpanded.has(key);
    const unlinked = !row.productId && row.lines.length > 0;
    const name = unlinked ? row.sourceName || row.sku : row.name;
    const nameClass = unlinked ? ' kaw-unlinked' : m.costError ? ' kaw-cost-error' : kind==='test' || m.weeklyPrice ? ' kaw-testing' : reviewActions.has(kind) ? ' kaw-review' : '';
    const body = () => productBody(row,m,kind,t,at);
    detailBodies.set(key, body);
    const cells = productCells(row,campaign,m,key);
    const bidInput = bidRows.get(key);
    const bidTest=state.settings.kaspiCapBidTests?.[row.productId]?.at(-1);
    const runningBid=bidTest?.startedAt&&!bidTest.decision&&bidTest.sku===row.sku;
    const bidBadge=runningBid?'<small>Тест ставки · '+cash(bidTest.before)+' → '+cash(bidTest.after)+'</small>':'';
    const testBadge = m.costError ? '' : kind==='test' ? '<small>Тест цены · '+(t.automatic?tablePriceTest(t,at)?.label||'Сверка':Math.min(t.days,1+Math.floor((at-t.startedAt)/DAY))+'/'+t.days)+'</small>' : m.weeklyPrice ? '<small>Тест на 14 дней</small>' : '';
    const editor = bidForms.has(key) && bidInput ? '<form class="kaw-form kaw-bid-form" data-ka-bid-form="'+esc(key)+'">'
      +'<label>Ставка за клик, ₸<input name="bid" type="number" min="3" step="0.01" required value="'+(m.weeklyBid?.bid ?? bidInput.bid ?? '')+'"></label>'
      +'<button class="btn dark" type="submit">Применить</button><button class="btn" type="button" data-ka-bid-cancel="'+esc(key)+'">Отмена</button>'
      +'<span class="kaw-note" role="status"></span></form>' : '';
    const priceInput=priceRows.get(key);
    const priceEditor=priceForms.has(key) && priceInput ? '<form class="kaw-form" data-ka-price-form="'+esc(key)+'">'
      +'<label>Цена Kaspi, ₸<input name="price" type="number" min="1" step="0.01" required value="'+(m.weeklyPrice ?? priceInput.price ?? '')+'"></label>'
      +'<button class="btn dark" type="submit">Сохранить</button><button class="btn" type="button" data-ka-price-cancel="'+esc(key)+'">Отмена</button>'
      +'<span class="kaw-note" role="status"></span></form><div class="kaw-note">Прайс Kaspi · '+esc(priceInput.sku)+'. Изменение передаётся через прайс.</div>' : '';
    return '<details class="kaw-product" data-ka-product="'+esc(key)+'"'+(open?' open':'')+'><summary class="kaw-row kaw-product-summary'+(row.lines.length?' has-stats':'')+(unlinked?' kaw-needs-link':'')+'" title="'+esc(name || 'Нужна привязка')+'">'
      + '<span class="kaw-name'+nameClass+'">'+(unlinked?'<small>Нужна привязка</small>':'')+(name?'<b>'+esc(name)+'</b>':'')+testBadge+bidBadge+stockBadge(prod(row.productId))+'</span>'
      + cells + '<span class="kaw-caret" aria-hidden="true">⌄</span></summary>'
      + '<div class="kaw-panel" data-ka-body'+(open?' data-ka-filled':'')+'>'+(open?body():'')+'</div></details>'+editor+priceEditor;
  }

  const tone = profit => profit < 0 ? 'kaw-negative' : profit > 0 ? 'kaw-positive' : '';
  function compareProducts(a,b,campaign) {
    const metric = item => {
      if (sortKey==='spend') return item.row.lines.length ? item.row.spend : null;
      if (sortKey==='bid') {
        const key=JSON.stringify([campaign.key,item.row.sku,item.row.productId,item.row.name]);
        return bidValues.get(key) ?? item.m.bid;
      }
      return sortKey==='profit'?item.m.totalProfit:item.m[sortKey] ?? item.m.partial?.[sortKey];
    };
    const av=number(metric(a)), bv=number(metric(b));
    if (av===null && bv!==null) return 1;
    if (bv===null && av!==null) return -1;
    const difference=av===null ? 0 : (av-bv)*(sortDirection==='asc'?1:-1);
    return difference || a.row.name.localeCompare(b.row.name,'ru');
  }

  function sortButtons() {
    return Object.entries(sortLabels).map(([key,label])=>{
      const selected=key===sortKey, arrow=selected?(sortDirection==='asc'?'↑':'↓'):'↕';
      return '<button type="button" class="kaw-sort" data-ka-sort="'+key+'" aria-pressed="'+selected+'"'
        +' aria-label="Сортировать · '+label+'" title="'+(selected?(sortDirection==='asc'?'По возрастанию':'По убыванию'):'Сортировать по убыванию')+'">'
        +'<span>'+label+'</span><span aria-hidden="true">'+arrow+'</span></button>';
    }).join('');
  }
  function button(attr, id, label, chosen) {
    return '<button type="button" data-ka-'+attr+'="'+id+'" aria-pressed="'+(chosen === id)+'">'+label+'</button>';
  }

  let profitCampaign='', profitCampaignName='', testHistoryOpen=false, testHistoryPastOpen=false;
  const campaignProductSelection=new Map();
  const campaignSelectionKey=row=>row.sku?'sku:'+row.sku:row.linkKey?'link:'+row.linkKey:'product:'+row.productId;
  const campaignProductKey=(row,campaign)=>JSON.stringify([campaign.key,row.sku,row.productId,row.name,...(!row.sku&&row.linkKey?[row.linkKey]:[])]);
  const views = {profit:'Таблица', campaigns:'Кампании', catalog:'Без рекламы', tests:'Тесты', history:'История кампаний'};
  function choice(kind, label, options, selected) {
    return '<select class="kaw-choice" data-ka-choice="'+kind+'" aria-label="'+label+'">'
      +Object.entries(options).map(([key,text])=>'<option value="'+key+'"'+(key===String(selected)?' selected':'')+'>'+esc(text)+'</option>').join('')
      +'</select>';
  }
  function viewControls(showPeriod) {
    return '<div class="kaw-controls">'+choice('view','Раздел рекламы Kaspi',weeklyProduct?{...views,weekly:'История товара'}:views,history?'history':mode)
      +(showPeriod?choice('days','Период',{7:'7 дней',14:'14 дней',30:'30 дней'},days):'')+'</div>';
  }
  function selectView(next) {
    weeklyProduct=null;
    profitCampaign='';profitCampaignName='';
    history=next==='history';
    mode=history?'campaigns':next;
    return mode==='campaigns' || mode==='tests';
  }

  function reportFor(from, to) {
    const batches = state.kaspiAdExpenses, products = state.products, links = state.settings.kaspiAdProductLinks;
    const confirmed = [...confirmedAdDays].reduce((latest,day)=>day<=to&&day>latest?day:latest,'');
    if (!reportCache || reportCache.to !== to || reportCache.batches !== batches
      || reportCache.confirmed !== confirmed || reportCache.products !== products
      || reportCache.links !== links) {
      reportCache = {to,batches,confirmed,products,links,matches:new Map(),periods:new Map()};
    }
    const {matches,periods} = reportCache;
    if (periods.has(from)) return periods.get(from);
    const rows = campaignRows(batches || [], from, to, (line,batchId) => {
      const linkKey = kaspiAdLinkKey(line,batchId);
      const key = JSON.stringify([linkKey,line.kaspiMerchantSkus,linkKey?'':line.productId]);
      if (!matches.has(key)) matches.set(key,kaspiAdsMatchProduct(line,batchId));
      return matches.get(key);
    }, confirmed);
    const claims = new Map(), advertised = new Set();
    for (const campaign of rows) for (const row of campaign.products.values()) {
      if (row.productId && row.lines.some(hasActivity)) advertised.add(row.productId);
      for (const code of new Set(row.lines.flatMap(line => line.orderCodes || []))) {
        const key = code + '|' + row.productId;
        claims.set(key, (claims.get(key) || 0) + 1);
      }
    }
    const catalog = (products || []).filter(item => !advertised.has(String(item.id))
      && kaspiSkus(item).some(sku => String(sku || '').trim()));
    catalog.sort((a,b) => a.name.localeCompare(b.name,'ru'));
    const report = {rows,claims,catalog};
    periods.set(from,report);
    return report;
  }

  function loadWeeklyProduct(id, name) {
    const selection = {id, previousMode:weeklyProduct?.previousMode || mode, name:name || weeklyProduct?.name};
    weeklyProduct = selection;
    mode = 'weekly';
    draw(false);
    root()?.querySelector('.kaw-overview')?.scrollIntoView?.({block:'nearest'});
    const query = new URLSearchParams({productId:id});
    adsApi('/api/kaspi-weekly-history?'+query,{cache:'no-store'}).then(result=>{
      selection.result=result;
    }).catch(()=>{
      selection.error=true;
    }).finally(()=>{
      if (weeklyProduct===selection && mode==='weekly') draw(false);
    });
  }

  function weeklyRateText(bid) {
    const before=number(bid.before),after=number(bid.bid);
    if(bid.status==='pending'||bid.status==='skipped')return 'План ставки '+cash(after)
      +(bid.status==='pending'?' · ждём подтверждения':' · пропущен');
    if(before==null)return 'Kaspi подтвердил ставку '+cash(after)+' · прежняя неизвестна';
    if(before===after)return 'Kaspi подтвердил ставку '+cash(after);
    return 'Ставка '+cash(before)+' → '+cash(after)+' · Kaspi подтвердил';
  }

  function weeklyProductHtml({id, name, result, error}) {
    const heading='<div class="kaw-toolbar">'+button('weekly-back','1','← Назад','')+'</div>'
      +'<div class="kaw-overview"><b>'+esc(prod(id)?.name || name || id)+'</b></div>';
    if (error) return heading+'<div class="kaw-note" role="status">Не удалось загрузить историю.</div>'
      +weeklyProductButton(id,'Повторить');
    if (!result) return heading+'<div class="kaw-note" role="status">Загружаю историю…</div>';

    const periods = new Map();
    const period = from => {
      if (!periods.has(from)) periods.set(from,{from,to:iso(dayStart(from)+6*DAY),events:[]});
      return periods.get(from);
    };
    const onDate = at => {
      const start=dayStart(iso(at));
      const day=new Date(start+OFFSET).getUTCDay();
      return period(iso(start-((day+6)%7)*DAY));
    };
    const profit = x => number(x)==null ? '—' : '≈ '+cash(x);
    for (const week of result.weeks) period(week.from).stats=week;
    for (const change of result.bids) {
      if (change.at>0) onDate(change.at).events.push({at:change.at,html:weeklyRateText(change)
        +(change.campaign?' · '+esc(change.campaign):'')+(change.reason?' · '+esc(change.reason):'')});
    }
    for (const change of result.priceChanges || []) {
      if (change.at>0) onDate(change.at).events.push({at:change.at,html:change.price==null
        ? 'Снята заданная цена в прайсе · было '+cash(change.before)
        : 'Цена в прайсе '+cash(change.before)+' → '+cash(change.price)});
    }
    for (const test of result.bidTests||[]) {
      if(test.startedAt>0)onDate(test.startedAt).events.push({at:test.startedAt,
        html:(test.kind==='first30'?'Первый тест ставки 30 ₸':'Тест ставки')+' · '+cash(test.before)+' → '+cash(test.after)+' · цена на старте '+cash(test.price)});
      const decision=test.decision;
      if(!decision?.at||!test.startedAt)continue;
      const after=decision.outcome,before=test.baseline;
      const status={kept:'оставили повышенную ставку',restored:'вернули исходную ставку',manual:'ставку меняли вручную',changed:'ставка изменилась'}[decision.reason]||'тест остановлен';
      onDate(decision.at).events.push({at:decision.at,html:'Итог теста ставки · '+status
        +' · заказы '+value(before?.orders)+' → '+value(after?.orders)
        +' · прибыль '+profit(before?.profit)+' → '+profit(after?.profit)});
    }
    for (const test of result.tests) {
      const label=test.cycleBase?'Тест −10% от '+cash(test.cycleBase.price):test.automatic?'Тест цены в прайсе':'Запись о тесте цены';
      if (test.startedAt>0) onDate(test.startedAt).events.push({at:test.startedAt,
        html:label+' · '+cash(test.before)+' → '+cash(test.after)});
      const decision=test.decision;
      if (decision?.at>0) onDate(decision.at).events.push({at:decision.at,html:'Итог теста · '
        +(decision.inconclusive?'данных для вывода недостаточно':decision.applied?(decision.reason==='test-opposite-price'?'начат тест −10%, в прайсе ':'в прайсе ')+cash(decision.winner):'цена изменена вручную')
        +(decision.beforeOrders!=null&&decision.afterOrders!=null?' · заказы '+value(decision.beforeOrders)+' → '+value(decision.afterOrders):'')
        +(number(decision.before)!=null&&number(decision.after)!=null
          ? (decision.basis==='orders'?' · прибыль за период ':' · сохранённый итог/день ')+profit(decision.before)+' → '+profit(decision.after):'')});
      if (test.stoppedAt>0 && !decision) onDate(test.stoppedAt).events.push({at:test.stoppedAt,html:'Тест цены остановлен'});
    }
    for (let i=0;i<result.prices.length;i++) {
      const {price,at,dateKnown}=result.prices[i];
      if (!(at>0)) continue;
      const week=onDate(at);
      if (week.price!=null) continue;
      week.price=price;
      week.priceDateKnown=dateKnown;
      const older=result.prices[i+1];
      if (dateKnown && older?.dateKnown && older.price!==price) week.previousPrice=older.price;
    }

    const rows=[...periods.values()].sort((a,b)=>b.from.localeCompare(a.from));
    if (!rows.length) return heading+'<div class="kaw-note">По товару пока нет сохранённой истории.</div>';
    const body=rows.map(week=>{
      const stats=week.stats, previous=periods.get(iso(dayStart(week.from)-7*DAY))?.stats;
      const currentProfit=stats?.basis==='orders'?stats.profit:null;
      const priorProfit=previous?.basis==='orders'?previous.profit:null;
      const difference=number(currentProfit)!=null && number(priorProfit)!=null ? currentProfit-priorProfit : null;
      const cpc=number(stats?.spend)!=null && stats?.clicks>0 ? cash(stats.spend/stats.clicks) : '—';
      const events=week.events.sort((a,b)=>a.at-b.at).map(event=>'<div class="kaw-note">'+dateTime.format(event.at)
        +' · '+event.html+'</div>').join('');
      return '<section class="kaw-week-card"><h4>'+esc(week.from+' – '+week.to)+'</h4>'
        +(stats?'<div><b>Прогноз по заказам '+profit(currentProfit)+'</b>'
          +(difference!=null?' · '+(difference>0?'+':'')+cash(difference)+' к предыдущей неделе':'')+'</div>'
          +'<div class="kaw-note">Расход '+cash(stats.spend)+' · заказы '+value(stats.orderCount)
          +' · клики '+value(stats.clicks)+' · рекл. заказы '+value(stats.orders)+' · цена клика '+cpc+'</div>'
          +(stats.bids?.length?'<div class="kaw-note">Ставки по выгрузкам · '+stats.bids.map(cash).join(', ')+'</div>':'')
          +(stats.preliminary?'<div class="kaw-note">Данные предварительные</div>':'')
          :'<div class="kaw-note">Итоги за эту неделю пока отсутствуют</div>')
        +(week.price!=null?'<div class="kaw-note">Цена по снимку прайса · '
          +(week.previousPrice!=null?cash(week.previousPrice)+' → ':'')+cash(week.price)+(week.priceDateKnown?'':' · дата снимка не сохранена')+'</div>':'')+events+'</section>';
    }).join('');
    return heading+body;
  }

  function weeklyReportHtml() {
    const reports=Object.values(state.settings.kaspiWeeklyReports||{}).sort((a,b)=>b.week-a.week);
    if(!reports.length)return '<div class="empty">Первый недельный отчёт ещё готовится.</div>';
    const savedWeeks=new Map();
    for(const report of [...reports,...reports.map(report=>report.comparison)]){
      if(!report?.from||report.totals?.basis!=='orders'||report.missing?.length===7)continue;
      if(dayStart(report.to)-dayStart(report.from)!==6*DAY||!Array.isArray(report.totals?.products))continue;
      const existing=savedWeeks.get(report.from);
      if(existing&&(!existing.preliminary||report.preliminary))continue;
      savedWeeks.set(report.from,{preliminary:!!report.preliminary,
        products:new Map(report.totals.products.map(row=>[String(row.productId),number(row.profit)]))});
    }
    const money=x=>number(x)==null?'—':'≈ '+cash(x);
    const span=period=>period ? weekDate.formatRange(dayStart(period.from),dayStart(period.to)) : 'Прошлая неделя';
    const delta=(before,after)=>number(before)==null||number(after)==null?null:Math.round((after-before)*100)/100;
    const difference=d=>d==null?'Нет сравнения':d===0?'Без разницы':'<b class="'
      +(d<0?'kaw-negative':'kaw-positive')+'">'+(d>0?'+':'')+cash(d)+'</b>';
    const table=(before,after,prev,next,metrics)=>'<table class="kaw-weekly-table"><thead><tr><th scope="col">Показатель</th>'
      +'<th scope="col">'+esc(prev)+'</th><th scope="col">'+esc(next)+'</th></tr></thead><tbody>'
      +metrics.map(([key,label,display=value])=>'<tr><th scope="row">'+label+'</th><td>'+display(before?.[key])
        +'</td><td>'+display(after?.[key])+'</td></tr>').join('')+'</tbody></table>';
    const metrics=[['profit','Прогноз после рекламы',money],['orderCount','Все заказы'],['spend','Расход на рекламу',cash],
      ['views','Показы'],['clicks','Клики'],['orders','Рекл. заказы'],['cpc','Цена клика',cash]];
    function withCpc(row) {
      return {...row,cpc:number(row?.spend)!=null&&row?.clicks>0?row.spend/row.clicks:null};
    }
    const hasRateChange=bid=>bid.status==='applied'||!bid.status&&number(bid.before)!=null&&number(bid.before)!==number(bid.bid);
    return reports.map((report,index)=>{
      const forOrders=totals=>totals?.basis==='orders'?totals:totals&&{...totals,profit:null,
        products:totals.products?.map(row=>({...row,profit:null}))};
      const totals=forOrders(report.totals),comparison=report.comparison,old=forOrders(comparison?.totals);
      const from=dayStart(report.from);
      const averageWeeks=Number.isFinite(from)
        ? Array.from({length:4},(_,i)=>savedWeeks.get(iso(from-(i+1)*7*DAY)))
        : [];
      for(const week of totals?.averageHistory||[]){
        const index=Math.round((from-dayStart(week.from))/(7*DAY))-1;
        if(index>=0&&index<4&&!averageWeeks[index])averageWeeks[index]={products:new Map(week.products)};
      }
      const priceTest=report.priceTest,actions=report.actions||[],observed=report.observed||[];
      const skuToProduct=new Map();
      for(const item of state.products||[])for(const sku of kaspiSkus(item).map(sku=>String(sku||'').trim()).filter(Boolean)){
        skuToProduct.set(sku,skuToProduct.has(sku)&&skuToProduct.get(sku)!==item.id?null:item.id);
      }
      const statuses={running:'Ставки проверяются',waiting:'Ждём данные для решения',missed:'Понедельничная проверка пропущена'};
      const formatAlmatyDateTime=at=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Almaty',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}).format(at);
      const reasons={connection:'Требуется подключить Kaspi Маркетинг.',coverage:'Подтверждены '+(7-(report.missing?.length||0))+' из 7 дней.',
        finance:'Заказы и рекламные расходы сверяются.',retry:report.retryAt ? 'Технический сбой. Повтор после '+formatAlmatyDateTime(report.retryAt)+'.' : 'Технический сбой. Задача будет повторена.',
        'retry-expired':'Время для автоповторов вышло. Неподтверждённые ставки не меняем.'};
      const products=new Map();
      function productRow(id,name){
        if(!id)return null;
        const key=String(id);
        if(!products.has(key))products.set(key,{id:key,name,bids:[],during:[],plans:[]});
        return products.get(key);
      }
      for(const row of old?.products||[])productRow(row.productId,row.name).old=row;
      for(const row of totals?.products||[])productRow(row.productId,row.name).current=row;
      for(const plan of report.plans||[])productRow(plan.productId,plan.sku).plans.push(plan);
      for(const bid of [...actions,...observed])productRow(bid.productId||skuToProduct.get(String(bid.sku)),bid.name)?.bids.push(bid);
      for(const bid of report.weekBidChanges||[])productRow(bid.productId||skuToProduct.get(String(bid.sku)),bid.name)?.during.push(bid);
      for(const test of [priceTest,...(report.priceTests||[])])if(test?.productId)productRow(test.productId,test.name).test=test;
      const periodEvents=new Map();
      function record(id,at,key,label) {
        if(!id||!(at>=from&&at<from+7*DAY))return;
        const row=productRow(id,prod(String(id))?.name);
        const entries=periodEvents.get(row.id)||new Map();
        entries.set(key,{at,label});
        periodEvents.set(row.id,entries);
      }
      function recordBid(bid) {
        if(bid.status&&bid.status!=='applied'||number(bid.before)==null||number(bid.bid)==null||bid.before===bid.bid)return;
        const id=bid.productId||skuToProduct.get(String(bid.sku));
        if(!(bid.at>0))return;
        const key=JSON.stringify([bid.at,bid.campaignId||bid.campaign,bid.sku,bid.before,bid.bid]);
        record(id,bid.at,key,'Ставка '+cash(bid.before)+' → '+cash(bid.bid));
      }
      const previousReport=reports.find(other=>other.to===iso(from-DAY));
      for(const bid of [...(previousReport?.actions||[]),...(previousReport?.observed||[]),...(report.weekBidChanges||[])])recordBid(bid);
      for(const test of [previousReport?.priceTest,...(previousReport?.priceTests||[]),...Object.values(state.settings.kaspiPriceTests||{}).filter(test=>test.automatic)]){
        if(test?.startedAt)record(test.productId,test.startedAt,'price-'+test.startedAt,'Цена в прайсе '+cash(test.before)+' → '+cash(test.after));
      }
      for(const change of report.weekPriceChanges||[]){
        if(!(change.before>0&&change.price>0&&change.price!==change.before))continue;
        const duplicates=[...(periodEvents.get(String(change.productId))?.values()||[])].some(event=>
          Math.abs(event.at-change.at)<60000&&event.label==='Цена в прайсе '+cash(change.before)+' → '+cash(change.price));
        if(!duplicates)record(change.productId,change.at,'price-'+change.at,'Цена в прайсе '+cash(change.before)+' → '+cash(change.price));
      }
      const rows=[...products.values()].map(row=>({...row,delta:delta(row.old?.profit,row.current?.profit)}));
      rows.sort((a,b)=>Math.abs(b.delta||0)-Math.abs(a.delta||0));
      const prev=span(comparison),next=span(report);
      function averageComparison(row){
        const history=averageWeeks.map(week=>week?.products.get(row.id)).filter(profit=>profit!=null);
        const average=history.length>=2?history.reduce((total,profit)=>total+profit,0)/history.length:null;
        const averageLabel=history.length===4?'К средней за 4 недели':'К средней по '+history.length+' из 4 недель';
        return average!=null&&number(row.current?.profit)!=null
          ? averageLabel+' · '+money(average)+' → '+money(row.current.profit)+' · '+difference(delta(average,row.current.profit))
          : 'К средней за 4 недели · '+(average==null?'мало данных':'нет прибыли за неделю');
      }
      const renderRow=row=>{
        const test=row.test,item=prod(row.id),name=item?.name||row.name||row.id;
        const averageLine=averageComparison(row);
        const currentTest=test&&state.settings.kaspiPriceTests?.[row.id];
        const sameTest=currentTest?.startedAt===test?.startedAt?currentTest:null;
        const result=test?.decision||sameTest?.decision;
        const testStatus=result?.inconclusive?'данных для вывода мало'
          :result?.applied?'в прайсе '+cash(result.winner)
          :result?'цена изменена вручную'
          :sameTest?.stoppedAt?'остановлен':sameTest?.restoredAt?'старая цена возвращена, итог ещё сверяется':'итог ещё не записан';
        const price=test?'Тест цены в прайсе '+cash(test.before)+' → '+cash(test.after)+' · '+testStatus
          :report.prices?.[row.id]!=null?'Цена по снимку прайса '+cash(report.prices[row.id]):'';
        const bids=row.bids.map(bid=>'<p>'+esc(weeklyRateText(bid))
          +(bid.campaign?' · '+esc(bid.campaign):'')
          +(bid.beforeDate?' · прежняя по выгрузке '+weekDate.format(dayStart(bid.beforeDate)):'')
          +(bid.reason?' · '+esc(bid.reason):'')+'</p>').join('');
        const during=row.during.map(bid=>'<p>'+esc(weeklyRateText(bid))+' · '+dateTime.format(bid.at)+'</p>').join('');
        const knownRates=[...new Set(row.plans.map(plan=>number(plan.bid)).filter(bid=>bid!=null))];
        const rate=bids?'':knownRates.length?'Ставка при проверке '+knownRates.map(cash).join(', '):'';
        const decision=test?'После недели · '+price:row.bids.length===1?'После недели · '+weeklyRateText(row.bids[0])
          :row.bids.length?'После недели · решений по ставкам '+row.bids.length
          :rate||'Решение по ставке не записано';
        return '<section class="kaw-weekly-item"><div class="kaw-weekly-title"><b>'+esc(name)+'</b>'
          +weeklyProductButton(row.id,'История',name)+'</div>'
          +'<p>'+averageLine+'</p>'
          +'<p>К прошлой неделе · '+money(row.old?.profit)+' → '+money(row.current?.profit)+' · '+difference(row.delta)+'</p>'
          +'<p class="kaw-note">'+esc(decision)+'</p><details class="kaw-weekly-decision"><summary>Сравнить показатели и решения ▾</summary>'
          +table(withCpc(row.old),withCpc(row.current),prev,next,metrics.slice(1))
          +(during?'<div class="kaw-note"><b>Ставки в течение недели</b>'+during+'</div>':'')
          +'<div class="kaw-note"><b>После недели</b>'+bids+(rate?'<p>'+esc(rate)+'</p>':'')
          +(price?'<p>'+esc(price)+'</p>':'<p>Тест цены по этому товару не записан.</p>')+'</div></details></section>';
      };
      const outcomes=rows.filter(row=>periodEvents.has(row.id));
      const outcomeCards=outcomes.map(row=>{
        const events=[...periodEvents.get(row.id).values()].sort((a,b)=>a.at-b.at);
        const ordersDelta=delta(row.old?.orderCount,row.current?.orderCount);
        const trend=(n,up,down,same)=>n>0?up:n<0?down:same;
        const headline=ordersDelta!=null&&row.delta!=null
          ? 'Заказов '+trend(ordersDelta,'больше','меньше','столько же')+', прибыль '+trend(row.delta,'выросла','снизилась','та же')
          : 'Для сравнения пока мало данных';
        return '<section class="kaw-weekly-item"><div class="kaw-weekly-title"><b>'+esc(prod(row.id)?.name||row.name||row.id)+'</b>'
          +weeklyProductButton(row.id,'История',row.name)+'</div>'
          +events.map(event=>'<p>'+esc(dateTime.format(event.at)+' · '+event.label)+'</p>').join('')
          +'<p><b>'+esc(headline)+'</b></p>'
          +'<p>Заказы за неделю '+value(row.old?.orderCount)+' → '+value(row.current?.orderCount)+'</p>'
          +'<p>Прибыль по заказам '+money(row.old?.profit)+' → '+money(row.current?.profit)+' · '+difference(row.delta)+'</p>'
          +'<p>'+averageComparison(row)+'</p>'
          +'<p class="kaw-note">'+esc(row.test?'Следующий шаг · начат тест цены':row.bids.some(b=>b.status==='applied')?
            'Следующий шаг · Kaspi подтвердил ставку '+row.bids.filter(b=>b.status==='applied').map(b=>cash(b.bid)).join(', '):
            'Следующее изменение пока не подтверждено')+'</p></section>';
      }).join('');
      const outcomeSection='<details class="kaw-weekly-decision"'+(outcomes.length?' open':'')+'><summary><b>Что изменили за неделю · '
        +outcomes.length+'</b></summary>'+(outcomes.length?'<p class="kaw-note">Заказы и расчётная прибыль за две календарные недели целиком.</p>'+outcomeCards:
          '<p class="kaw-note">За эту неделю нет записей с подтверждённым изменением ставки или цены.</p>')+'</details>';
      const sections={
        all:['Все товары',rows],
        lower:['Прогноз ниже',rows.filter(row=>row.delta<0)],
        higher:['Прогноз выше',rows.filter(row=>row.delta>0)],
        loss:['В минусе',rows.filter(row=>row.current?.profit<0)],
        actions:['Решения',rows.filter(row=>row.test||row.bids.some(bid=>bid.status||hasRateChange(bid)))],
        unknown:['Без сравнения',rows.filter(row=>row.delta==null)]
      };
      const selected=sections[weeklyFilter][1];
      const grouped='<div class="kaw-toolbar kaw-weekly-filters" aria-label="Фильтр недельного отчёта">'+Object.entries(sections)
        .map(([key,[title,items]])=>button('weekly-filter',key,title+' · '+items.length,weeklyFilter)).join('')+'</div>'
        +(selected.length?selected.map(renderRow).join(''):'<p class="kaw-note">В этой группе товаров нет.</p>');
      const unresolved=observed.filter(bid=>!rows.some(row=>row.bids.includes(bid)));
      const extra=unresolved.length?'<details class="kaw-bid-history"><summary>Ставки без привязки · '+unresolved.length+'</summary>'
        +unresolved.map(bid=>'<p class="kaw-note">'+esc(bid.name||bid.sku)+' · '+esc(weeklyRateText(bid))+'</p>').join('')+'</details>':'';
      const summary=totals?'<p><b>Прогноз к прошлой неделе</b> · '+difference(delta(old?.profit,totals.profit))+'</p>'
        +table(withCpc(old),withCpc(totals),prev,next,metrics):'';
      const applied=actions.filter(bid=>bid.status==='applied').length;
      const awaiting=index===0&&(applied||priceTest||report.priceTests?.length)?'<p class="kaw-note">Изменения после '+esc(weekDate.format(dayStart(report.to)))
        +' · недельный результат в отчёте за '+esc(span({from:iso(from+7*DAY),to:iso(from+13*DAY)}))+'.</p>':'';
      return '<details class="kaw-campaign"'+(index===0?' open':'')+'><summary class="kaw-overview"><b>'
        +esc(next+' '+String(report.to).slice(0,4))+'</b><span class="kaw-caret">▾</span></summary><div class="kaw-weekly-body">'
        +outcomeSection+summary+(report.totals&&report.totals.basis!=='orders'?'<p class="kaw-note">За эту неделю прогноз по заказам ещё не рассчитан.</p>':'')
        +(report.preliminary||comparison?.preliminary?'<p class="kaw-note">Итоги предварительные</p>':'')
        +(statuses[report.status]||reasons[report.reason]?'<p class="kaw-note">'+[statuses[report.status],reasons[report.reason]].filter(Boolean).map(esc).join(' · ')+'</p>':'')
        +(actions.length?'<p class="kaw-note">После недели Kaspi подтвердил ставки · '+applied+' из '+actions.length+'</p>':'')
        +(priceTest?'<p class="kaw-note"><b>После недели запущен тест цены</b> · '+esc(prod(priceTest.productId)?.name||priceTest.name)
          +' · '+cash(priceTest.before)+' → '+cash(priceTest.after)+' в прайсе</p>':'')+(report.priceTests||[]).map(test=>'<p class="kaw-note">'+esc(dateTime.format(test.startedAt))
          +' · тест на '+value(test.days)+' дней · '+esc(prod(test.productId)?.name||test.name||test.productId)
          +' · '+cash(test.before)+' → '+cash(test.after)+'</p>').join('')+awaiting+grouped+extra+'</div></details>';
    }).join('');
  }

  const profitTableLabels=['Неделя / место','Прибыль после рекламы','Изменение','Показы рекламы','Рекламные клики','Все переходы','Корзины','Рекл. заказы','Продано, шт.','Расход рекламы','Цена','Ставка'];
  let profitTableFull=false,profitTableMemo=null,profitTableSearch='';
  const profitTableOpened=new Set();
  const profitTableHorizontal=new Map();
  function restoreProfitTableScroll(root){
    root.querySelectorAll('[data-ka-profit-scroll]').forEach(el=>{const before=profitTableHorizontal.get(el.dataset.kaProfitScroll);if(before>0)el.scrollLeft=before;});
  }
  let autoSettingsOpen=false,autoSettingsReady=false,autoSettingsPending=false,autoSettingsError='',autoAccount='';
  let autoSelected=new Set();
  const autoCampaignKey=key=>/^\d{1,24}:\d{1,24}$/.test(key);
  function autoSettingsHtml(at){
    const candidates=reportFor(iso(at-35*DAY),iso(at-DAY)).rows.filter(c=>!c.manual&&autoCampaignKey(c.key)
      &&(!autoAccount||c.key.startsWith(autoAccount+':')));
    const campaigns=new Map(candidates.map(c=>[c.key,c.name]));
    for(const key of autoSelected)if(!campaigns.has(key))campaigns.set(key,'Кампания '+key.split(':')[1]);
    const content=autoSettingsReady?[...campaigns].sort((a,b)=>a[1].localeCompare(b[1],'ru')).map(([key,name])=>{
      const enabled=autoSelected.has(key);
      return '<div class="kaw-auto-campaign"><span>'+esc(name)+'</span><button type="button" data-ka-auto-key="'+esc(key)+'" aria-label="'
        +esc((enabled?'Выключить: ':'Включить: ')+name)+'" aria-pressed="'+enabled+'"'+(autoSettingsPending?' disabled':'')+'>'
        +(enabled?'Включена':'Включить')+'</button></div>';
    }).join(''):'';
    return '<details class="kaw-auto-settings" data-ka-auto-settings'+(autoSettingsOpen?' open':'')+'><summary>Кампании для тестов · '
      +(autoSettingsReady?'включено '+autoSelected.size:'выбрать')+'</summary>'
      +(autoSettingsError?'<div class="kaw-note" role="alert">'+esc(autoSettingsError)+'</div>':'')
      +(!autoSettingsReady&&!autoSettingsError?'<div class="kaw-note">Загружаю настройки…</div>':'')
      +(autoSettingsReady&&!campaigns.size?'<div class="kaw-note">Нет загруженных кампаний Kaspi.</div>':'')
      +content+'</details>';
  }
  async function loadAutoSettings(){
    if(autoSettingsPending)return;
    autoSettingsPending=true;autoSettingsError='';
    try{
      const answer=await adsApi('/api/kaspi-automation-settings',{cache:'no-store'});
      autoSelected=new Set((answer.selected||[]).filter(autoCampaignKey));autoSettingsReady=true;
    }catch(error){autoSettingsError=error.message||'Не удалось загрузить настройки.';}
    finally{autoSettingsPending=false;if(mode==='profit')draw(false);}
  }
  async function toggleAutoCampaign(key,button){
    if(!autoCampaignKey(key)||!autoSettingsReady||autoSettingsPending||!requireWarehouseEditReady())return;
    const enabled=!autoSelected.has(key);
    autoSettingsPending=true;autoSettingsError='';button.disabled=true;
    try{
      const answer=await adsApi('/api/kaspi-automation-settings',{method:'PUT',body:JSON.stringify({key,enabled})});
      autoSelected=new Set((answer.selected||[]).filter(autoCampaignKey));
    }catch(error){autoSettingsError=error.message||'Не удалось сохранить выбор.';}
    finally{autoSettingsPending=false;if(mode==='profit')draw(false);}
  }

  const weekChange=(current,previous)=>{
    if(current==null||previous==null)return null;
    const difference=Math.round((current-previous)*100)/100;
    return {difference,label:previous>0&&current>=0?(difference>0?'+':'')+compactFormat.format(100*difference/previous)+'%':(difference>0?'+':'')+cash(difference)};
  };
  function profitTablePeriods(at){
    const end=dayStart(iso(at)), elapsed=(new Date(end+OFFSET).getUTCDay()+6)%7;
    const start=end-elapsed*DAY;
    const past=Array.from({length:5},(_,i)=>({from:iso(start-(i+1)*7*DAY),to:iso(start-(i*7+1)*DAY)}));
    return [{from:iso(start),to:iso(end-DAY),current:true},...past,
      {from:past[0].from,to:iso(end-8*DAY)}];
  }
  function profitTableModel(periods,snapshot){
    const reports=Object.values(state.settings.kaspiWeeklyReports||{});
    const priceChanges=reports.flatMap(week=>week.weekPriceChanges||[]);
    const priceTestsByStart=new Map();
    for(const test of [...reports.flatMap(w=>[w.priceTest,...(w.priceTests||[])]),...Object.values(state.settings.kaspiPriceTests||{})]){
      if(!test?.automatic||!test?.productId||!(test.startedAt>0))continue;
      priceTestsByStart.set(String(test.productId)+':'+test.startedAt,test);
    }
    for(const test of priceTestsByStart.values()){
      if(number(test.after)!=null)priceChanges.push({productId:test.productId,at:test.startedAt,before:test.before,price:test.after});
      if(test.decision?.reason!=='test-opposite-price'&&test.decision?.applied&&test.decision.at>0&&number(test.decision.winner)!=null&&test.decision.winner!==test.after)
        priceChanges.push({productId:test.productId,at:test.decision.at,before:test.after,price:test.decision.winner});
    }
    const skuIds=new Map();
    for(const item of state.products||[])for(const sku of kaspiSkus(item).filter(Boolean).map(String)){
      skuIds.set(sku,skuIds.has(sku)&&skuIds.get(sku)!==String(item.id)?null:String(item.id));
    }
    const recorded=new Map();
    const record=(id,change)=>{
      if(!id)return;
      const list=recorded.get(String(id))||[];
      if(!list.some(x=>x.at===change.at&&x.bid===change.bid&&x.campaignId===change.campaignId&&x.accountId===change.accountId&&x.sku===change.sku))list.push(change);
      recorded.set(String(id),list);
    };
    for(const change of [...reports.flatMap(w=>w.weekBidChanges||[]),...bidChanges])record(change.productId||skuIds.get(String(change.sku)),change);
    const observationsById=new Map();
    for(const entry of bidObservations){
      const id=skuIds.get(String(entry.sku));
      if(!id||!(entry.at>0)||!(number(entry.bid)>=3))continue;
      const list=observationsById.get(id)||[];
      list.push(entry);observationsById.set(id,list);
    }
    const priceById=new Map();
    for(const change of priceChanges){
      const id=String(change.productId),items=priceById.get(id)||[];
      if(!items.some(x=>x.at===change.at&&x.price===change.price))items.push(change);
      priceById.set(id,items);
    }
    // Scope rate evidence by account, campaign and the exact advertising SKU.
    // Sales/profit continue to aggregate across all links of the warehouse item.
    function weekValues(period){
      const {from,to}=period,start=dayStart(from),end=dayStart(to)+DAY;
      if(end<=start)return new Map();
      const totalDays=Math.round((end-start)/DAY);
      const confirmedDays=Array.from({length:totalDays},(_,j)=>iso(start+j*DAY)).filter(d=>confirmedAdDays.has(d)).length;
      const coverage=confirmedDays===totalDays;
      const orderModel=snapshot&&window.kaspiAdOrderModel?.(snapshot,period);
      const orders=new Map((orderModel?.products||[]).filter(row=>row.productId).map(row=>[String(row.productId),row]));
      const ads=new Map(), csvBids=new Map();
      for(const campaign of reportFor(from,to).rows)for(const row of campaign.products.values()){
        if(!row.productId||!row.lines.length)continue;
        const id=String(row.productId),lines=ads.get(id)||[];
        lines.push(...row.lines);ads.set(id,lines);
        const records=csvBids.get(id)||[];
        for(const line of row.lines)if(number(line.bid)>=3)records.push({
          key:campaign.key,sku:String(row.sku||line.sku||''),at:dayStart(line.day),bid:number(line.bid)});
        csvBids.set(id,records);
      }
      const output=new Map();
      const observedIds=[...observationsById].filter(([,items])=>items.some(x=>x.at>=start&&x.at<end)).map(([id])=>id);
      for(const id of new Set([...orders.keys(),...ads.keys(),...observedIds])){
        const item=orders.get(id),lines=ads.get(id)||[];
        const complete=coverage&&orderModel&&!orderModel.incomplete&&!item?.unknownCost;
        const partialAd={};
        const measured=k=>{
          const known=lines.map(line=>number(line[k])).filter(v=>v!==null);
          partialAd[k]=known.length>0&&(!coverage||known.length!==lines.length);
          return known.length?known.reduce((a,b)=>a+b,0):null;
        };
        const sameRows=k=>lines.every(line=>(number(line[k])===null)===(number(line.clicks)===null));
        const measuredSpend=measured('amount');
        const spend=coverage&&item&&number(item.ads)!=null?number(item.ads):measuredSpend;
        const languageChanges=(changes,field)=>changes.filter(x=>x.at>=start&&x.at<end&&number(x[field])!=null)
          .sort((a,b)=>a.at-b.at);
        const prices=languageChanges(priceById.get(id)||[],'price');
        const rates=languageChanges(recorded.get(id)||[],'bid');
        const seen=languageChanges(observationsById.get(id)||[],'bid');
        const prior=[...(observationsById.get(id)||[]),...(recorded.get(id)||[])]
          .filter(x=>x.at>0&&x.at<start&&number(x.bid)>=3);
        const datedBids=[...(csvBids.get(id)||[]),...rates,...seen];
        const earlierPrice=(priceById.get(id)||[]).filter(x=>x.at<start).sort((a,b)=>b.at-a.at)[0];
        const priceSnapshot=reports.filter(w=>w.pricesCapturedAt>0&&w.pricesCapturedAt<end&&number(w.prices?.[id])!=null)
          .sort((a,b)=>b.pricesCapturedAt-a.pricesCapturedAt)[0];
        output.set(id,{name:item?.name||prod(id)?.name||id,profit:item&&!item.unknownCost?number(item.profit):null,
          views:measured('views'),clicks:measured('clicks'),carts:measured('carts'),adOrders:measured('orders'),
          qty:orderModel&&!orderModel.historyIncomplete&&item?number(item.qty):null,
          spend,partialAd,confirmedDays,totalDays,pairedCarts:sameRows('carts'),pairedOrders:sameRows('orders'),
          prices,datedBids,prior,price:number(earlierPrice?.price??priceSnapshot?.prices?.[id]),
          preliminary:!complete});
      }
      return output;
    }
    return periods.map(weekValues);
  }
  const profitComparison=(current,previous)=>{
    const change=weekChange(current?.profit,previous?.profit);
    return change?{...change,estimated:Boolean(current?.preliminary||previous?.preliminary)}:null;
  };
  const profitComparisonText=change=>change?(change.estimated?'≈ ':'')+change.label:'—';
  const profitBidPeriod=at=>({from:iso(at-7*DAY),to:iso(at-DAY)});
  const profitBidCampaigns=({from,to})=>reportFor(from,to).rows.filter(c=>c.latest&&!c.manual);
  function readOpenProductBids(id){
    const period=profitBidPeriod(Date.now());
    const campaigns=profitBidCampaigns(period).filter(c=>[...c.products.values()].some(row=>String(row.productId)===id));
    readProductStats(campaigns,period.from,period.to);
  }
  const bidIdentity=(key,sku)=>JSON.stringify([key,String(sku||'')]);
  function rateScope(period){
    const byProduct=new Map(), activeByProduct=new Map();
    for(const campaign of reportFor(period.from,period.to).rows){
      if(profitCampaign?campaign.key!==profitCampaign:!campaign.latest||campaign.manual)continue;
      if(autoAccount&&!campaign.manual&&!campaign.key.startsWith(autoAccount+':'))continue;
      for(const row of campaign.products.values()){
        if(!row.productId||!row.sku)continue;
        const id=String(row.productId),key=bidIdentity(campaign.key,row.sku);
        const all=byProduct.get(id)||new Set();all.add(key);byProduct.set(id,all);
        if(row.lines.some(hasActivity)){
          const active=activeByProduct.get(id)||new Set();active.add(key);activeByProduct.set(id,active);
        }
      }
    }
    for(const [id,active] of activeByProduct)if(!profitCampaign)byProduct.set(id,active);
    return byProduct;
  }
  function liveTableBids(period,scope){
    const bids=new Map();
    for(const campaign of profitBidCampaigns(period)){
      const record=productStats.get(statsKey(campaign,period.from,period.to));
      if(!record?.items||record.error)continue;
      for(const row of campaign.products.values()){
        const bid=number(record.items.get(String(row.sku))?.bid);
        if(!row.productId||bid==null||bid<3)continue;
        const id=String(row.productId),key=bidIdentity(campaign.key,row.sku);
        if(scope.has(id)&&!scope.get(id).has(key))continue;
        if(profitCampaign&&campaign.key!==profitCampaign)continue;
        const found=bids.get(id)||new Map();found.set(key,bid);bids.set(id,found);
      }
    }
    return bids;
  }
  function weeklyTableBid(row,scope){
    if(!row)return null;
    const identity=entry=>{
      if(entry.key)return bidIdentity(entry.key,entry.sku);
      if(!entry.campaignId||!entry.sku)return null;
      if(entry.accountId)return !autoAccount||String(entry.accountId)===autoAccount||profitCampaign===String(entry.accountId)+':'+entry.campaignId
        ?bidIdentity(String(entry.accountId)+':'+entry.campaignId,entry.sku):null;
      // Older weekly receipts omitted accountId. Match only a unique scoped
      // campaign/SKU; never borrow a different account's observation.
      const matches=[...(scope||[])].filter(key=>{
        const [campaign,sku]=JSON.parse(key);
        return campaign.endsWith(':'+entry.campaignId)&&sku===String(entry.sku);
      });
      return matches.length===1?matches[0]:null;
    };
    const latest=new Map();
    for(const [entries,prior] of [[row.prior||[],true],[row.datedBids||[],false]]){
      for(const entry of entries){
        const key=identity(entry),bid=number(entry.bid);
        if(!key||bid==null||bid<3||!(entry.at>0)||scope?.size&&!scope.has(key))continue;
        if(profitCampaign&&JSON.parse(key)[0]!==profitCampaign)continue;
        const previous=latest.get(key);
        if(!previous||entry.at>previous.at)latest.set(key,{at:entry.at,bids:new Set([bid]),prior});
        else if(entry.at===previous.at)previous.bids.add(bid);
      }
    }
    // Distinct campaign/SKU rates are not interchangeable. Only show a single
    // number when all evidence in scope agrees; never pick by enumeration order.
    const items=[...latest.values()];
    if(!items.length)return null;
    const bids=new Set(items.flatMap(item=>[...item.bids]));
    if(bids.size!==1)return {conflict:true};
    const recent=items.filter(item=>!item.prior);
    return {bid:[...bids][0],at:Math.max(...(recent.length?recent:items).map(item=>item.at)),prior:!recent.length};
  }
  function tablePriceTest(test,at){
    if(!test||test.stoppedAt||test.decision||!(test.startedAt>0)||test.startedAt>at||!(test.days>0))return null;
    const days=Math.trunc(test.days);
    if(days<1||!test.automatic&&at>=testEnd(test))return null;
    if(test.exposureTracked&&!test.fetchedAt)return {fill:0,label:'Ждёт прайс',detail:'Kaspi ещё не забрал новый прайс'};
    const start=test.automatic?automaticExposureStart(test):
      test.weekly?Math.ceil((test.startedAt+OFFSET)/DAY)*DAY-OFFSET:dayStart(iso(test.startedAt))+DAY;
    const passed=Math.max(0,Math.min(days,Math.floor((dayStart(iso(at))-start)/DAY)));
    const left=days-passed;
    if((left===0||test.restoredAt)&&!test.automatic)return null;
    if(left===0||test.restoredAt)return {fill:100,label:'Сверка',detail:'Тест по дням закончен, итог ещё сверяется'};
    return {fill:Math.round(100*passed/days),label:left+' дн.',detail:'Осталось '+left+' из '+days+' полных дней',price:number(test.after)};
  }
  const testHistoryTime=new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Almaty',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  function testHistoryHtml(at){
    const today=iso(at), earliest=iso(at-29*DAY), records=new Map();
    const add=(test,kind)=>{
      if(!test?.productId||!Number.isFinite(test.startedAt)||test.startedAt<=0||test.startedAt>at
        ||number(test.before)==null||number(test.after)==null
        ||(autoAccount&&test.accountId&&String(test.accountId)!==autoAccount)||iso(test.startedAt)<earliest)return;
      const key=JSON.stringify([kind,test.productId,test.startedAt]);
      records.set(key,{...records.get(key),...test,kind});
    };
    for(const report of Object.values(state.settings.kaspiWeeklyReports||{})){
      for(const test of [report?.priceTest,...(report?.priceTests||[])])if(test?.automatic)add(test,'price');
    }
    for(const test of Object.values(state.settings.kaspiPriceTests||{}))if(test?.automatic)add(test,'price');
    for(const list of Object.values(state.settings.kaspiCapBidTests||{}))for(const test of list||[])add(test,'bid');
    const sorted=[...records.values()].sort((a,b)=>b.startedAt-a.startedAt);
    const current=sorted.filter(item=>iso(item.startedAt)===today), older=sorted.filter(item=>iso(item.startedAt)!==today);
    const rows=items=>items.map(test=>{
      const label=test.kind==='bid'?'Ставка':test.priceTestKind==='random'?'Случайный'
        :test.priceTestKind==='opposite'?'Повторный: −10%':test.mandatory||test.priceTestKind==='mandatory'?'Обязательный':'Цена';
      const status=['stock-guard','stock-guard-window'].includes(test.decision?.reason)?'Остановлен защитой запаса · без вывода':test.kind==='bid'?'Ставка применена':test.fetchedAt?'Kaspi забрал прайс':'Цена в прайсе «Склада»';
      return '<div class="kaw-test-daily"><b>'+esc(prod(String(test.productId))?.name||test.name||('Товар '+test.productId))+'</b>'
        +'<small>'+esc(weekDate.format(test.startedAt)+' · '+testHistoryTime.format(test.startedAt)+' · '+label)+'</small>'
        +'<span>'+esc(cash(test.before)+' → '+cash(test.after))+'</span><small>'+esc(status)+'</small></div>';
    }).join('');
    const random=state.settings.kaspiDailyPriceRun?.random;
    return '<details class="kaw-auto-settings" data-ka-test-history'+(testHistoryOpen?' open':'')+'>'
      +'<summary>История тестов · сегодня '+current.length+'</summary>'
      +(current.length?rows(current):'<div class="kaw-note">Сегодня запусков нет.</div>')
      +(random?.day===today&&random.done&&!random.productId?'<div class="kaw-note">Случайный тест: подходящих товаров нет.</div>':'')
      +'<details class="kaw-test-past" data-ka-test-past'+(testHistoryPastOpen?' open':'')+'>'
      +'<summary>Предыдущие дни · '+older.length+'</summary>'
      +(older.length?rows(older):'<div class="kaw-note">Нет записей за предыдущие 29 дней.</div>')+'</details></details>';
  }
  function profitTableHtml(at){
    const periods=profitTablePeriods(at),from=periods[5].from,to=periods[0].to;
    const snapshot=data?.from===from&&data?.to===to?data.orders:null;
    const refs=[from,to,snapshot,state.kaspiAdExpenses,state.products,state.settings.kaspiWeeklyReports,state.settings.kaspiPriceTests,state.settings.kaspiStockGuardRisks,state.settings.kaspiStockBidGuards,state.settings.kaspiStockGuardWindows,confirmedAdDays,bidChanges,bidObservations];
    if(!profitTableMemo||refs.some((x,i)=>x!==profitTableMemo.refs[i]))profitTableMemo={refs,weeks:profitTableModel(periods,snapshot)};
    const weeks=profitTableMemo.weeks;
    const heading='<div class="kaw-overview"><b>Таблица · текущая и 4 прошлые недели</b><span>'+esc(weekDate.formatRange(dayStart(periods[4].from),dayStart(to)))+'</span></div>';
    const control='<div class="kaw-profit-control">'+button('profit-full','1',profitTableFull?'Свернуть экран':'На весь экран','')
      +'<input class="kaw-search" type="search" data-ka-profit-search aria-label="Поиск в таблице Kaspi" placeholder="Найти товар" value="'+esc(profitTableSearch)+'"></div>'+(profitCampaign?'<div class="kaw-controls">'+button('profit-campaign-clear','1',esc(profitCampaignName+' ×'),'')+'</div>':'');
    const settings=autoSettingsHtml(at)+testHistoryHtml(at);
    if(!snapshot&&pending)return heading+control+settings+'<div class="kaw-note">Загружаю таблицу…</div>';
    const needle=profitTableSearch.trim().toLocaleLowerCase('ru');
    const priceTests=new Map(Object.entries(state.settings.kaspiPriceTests||{}).flatMap(([id,test])=>{
      const status=prod(id)&&tablePriceTest(test,at);
      return status?[[id,status]]:[];
    }));
    const members=profitCampaign?new Set(reportFor(iso(at-days*DAY),iso(at-DAY)).rows
      .filter(c=>c.key===profitCampaign).flatMap(c=>[...c.products.values()].filter(row=>row.productId).map(row=>String(row.productId)))):null;
    const testCampaigns=autoSettingsReady?autoSelected:new Set(Object.entries(state.settings.kaspiAutomationCampaigns||{})
      .filter(([key,on])=>on===true&&autoCampaignKey(key)).map(([key])=>key));
    const selectedMembers=members||new Set(testCampaigns.size?reportFor(periods[4].from,to).rows
      .filter(c=>testCampaigns.has(c.key)).flatMap(c=>[...c.products.values()].filter(row=>row.productId).map(row=>String(row.productId))):[]);
    const ids=[...new Set([...weeks.slice(0,5).flatMap(week=>[...week.keys()]),...priceTests.keys(),...selectedMembers])]
      .filter(id=>!members||members.has(id));
    const itemName=id=>prod(id)?.name||weeks.find(w=>w.has(id))?.get(id)?.name||id;
    const latestWeekly=Object.values(state.settings.kaspiWeeklyReports||{}).filter(x=>x?.week>0&&x.from>=periods[4].from&&x.to<=to)
      .sort((a,b)=>b.week-a.week)[0];
    const decisions=new Map();
    for(const plan of latestWeekly?.plans||[]){
      if(!plan?.productId||typeof plan.reason!=='string')continue;
      const key=String(plan.productId),pending=decisions.get(key)||[];
      pending.push(plan);decisions.set(key,pending);
    }
    const sortedByProfit=(items,week)=>items.sort((a,b)=>(week.get(b)?.profit??-Infinity)-(week.get(a)?.profit??-Infinity)
      ||itemName(a).localeCompare(itemName(b),'ru',{numeric:true})||a.localeCompare(b));
    const hasCurrentProfit=ids.some(id=>weeks[0].get(id)?.profit!=null);
    const useLastWeek=!hasCurrentProfit&&ids.some(id=>weeks[1].get(id)?.profit!=null);
    const rankingWeek=weeks[useLastWeek?1:0];
    const ranked=sortedByProfit([...ids],rankingWeek);
    // With no profit result, number selected products as list positions, not measured ranks.
    // Keep them immediately after measured losses and before other unranked products.
    const displayedOrder=[
      ...ranked.filter(id=>rankingWeek.get(id)?.profit!=null),
      ...ranked.filter(id=>rankingWeek.get(id)?.profit==null&&selectedMembers.has(id)),
      ...ranked.filter(id=>rankingWeek.get(id)?.profit==null&&!selectedMembers.has(id)),
    ];
    const currentPlaces=new Map(displayedOrder.map((id,i)=>[id,i+1]));
    const placesByWeek=weeks.map(week=>new Map(sortedByProfit([...week.keys()].filter(id=>(!members||members.has(id))&&week.get(id)?.profit!=null),week)
      .map((id,i)=>[id,i+1])));
    const rankMarkup=(place,prior,weekly=false,estimated=false,previousWeek=false)=>{
      const move=place!=null&&prior!=null?prior-place:null;
      const help=(previousWeek?'За прошлую неделю. ':'')+(move==null?'Нет данных для сравнения мест':move===0?'Место не изменилось':
        (move>0?'Поднялся':'Опустился')+' на '+Math.abs(move)+' · было '+prior)
        +(estimated?' · расчёт предварительный':'');
      if(place==null)return weekly?'':'<span class="kaw-profit-rank" aria-label="Место пока не рассчитано">—</span>';
      const tag=weekly?'span':'small';
      return '<span class="'+(weekly?'kaw-week-rank':'kaw-profit-rank')+'" aria-label="'+esc('Место '+place+'. '+help)+'" title="'+esc(help)+'">'
        +'<b>'+(weekly?'№':'')+place+'</b>'+(move?'<'+tag+' class="kaw-change '+(move>0?'up':'down')+'">'+(move>0?'↑':'↓')+Math.abs(move)+'</'+tag+'>':
          weekly&&move===0?'<span class="kaw-change flat">0</span>':'')+'</span>';
    };
    const rows=displayedOrder.filter(id=>!needle||itemName(id).toLocaleLowerCase('ru').includes(needle));
    const dated=(changes,field,fallback)=>{
      if(!changes?.length)return esc(fallback);
      return changes.map(x=>'<span class="kaw-profit-event">'+esc((number(x.before)!=null?cash(x.before)+' → ':'')+cash(x[field])+' · '+weekDate.format(x.at))+'</span>').join('');
    };
    const bidHistoryCell=entry=>{
      if(!entry)return '<small class="kaw-profit-provisional">Нет записи</small>';
      if(entry.conflict)return '<small class="kaw-profit-provisional" title="Разные ставки кампаний или артикулов. Выберите кампанию.">Разные ставки</small>';
      const tip=entry.prior?'Последняя известная · ':entry.before?'До изменения · ':'Ставка за неделю · ';
      return '<span title="'+esc(tip+weekDate.format(entry.at))+'">'+esc((entry.prior?'≈ ':'')+cash(entry.bid))+'</span>';
    };
    const adValue=(amount,partial,formatValue=value)=>esc((amount!=null&&partial?'≈ ':'')+formatValue(amount));
    const ratio=(row,prior)=>{
      if(row?.clicks==null)return '—';
      const change=row.partialAd.clicks||prior?.partialAd.clicks?null:weekChange(row.clicks,prior?.clicks);
      return adValue(row.clicks,row.partialAd.clicks)+(change&&prior.clicks>0?' <small>'+esc(change.label)+'</small>':'');
    };
    const conversion=(count,clicks,partial,paired)=>{
      if(count==null)return '—';
      const percent=paired&&clicks>0?compactFormat.format(100*count/clicks)+'%':'—';
      return adValue(count,partial)+' <small title="Доля от рекламных кликов по тем же строкам отчёта">('+esc(percent)+')</small>';
    };
    const bidPeriod=profitBidPeriod(at),scope=rateScope(bidPeriod);
    const liveBids=liveTableBids(bidPeriod,scope);
    // Weekly actions are executed after the calculated period closes. Use the
    // confirmed before value as a labelled fallback, never as an in-week check.
    const previousPeriod=periods[1], previousClosedAt=dayStart(previousPeriod.to)+DAY;
    const beforeByProduct=new Map();
    for(const report of Object.values(state.settings.kaspiWeeklyReports||{})){
      if(report.from!==previousPeriod.from||report.to!==previousPeriod.to)continue;
      for(const action of report.actions||[]){
        if(action.status!=='applied'||!action.productId||action.at<previousClosedAt||action.at>=previousClosedAt+DAY
          ||!(action.at>0)||!(number(action.before)>=3)||!(number(action.bid)>=3))continue;
        const id=String(action.productId),collected=beforeByProduct.get(id)||new Map();
        collected.set(JSON.stringify([action.accountId,action.campaignId,action.sku,action.before,action.bid]),action);
        beforeByProduct.set(id,collected);
      }
    }
    const table=rows.map(id=>{
      const current=weeks[0].get(id),base=weeks[6].get(id);
      const unmeasured=rankingWeek.get(id)?.profit==null;
      const rank=unmeasured&&selectedMembers.has(id)
        ?'<span class="kaw-profit-rank" aria-label="'+esc('Место '+currentPlaces.get(id)+'. Нет данных по прибыли')+'"><b>'
          +currentPlaces.get(id)+'</b><small>н/д</small></span>'
        :useLastWeek?rankMarkup(placesByWeek[1].get(id),placesByWeek[2].get(id),false,false,true)
          :rankMarkup(hasCurrentProfit?currentPlaces.get(id):null,current?.profit!=null?placesByWeek[6].get(id):null);
      const outOfStock=Boolean(stockBadge(prod(id))),priceTest=priceTests.get(id);
      const meter=priceTest?' style="--ka-test-fill:'+priceTest.fill+'%" title="'+esc(priceTest.detail)+'"':'';
      const testBadge=priceTest?'<small class="kaw-test-badge kaw-test-meter"'+meter+'>Тест · '+esc(priceTest.label)+'</small>':'';
      const stockHolds=Object.values(state.settings?.kaspiStockBidGuards||{}).filter(row=>row.productId===id);
      const shortage=state.settings?.kaspiStockGuardRisks?.[id];
      const guardedWindows=state.settings?.kaspiStockGuardWindows?.[id]||[];
      const contaminated=guardedWindows.filter(w=>w.startedAt<at&&(!w.endedAt||w.endedAt>dayStart(iso(at))-28*DAY));
      const stockGuardBadge=stockHolds.length||shortage?'<small class="kaw-test-badge" title="'+esc(
        (shortage?shortage.available+' шт. · '+value(shortage.daily)+' шт./день. ':'')+'Автоматические тесты цены и ставки исключены. '+(stockHolds.find(row=>row.lastError)?.lastError||''))+'">'
        +esc(stockHolds.some(row=>row.lastError)?'Запас · ошибка':stockHolds.some(row=>row.phase==='manual')?'Запас · ручная ставка':stockHolds.some(row=>row.phase==='restoring')?'Запас · возврат ставки':stockHolds.length&&stockHolds.every(row=>row.phase==='held')?'Запас · 3 ₸':'Запас · ждём сверку')+'</small>':contaminated.length?'<small class="kaw-test-badge">После защиты · ждём данные</small>':'';

      const delta=profitComparison(current,base);
      const tone=change=>change?.difference>0?'up':change?.difference<0?'down':'flat';
      const live=liveBids.get(id),keys=scope.get(id);
      const liveValues=new Set(live?.values()||[]);
      const rates=weeks.map(week=>weeklyTableBid(week.get(id),keys));
      const currentRate=rates[0];
      const candidates=[...(beforeByProduct.get(id)?.values()||[])].filter(action=>
        (!keys?.size||keys.has(bidIdentity(action.accountId+':'+action.campaignId,action.sku)))
        &&(!profitCampaign||action.accountId+':'+action.campaignId===profitCampaign));
      const applied=candidates.length===1?candidates[0]:null;
      const previousRate=(!rates[1]||rates[1].prior)&&applied?{bid:number(applied.before),at:applied.at,before:true}:rates[1];
      const liveComplete=live?.size>0&&(!keys?.size||live.size===keys.size);
      const liveRate=liveComplete&&liveValues.size===1?[...liveValues][0]:null;
      const increased=liveRate!=null&&previousRate?.bid!=null&&liveRate>previousRate.bid;
      const currentBid=liveComplete&&liveValues.size>1?bidHistoryCell({conflict:true}):liveRate!=null
        ?(increased?'<b class="kaw-change up">'+esc(cash(liveRate))+'</b>':esc(cash(liveRate)))
        :currentRate?bidHistoryCell(currentRate):'—';
      const currentBidLabel=liveRate!=null?'<small class="kaw-profit-provisional">сейчас</small>':'';
      const details=periods.slice(0,5).map((period,i)=>{
        const previousIndex=i===0?6:i+1;
        const row=weeks[i].get(id),prior=weeks[previousIndex].get(id),diff=profitComparison(row,prior);
        const weekRank=rankMarkup(placesByWeek[i].get(id),placesByWeek[previousIndex].get(id),true,row?.preliminary||prior?.preliminary);
        const hasAds=row&&[row.views,row.clicks,row.carts,row.adOrders,row.spend].some(v=>v!=null);
        const partialDays=hasAds&&row.confirmedDays<row.totalDays
          ?'<span class="kaw-profit-provisional" title="Сверено дней рекламного отчёта">Рекл. '+row.confirmedDays+'/'+row.totalDays+' дн.</span>':'';
        const cells=[
          (period.current?'<span class="kaw-week-now">Текущая</span>':'')+(period.from>period.to?'Нет полных дней':esc(weekDate.formatRange(dayStart(period.from),dayStart(period.to))))+weekRank+partialDays,
          row?.profit==null?'—':'≈ '+esc(cash(row.profit))+(row.preliminary?'<em class="kaw-profit-provisional">предв.</em>':''),
          '<span class="kaw-change '+tone(diff)+'">'+esc(profitComparisonText(diff))+'</span>',adValue(row?.views,row?.partialAd.views),ratio(row,prior),'—',
          conversion(row?.carts,row?.clicks,row?.partialAd.carts,row?.pairedCarts),conversion(row?.adOrders,row?.clicks,row?.partialAd.orders,row?.pairedOrders),esc(value(row?.qty)),adValue(row?.spend,row?.partialAd.amount||row?.confirmedDays<row?.totalDays,cash),
          period.current&&priceTest?'<span class="kaw-test-price">'+esc(cash(priceTest.price??row?.price))+'</span>'
            +'<small class="kaw-test-label">'+esc(priceTest.label)+'</small>':dated(row?.prices,'price',cash(row?.price)),
          period.current&&liveComplete?currentBid+currentBidLabel
            :bidHistoryCell(i===1?previousRate:rates[i])
        ];
        return '<div class="kaw-profit-week '+tone(diff)+'" role="row">'+cells.map((v,k)=>'<div role="cell"'+(k===10&&period.current&&priceTest?' class="kaw-test-cell kaw-test-meter"'+meter:'')+'><small>'+profitTableLabels[k]+'</small>'+v+'</div>').join('')+'</div>';
      }).join('');
      return '<details class="kaw-profit-item'+(outOfStock?' kaw-profit-out':'')+'" data-ka-profit-item="'+esc(id)+'"'+(profitTableOpened.has(id)?' open':'')+'><summary>'
        +rank+'<div class="kaw-profit-name"'+(outOfStock?' aria-label="'+esc(itemName(id)+' · Нет в наличии')+'"':'')+'><b>'+esc(itemName(id))+'</b>'+testBadge+stockGuardBadge+'</div><span>'+ (current?.profit==null?'—':'≈ '+esc(cash(current.profit))+(current.preliminary?'<em class="kaw-profit-provisional">предв.</em>':''))+'</span>'
        +'<span class="kaw-change '+tone(delta)+'">'+esc(profitComparisonText(delta))+'</span><span>'+currentBid+currentBidLabel+'</span></summary>'
        +((decisions.get(id)||[]).map(plan=>{
          const known=number(plan.profitBefore)!=null&&number(plan.profitAfter)!=null&&number(plan.delta)!=null;
          return '<p class="kaw-note'+(plan.red?' kaw-negative':'')+'"><b>Решение по ставке:</b> '+esc(plan.reason)
            +(known?' · '+esc(cash(plan.profitBefore)+' → '+cash(plan.profitAfter)+' с учётом сопутствующих заказов'):'')+'</p>';
        }).join(''))
        +(guardedWindows.length?'<p class="kaw-note"><b>Периоды защиты запаса:</b> '+guardedWindows.slice(-3).map(w=>
          esc(dateTime.format(w.startedAt)+' — '+(w.endedAt?dateTime.format(w.endedAt):'сейчас'))).join(' · ')+
          '. Продажи видны в отчётах, но не используются для автоматических решений. '+(contaminated.length?'Ждём чистого периода.':'')+'</p>':'')
        +'<p class="kaw-profit-swipe">Листай вбок, чтобы увидеть все колонки</p>'
        +'<div class="kaw-profit-scroll" tabindex="0" role="region" aria-label="Прокрутка таблицы" data-ka-profit-scroll="'+esc(id)+'">'
        +'<div class="kaw-profit-grid" role="table" aria-label="Текущая и четыре прошлые недели: '+esc(itemName(id))+'"><div class="kaw-profit-header" role="row">'+profitTableLabels.map(label=>'<b role="columnheader">'+label+'</b>').join('')+'</div>'+details+'</div></div></details>';
    }).join('');
    return heading+control+settings
      +(!snapshot?'<p class="kaw-note" role="status">Не удалось сверить заказы за этот период.</p>':'')
      +(useLastWeek?'<div class="kaw-note">Порядок по прибыли за прошлую неделю. Стрелки сравнивают две завершённые недели.</div>':'')
      +'<div data-ka-profit-rows>'+ (table||'<div class="empty">Товары не найдены.</div>')+'</div>';
  }

  function applyKaspiFullscreen(){
    document.getElementById('adsKaspiPanel')?.classList.toggle('kaw-profit-full',mode==='profit'&&profitTableFull);
  }

  // Background responses may arrive during a touch, select popup, or editing.
  // Wait for the interaction to finish instead of replacing a pressed node.
  let pointerActive=false, selecting=false, quietUntil=0, queuedDraw=null, drawTimer=null;
  function flushDraw(){
    if(queuedDraw===null||drawTimer!==null||pointerActive||selecting)return;
    if(typeof setTimeout!=='function')return;
    drawTimer=setTimeout(()=>{
      drawTimer=null;
      if(queuedDraw!==null)draw(queuedDraw);
    },Math.max(0,quietUntil-Date.now()));
  }
  function draw(refresh = true, immediate = false) {
    const panel = root();
    if (!panel || panel.closest('[hidden]')) return;
    const focused=document.activeElement;
    if(!immediate&&(pointerActive||selecting||Date.now()<quietUntil||
      (focused&&panel.contains(focused)&&focused.closest?.('form, .kaw-search')))){
      queuedDraw=Boolean(queuedDraw||refresh);
      if(!focused||!panel.contains(focused)||!focused.closest?.('form, .kaw-search'))flushDraw();
      return;
    }
    refresh=Boolean(refresh||queuedDraw);
    queuedDraw=null;
    applyKaspiFullscreen();
    if(mode==='profit'){
      const at=Date.now(),weeks=profitTablePeriods(at);
      if(refresh||data?.from!==weeks[5].from||data?.to!==weeks[0].to)readAnalytics(weeks[5].from,weeks[0].to,{},at);
      const scroll=panel.scrollTop;
      panel.innerHTML=viewControls(false)+profitTableHtml(at);
      restoreProfitTableScroll(panel);
      panel.scrollTop=scroll;
      return;
    }
    if(mode==='weekly'){
      panel.innerHTML=viewControls(false)+(weeklyProduct?weeklyProductHtml(weeklyProduct):weeklyReportHtml());
      return;
    }
    if (!immediate&&panel.contains(document.activeElement) && document.activeElement.closest('form, .kaw-search')) return;
    const at = Date.now(), windowDays = mode==='tests' ? 7 : days;
    const from = iso(at - windowDays * DAY), to = iso(at - DAY), list = tests();
    const report = reportFor(from,to);
    const finance = data?.from === from && data?.to === to ? data.finance : null;
    const totals=data?.from===from && data?.to===to?data.totals:null;
    const minute = Math.floor(at / 60000);
    if (!report.prepared || report.finance !== finance || report.totals!==totals || report.list !== list || report.minute !== minute || report.statsVersion !== statsVersion) {
      report.prepared = report.rows.map(campaign => {
        const products = [...campaign.products.values()].map(row => {
          const m = campaignMetrics(row,finance,report.claims), t = list[row.productId];
          const item=prod(row.productId), ownPrice=number(item?.kaspiPrice);
          m.price=ownPrice>0?ownPrice:priceSnapshot.get(row.productId) ?? null;
          const current=productStats.get(statsKey(campaign,from,to))?.items?.get(row.sku);
          if (current) {
            if (number(current.orders)!==null && current.orders!==m.orders || number(current.spend)!==null && Math.abs(current.spend-row.spend)>.01) {
              delete m.profit;
              delete m.matchedOrders;
              delete m.maxCpc;
            }
            if (m.maxCpc!=null && number(current.clicks)!=null && current.clicks!==m.clicks) delete m.maxCpc;
            for (const key of [...countKeys,'bid','cpc','score']) {
              if (number(current[key])===null) continue;
              m[key]=Number(current[key]);
              if (m.partial) delete m.partial[key];
            }
            const key=JSON.stringify([campaign.key,row.sku,row.productId,row.name]);
            if (number(current.bid)!==null) bidValues.set(key,Number(current.bid));
          }
          Object.assign(m,productTotal(row.productId,totals));
          return {row,m,t,kind:advice(m,row,item,t,at)};
        }).sort((a,b)=>(a.m.totalProfit ?? Infinity)-(b.m.totalProfit ?? Infinity) || (b.row.spend||0)-(a.row.spend||0));
        const profit = campaign.hasDay && !campaign.hasUnallocated ? totalProducts(products) : null;
        return {campaign,products,profit};
      }).sort((a,b)=>(a.profit??Infinity)-(b.profit??Infinity) || b.campaign.spend-a.campaign.spend);
      Object.assign(report,{finance,totals,list,minute,statsVersion});
    }
    if (refresh) readAnalytics(from,to,list,at);
    const weekly = mode==='tests' && Array.from({length:7},(_,i)=>iso(at-(i+1)*DAY)).every(day=>confirmedAdDays.has(day));
    const currentRows=report.prepared.filter(x=>x.campaign.latest);
    const occurrences=new Map();
    for (const {products} of currentRows) for (const {row} of products) {
      occurrences.set(row.productId,(occurrences.get(row.productId)||0)+1);
    }
    const candidates = weekly ? currentRows.flatMap(({campaign,products})=>products.map(x=>({...x,campaign}))) : [];
    const priceCandidates = candidates.filter(({row,m})=>row.productId && occurrences.get(row.productId)===1
      && m.price>0 && !m.totalPreliminary && m.bid>=minBid && m.views>=(m.bid===minBid?100:500)
      && m.clicks>=30 && m.orders!=null && m.orders/m.clicks<.02 && productAvailableStock(prod(row.productId))>0)
      .map(x=>{
        const testCost=warehouseUnitCost(prod(x.row.productId));
        const rates=x.m.feeRate==null?null:x.m;
        return {...x,m:{...x.m,testCost,...testPriceTerms(testCost,rates)}};
      });
    const weeklyDraft=state.settings.kaspiWeeklyPriceDraft;
    const priceCandidate = !(weeklyDraft && prod(weeklyDraft.productId)) && state.settings.kaspiDailyPriceRun?.day!==iso(at) && !Object.values(list).some(t=>(t.automatic || t.weekly) && t.startedAt && iso(t.startedAt)===iso(at))
      ? priceCandidates.filter(({m,t})=>m.testPriceFloor<m.price && !active(t,at) && !(t?.automatic&&!t.decision&&!t.stoppedAt))
        .sort((a,b)=>Number(b.m.bid===minBid)-Number(a.m.bid===minBid) || b.m.views-a.m.views)[0] : null;
    const renderRow = (x,c) => {
      const item=prod(x.row.productId);
      const m={...x.m,costError:!!item && warehouseUnitCost(item)==null};
      if (x.row.lines.length) m.bidHistory=bidHistory(x.row,c,finance,report.claims,from,to);
      return renderProduct(x.row,c,m,x.kind,x.t,at);
    };
    const empty = message => '<div class="empty">'+message+'</div>';
    function catalogContent() {
      const needle = search.trim().toLowerCase();
      const items = report.catalog.filter(item => [item.name,...kaspiSkus(item)]
        .some(field => String(field || '').toLowerCase().includes(needle)));
      return items.slice(0,catalogLimit).map(item => {
        const productId = String(item.id), t = list[productId];
        return renderRow({row:{productId,sku:kaspiSkus(item).find(sku=>String(sku || '').trim()),name:item.name,lines:[]},
          m:{},t,kind:active(t,at)?'test':'unadvertised'}, {key:'catalog'});
      }).join('')+(items.length>catalogLimit?'<div class="kaw-toolbar"><button type="button" data-ka-more>Показать ещё</button></div>':'')
        +(!items.length?empty(needle?'Товары не найдены':'Нет товаров Kaspi без рекламных данных за период'):'');
    }
    paint = () => {
      detailBodies.clear();
      if (mode === 'catalog') return catalogContent();
      if (mode === 'tests') {
        const blockedPrices=priceCandidates.filter(x=>x.m.testCost==null && !list[x.row.productId]
          && weeklyDraft?.productId!==x.row.productId);
        const bidProposals=candidates.filter(x=>x.row!==priceCandidate?.row && x.row.productId && !active(x.t,at))
          .map(x=>{
            const observed=productStats.get(statsKey(x.campaign,from,to))?.items?.get(x.row.sku);
            const history=bidHistory(x.row,x.campaign,finance,report.claims,from,to);
            return {...x,m:{...x.m,weeklyBid:number(observed?.bid)!=null ? weeklyBid({...x.m,productId:x.row.productId,weekStart:dayStart(from)},history) : null}};
          }).filter(x=>x.m.weeklyBid);
        const bidRowsShown=new Set(bidProposals.map(x=>x.row));
        const blocked = blockedPrices.filter(x=>!bidRowsShown.has(x.row)).map(x=>renderRow(x,x.campaign)).join('');
        const proposal = priceCandidate ? renderRow({...priceCandidate,kind:'price',m:{...priceCandidate.m,weeklyPrice:priceCandidate.m.testPriceFloor}},priceCandidate.campaign) : '';
        const running=Object.values(list).sort((a,b)=>Number(active(b,at))-Number(active(a,at))||b.startedAt-a.startedAt).map(t => renderRow({
        row:{productId:t.productId,sku:'',name:prod(t.productId)?.name||t.name,lines:[]},m:{},t,
        kind:active(t,at)?'test':'unknown',
        },{key:'tests'})).join('');
        const draft=state.settings.kaspiWeeklyPriceDraft, draftItem=draft && prod(draft.productId);
        const proposedTest=draftItem ? renderRow({row:{productId:draft.productId,sku:'',name:draftItem.name,lines:[]},
          m:{price:draft.after},kind:'unknown'}, {key:'tests'}) : '';
        return '<form class="kaw-form" data-ka-limit-form><label>Потолок ставки, ₸<input type="number" min="3" step="0.01" name="limit" required value="'+bidLimit()+'"></label>'
          +'<button type="submit" class="btn">Сохранить</button></form>'
          +'<p class="kaw-note">Каждый день до одного нового товара. Тест цены длится 14 полных дней.</p>'
          + (proposal || running || proposedTest || bidProposals.length || blocked
          ? proposal+proposedTest+running+blocked+bidProposals.map(x=>renderRow(x,x.campaign)).join('')
          : empty(weekly ? 'По последним семи дням пока нет подходящего теста.' : 'Для выбора товара нужны семь подтверждённых дней рекламы.'));
      }
      const group = report.prepared.filter(({campaign}) => history ? !campaign.latest && (campaign.spend > 0
        || [...campaign.products.values()].some(row => row.lines.some(hasActivity))) : campaign.latest);
      const spend = group.reduce((a,{campaign})=>a+campaign.spend,0);
      const profit = group.length ? totalProducts(group.flatMap(entry=>entry.products)) : null;
      const heading = '<div class="kaw-overview"><span>'+from.slice(5).split('-').reverse().join('.')+' – '+to.slice(5).split('-').reverse().join('.')+'</span>'
        + '<b>Расход '+cash(group.length?spend:null)+'</b>'+(profit == null?'':'<span>Прогноз по заказам ≈ '+cash(profit)+'</span>')+'</div>'
        + (failure?'<div class="kaw-note" role="status">Не удалось обновить часть статистики.</div>':'');
      const needle=search.trim().toLowerCase();
      const content = group.map(({campaign,products}) => {
        const visible = products.filter(x => {
          const row=x.row, item=prod(row.productId);
          return !needle || [campaign.name,row.name,row.sourceName,row.sku,...(row.last?.kaspiMerchantSkus||[]),...kaspiSkus(item||{})]
              .some(field => String(field||'').toLowerCase().includes(needle));
        }).sort((a,b)=>compareProducts(a,b,campaign));
        if (needle && !visible.length) return '';
        const open = !!needle || expanded.has(campaign.key);
        const body = () => {
          const legacy=campaign.manual?'<div class="kaw-panel kaw-note">Старый импорт</div>':'';
          if(!visible.length)return legacy+'<div class="kaw-panel kaw-note">Нет разбивки по товарам за период.</div>';
          const tableLink='<button type="button" data-ka-profit-campaign="'+esc(campaign.key)+'" data-ka-campaign-name="'+esc(campaign.name)+'">В таблицу</button>';
          if(history)return legacy+(visible.some(({row})=>row.productId)
            ?'<div class="kaw-controls">'+tableLink+'</div>'
            :'<div class="kaw-panel kaw-note">Нет привязанных товаров для таблицы.</div>');
          const selected=campaignProductSelection.get(campaign.key);
          const item=visible.find(x=>campaignSelectionKey(x.row)===selected);
          const options=visible.map(({row})=>{
            const key=campaignSelectionKey(row);
            const label=(row.productId?'':'Нужна привязка · ')+(row.productId?row.name:row.sourceName||row.sku||row.name);
            return '<option value="'+esc(key)+'"'+(key===selected?' selected':'')+'>'+esc(label)+'</option>';
          }).join('');
          return legacy+'<div class="kaw-controls">'
            +(campaign.manual?'':tableLink)
            +'<select class="kaw-choice" data-ka-campaign-product="'+esc(campaign.key)+'" aria-label="Товар кампании">'
            +'<option value="">Настроить товар</option>'+options+'</select></div>'
            +(item?renderRow(item,campaign):'');
        };
        detailBodies.set(campaign.key,body);
        return '<details class="kaw-campaign" data-ka-campaign="'+esc(campaign.key)+'"'+(open?' open':'')
          + '><summary class="kaw-row kaw-campaign-summary" title="'+esc(campaign.name)+'"><span class="kaw-name"><b>'+esc(campaign.name)+'</b>'
          + '<small title="Расход кампании">'+cash(campaign.spend)+'</small></span>'+sortButtons()
          + '<span class="kaw-caret" aria-hidden="true">⌄</span></summary><div data-ka-body'+(open?' data-ka-filled':'')+'>'
          + (open?body():'')+'</div></details>';
      }).join('');
      const message = needle ? 'Товары и кампании не найдены.'
        : history ? 'Нет прошлых кампаний с расходом или показами за выбранный период.'
        : 'В последней выгрузке нет активности. Прошлые кампании можно посмотреть в истории.';
      const stats=group.map(({campaign})=>productStats.get(statsKey(campaign,from,to)));
      const statsError=stats.find(record=>record?.error)?.error;
      return heading
        +(statsError?'<div class="kaw-note" role="status">Заказы и ставки не обновлены. '+esc(statsError)+'</div>':'')
        +(priceError?'<div class="kaw-note" role="status">'+esc(priceError)+'</div>':'')
        +(pending || stats.some(record=>record?.pending)?'<div class="kaw-note" role="status">Обновляю данные Kaspi…</div>':'')
        +(group.length?'<details class="kaw-report-help"><summary>'+(totals?.incomplete?'Прогноз предварительный':'Как считается прогноз')+'</summary>'
          +'<div class="kaw-note">Прогноз при выполнении открытых заказов: выручка минус себестоимость, комиссии, доставка и реклама. Прогноз товара может повторяться в разных кампаниях.'
          +(totals?.incomplete?' Некоторые заказы или расходы ещё не сверены.':'')+' Подробности внутри товара.</div></details>':'')
        +(content || empty(message));
    };
    panel.innerHTML = viewControls(mode !== 'tests')
      + (mode !== 'tests' ? '<div class="kaw-controls kaw-search-row"><input class="kaw-search" type="search" aria-label="Поиск товаров Kaspi" placeholder="Название или артикул" value="'+esc(search)+'">'
        + '</div>' : '')
      + '<div data-ka-content>'+paint()+'</div>';
    if (refresh && (mode==='campaigns' || mode==='tests')) readProductStats(report.rows.filter(c=>history?!c.latest:c.latest),from,to);
    if (refresh) {readPrices();readIdentities();}
  }

  function mount(connection) {
    const panel = root();
    if (!panel) return;
    if(connection&&Object.hasOwn(connection,'accountId'))autoAccount=String(connection.accountId||'');
    if (connection?.confirmedDays) confirmedAdDays = new Set(connection.confirmedDays);
    if (Array.isArray(connection?.bidChanges)) bidChanges = connection.bidChanges;
    if (Array.isArray(connection?.bidObservations)) bidObservations = connection.bidObservations;
    const draft=state.settings.kaspiWeeklyPriceDraft, draftItem=draft && prod(draft.productId);
    if (draftItem) {
      forms.add(draft.productId);
      productExpanded.add(JSON.stringify(['tests','',draft.productId,draftItem.name]));
    }
    if (!rendered) {
      rendered = true;
      panel.addEventListener('pointerdown',event=>{
        pointerActive=true;
        selecting=Boolean(event.target.closest?.('select'));
      },true);
      const release=()=>{
        if(!pointerActive)return;
        pointerActive=false;quietUntil=Date.now()+200;flushDraw();
      };
      document.addEventListener?.('pointerup',release,true);
      document.addEventListener?.('pointercancel',()=>{selecting=false;release();flushDraw();},true);
      panel.addEventListener('focusout',event=>{
        if(event.target.closest?.('select')){selecting=false;pointerActive=false;}
        flushDraw();
      },true);
      panel.addEventListener('toggle', event => {
        if(event.target.dataset?.kaTestHistory!==undefined&&panel.contains(event.target)){testHistoryOpen=event.target.open;return;}
        if(event.target.dataset?.kaTestPast!==undefined&&panel.contains(event.target)){testHistoryPastOpen=event.target.open;return;}
        if(event.target.dataset?.kaAutoSettings!==undefined&&panel.contains(event.target)){
          const changed=autoSettingsOpen!==event.target.open;
          autoSettingsOpen=event.target.open;
          if(changed&&autoSettingsOpen)void loadAutoSettings();
          return;
        }
        const trendId=event.target.dataset?.kaProfitItem;
        if(trendId){if(panel.contains(event.target)){if(event.target.open){const first=!profitTableOpened.has(trendId);profitTableOpened.add(trendId);restoreProfitTableScroll(event.target);if(first)readOpenProductBids(trendId);}else profitTableOpened.delete(trendId);}return;}
        const {kaCampaign,kaProduct} = event.target.dataset || {};
        const target = kaCampaign ? expanded : productExpanded, key = kaCampaign || kaProduct;
        if (!key || !panel.contains(event.target)) return;
        if (!kaCampaign || !search.trim()) {
          if (event.target.open) target.add(key);
          else target.delete(key);
        }
        if (!event.target.open) return;
        const body = event.target.querySelector(':scope > [data-ka-body]');
        if (body && !body.hasAttribute('data-ka-filled') && detailBodies.has(key)) {
          body.innerHTML = detailBodies.get(key)();
          body.setAttribute('data-ka-filled','');
        }
      }, true);
      panel.addEventListener('scroll',event=>{const key=event.target.dataset?.kaProfitScroll;if(key)profitTableHorizontal.set(key,event.target.scrollLeft);},true);
      panel.addEventListener('keydown', event => {
        if(event.key==='Escape'){selecting=false;flushDraw();}
        if(mode==='profit'&&profitTableFull&&event.key==='Escape'){profitTableFull=false;draw(false,true);return;}
        if (event.key==='Enter' && event.target.matches('[data-ka-link-search]')) event.preventDefault();
      });
      panel.addEventListener('input', event => {
        if(event.target.matches('[data-ka-profit-search]')){
          profitTableSearch=event.target.value;
          const stub=document.createElement('div');stub.innerHTML=profitTableHtml(Date.now());
          const rows=panel.querySelector('[data-ka-profit-rows]'),next=stub.querySelector('[data-ka-profit-rows]');
          if(rows&&next){rows.innerHTML=next.innerHTML;restoreProfitTableScroll(rows);}
          return;
        }
        if (event.target.matches('[data-ka-link-search]')) {
          const form=event.target.form;
          form.elements.product.value='';
          form.querySelector('[data-ka-link-confirm]').disabled=true;
          form.querySelector('[data-ka-link-results]').innerHTML=linkOptions(event.target.value);
          return;
        }
        if (!event.target.matches('.kaw-search')) return;
        search = event.target.value;
        catalogLimit = 50;
        panel.querySelector('[data-ka-content]').innerHTML = paint();
      });
      panel.addEventListener('change', event => {
        selecting=false;pointerActive=false;
        const kind=event.target.dataset?.kaChoice, value=event.target.value;
        let refresh=false;
        const campaign=event.target.dataset?.kaCampaignProduct;
        if(mode==='campaigns'&&!history&&campaign){
          if(value)campaignProductSelection.set(campaign,value);
          else campaignProductSelection.delete(campaign);
          draw(false,true);
          return;
        }
        if (kind==='view' && Object.hasOwn(views,value)) refresh=selectView(value);
        else if (kind==='days' && ['7','14','30'].includes(value)) {days=Number(value); refresh=true;}
        else return;
        draw(refresh,true);
        panel.querySelector('[data-ka-choice="'+kind+'"]')?.focus?.();
      });
      panel.addEventListener('click', event => {
        const b = event.target.closest('button');
        if (!b) return;
        const k = b.dataset;
        if(k.kaProfitCampaign){
          const campaign=k.kaProfitCampaign,name=k.kaCampaignName||'Кампания';
          selectView('profit');profitCampaign=campaign;profitCampaignName=name;
          profitTableSearch='';draw(true,true);return;
        }
        if(k.kaProfitCampaignClear){profitCampaign='';profitCampaignName='';draw(false,true);return;}
        if(k.kaProfitFull){profitTableFull=!profitTableFull;draw(false,true);return;}
        if(k.kaAutoKey){void toggleAutoCampaign(k.kaAutoKey,b);return;}

        if (k.kaWeeklyProduct) {
          event.preventDefault();
          loadWeeklyProduct(k.kaWeeklyProduct,k.kaWeeklyName);
          return;
        }
        if (k.kaWeeklyBack) {
          mode=weeklyProduct?.previousMode || 'weekly';
          weeklyProduct=null;
          draw(false,true);
          return;
        }
        if (k.kaLinkPick) {
          const form=b.form;
          form.elements.product.value=k.kaLinkPick;
          for (const option of form.querySelectorAll('[data-ka-link-pick]')) option.setAttribute('aria-pressed',String(option===b));
          form.querySelector('[data-ka-link-confirm]').disabled=false;
          return;
        }
        if (k.kaPrice || k.kaPriceCancel) {
          event.preventDefault();
          const key=k.kaPrice || k.kaPriceCancel;
          if (k.kaPriceCancel) priceForms.delete(key);
          else if (priceRows.has(key)) {priceForms.add(key);bidForms.delete(key);}
          document.activeElement?.blur();
          draw(false,true);
          return;
        }
        if (k.kaSort && Object.hasOwn(sortLabels,k.kaSort)) {
          event.preventDefault();
          if (sortKey===k.kaSort) sortDirection=sortDirection==='desc'?'asc':'desc';
          else { sortKey=k.kaSort; sortDirection='desc'; }
          draw(false,true);
          return;
        }
        if (k.kaBid || k.kaBidCancel) {
          event.preventDefault();
          const key = k.kaBid || k.kaBidCancel;
          if (k.kaBidCancel) bidForms.delete(key);
          else if (bidRows.has(key)) {bidForms.add(key);priceForms.delete(key);}
          document.activeElement?.blur();
          draw(false,true);
          return;
        }
        if (k.kaMore !== undefined) {
          catalogLimit += 50;
          panel.querySelector('[data-ka-content]').innerHTML = paint();
          return;
        }
        let refresh = false;
        if (k.kaDays) { days = Number(k.kaDays); refresh = true; }
        else if (k.kaMode && (k.kaMode==='weekly'||Object.hasOwn(views,k.kaMode))) refresh=selectView(k.kaMode);
        else if (k.kaHistory) refresh=selectView('history');
        else if (k.kaWeeklyFilter) weeklyFilter=k.kaWeeklyFilter;
        else if (k.kaOpenTest) forms.has(k.kaOpenTest) ? forms.delete(k.kaOpenTest) : forms.add(k.kaOpenTest);
        else if (k.kaFinish) {
          if (!requireWarehouseEditReady()) return;
          const t = tests()[k.kaFinish];
          if (active(t,Date.now())) { t.stoppedAt = Date.now(); reportCache = null; save(); }
        } else return;
        draw(refresh,true);
      });
      panel.addEventListener('submit', async event => {
        if ('kaLimitForm' in event.target.dataset) {
          event.preventDefault();
          if (!requireWarehouseEditReady()) return;
          const limit=number(new FormData(event.target).get('limit'));
          if (!(limit>=minBid) || Math.round(limit*100)/100!==limit) return;
          state.settings.kaspiWeeklyBidLimit=limit;
          save();
          document.activeElement?.blur();
          draw(false,true);
          return;
        }
        const linkKey = event.target.dataset.kaLinkForm;
        if (linkKey) {
          event.preventDefault();
          if (!requireWarehouseEditReady()) return;
          const productId = event.target.elements.product.value;
          const links = {...state.settings.kaspiAdProductLinks};
          if (event.submitter?.value === 'remove') delete links[linkKey];
          else {
            if (!prod(productId)) return;
            links[linkKey] = productId;
          }
          state.settings.kaspiAdProductLinks = links;
          linkVersion++;
          reportCache = null;
          data = null;
          document.activeElement?.blur();
          save();
          draw(true,true);
          return;
        }
        const priceKey=event.target.dataset.kaPriceForm;
        if (priceKey) {
          event.preventDefault();
          const form=event.target, row=priceRows.get(priceKey);
          if (!row || form.dataset.saving || !requireWarehouseEditReady()) return;
          const price=number(new FormData(form).get('price')), status=form.querySelector('[role="status"]');
          if (!(price>0)) return;
          const cost=warehouseUnitCost(prod(row.productId));
          if (cost==null && (row.weeklyPrice || !(row.price>0) || price<row.price)) {status.textContent=missingTestCost;return;}
          if (row.weeklyPrice && state.settings.kaspiWeeklyPriceDraft && prod(state.settings.kaspiWeeklyPriceDraft.productId)) {status.textContent='Сначала запусти подготовленный тест.';return;}
          const terms=testPriceTerms(cost,row.rates);
          if (row.weeklyPrice && price<terms.testPriceFloor) {status.textContent='Минимальная цена теста — '+cash(terms.testPriceFloor)+'. До рекламы должно остаться не меньше '+cash(terms.testProfitFloor)+'.';return;}
          if (active(tests()[row.productId],Date.now())) {status.textContent='Сначала заверши текущий тест цены.';return;}
          const buttons=[...form.querySelectorAll('button,input')];
          form.dataset.saving='1';
          buttons.forEach(button=>button.disabled=true);
          status.textContent='Сохраняю цену…';
          try {
            const result=await window.kaspiAdvertisingPrices.save(row.productId,price);
            const change={before:result.previous ?? row.price,after:result.price,days:14,weekly:!!row.weeklyPrice,...(row.rates?{rates:row.rates}:{})};
            priceChanges.set(row.productId,change);
            if (row.weeklyPrice) {
              state.settings.kaspiWeeklyPriceDraft={...change,productId:row.productId};
              save();
            }
            priceSnapshot.set(row.productId,result.price);
            priceForms.delete(priceKey);
            productExpanded.add(priceKey);
            if (row.weeklyPrice) productExpanded.add(JSON.stringify(['tests','',row.productId,prod(row.productId).name]));
            forms.add(row.productId);
            statsVersion++;
            document.activeElement?.blur();
            draw(false,true);
          } catch (error) {status.textContent=error.message || 'Цена не подтверждена сервером.';}
          finally {delete form.dataset.saving;buttons.forEach(button=>button.disabled=false);}
          return;
        }
        const bidKey = event.target.dataset.kaBidForm;
        if (bidKey) {
          event.preventDefault();
          if (!requireWarehouseEditReady()) return;
          const form = event.target, row = bidRows.get(bidKey);
          if (!row || form.dataset.saving || active(tests()[row.productId],Date.now())) return;
          const bid = Number(new FormData(form).get('bid'));
          if (!Number.isFinite(bid) || bid < 3 || Math.round(bid*100)/100 !== bid) return;
          const status = form.querySelector('[role="status"]'), buttons = [...form.querySelectorAll('button,input')];
          form.dataset.saving = '1';
          buttons.forEach(button=>button.disabled=true);
          status.textContent='Сохраняю в Kaspi…';
          try {
            const response = await adsApi('/api/kaspi-marketing/bid',{method:'PUT',body:JSON.stringify({accountId:row.accountId,campaignId:row.campaignId,sku:row.sku,bid})});
            bidValues.set(bidKey,response.bid);
            const moment=Date.now();
            bidChanges=[...bidChanges,{accountId:row.accountId,campaignId:row.campaignId,sku:row.sku,bid:response.bid,at:moment}];
            for (const record of productStats.values()) {
              const item=record.items?.get(row.sku);
              if (item && record.accountId===row.accountId && record.campaignId===row.campaignId) {
                item.bid=response.bid;
                record.updatedAt=0;
              }
            }
            statsVersion++;
            bidForms.delete(bidKey);
            document.activeElement?.blur();
            draw(false,true);
          } catch (error) {
            status.textContent=error.message || 'Проверьте ставку в Kaspi перед повтором.';
          } finally {
            delete form.dataset.saving;
            buttons.forEach(button=>button.disabled=false);
          }
          return;
        }
        const productId = event.target.dataset.kaTest;
        if (!productId) return;
        event.preventDefault();
        if (!requireWarehouseEditReady()) return;
        const item = prod(productId), at = Date.now();
        const currentBidTest=state.settings.kaspiCapBidTests?.[productId]?.at(-1);
        if (currentBidTest&&!currentBidTest.decision) return alert('По этому товару уже идёт тест ставки.');
        if (!item || active(tests()[productId],at)) return;
        const input = new FormData(event.target), before = number(input.get('before')), after = number(input.get('after'));
        const length = Number(input.get('days'));
        const change=priceChange(productId), weekly = change?.weekly === true;
        const cost=warehouseUnitCost(item);
        const terms=testPriceTerms(cost,change?.rates);
        const testError = cost==null ? missingTestCost
          : weekly && after<terms.testPriceFloor ? 'Минимальная цена теста — '+cash(terms.testPriceFloor)+'. Себестоимость изменилась.'
          : !(before>0 && after>0) || before===after || !Number.isInteger(length) || length<1 || length>60
            || weekly && (length!==(change.days||7) || before!==change.before || after!==change.after) ? 'Укажи новую цену, отличную от прежней.' : '';
        if (testError) {
          const field = event.target.elements.after;
          field.setCustomValidity(testError);
          field.addEventListener('input',()=>field.setCustomValidity(''),{once:true});
          field.reportValidity();
          return;
        }
        state.settings.kaspiPriceTests ||= {};
        state.settings.kaspiPriceTests[productId] = {productId,name:item.name,before,after,days:length,startedAt:at,...(weekly?{weekly:true}:{})};
        priceChanges.delete(productId);
        if (weekly) delete state.settings.kaspiWeeklyPriceDraft;
        forms.delete(productId);
        data = null;
        reportCache = null;
        document.activeElement?.blur();
        save();
        draw(true,true);
      });
    }
    draw();
  }

  window.renderKaspiCampaignWorkbench = mount;
})();
