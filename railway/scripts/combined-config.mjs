// Explicit opt-in only. WB3 retains its profile and data identities in a
// separate database on the same server. Never inherit main marketplace secrets.
export function combinedConfig(env) {
  if(env.INFERNO_EMBEDDED!=='true'||env.STORE_PROFILE==='WB3')throw new Error('Combined mode requires the main service');
  const url=new URL(env.DATABASE_URL||'');
  if(!['postgres:','postgresql:'].includes(url.protocol))throw new Error('Expected PostgreSQL URL');
  const name=String(env.INFERNO_DATABASE_NAME||'');
  if(!/^[a-z][a-z0-9_]{0,62}$/.test(name)||decodeURIComponent(url.pathname.slice(1))===name)throw new Error('Inferno needs a distinct database on the same server');
  if(!env.INFERNO_ADMIN_TOKEN)throw new Error('Inferno token is required');
  const mainPort=Number(env.PORT||3000), childPort=3001;
  if(!Number.isInteger(mainPort)||mainPort<1||mainPort>65535||mainPort===childPort)throw new Error('Invalid main port');
  const childUrl=new URL(url);
  childUrl.pathname='/'+name;
  const live=env.INFERNO_LOCAL_LIVE==='true';
  const flag=k=>live&&env[k]==='true'?'true':'false';
  const common=Object.fromEntries(['PATH','HOME','LANG','LC_ALL','TZ','NODE_ENV','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','SSL_CERT_DIR'].filter(k=>env[k]!==undefined).map(k=>[k,env[k]]));
  const child={
    ...common, STORE_PROFILE:'WB3', PORT:String(childPort),
    DATABASE_URL:childUrl.toString(), APP_ADMIN_TOKEN:env.INFERNO_ADMIN_TOKEN,
    CORS_ORIGIN:env.INFERNO_CORS_ORIGIN||env.CORS_ORIGIN,
    WEBAUTHN_RP_ID:env.INFERNO_WEBAUTHN_RP_ID||'',
    NODE_OPTIONS:env.INFERNO_NODE_OPTIONS||'--max-old-space-size=512',
    POSTGRES_VOLUME_GB:env.POSTGRES_VOLUME_GB||'5',
    WAREHOUSE_WRITES_ENABLED:flag('INFERNO_WRITES_ENABLED'),
    MARKET_SYNC_ENABLED:flag('INFERNO_SYNC_ENABLED'),
    WB3_STOCK_PUBLISH_ENABLED:flag('INFERNO_STOCK_PUBLISH_ENABLED'),
    WAREHOUSE_READONLY_REHEARSAL:live?'false':'true',
  };
  if(!/^https:\/\//.test(child.CORS_ORIGIN||''))throw new Error('Inferno HTTPS CORS origin is required');
  // These variables are launch controls, not app credentials.
  const main={...env,INFERNO_API_URL:'http://127.0.0.1:'+childPort,PORT:String(mainPort)};
  return {main,child,live};
}
