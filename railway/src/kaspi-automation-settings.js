import express from 'express';
import {pool,transaction} from './db.js';
import {requireConfiguredSession} from './auth.js';
import {requireTrustedOrigin,requireWritesEnabled} from './http.js';
import {kaspiMarketingService} from './kaspi-marketing.js';

const validKey=key=>typeof key==='string'&&/^\d{1,24}:\d{1,24}$/.test(key);
const read=row=>typeof row.payload==='string'?JSON.parse(row.payload):row.payload;
export function selectedKaspiAutomationCampaigns(settings){
 const flags=settings?.kaspiAutomationCampaigns;
 if(!flags||typeof flags!=='object'||Array.isArray(flags))return [];
 return Object.entries(flags).filter(([key,value])=>validKey(key)&&value===true).map(([key])=>key).sort();
}
export function makeKaspiAutomationSettingsRouter({db=pool,run=transaction,connection=()=>kaspiMarketingService.state()}={}){
 const router=express.Router();
 router.use(requireTrustedOrigin,requireConfiguredSession);
 router.get('/',async(_req,res,next)=>{
  try {
   const row=(await db.query('SELECT payload FROM warehouse_state WHERE id=1')).rows[0];
   res.json({ok:true,selected:selectedKaspiAutomationCampaigns(row?read(row).settings:null)});
  } catch(error){next(error);}
 });
 router.put('/',requireWritesEnabled,async(req,res,next)=>{
  const {key,enabled}=req.body||{};
  if(!validKey(key)||typeof enabled!=='boolean')return res.status(400).json({ok:false,error:'Выберите кампанию Kaspi'});
  try {
   const provider=await connection();
   if(enabled&&(!provider.connected||provider.reconnect||String(provider.accountId)!==key.split(':')[0]))return res.status(409).json({ok:false,error:'Подключите аккаунт этой кампании Kaspi'});
   const result=await run(async client=>{
    // Serialize against the automatic cycle. Never confirm opt-out while a
    // cycle can still act on that campaign using its previous configuration.
    if(!(await client.query('SELECT pg_try_advisory_xact_lock(730150,6) AS locked')).rows[0]?.locked)return {busy:true};
    await client.query('SELECT pg_advisory_xact_lock($1)',[730021]);
    const row=(await client.query('SELECT payload FROM warehouse_state WHERE id=1 FOR UPDATE')).rows[0];
    if(!row)return {absent:true};
    const payload=read(row),settings=payload.settings||={};
    const keys=new Set(selectedKaspiAutomationCampaigns(settings));
    const changed=keys.has(key)!==enabled;
    if(enabled)keys.add(key);else keys.delete(key);
    const selected=[...keys].sort();
    if(changed){
     settings.kaspiAutomationCampaigns=Object.fromEntries(selected.map(id=>[id,true]));
     await client.query('UPDATE warehouse_state SET payload=$1,revision=revision+1,updated_at=$2 WHERE id=1',[JSON.stringify(payload),Date.now()]);
    }
    return {selected};
   });
   if(result.busy)return res.status(409).json({ok:false,error:'Склад проверяет кампании. Повторите через несколько секунд.'});
   if(result.absent)return res.status(404).json({ok:false,error:'Настройки склада ещё не загружены'});
   res.json({ok:true,selected:result.selected});
  } catch(error){next(error);}
 });
 return router;
}
export const kaspiAutomationSettingsRouter=makeKaspiAutomationSettingsRouter();
