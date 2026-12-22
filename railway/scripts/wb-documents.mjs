import {readFile,writeFile} from 'node:fs/promises';
import {config} from '../src/config.js';
import {credentialFor} from '../src/connections.js';
import {pool} from '../src/db.js';
import {contentClient,review,applyReviewed} from '../src/wb-document-review.js';
const [market,mode,file]=process.argv.slice(2);
try{
 if(!(config.storeProfile==='WB3'?['WB3']:['WB1','WB2']).includes(market)||!file||!['review','apply'].includes(mode))throw Error('Check market, mode and report path');
 const second=market==='WB2';
 const call=contentClient(await credentialFor(second?'WB2':'WB',second?config.wbToken2:config.wbToken));
 if(mode==='review'){
  const rows=await review(call);
  await writeFile(file,JSON.stringify({market,at:Date.now(),rows},null,2),{flag:'wx',mode:0o600});
  console.log(market,Object.fromEntries(Object.entries(Object.groupBy(rows,x=>x.status)).map(([key,a])=>[key,a.length])));
 }else{
  const report=JSON.parse(await readFile(file,'utf8'));
  if(!config.writesEnabled||report.market!==market||!Number.isSafeInteger(report.at)||Date.now()-report.at>3600000||report.at>Date.now())throw Error('Review expired, wrong market or writes disabled');
  const rows=report.rows.filter(x=>x.status==='candidate');
  for(let i=0;i<rows.length;i+=100){
   const result=await applyReviewed(call,rows.slice(i,i+100));
   console.log(JSON.stringify({market,result}));
   if(result.some(x=>!x.verified))throw Error('Unverified batch. Check WB before continuing.');
  }
 }
}finally{await pool.end()}
