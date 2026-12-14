'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { createClient } = require('@supabase/supabase-js');

const URL = process.env.CRM_SYNC_URL || 'http://localhost:4000';
const TOKEN = process.env.CRM_SYNC_TOKEN || '';
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ROLE = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Caché local de hashes del catálogo ya enviado a Supabase. Vive en el PC que
// ejecuta el consumidor para no añadir tablas al CRM. Si se pierde, la siguiente
// pasada envía todo (full sync) y el RPC es idempotente.
const CACHE_PATH = path.join(__dirname, '..', '..', '.sync-catalogo-cache.json');

async function obtenerCatalogo() {
  const res = await fetch(`${URL}/productos`, {
    headers: TOKEN ? { 'x-api-key': TOKEN } : {},
  });
  if (!res.ok) {
    throw new Error(`API farmacia ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const data = await res.json();
  return { productos: data.productos || [], lotes: data.lotes || [] };
}

// JSON.stringify(NaN) es null, y un null en p_stock/p_precio haría fallar el
// INSERT del RPC: todo valor numérico pasa por aquí antes de enviarse.
function num(v, porDefecto = 0) {
  const x = Number(v);
  return Number.isFinite(x) ? x : porDefecto;
}

// Hash estable de una fila de producto. Usamos valores normalizados para que
// null/'' no cuenten como cambios distintos.
function hashProducto(p) {
  return crypto
    .createHash('sha1')
    .update(
      [
        String(p.sku ?? ''),
        String(p.nombre ?? ''),
        String(p.descripcion ?? ''),
        String(num(p.precio)),
        String(num(p.precioUsd)),
        String(num(p.stock)),
        String(p.marca ?? ''),
      ].join('\u0001')
    )
    .digest('hex');
}

function hashLote(l) {
  return crypto
    .createHash('sha1')
    .update(
      [
        String(l.sku ?? ''),
        String(l.lote ?? ''),
        String(l.fechaVencimiento || l.fecha_vencimiento || ''),
        String(num(l.stock)),
      ].join('\u0001')
    )
    .digest('hex');
}

function leerCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) || {};
    return raw.productos && typeof raw.productos === 'object' ? raw.productos : {};
  } catch (_) {
    return {};
  }
}

function escribirCache(productosHash, lotesHash) {
  try {
    const tmp = CACHE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ productos: productosHash, lotes: lotesHash }), 'utf8');
    fs.renameSync(tmp, CACHE_PATH);
  } catch (err) {
    console.warn('[consumidor] no se pudo escribir caché de catálogo:', err.message);
  }
}

async function mapLimit(items, limite, fn) {
  const salida = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limite, items.length)) }, async () => {
    while (i < items.length) {
      const idx = i++;
      salida[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return salida;
}

// El RPC de lotes es idempotente (upsert por sku+lote), así que podemos
// enviar varias filas en paralelo sin riesgo; 10 evita saturar Supabase.
const CONCURRENCIA = 10;

async function sincronizarSupabase(productos, lotes) {
  if (!SUPABASE_URL || !SUPABASE_ROLE) {
    throw new Error('Faltan SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY en el .env del consumidor.');
  }
  const sb = createClient(SUPABASE_URL, SUPABASE_ROLE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const cacheViejo = leerCache();

  // --- Productos: solo enviar los que cambiaron o son nuevos ---------------
  const hashesProducto = {};
  const productosPendientes = [];
  for (const p of productos) {
    const clave = String(p.sku ?? '');
    const hash = hashProducto(p);
    hashesProducto[clave] = hash;
    if (cacheViejo[clave] !== hash) productosPendientes.push(p);
  }

  let upsertados = 0;
  let errores = 0;
  const productosHashNuevos = {};
  await mapLimit(productosPendientes, CONCURRENCIA, async (p) => {
    const clave = String(p.sku ?? '');
    const { error } = await sb.rpc('productos_tpv_upsert', {
      p_sku: p.sku,
      p_nombre: p.nombre,
      p_descripcion: p.descripcion || null,
      p_precio: num(p.precio),
      p_precio_usd: num(p.precioUsd),
      p_stock: num(p.stock),
      p_marca: p.marca || null,
    });
    if (error) {
      errores++;
      if (errores <= 10) console.error(`  ✗ ${p.sku} ${p.nombre}: ${error.message}`);
    } else {
      upsertados++;
      productosHashNuevos[clave] = hashesProducto[clave];
    }
  });

  // --- Lotes: validar, filtrar y solo enviar los cambiados -----------------
  const skusCatalogo = new Set(productos.map((p) => String(p.sku)));
  const lotesValidos = (lotes || []).filter(
    (l) =>
      l &&
      l.sku &&
      l.lote &&
      (l.fechaVencimiento || l.fecha_vencimiento) &&
      skusCatalogo.has(String(l.sku))
  );
  const lotesDescartados = (lotes || []).length - lotesValidos.length;
  if (lotesDescartados > 0) {
    console.warn(`[consumidor] lotes descartados (sin sku en catálogo, sin lote o sin fecha): ${lotesDescartados}`);
  }

  const hashesLote = {};
  const lotesPendientes = [];
  for (const l of lotesValidos) {
    const clave = String(l.sku) + '\u0001' + String(l.lote);
    const hash = hashLote(l);
    hashesLote[clave] = hash;
    if (cacheViejo[clave] !== hash) lotesPendientes.push(l);
  }

  let lotesOk = 0;
  let lotesErr = 0;
  const lotesHashNuevos = {};
  await mapLimit(lotesPendientes, CONCURRENCIA, async (l) => {
    const clave = String(l.sku) + '\u0001' + String(l.lote);
    const { error } = await sb.rpc('lotes_tpv_upsert', {
      p_sku: l.sku,
      p_lote: l.lote,
      p_fecha_vencimiento: l.fechaVencimiento || l.fecha_vencimiento,
      p_stock: num(l.stock),
    });
    if (error) {
      lotesErr++;
      if (lotesErr <= 10) console.error(`  ✗ lote ${l.sku}/${l.lote}: ${error.message}`);
    } else {
      lotesOk++;
      lotesHashNuevos[clave] = hashesLote[clave];
    }
  });

  // Guardar caché: conservar los hashes previos de los que no se reenviaron y
  // añadir los que sí se enviaron correctamente. Un fallo conserva el hash
  // viejo para reintentarlo en la próxima pasada.
  const cacheFinal = { ...cacheViejo };
  for (const [clave, hash] of Object.entries(productosHashNuevos)) cacheFinal[clave] = hash;
  for (const [clave, hash] of Object.entries(lotesHashNuevos)) cacheFinal[clave] = hash;
  // Podar claves que ya no existen en el catálogo actual.
  const clavesValidas = new Set(
    [...productos.map((p) => String(p.sku ?? ''))],
    [...lotesValidos.map((l) => String(l.sku) + '\u0001' + String(l.lote))]
  );
  for (const clave of Object.keys(cacheFinal)) {
    if (!clavesValidas.has(clave)) delete cacheFinal[clave];
  }
  escribirCache(cacheFinal, cacheFinal);

  console.log(
    `[consumidor] productos ${productos.length} (${productosPendientes.length} pendientes, ` +
      `${productos.length - productosPendientes.length} sin cambios) | ` +
      `lotes ${lotesValidos.length} (${lotesPendientes.length} pendientes, ${lotesValidos.length - lotesPendientes.length} sin cambios)`
  );

  return {
    total: productos.length,
    upsertados,
    errores,
    totalLotes: lotesValidos.length,
    lotesOk,
    lotesErr,
    pendientes: productosPendientes.length + lotesPendientes.length,
  };
}

async function main() {
  console.log(`[consumidor] obteniendo catálogo de ${URL}/productos …`);
  const { productos, lotes } = await obtenerCatalogo();
  console.log(`[consumidor] recibidos ${productos.length} productos / ${lotes.length} lotes.`);

  const resumen = await sincronizarSupabase(productos, lotes);
  console.log(
    `[consumidor] sincronizados ${resumen.upsertados}/${resumen.total} productos (${resumen.errores} errores) ` +
      `y ${resumen.lotesOk}/${resumen.totalLotes} lotes (${resumen.lotesErr} errores). ` +
      `Pendientes totales: ${resumen.pendientes}.`
  );

  if (resumen.errores > 0 || resumen.lotesErr > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[consumidor]', err.message);
  process.exit(1);
});
