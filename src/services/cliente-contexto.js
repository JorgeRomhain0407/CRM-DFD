'use strict';

// #V30/#V47 · Capa de eventos del cliente (fire-and-forget, jamás bloquea el
// flujo del bot). Usa las RPCs ya desplegadas en Supabase:
//   - registrar_evento_cliente(p_telefono, p_tipo, p_payload) -> uuid
//   - contexto_cliente_snapshot(p_telefono) -> { estado, cliente, eventos }
// Tabla: cliente_eventos (append-only, CHECK de tipos) + clientes.perfil JSONB
// + estado_chat.contexto_bot JSONB (ventana rodante del bot).
//
// Regla anti-PII (AGENTS.md): NUNCA guardar texto del cliente ni contenido de
// mensajes en el payload. Solo canales, longitudes, flags, ids y categorías.
// La ventana rodante (contexto_bot) contiene contenido recortado: es memoria
// interna del bot para el retomado tras handoff, no se expone al panel.

const { getSupabase } = require('../lib/supabase');

const TIPO_MENSAJE = {
  usuario: 'mensaje_usuario',
  asistente: 'mensaje_asistente',
  operador: 'mensaje_operador',
};

const VENTANA_MAX = 20;
const INTENTS_MAX = 10;

// #Plan-mitigación: throttling en memoria para reducir escrituras a estado_chat
// por turno de conversación. Un solo proceso Node en el mostrador; al reiniciar
// se pierde el contador (aceptable: las escrituras son fire-and-forget).
const ventanaPorTelefono = new Map(); // telefono -> { n: numero, ultimoHash: string }
const VENTANA_CADA_N_MENSAJES = 3;
const productoVistoPorTelefono = new Map(); // telefono -> ultimo id_producto visto

async function registrarEvento(telefono, tipo, payload = {}) {
  try {
    const { error } = await getSupabase().rpc('registrar_evento_cliente', {
      p_telefono: telefono,
      p_tipo: tipo,
      p_payload: payload,
    });
    if (error) throw error;
    return true;
  } catch (err) {
    console.warn('[cliente-contexto] evento no registrado:', err.code || '', String(err.message || '').slice(0, 120));
    return false;
  }
}

// Ventana rodante: read-modify-write en estado_chat.contexto_bot. Suficiente
// para el volumen de WhatsApp mostrador; si dos turnos se cruzan se puede
// perder una entrada vieja de la ventana — tolerable (append-only eventos
// mantiene la verdad completa).
async function actualizarVentana(telefono, rol, contenido) {
  const supabase = getSupabase();
  const { data } = await supabase
    .from('estado_chat')
    .select('contexto_bot')
    .eq('telefono_cliente', telefono)
    .maybeSingle();
  const actual = data?.contexto_bot || {};
  const ventana = Array.isArray(actual.ventana) ? actual.ventana : [];
  ventana.push({ r: rol, c: String(contenido || '').slice(0, 160), t: Date.now() });
  while (ventana.length > VENTANA_MAX) ventana.shift();
  const { error } = await supabase
    .from('estado_chat')
    .update({ contexto_bot: { ...actual, ventana } })
    .eq('telefono_cliente', telefono);
  if (error) throw error;
}

// #V52/#V53 · Memoria del hilo: read-modify-write en estado_chat.contexto_bot
// para acumular los últimos intents detectados, un contador por intent y la
// racha de fallback (`fallback_seguidos`). Igual que la ventana, es tolerante a
// carreras (la verdad completa vive en cliente_eventos).
// La racha sube cuando el intent es `general` con confianza `baja` y se reinicia
// en cualquier turno que sí se entienda: alimenta el fallback multicapa (#V53).
async function registrarIntent(telefono, intent, { confianza } = {}) {
  if (!intent) return false;
  try {
    const supabase = getSupabase();
    const { data } = await supabase
      .from('estado_chat')
      .select('contexto_bot')
      .eq('telefono_cliente', telefono)
      .maybeSingle();
    const actual = data?.contexto_bot || {};
    const ultimos = Array.isArray(actual.ultimos_intents) ? actual.ultimos_intents.slice() : [];
    // #Plan-mitigación: si el intent es idéntico al último registrado, no reescribimos
    // estado_chat (evita UPDATE repetidos en turnos con el mismo intent).
    if (ultimos.length && ultimos[ultimos.length - 1] === intent) {
      return true;
    }
    ultimos.push(intent);
    while (ultimos.length > INTENTS_MAX) ultimos.shift();
    const contadores = actual.contadores && typeof actual.contadores === 'object'
      ? { ...actual.contadores }
      : {};
    contadores[intent] = (Number(contadores[intent]) || 0) + 1;
    const esFallback = intent === 'general' && confianza === 'baja';
    const fallback_seguidos = esFallback ? (Number(actual.fallback_seguidos) || 0) + 1 : 0;
    const { error } = await supabase
      .from('estado_chat')
      .update({ contexto_bot: { ...actual, ultimos_intents: ultimos, contadores, fallback_seguidos } })
      .eq('telefono_cliente', telefono);
    if (error) throw error;
    return true;
  } catch (err) {
    console.warn('[cliente-contexto] intent no registrado:', String(err.message || '').slice(0, 120));
    return false;
  }
}

