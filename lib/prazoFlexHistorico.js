// lib/prazoFlexHistorico.js
// Correção única (Ricardo, 22/12/2026) do prazo dos pedidos ML já resolvidos
// que perderam o prazo oficial: até o PR #345, ao resolver o pedido o SLA do
// ML era trocado pelo prazo calculado. Aqui o SLA é buscado de novo
// (GET /shipments/{id}/sla), aos poucos, dentro da coleta.
//
// - Só pedido resolvido, coletado nos últimos 8 dias e com prazo igual ao
//   calculado (sinal de que o oficial se perdeu).
// - Só muda a coluna `deadline`, e só se ela continuar igual à que foi lida.
// - Teto de tempo por rodada, no máximo MAX_PASSADAS tentativas por pedido e
//   trava em kv: terminou, não lê o banco nem chama a API de novo.

const { getDb } = require('./db');
const { kvGet, kvSet } = require('./kv');
const { calcularDeadline, buscarSlaShipment } = require('./mlFlexOrders');

const CHAVE = 'entrega_turbo:flex_prazo_oficial_correcao';
const DIA_MS = 24 * 60 * 60 * 1000;
const DIAS_COLETA = 8;
const DIAS_VENDA = 15; // usa o índice de date_created_ts (cota do Turso)
const MAX_PASSADAS = 2;
// Mesmo ritmo de api/collect.js, para não esbarrar no limite de chamadas do ML.
const CONCORRENCIA = 4;
const PAUSA_ENTRE_LOTES_MS = 200;

function prazoEhCalculado(row) {
  if (!row.deadline) return true;
  return new Date(row.deadline).getTime() === new Date(calcularDeadline(row.tipo || 'flex', row.date_created)).getTime();
}

async function corrigirPrazosFlex({ tempoMaxMs = 4000, buscarSla = buscarSlaShipment } = {}) {
  const estado = (await kvGet(CHAVE)) || { passada: 1, cursor_ts: 0, cursor_id: '', corrigidos: 0, sem_sla: 0 };
  if (estado.concluido_em) return { concluido: true, concluiu_agora: false };
  const db = getDb();
  const agora = Date.now();
  const rs = await db.execute({
    sql: `SELECT id_unico, conta, shipment_id, tipo, deadline, date_created, date_created_ts FROM historico_flex
          WHERE date_created_ts >= ? AND categoria IN ('coletado', 'entregue')
            AND coletado_em >= ? AND shipment_id IS NOT NULL
          ORDER BY date_created_ts, id_unico`,
    args: [Math.max(agora - DIAS_VENDA * DIA_MS, estado.cursor_ts), new Date(agora - DIAS_COLETA * DIA_MS).toISOString()],
  });
  const pendentes = rs.rows.filter((r) => prazoEhCalculado(r)
    && (Number(r.date_created_ts) > estado.cursor_ts || (Number(r.date_created_ts) === estado.cursor_ts && r.id_unico > estado.cursor_id)));

  const fim = agora + tempoMaxMs;
  let i = 0;
  while (i < pendentes.length && Date.now() < fim) {
    const lote = pendentes.slice(i, i + CONCORRENCIA);
    const slas = await Promise.all(lote.map((r) => buscarSla(r.conta, r.shipment_id).catch(() => null)));
    for (let k = 0; k < lote.length; k++) {
      if (!slas[k] || !slas[k].deadline) { estado.sem_sla += 1; continue; }
      await db.execute({
        sql: 'UPDATE historico_flex SET deadline = ? WHERE id_unico = ? AND deadline IS ?',
        args: [slas[k].deadline, lote[k].id_unico, lote[k].deadline],
      });
      estado.corrigidos += 1;
    }
    i += lote.length;
    estado.cursor_ts = Number(lote[lote.length - 1].date_created_ts);
    estado.cursor_id = lote[lote.length - 1].id_unico;
    if (i < pendentes.length && Date.now() < fim) await new Promise((ok) => setTimeout(ok, PAUSA_ENTRE_LOTES_MS));
  }

  let concluiuAgora = false;
  if (i >= pendentes.length) {
    if (estado.passada >= MAX_PASSADAS || estado.sem_sla === 0) {
      estado.concluido_em = new Date().toISOString();
      concluiuAgora = true;
    } else {
      // 2ª passada só pega quem continuou sem o prazo oficial.
      Object.assign(estado, { passada: estado.passada + 1, cursor_ts: 0, cursor_id: '', sem_sla: 0 });
    }
  }
  await kvSet(CHAVE, estado);
  return { concluido: !!estado.concluido_em, concluiu_agora: concluiuAgora, processados: i, corrigidos: estado.corrigidos, sem_sla: estado.sem_sla };
}

module.exports = { corrigirPrazosFlex, prazoEhCalculado, CHAVE };
