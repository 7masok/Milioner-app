export function stripProductsFromState(input) {
  const state = input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {};
  delete state.products;
  return state;
}

export function normalizedProduct(row) {
  const product = row && typeof row === 'object' && !Array.isArray(row) ? { ...row } : {};
  const id = String(product.id || '').trim();
  if (!id) return null;
  product.id = id;
  product.name = String(product.name || '');
  const stock = Number(product.stock);
  product.stock = Number.isFinite(stock) ? stock : 0;
  return product;
}

function uniqueProducts(rows) {
  const map = new Map();
  for (const row of (Array.isArray(rows) ? rows : []).map(normalizedProduct).filter(Boolean)) map.set(row.id, row);
  return [...map.values()];
}

export async function readWarehouseProducts(client) {
  const result = await client.query(`SELECT payload FROM warehouse_products ORDER BY name, id`);
  return result.rows.map(row => {
    const payload = row.payload;
    const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
    return normalizedProduct(parsed);
  }).filter(Boolean);
}

export async function hydrateWarehouseProducts(client, state) {
  const target = state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  const rows = await readWarehouseProducts(client);
  if (rows.length) target.products = rows;
  else if (!Array.isArray(target.products)) target.products = [];
  return target;
}

export async function persistWarehouseProducts(client, products, now = Date.now()) {
  const rows = uniqueProducts(products);
  if (!rows.length) return 0;
  await client.query(`
    INSERT INTO warehouse_products(id,name,stock,payload,created_at,updated_at)
    SELECT
      item->>'id',
      COALESCE(item->>'name',''),
      CASE WHEN COALESCE(item->>'stock','') ~ '^-?[0-9]+([.][0-9]+)?$' THEN (item->>'stock')::double precision ELSE 0 END,
      item,
      CASE WHEN COALESCE(item->>'createdAt','') ~ '^-?[0-9]+$' THEN (item->>'createdAt')::bigint ELSE $2 END,
      $2
    FROM jsonb_array_elements($1::jsonb) AS item
    WHERE COALESCE(item->>'id','') <> ''
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,
      stock=excluded.stock,
      payload=excluded.payload,
      updated_at=excluded.updated_at
  `, [JSON.stringify(rows), now]);
  return rows.length;
}

export async function deleteWarehouseProducts(client, ids) {
  const values = [...new Set((Array.isArray(ids) ? ids : []).map(id => String(id || '').trim()).filter(Boolean))];
  if (!values.length) return 0;
  const result = await client.query('DELETE FROM warehouse_products WHERE id = ANY($1::text[])', [values]);
  return result.rowCount || 0;
}

export async function replaceWarehouseProducts(client, products, now = Date.now()) {
  const rows = uniqueProducts(products);
  if (rows.length) await persistWarehouseProducts(client, rows, now);
  await client.query('DELETE FROM warehouse_products WHERE NOT (id = ANY($1::text[]))', [rows.map(row => row.id)]);
  return rows.length;
}

function marketplaceSkus(product, field) {
  const primary = String(product?.[field] || '').trim();
  const rawAliases = product?.[`${field}Aliases`];
  const aliases = Array.isArray(rawAliases) ? rawAliases : String(rawAliases || '').split(/[;,\n]/);
  return [...new Set([primary, ...aliases].map(value => String(value || '').trim()).filter(Boolean))];
}