// #V58 · Marca en estado_chat.contexto_bot que el cliente confirmó un pedido
// pero falta su NOMBRE para formalizarlo (lo usa el bloqueo de actualizar_estado_pedido).
// Al capturarse el nombre, el webhook finaliza el pedido y limpia la marca.
async function marcarPedidoEsperandoNombre(telefono, valor = true) {
  try {
    const supabase = getSupabase();
    const { data } = await supabase
      .from('estado_chat')
      .select('contexto_bot')
      .eq('telefono_cliente', telefono)
      .maybeSingle();
    const actual = data?.contexto_bot || {};
    const { error } = await supabase
      .from('estado_chat')
      .upsert(
        { telefono_cliente: telefono, contexto_bot: { ...actual, pedido_pendiente_nombre: Boolean(valor) } },
        { onConflict: 'telefono_cliente' }
      );
    if (error) throw error;
    return true;
  } catch (err) {
    console.warn('[cliente-contexto] marca pedido_nombre no aplicada:', String(err.message || '').slice(0, 120));
    return false;
  }
}

// Hook para grabarMensaje de src/services/bot.js — llamado sin await.
async function registrarMensaje(telefono, rol, contenido, canal) {
  const tipo = TIPO_MENSAJE[rol];
  if (!tipo) return;
  await registrarEvento(telefono, tipo, { canal, chars: String(contenido || '').length });
  // Throttle: solo actualizar la ventana cada N mensajes por conversación.
  // Los mensajes de usuario ya quedan registrados en cliente_eventos; la
  // ventana es memoria corta del bot, no necesita escribirse en cada turno.
  try {
    const contador = ventanaPorTelefono.get(telefono) || { n: 0 };
    contador.n += 1;
    ventanaPorTelefono.set(telefono, contador);
    if (contador.n % VENTANA_CADA_N_MENSAJES === 0) {
      await actualizarVentana(telefono, rol, contenido);
    }
  } catch (err) {
    console.warn('[cliente-contexto] ventana no actualizada:', String(err.message || '').slice(0, 120));
  }
}

async function registrarTool(telefono, tool, ok) {
  await registrarEvento(telefono, 'tool_call', { tool, ok: Boolean(ok) });
}

async function registrarProductoVisto(telefono, idProducto) {
  if (!idProducto) return;
  const id = String(idProducto);
  const previo = productoVistoPorTelefono.get(telefono);
  if (previo === id) return; // dedupe: mismo producto visto dos veces seguidas
  productoVistoPorTelefono.set(telefono, id);
  await registrarEvento(telefono, 'producto_visto', { id_producto: id });
}

async function registrarCarrito(telefono, accion, ok) {
  await registrarEvento(telefono, 'carrito_accion', { accion, ok: Boolean(ok) });
}

async function registrarCompra(telefono) {
  await registrarEvento(telefono, 'compra', { ok: true });
}

async function registrarHandoff(telefono, motivoLen, causa) {
  // motivo NOT guardado completo (anti-PII): solo longitud, flag y causa (enum).
  await registrarEvento(telefono, 'handoff', {
    motivo_len: Number(motivoLen) || 0,
    causa: causa ? String(causa).slice(0, 24) : null,
  });
}

// #V51 · Telemetría de latencia/uso por turno del bot. Anti-PII: solo números y
// nombres de herramientas (definidas en openai-tools.json), nunca contenido.
// #V76 · `fases` desglosa la latencia (prep BD / modelo / tools) para diagnóstico.
async function registrarRespuestaBot(telefono, { latency_ms, tools, iterations, handoff, intent, fases } = {}) {
  const f = fases && typeof fases === 'object' ? fases : {};
  await registrarEvento(telefono, 'bot_respuesta', {
    latency_ms: Number(latency_ms) || 0,
    tools: Array.isArray(tools) ? tools.slice(0, 10) : [],
    iterations: Number(iterations) || 0,
    handoff: Boolean(handoff),
    intent: intent ? String(intent).slice(0, 20) : null,
    prep_ms: Number(f.prep_ms) || 0,
    model_ms: Number(f.model_ms) || 0,
    tool_ms: Number(f.tool_ms) || 0,
    instr_chars: Number(f.instr_chars) || 0,
    tools_n: Number(f.tools_n) || 0,
    input_msgs: Number(f.input_msgs) || 0,
    input_chars: Number(f.input_chars) || 0,
    prefetch: Number(f.prefetch) || 0,
    out_chars: Number(f.out_chars) || 0,
  });
}

// #V30 · 1 round-trip: snapshot {cliente, estado, eventos[≤30]} vía RPC
// contexto_cliente_snapshot. Meta p95 < 300 ms (scripts/bench-v30.js).
async function snapshotContexto(telefono) {
  const { data, error } = await getSupabase().rpc('contexto_cliente_snapshot', {
    p_telefono: telefono,
  });
  if (error) throw error;
  return data;
}

module.exports = {
  registrarEvento,
  registrarMensaje,
  registrarTool,
  registrarProductoVisto,
  registrarCarrito,
  registrarCompra,
  registrarHandoff,
  registrarRespuestaBot,
  registrarIntent,
  marcarPedidoEsperandoNombre,
  snapshotContexto,
  VENTANA_MAX,
};
