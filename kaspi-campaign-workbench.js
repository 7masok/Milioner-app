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
  const testEnd = t => Math.min((t.weekly ? Math.ceil((t.startedAt+OFFSET)/DAY)*DAY-OFFSET : t.startedAt)
    + t.days * DAY, t.stoppedAt || Infinity);
  const active = (t, at) => !!t && at >= t.startedAt && at < testEnd(t);
  const baselineStart = t => t.startedAt - Math.ceil(t.days / 7) * 7 * DAY;

  function coverageIncludes(data, from, to) {
    const c = data?.historyCoverage?.find(row => row.market === 'Kaspi');
    return !!c && Number(c.from) > 0 && c.from <= from && Math.max(c.to||0,c.liveTo||0)>=to
      && ![...(c.gaps || []), ...(c.repairs || [])].some(g => g.from < to && g.to > from);
  }

  function cancelledAdOrder(row) {
    return ['CANCELLED','CANCELLING','RETURNED','KASPI_DELIVERY_RETURN_REQUESTED'].includes(String(row.status).toUpperCase());
  }

  function experiment(t, snapshot, at) {
    const end = Math.min(testEnd(t), at);
    const baseline = baselineStart(t);
    const baselineEnd = baseline + end - t.startedAt;
    const before = new Set(), after = new Set();
    for (const row of snapshot?.orders || []) {
      if (row.market !== 'Kaspi' || cancelledAdOrder(row) || String(row.orderedProductId || row.productId || '') !== t.productId) continue;
      const when = Number(row.creationDate);
      const key = String(row.orderId || row.code || '');
      if (!key) continue;
      if (when >= baseline && when < baselineEnd) before.add(key);
      if (when >= t.startedAt && when < end) after.add(key);
    }
    const compare = snapshot?.orders?.length < LIMIT
      && coverageIncludes(snapshot, baseline, baselineEnd);
    const complete = compare && coverageIncludes(snapshot, t.startedAt, end);
    return {
      before: compare ? before.size : null,
      after: complete || compare && after.size > 0 ? after.size : null,
      observedAfter: after.size || null,
      percent: compare && (complete || after.size > 0) && before.size > 0 ? Math.round((after.size / before.size - 1) * 100) : null,
      day: Math.max(1, Math.min(t.days, Math.floor((Math.max(t.startedAt, end - 1) - t.startedAt) / DAY) + 1)),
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
    .kaw-weekly-table { width:100%; border-collapse:collapse; font-size:12px; font-variant-numeric:tabular-nums; }
    .kaw-weekly-table th,.kaw-weekly-table td { padding:5px 2px; text-align:right; border-bottom:1px solid var(--ka-border); }
    .kaw-weekly-table th:first-child { text-align:left; }
    .kaw-weekly-table thead th { font-size:10px; color:var(--ka-muted); }
    .kaw-weekly-item { padding:8px 0; border-top:1px solid var(--ka-border); overflow-wrap:anywhere; }
    .kaw-weekly-title { display:flex; align-items:baseline; justify-content:space-between; gap:8px; font-size:13px; }
    .kaw-weekly-title .kaw-history-link { flex:none; min-height:32px; padding-inline:8px; }
    .kaw-weekly-decision > summary { padding-block:6px; font-size:11px; color:var(--ka-muted); }
    .kaw-weekly-item p,.kaw-weekly-body p { margin:4px 0; }
    .kaw-race-head,.kaw-race-row > summary { display:grid; grid-template-columns:35px minmax(0,1fr) minmax(65px,auto) minmax(58px,auto); gap:6px; align-items:center; font-size:12px; }
    .kaw-race-head { color:var(--ka-muted); padding:4px 0; }
    .kaw-race-row { border-top:1px solid var(--ka-border); }
    .kaw-race-row > summary { cursor:pointer; min-height:42px; }
    .kaw-race-name { min-width:0; overflow-wrap:anywhere; }
    .kaw-race-money,.kaw-race-percent { text-align:right; font-variant-numeric:tabular-nums; }
    .kaw-race-place small { display:block; white-space:nowrap; }
    .kaw-race-body { padding:4px 0 9px; font-size:12px; }
    .kaw-race-body ul { margin:5px 0; padding-left:20px; }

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

  let days = 30, filter = 'all', mode = 'campaigns', rendered = false, history = false;
  let sortKey = 'spend', sortDirection = 'desc', weeklyFilter='all';
  let weeklyProduct = null;
  const sortLabels = {spend:'Расход',clicks:'Клики',orders:'Заказы',bid:'Ставка',price:'Цена',profit:'Прибыль'};
  let data = null, pending = '', failure = false, linkVersion = 0;
  let reportCache = null, search = '', catalogLimit = 50, paint = null;
  let confirmedAdDays = new Set(), bidChanges = [];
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
    const testStart=Math.ceil((t.startedAt+OFFSET)/DAY)*DAY-OFFSET;
    const end=Math.min(dayStart(iso(at)),t.weekly&&!t.stoppedAt?testStart+t.days*DAY:dayStart(iso(testEnd(t))));
    if(end<=testStart)return null;
    const beforeStart=dayStart(iso(baselineStart(t)));
    function profit(from,until){
      if(!coverageIncludes(snapshot,from,until))return null;
      for(let d=from;d<until;d+=DAY)if(!confirmedAdDays.has(iso(d)))return null;
      const model=window.kaspiAdOrderModel(snapshot,{from:iso(from),to:iso(until-DAY)});
      if(!model||model.incomplete)return null;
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
    const testInfo = t
      ? '<div class="kaw-note"><b>'+ (running ? 'День '+experiment(t,data?.orders,at).day+'/'+t.days+' · Тест цены' : 'Тест завершён') + ' · '+ cash(t.before) + ' → ' + cash(t.after) + '</b> · ' + esc(experimentLabel(t, at))
        + ' · все заказы Kaspi, предварительно</div><div class="kaw-note">До: '+iso(baselineStart(t))+' — '+iso(baselineStart(t)+Math.max(0,Math.min(testEnd(t),at)-t.startedAt)-1)+' · После: '+iso(t.startedAt)+' — '+iso(Math.min(testEnd(t),at)-1)+'</div><div class="kaw-note">'+(outcome
          ? 'Прогноз по заказам после рекламы в день · ≈ '+cash(outcome.before)+' → ≈ '+cash(outcome.after)+' (полные дни). Изменение: '+(outcome.after-outcome.before>0?'+':'')+cash(outcome.after-outcome.before)+'/день'
          : 'Сравнение появится после сверки полных дней заказов и расходов.')+'</div>' : '';
    const priceMismatch=running && number(m.price)>0 && Math.abs(m.price-t.after)>.005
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
    const key = JSON.stringify([campaign.key, row.sku, row.productId, row.name, ...(!row.sku && row.linkKey ? [row.linkKey] : [])]);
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
    const testBadge = m.costError ? '' : kind==='test' ? '<small>Тест цены · '+Math.min(t.days,1+Math.floor((at-t.startedAt)/DAY))+'/'+t.days+'</small>' : m.weeklyPrice ? '<small>Тест на 14 дней</small>' : '';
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
      const label=test.automatic?'Тест цены в прайсе':'Запись о тесте цены';
      if (test.startedAt>0) onDate(test.startedAt).events.push({at:test.startedAt,
        html:label+' · '+cash(test.before)+' → '+cash(test.after)});
      const decision=test.decision;
      if (decision?.at>0) onDate(decision.at).events.push({at:decision.at,html:'Итог теста · '
        +(decision.inconclusive?'данных для вывода недостаточно':decision.applied?'в прайсе '+cash(decision.winner):'цена изменена вручную')
        +(decision.beforeOrders!=null&&decision.afterOrders!=null?' · заказы '+value(decision.beforeOrders)+' → '+value(decision.afterOrders):'')
        +(number(decision.before)!=null&&number(decision.after)!=null
          ? (decision.basis==='orders'?' · прогноз/день ':' · сохранённый итог/день ')+profit(decision.before)+' → '+profit(decision.after):'')});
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
    const raceReady=period=>!!period&&!period.preliminary&&!period.missing?.length&&period.status!=='waiting'
      &&dayStart(period.to)-dayStart(period.from)===6*DAY&&period.totals?.basis==='orders'
      &&Array.isArray(period.totals.products);
    const advertised=row=>['spend','views','clicks','orders'].some(key=>number(row?.[key])>0);
    const cents=x=>Math.round(x*100);
    function racePlaces(totals) {
      const sorted=totals.products.filter(row=>row.productId&&advertised(row)&&number(row.profit)!=null)
        .sort((a,b)=>cents(b.profit)-cents(a.profit)||String(a.productId).localeCompare(String(b.productId)));
      let place=0;
      return new Map(sorted.map((row,index)=>{
        if(!index||cents(row.profit)!==cents(sorted[index-1].profit))place=index+1;
        return [String(row.productId),place];
      }));
    }
    const pct=(before,after)=>{
      const diff=delta(before,after);
      return diff==null||number(before)===0?null:diff/Math.abs(Number(before))*100;
    };
    const tone=n=>n>0?'kaw-positive':n<0?'kaw-negative':'kaw-note';
    const signedPercent=n=>n==null?'—':(n>0&&n>=0.005?'+':'')+value(Math.abs(n)<0.005?0:n,'%');
    const signedCash=n=>(n>0?'+':'')+cash(n);
    const priceStarts=new Map();
    for(const test of [...reports.flatMap(report=>[report.priceTest,...(report.priceTests||[])]),
      ...Object.values(state.settings.kaspiPriceTests||{}).filter(test=>test?.daily||test?.automatic)]){
      if(test?.productId&&number(test.startedAt)>0&&number(test.before)>0&&number(test.after)>0&&number(test.before)!==number(test.after)){
        priceStarts.set(test.productId+'|'+test.startedAt,test);
      }
    }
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
      const reasons={connection:'Требуется подключить Kaspi Маркетинг.',coverage:'Подтверждены '+(7-(report.missing?.length||0))+' из 7 дней.',
        finance:'Заказы и рекламные расходы сверяются.',retry:'Часть ставок ждёт ответа Kaspi.'};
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
      const priorFull=[comparison,previousReport].find(entry=>raceReady(entry)&&entry.to===iso(from-DAY));
      const currentFull=raceReady(report);
      const priorPlaces=priorFull?racePlaces(priorFull.totals):null;
      const places=currentFull?racePlaces(totals):null;
      const beforeById=new Map((priorFull?.totals.products||[]).map(row=>[String(row.productId),row]));
      const notRanked=(totals?.products||[]).filter(row=>advertised(row)&&number(row.profit)==null).length;
      const raceEntry=row=>{
        const position=places.get(row.id),before=beforeById.get(row.id),after=row.current;
        const oldPlace=priorPlaces?.get(row.id);
        const movement=oldPlace==null?null:oldPlace-position;
        const change=pct(before?.profit,after?.profit);
        const movementText=movement==null?(priorPlaces?'Нов.':'—'):movement>0?'↑ +'+movement:movement<0?'↓ −'+Math.abs(movement):'=';
        const name=prod(row.id)?.name||row.name||row.id;
        const events=[...(periodEvents.get(row.id)?.values()||[])].sort((a,b)=>a.at-b.at);
        const netDelta=delta(before?.profit,after?.profit);
        const spendDelta=delta(before?.spend,after?.spend);
        const driverLines=netDelta!=null&&spendDelta!=null
          ? '<p><b>Из чего сложилась разница:</b> прибыль до рекламы '+signedCash(delta(0,netDelta+spendDelta))
            +'; влияние изменения расхода на рекламу '+signedCash(-spendDelta)+'.</p>'
          : '<p>Не хватает данных, чтобы разложить изменение прибыли.</p>';
        return '<details class="kaw-race-row"><summary><span class="kaw-race-place"><b>'+position+'</b><small class="'+tone(movement)+'" title="Изменение места">'
          +esc(movementText)+'</small></span><span class="kaw-race-name">'+esc(name)+'</span><b class="kaw-race-money">'
          +esc(money(after?.profit))+'</b><b class="kaw-race-percent '+tone(change)+'">'+esc(signedPercent(change))+'</b></summary>'
          +'<div class="kaw-race-body"><p><b>Прибыль после рекламы:</b> '+money(before?.profit)+' → '+money(after?.profit)+' · '+difference(netDelta)+'</p>'
          +driverLines+table(withCpc(before),withCpc(after),span(priorFull),next,[...metrics.slice(1),
            ['bids','Ставки в отчёте',bids=>Array.isArray(bids)&&bids.length?bids.map(cash).join(', '):'—']])
          +'<p><b>Что сделали за неделю:</b></p>'+(events.length?'<ul>'+events.map(event=>'<li>'
            +esc(dateTime.format(event.at)+' · '+event.label)+'</li>').join('')+'</ul>'
            :'<p>В журнале нет подтверждённых изменений цены или ставки.</p>')
          +'<p class="kaw-note">Сравнение показывает, что изменилось, но не доказывает причину.</p>'
          +weeklyProductButton(row.id,'История',name)+'</div></details>';
      };
      const raceRows=places?rows.filter(row=>places.has(row.id)).sort((a,b)=>places.get(a.id)-places.get(b.id)||a.id.localeCompare(b.id)):[];
      const left=places&&priorPlaces?[...priorPlaces].filter(([id])=>!places.has(id)):[];
      const leftList=left.length?'<details class="kaw-weekly-decision"><summary>Не вошли в топ этой недели · '+left.length+'</summary>'
        +left.map(([id,position])=>{
          const row=products.get(id),reason=advertised(row?.current)?'расчёт неполный':'нет зафиксированной рекламной активности';
          return '<p>'+esc((prod(id)?.name||row?.name||id)+' · было место '+position+' · '+reason)+'</p>';
        }).join('')+'</details>':'';
      const race='<section aria-label="Соревнование Kaspi"><h4>Соревнование · топ по прибыли</h4>'
        +(!places?'<p class="kaw-note">Места появятся, когда расчёт за неделю будет полным.</p>'
          :raceRows.length?'<div class="kaw-race-head"><span>Место</span><span>Товар</span><span class="kaw-race-money">Прибыль</span><span class="kaw-race-percent">Прирост</span></div>'
            +raceRows.map(raceEntry).join('')+'<p class="kaw-note">Место по расчётной прибыли по заказам после рекламы. Прирост к прошлой неделе: разница / модуль прошлой прибыли. При нулевой базе процент не считаем.</p>'
          :'<p class="kaw-note">Нет товаров с рекламой и рассчитанной прибылью за эту неделю.</p>')
        +(notRanked?'<p class="kaw-note">Без места из-за неполного расчёта по товару: '+notRanked+'.</p>':'')+leftList+'</section>';
      const starts=[...priceStarts.values()].filter(test=>test.startedAt>=from&&test.startedAt<from+7*DAY)
        .sort((a,b)=>a.startedAt-b.startedAt);
      const startsByDay=new Map();
      for(const test of starts){
        const key=iso(test.startedAt),list=startsByDay.get(key)||[];
        list.push(test);startsByDay.set(key,list);
      }
      const dailyTests=Number.isFinite(from)?'<details class="kaw-weekly-decision"><summary><b>Старты тестов цены · '+starts.length+'</b></summary>'
        +Array.from({length:7},(_,i)=>{
          const date=from+i*DAY,items=startsByDay.get(iso(date))||[];
          return '<p>'+esc(weekDate.format(date)+' · '+(items.length?items.map(test=>
            (prod(String(test.productId))?.name||test.name||test.productId)+': '+cash(test.before)+' → '+cash(test.after)).join('; ')
            :'запуск не записан'))+'</p>';
        }).join('')+'<p class="kaw-note">Нет записи о старте не означает, что проверка не запускалась.</p></details>':'';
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
        +race+dailyTests+outcomeSection+summary+(report.totals&&report.totals.basis!=='orders'?'<p class="kaw-note">За эту неделю прогноз по заказам ещё не рассчитан.</p>':'')
        +(report.preliminary||comparison?.preliminary?'<p class="kaw-note">Итоги предварительные</p>':'')
        +(statuses[report.status]||reasons[report.reason]?'<p class="kaw-note">'+[statuses[report.status],reasons[report.reason]].filter(Boolean).map(esc).join(' · ')+'</p>':'')
        +(actions.length?'<p class="kaw-note">После недели Kaspi подтвердил ставки · '+applied+' из '+actions.length+'</p>':'')
        +(priceTest?'<p class="kaw-note"><b>После недели запущен тест цены</b> · '+esc(prod(priceTest.productId)?.name||priceTest.name)
          +' · '+cash(priceTest.before)+' → '+cash(priceTest.after)+' в прайсе</p>':'')+(report.priceTests||[]).map(test=>'<p class="kaw-note">'+esc(dateTime.format(test.startedAt))
          +' · тест на '+value(test.days)+' дней · '+esc(prod(test.productId)?.name||test.name||test.productId)
          +' · '+cash(test.before)+' → '+cash(test.after)+'</p>').join('')+awaiting+grouped+extra+'</div></details>';
    }).join('');
  }

  function draw(refresh = true) {
    const panel = root();
    if (!panel || panel.closest('[hidden]')) return;
    if(mode==='weekly'){
      panel.innerHTML='<div class="kaw-toolbar" aria-label="Раздел рекламы Kaspi">'
        +button('mode','campaigns','Кампании',mode)+button('mode','tests','Тесты',mode)+button('mode','weekly','Отчёт недели',mode)
        +'</div>'+(weeklyProduct?weeklyProductHtml(weeklyProduct):weeklyReportHtml());
      return;
    }
    if (panel.contains(document.activeElement) && document.activeElement.closest('form, .kaw-search')) return;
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
    const filters = {all:'Все', lower:'Снизить', raise:'Поднять', price:'Тест цены', card:'Карточка', keep:'Оставить',margin:'Маржа',watch:'Мало данных',score:'Оценка < 7'};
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
          return (filter==='all' || (filter==='score' ? lowScore(x.m) : x.kind===filter))
            && (!needle || [campaign.name,row.name,row.sourceName,row.sku,...(row.last?.kaspiMerchantSkus||[]),...kaspiSkus(item||{})]
              .some(field => String(field||'').toLowerCase().includes(needle)));
        }).sort((a,b)=>compareProducts(a,b,campaign));
        if ((needle || filter !== 'all') && !visible.length) return '';
        const open = !!needle || expanded.has(campaign.key);
        const body = () => (campaign.manual?'<div class="kaw-panel kaw-note">Старый импорт</div>':'')
          + (visible.length?visible.map(x=>renderRow(x,campaign)).join(''):'<div class="kaw-panel kaw-note">Нет разбивки по товарам за период.</div>');
        detailBodies.set(campaign.key,body);
        return '<details class="kaw-campaign" data-ka-campaign="'+esc(campaign.key)+'"'+(open?' open':'')
          + '><summary class="kaw-row kaw-campaign-summary" title="'+esc(campaign.name)+'"><span class="kaw-name"><b>'+esc(campaign.name)+'</b>'
          + '<small title="Расход кампании">'+cash(campaign.spend)+'</small></span>'+sortButtons()
          + '<span class="kaw-caret" aria-hidden="true">⌄</span></summary><div data-ka-body'+(open?' data-ka-filled':'')+'>'
          + (open?body():'')+'</div></details>';
      }).join('');
      const message = needle ? 'Товары и кампании не найдены.' : filter !== 'all' ? 'За этот период таких рекомендаций нет.'
        : history ? 'Нет прошлых кампаний с расходом или показами за выбранный период.'
        : 'В последней выгрузке нет активности. Прошлые кампании можно посмотреть в истории.';
      const profitMissing = group.some(({products}) => products.some(({row,m}) => row.productId && m.totalProfit == null));
      const stats=group.map(({campaign})=>productStats.get(statsKey(campaign,from,to)));
      return heading+(!history && group.length ? '<div class="kaw-note">Кампании с активностью в последней выгрузке</div>' : '')
        +(stats.some(record=>record?.pending)?'<div class="kaw-note" role="status">Обновляю заказы и ставки Kaspi…</div>':'')
        +(stats.some(record=>record?.error)?'<div class="kaw-note" role="status">Заказы и ставки не обновлены. '+esc(stats.find(record=>record?.error).error)+'</div>':'')
        +(priceError?'<div class="kaw-note" role="status">'+esc(priceError)+'</div>':'')
        +'<div class="kaw-note">Прогноз при выполнении открытых заказов. Считается по дате заказа за вычетом себестоимости, комиссий, доставки и рекламы. В разных кампаниях прогноз одного товара повторяется.</div>'
        +(totals?.incomplete?'<div class="kaw-note">История, состав заказов или привязка расходов неполные. Прогноз предварительный.</div>':'')
        +(pending?'<div class="kaw-note" role="status">Загружаю заказы Kaspi…</div>':profitMissing ? '<div class="kaw-note">Причина отсутствия прибыли указана внутри строки товара.</div>' : '')
        +(content || empty(message));
    };
    const scroll = [...panel.querySelectorAll('.kaw-toolbar')].slice(0,2).map(x=>x.scrollLeft);
    panel.innerHTML = '<div class="kaw-toolbar" aria-label="Период и вид">'
      + button('mode','campaigns','Кампании',history?'':mode)+button('mode','catalog','Без рекламы',mode)
      + button('mode','tests','Тесты',mode)+button('mode','weekly','Отчёт недели',mode)+button('history','history','История',history?'history':'')+'</div>'
      + (mode !== 'tests' ? '<div class="kaw-toolbar" aria-label="Период">'
        + [7,14,30].map(d=>button('days',String(d),d+' дней',String(days))).join('')+'</div>' : '')
      + (mode === 'campaigns' ? '<div class="kaw-toolbar" aria-label="Рекомендации">'
        + Object.entries(filters).map(([key,label])=>button('filter',key,label,filter)).join('')
        + '</div>' : '')
      + (mode !== 'tests' ? '<input class="kaw-search" type="search" aria-label="Поиск товаров Kaspi" placeholder="Название или артикул" value="'+esc(search)+'">'
        + (mode==='catalog'?'<div class="kaw-note">Товары Kaspi без записанной рекламной активности за выбранный период.</div>':'') : '')
      + '<div data-ka-content>'+paint()+'</div>';
    [...panel.querySelectorAll('.kaw-toolbar')].slice(0,2).forEach((x,i)=>{x.scrollLeft=scroll[i]||0});
    if (refresh && (mode==='campaigns' || mode==='tests')) readProductStats(report.rows.filter(c=>history?!c.latest:c.latest),from,to);
    if (refresh) {readPrices();readIdentities();}
  }

  function mount(connection) {
    const panel = root();
    if (!panel) return;
    if (connection?.confirmedDays) confirmedAdDays = new Set(connection.confirmedDays);
    if (Array.isArray(connection?.bidChanges)) bidChanges = connection.bidChanges;
    const draft=state.settings.kaspiWeeklyPriceDraft, draftItem=draft && prod(draft.productId);
    if (draftItem) {
      forms.add(draft.productId);
      productExpanded.add(JSON.stringify(['tests','',draft.productId,draftItem.name]));
    }
    if (!rendered) {
      rendered = true;
      panel.addEventListener('toggle', event => {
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
      panel.addEventListener('keydown', event => {
        if (event.key==='Enter' && event.target.matches('[data-ka-link-search]')) event.preventDefault();
      });
      panel.addEventListener('input', event => {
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
      panel.addEventListener('click', event => {
        const b = event.target.closest('button');
        if (!b) return;
        const k = b.dataset;
        if (k.kaWeeklyProduct) {
          event.preventDefault();
          loadWeeklyProduct(k.kaWeeklyProduct,k.kaWeeklyName);
          return;
        }
        if (k.kaWeeklyBack) {
          mode=weeklyProduct?.previousMode || 'weekly';
          weeklyProduct=null;
          draw(false);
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
          draw(false);
          return;
        }
        if (k.kaSort && Object.hasOwn(sortLabels,k.kaSort)) {
          event.preventDefault();
          if (sortKey===k.kaSort) sortDirection=sortDirection==='desc'?'asc':'desc';
          else { sortKey=k.kaSort; sortDirection='desc'; }
          draw(false);
          return;
        }
        if (k.kaBid || k.kaBidCancel) {
          event.preventDefault();
          const key = k.kaBid || k.kaBidCancel;
          if (k.kaBidCancel) bidForms.delete(key);
          else if (bidRows.has(key)) {bidForms.add(key);priceForms.delete(key);}
          document.activeElement?.blur();
          draw(false);
          return;
        }
        if (k.kaMore !== undefined) {
          catalogLimit += 50;
          panel.querySelector('[data-ka-content]').innerHTML = paint();
          return;
        }
        let refresh = false;
        if (k.kaDays) { days = Number(k.kaDays); refresh = true; }
        else if (k.kaMode) { weeklyProduct=null; mode = k.kaMode; filter = 'all'; history = false; refresh = mode==='campaigns' || mode==='tests'; }
        else if (k.kaHistory) { mode = 'campaigns'; history = true; filter = 'all'; refresh = true; }
        else if (k.kaWeeklyFilter) weeklyFilter=k.kaWeeklyFilter;
        else if (k.kaFilter) filter = k.kaFilter;
        else if (k.kaOpenTest) forms.has(k.kaOpenTest) ? forms.delete(k.kaOpenTest) : forms.add(k.kaOpenTest);
        else if (k.kaFinish) {
          if (!requireWarehouseEditReady()) return;
          const t = tests()[k.kaFinish];
          if (active(t,Date.now())) { t.stoppedAt = Date.now(); reportCache = null; save(); }
        } else return;
        draw(refresh);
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
          draw(false);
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
          draw();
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
            draw(false);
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
            draw(false);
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
        draw();
      });
    }
    draw();
  }

  window.renderKaspiCampaignWorkbench = mount;
})();