async function mirrorProductsSequential(client, products, now) {
  const ids = [];
  for (const product of products) {
    const id = String(product?.id || '').trim();
    if (!id) continue;
    ids.push(id);
    await client.query(`INSERT INTO products(id,name,category,photo,min_stock,stock,cost,total_profit,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,category=excluded.category,photo=excluded.photo,
      min_stock=excluded.min_stock,stock=excluded.stock,cost=excluded.cost,total_profit=excluded.total_profit,updated_at=excluded.updated_at`, [
      id, String(product?.name || ''), String(product?.category || ''), String(product?.photo || ''),
      Math.max(0, Number(product?.min ?? product?.minStock ?? 0) || 0), Number(product?.stock || 0) || 0,
      Math.max(0, Number(product?.cost || 0) || 0), Number(product?.totalProfit || 0) || 0,
      Number(product?.createdAt || now) || now, now
    ]);
    for (const [market, field] of [['Kaspi', 'kaspi'], ['WB', 'wb'], ['WB2', 'wb2'], ['Ozon', 'ozon']]) {
      const skus = marketplaceSkus(product, field);
      await client.query('DELETE FROM product_links WHERE product_id=$1 AND market=$2 AND NOT (sku = ANY($3::text[]))',[id,market,skus]);
      for (const sku of skus) {
        await client.query(`INSERT INTO product_links(product_id,market,sku,created_at,updated_at)
          VALUES($1,$2,$3,$4,$4) ON CONFLICT(market,sku) DO UPDATE SET product_id=excluded.product_id,updated_at=excluded.updated_at`,
        [id, market, sku, now]);
      }
    }
  }
  if (ids.length) await client.query('DELETE FROM products WHERE NOT (id = ANY($1::text[]))', [ids]);
}

// Keep the warehouse document and its reporting mirror in the same transaction,
// but update the full catalog in four SQL statements rather than thousands of
// individual round trips. The product/market/sku matching rules are unchanged.
export async function mirrorProducts(client, products, now = Date.now()) {
  const valid = (products || []).filter(p => String(p?.id || '').trim());
  const ids = valid.map(p => String(p.id).trim());
  if (!ids.length) return;
  // A malformed full snapshot with duplicate product IDs historically used
  // sequential last-write semantics. Do not change that edge case.
  if (new Set(ids).size !== ids.length) return mirrorProductsSequential(client, valid, now);
  const markets = [['Kaspi','kaspi'],['WB','wb'],['WB2','wb2'],['Ozon','ozon']];
  const links = new Map();
  const rows = valid.map((p,i) => {
    const id = ids[i];
    for (const [market,field] of markets) for (const sku of marketplaceSkus(p,field)) {
      // Original loop used ON CONFLICT(market,sku), so the last product wins.
      links.set(JSON.stringify([market,sku]),{product_id:id,market,sku});
    }
    return {
      id, name:String(p.name||''), category:String(p.category||''), photo:String(p.photo||''),
      min_stock:String(Math.max(0,Number(p.min??p.minStock??0)||0)),
      stock:String(Number(p.stock||0)||0), cost:String(Math.max(0,Number(p.cost||0)||0)),
      total_profit:String(Number(p.totalProfit||0)||0), created_at:String(Number(p.createdAt||now)||now)
    };
  });
  await client.query(`INSERT INTO products(id,name,category,photo,min_stock,stock,cost,total_profit,created_at,updated_at)
    SELECT id,name,category,photo,min_stock::integer,stock::integer,cost::double precision,total_profit::double precision,created_at::bigint,$2
    FROM jsonb_to_recordset($1::jsonb) AS x(id text,name text,category text,photo text,min_stock text,stock text,cost text,total_profit text,created_at text)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,category=excluded.category,photo=excluded.photo,
      min_stock=excluded.min_stock,stock=excluded.stock,cost=excluded.cost,total_profit=excluded.total_profit,updated_at=excluded.updated_at`,[JSON.stringify(rows),now]);
  const desired=JSON.stringify([...links.values()]);
  // Only remove links for the four managed markets. A SKU moved to another
  // product keeps its row identity and is reassigned by the upsert below.
  await client.query(`DELETE FROM product_links AS l
    WHERE l.product_id=ANY($1::text[]) AND l.market=ANY($2::text[])
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_to_recordset($3::jsonb) AS x(product_id text,market text,sku text)
        WHERE x.market=l.market AND x.sku=l.sku
      )`,[ids,markets.map(([market])=>market),desired]);
  if(links.size) await client.query(`INSERT INTO product_links(product_id,market,sku,created_at,updated_at)
    SELECT product_id,market,sku,$2,$2
    FROM jsonb_to_recordset($1::jsonb) AS x(product_id text,market text,sku text)
    ON CONFLICT(market,sku) DO UPDATE SET product_id=excluded.product_id,updated_at=excluded.updated_at`,[desired,now]);
  await client.query('DELETE FROM products WHERE NOT (id = ANY($1::text[]))',[ids]);
}
