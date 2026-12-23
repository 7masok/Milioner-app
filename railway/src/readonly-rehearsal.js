const safePaths = new Set(['/health','/api/warehouse-state','/api/orders','/api/market-status','/api/connections','/api/auth/session','/api/wb3/inventory','/api/wb3/supplies']);
export function readonlyRehearsalGuard(req,res,next) {
  if(!['GET','HEAD'].includes(req.method)||!safePaths.has(req.path))return res.status(503).json({ok:false,error:'read-only-rehearsal'});
  // A refresh or other query can turn a read into an external operation.
  if(req.query?.refresh||req.query?.sync||req.query?.force)return res.status(503).json({ok:false,error:'read-only-rehearsal'});
  next();
}
