import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {campaignReady,configureCampaign,pendingCampaigns,syncSetupArticles,pendingSetupSnapshot,refreshPendingSetup} from '../src/wb-campaign-setup.js';
import {withGrowthAnalyticsPage} from '../src/growth-analytics-page.js';
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');
test('setup persists per cabinet, keeps old campaigns and manual stops, preserves configured limits and commits schedule and query rules together',async()=>{
 const db=new PGlite();
 const queries=[];const pool={query:async(q,args)=>{queries.push(q);return db.query(q,args)},connect:async()=>({query:db.query.bind(db),release(){}})};
 const migrate=name=>db.exec(read('../migrations/'+name+'.sql'));
 const snapshot=(m,ids)=>db.query('INSERT INTO wb_ads_snapshots(market,payload) VALUES($1,$2) ON CONFLICT(market) DO UPDATE SET payload=excluded.payload',[m,JSON.stringify({campaigns:ids.map(id=>({id,status:id===3?9:4,name:'нож',nmIds:id===3?[]:[123]}))})]);
 const body={scheduleEnabled:false,autoExclude:true,minClicks:1,minCarts:1,minSamples:200,clickMinViews:100,immunityViews:1000};
 try{
  for(const name of ['005_wb_ad_limits','010_wb_ads_snapshots','013_wb_ads_start_schedule','014_wb_ads_manual_pause','153_wb_query_history'])await migrate(name);
  await snapshot('WB',[1]);await migrate('168_wb_campaign_setup');
  await db.exec(`CREATE TABLE wb_price_ads(market text,cid bigint,enabled boolean); INSERT INTO wb_price_ads VALUES('WB',3,true)`);
  await snapshot('WB',[1,2,3]);await snapshot('WB2',[1,2]);
  const initial=await pendingSetupSnapshot(pool,['WB']);assert.deepEqual(initial[0].items.map(x=>[Number(x.id),x.byPrice]),[[2,false],[3,true]]);
  const reads=queries.length;for(let i=0;i<10;i++)assert.deepEqual(await pendingSetupSnapshot(pool,['WB']),initial);assert.equal(queries.length,reads);
  assert.equal(await campaignReady(db,'WB',1),true);
  assert.equal(await campaignReady(db,'WB2',1),false);
  assert.deepEqual((await pendingCampaigns(db,'WB')).map(c=>c.id),['2','3']);
  await db.exec("INSERT INTO wb_ad_limits(market,campaign_id,updated_at,manual_paused,daily_limit,enabled) VALUES ('WB',2,0,true,900,true)");
  await assert.rejects(configureCampaign(pool,'WB',0,body,false));
  await assert.rejects(configureCampaign(pool,'WB',2,{...body,scheduleEnabled:true},true));
  assert.equal(await campaignReady(db,'WB',2),false);
  await db.exec('ALTER TABLE wb_query_rules ADD CONSTRAINT fail_save CHECK (campaign_id<>2)');
  await assert.rejects(configureCampaign(pool,'WB',2,body,false));
  assert.equal(await campaignReady(db,'WB',2),false);
  await db.exec('ALTER TABLE wb_query_rules DROP CONSTRAINT fail_save');
  await configureCampaign(pool,'WB',2,body,false);
  await assert.rejects(configureCampaign(pool,'WB',2,body,false));
  assert.equal(await campaignReady(db,'WB2',2),false);
  assert.deepEqual((await pendingSetupSnapshot(pool,['WB']))[0].items.map(x=>x.id),['3']);
  assert.deepEqual((await pendingCampaigns(db,'WB')).map(c=>c.id),['3']);
  const limit=(await db.query("SELECT * FROM wb_ad_limits WHERE market='WB' AND campaign_id=2")).rows[0];
  assert.ok(limit.enabled&&limit.manual_paused&&Number(limit.daily_limit)===900);
  assert.equal((await db.query('SELECT rule FROM wb_query_rules')).rows[0].rule.immunityViews,1000);
  await configureCampaign(pool,'WB',3,body,true);
  const newLimit=(await db.query("SELECT * FROM wb_ad_limits WHERE market='WB' AND campaign_id=3")).rows[0];
  assert.equal(Number(newLimit.daily_limit),0);assert.equal(newLimit.enabled,false);
  // The old client may still send a limit, but this endpoint no longer changes it.
  await configureCampaign(pool,'WB2',2,{...body,dailyLimit:1200,scheduleEnabled:true,startTime:'08:15'},false);
  const legacy=(await db.query("SELECT * FROM wb_ad_limits WHERE market='WB2' AND campaign_id=2")).rows[0];
  assert.equal(Number(legacy.daily_limit),0);assert.equal(legacy.enabled,false);
  assert.equal(legacy.schedule_enabled,true);assert.equal(legacy.start_time,'08:15');
  await syncSetupArticles(db,'WB',[{id:3,nmIds:[456]}]);
  assert.equal((await db.query("SELECT * FROM wb_query_sources WHERE market='WB'")).rows.length,2);
  assert.deepEqual(await pendingCampaigns(db,'WB'),[]);
  assert.deepEqual((await pendingSetupSnapshot(pool,['WB']))[0].items,[]);
  await snapshot('WB',[1,2,3,4]);assert.deepEqual((await pendingSetupSnapshot(pool,['WB']))[0].items,[]);
  await refreshPendingSetup(pool,'WB');assert.deepEqual((await pendingSetupSnapshot(pool,['WB']))[0].items.map(x=>x.id),['4']);
 }finally{await db.close()}
});
test('warehouse starts mandatory dialog after auth and checks again with the ads list',()=>{
 const html=withGrowthAnalyticsPage(read('../../index.html'));
 assert.match(html,/appRuntimeStarted=true;window.startWbSetup/);
 assert.match(html,/adsDashboardData=data;window.checkWbSetup/);
 assert.match(html,/d.showModal\(\)/);
 assert.match(html,/addEventListener\('cancel',e=>e.preventDefault\(\)/);
 const form=read('../../wb-campaign-setup.js');
 assert.doesNotMatch(form,/dailyLimit|Лимит в день/);
 assert.match(form,/Автоисключение/);assert.match(form,/scheduleEnabled/);
});

test('mandatory setup uses existing metadata and never starts an independent request timer',async()=>{
 const vm=await import('node:vm'),events={};let attempts=0;
 const window={unifiedWarehouseEnabled:true};
 const doc={hidden:false,addEventListener:(name,fn)=>events[name]=fn};
 const ctx={window,document:doc,adsApi:async()=>{attempts++;throw Error('unexpected request')},setInterval:()=>{throw Error('unexpected timer')}};
 vm.runInNewContext(read('../../wb-campaign-setup.js'),ctx);
 window.acceptWbSetup([{market:'WB',items:[]},{market:'WB2',items:[]},{market:'WB3',items:[]}]);
 window.startWbSetup();for(let i=0;i<60;i++){window.checkWbSetup();events.visibilitychange();}
 assert.equal(attempts,0);
 const sync=read('../../cloud-sync-v3.js'),worker=read('../src/wb-ads.js');
 assert.match(sync,/window.acceptWbSetup\?\.\(data.adSetup\)/);
 assert.match(worker,/if\(result.listAt&&result.listAt!==previous\?\.listAt\)await refreshPendingSetup/);
});
