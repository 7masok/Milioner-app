import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import pg from 'pg';
import {combinedConfig} from './combined-config.mjs';

const config=combinedConfig(process.env);
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const processes=new Set();
let stopping=false,exitCode=0,lease=null;
function launch(file,env){
  const p=spawn(process.execPath,[file],{cwd:root,env,stdio:'inherit'});
  processes.add(p);p.once('exit',()=>processes.delete(p));return p;
}
function finished(p){
  return new Promise((resolve,reject)=>{
    p.once('error',reject);
    p.once('exit',(code,signal)=>code===0?resolve():reject(new Error('Process exited: '+String(code??signal))));
  });
}
async function stop(code=0){
  if(stopping)return;
  stopping=true;exitCode=code;
  const running=[...processes];
  for(const p of running)p.kill('SIGTERM');
  await Promise.race([Promise.allSettled(running.map(p=>new Promise(resolve=>p.once('exit',resolve)))),new Promise(r=>setTimeout(r,8000))]);
  for(const p of processes)p.kill('SIGKILL');
  await lease?.end().catch(()=>{});
  process.exit(exitCode);
}
process.on('SIGTERM',()=>void stop());
process.on('SIGINT',()=>void stop());
function supervise(p,label){
  p.once('error',()=>{console.error(label+' failed to start');void stop(1)});
  p.once('exit',()=>{if(!stopping){console.error(label+' exited');void stop(1)}});
}
async function acquireLease(){
  lease=new pg.Client({connectionString:config.child.DATABASE_URL,application_name:'warehouse-inferno-supervisor',connectionTimeoutMillis:10000});
  lease.on('error',()=>{console.error('Inferno worker database lock lost');void stop(1)});
  await lease.connect();
  // Never overlap WB3 synchronization on a rolling deploy.
  for(let attempt=0;attempt<120&&!stopping;attempt++){
    const r=await lease.query('SELECT pg_try_advisory_lock($1) AS ok',[730020]);
    if(r.rows[0]?.ok)return;
    await new Promise(r=>setTimeout(r,1000));
  }
  throw new Error('Inferno worker lock unavailable');
}
try {
  await finished(launch('scripts/migrate.mjs',config.main));
  if(stopping)process.exit(0);
  supervise(launch('src/server.js',config.main),'Main');
  await acquireLease();
  if(stopping)process.exit(0);
  await finished(launch('scripts/migrate.mjs',config.child));
  if(stopping)process.exit(0);
  supervise(launch('src/server.js',config.child),'Inferno');
  console.info('INFERNO_EMBEDDED_STARTED',config.live?'live':'read-only rehearsal');
}catch(e){
  console.error('Combined startup failed',e.name);
  await stop(1);
}
