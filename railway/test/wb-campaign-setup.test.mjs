import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {campaignReady,configureCampaign,pendingCampaigns,syncSetupArticles} from '../src/wb-campaign-setup.js';
import {withGrowthAnalyticsPage} from '../src/growth-analytics-page.js';
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');
test('setup persists per cabinet, keeps old campaigns and manual stops, commits limits and query rules together',async()=>{
 const db=new PGlite();
 const pool={connect:async()=>({query:db.query.bind(db),release(){}})};
 const migrate=name=>db.exec(read('../migrations/'+name+'.sql'));
 const snapshot=(m,ids)=>db.query('INSERT INTO wb_ads_snapshots(market,payload) VALUES($1,$2) ON CONFLICT(market) DO UPDATE SET payload=excluded.payload',[m,JSON.stringify({campaigns:ids.map(id=>({id,status:id===3?9:4,name:'нож',nmIds:id===3?[]:[123]}))})]);
 const body={dailyLimit:900,scheduleEnabled:false,autoExclude:true,minClicks:1,minCarts:1,minSamples:200,clickMinViews:100,immunityViews:1000};
 try{
  for(const name of ['005_wb_ad_limits','010_wb_ads_snapshots','013_wb_ads_start_schedule','014_wb_ads_manual_pause','153_wb_query_history'])await migrate(name);
  await snapshot('WB',[1]);await migrate('168_wb_campaign_setup');
  await snapshot('WB',[1,2,3]);await snapshot('WB2',[1,2]);
  assert.equal(await campaignReady(db,'WB',1),true);
  assert.equal(await campaignReady(db,'WB2',1),false);
  assert.deepEqual((await pendingCampaigns(db,'WB')).map(c=>c.id),['2','3']);
  await db.exec("INSERT INTO wb_ad_limits(market,campaign_id,updated_at,manual_paused) VALUES ('WB',2,0,true)");
  await assert.rejects(configureCampaign(pool,'WB',2,{...body,dailyLimit:0},false));
  await assert.rejects(configureCampaign(pool,'WB',2,{...body,scheduleEnabled:true},true));
  assert.equal(await campaignReady(db,'WB',2),false);
  await db.exec('ALTER TABLE wb_query_rules ADD CONSTRAINT fail_save CHECK (campaign_id<>2)');
  await assert.rejects(configureCampaign(pool,'WB',2,body,false));
  assert.equal(await campaignReady(db,'WB',2),false);
  await db.exec('ALTER TABLE wb_query_rules DROP CONSTRAINT fail_save');
  await configureCampaign(pool,'WB',2,body,false);
  await assert.rejects(configureCampaign(pool,'WB',2,body,false));
  assert.equal(await campaignReady(db,'WB2',2),false);
  assert.deepEqual((await pendingCampaigns(db,'WB')).map(c=>c.id),['3']);
  const limit=(await db.query('SELECT * FROM wb_ad_limits')).rows[0];
  assert.ok(limit.enabled&&limit.manual_paused&&Number(limit.daily_limit)===900);
  assert.equal((await db.query('SELECT rule FROM wb_query_rules')).rows[0].rule.immunityViews,1000);
  await configureCampaign(pool,'WB',3,body,true);
  await syncSetupArticles(db,'WB',[{id:3,nmIds:[456]}]);
  assert.equal((await db.query('SELECT * FROM wb_query_sources')).rows.length,2);
  assert.deepEqual(await pendingCampaigns(db,'WB'),[]);
 }finally{await db.close()}
});
test('warehouse starts mandatory dialog after auth and checks again with the ads list',()=>{
 const html=withGrowthAnalyticsPage(read('../../index.html'));
 assert.match(html,/appRuntimeStarted=true;window.startWbSetup/);
 assert.match(html,/adsDashboardData=data;window.checkWbSetup/);
 assert.match(html,/d.showModal\(\)/);
 assert.match(html,/addEventListener\('cancel',e=>e.preventDefault\(\)/);
});
