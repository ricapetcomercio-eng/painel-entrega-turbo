// lib/atrasoSemanal.js
// Soma o atraso real (hora da coleta − prazo, só quando positivo) de todo
// pedido já coletado/entregue nos últimos 7 dias corridos — pedido do dono
// do projeto (out/2026): "total de atraso que tivemos na semana". Métrica
// retrospectiva: só pedido já resolvido entra na soma — pedido ainda aberto
// e atrasado já aparece na TV como card vermelho piscando (zona "preto"),
// contá-lo aqui de novo misturaria atraso fechado com atraso em andamento
// (decisão explícita do dono do projeto ao escolher o escopo).
//
// Cobre as 3 tabelas que guardam prazo real: historico_flex (ML Flex/
// Turbo-tag/Agora), historico_turbo_live (Shopee Entrega Turbo) e
// historico_todos (Shopee geral/ML geral) — pedido sem prazo real (ex.:
// Shopee/ML geral quando prazo_entrega nunca foi coletado) não entra,
// porque não tem contra o que medir atraso de verdade.
//
// Só consulta o próprio Turso (sem chamada de API de marketplace) — custo
// de CPU desprezível, mesmo espírito das outras métricas agregadas deste
// projeto.

//
// Flex conta pelo prazo oficial do Mercado Livre (Ricardo, 22/12/2026).
// Pedido Flex sem prazo oficial guardado fica fora do total (o calculado,
// 21h do dia da venda, não é o prazo do ML) e sai em `flex_sem_prazo_oficial`.
// `por_dia`: pedidos atrasados por dia da coleta (fuso de SP) e origem.

const { getDb } = require('./db');
const { dataFusoLoja } = require('./registrosPonto');
const { prazoEhCalculado } = require('./prazoFlexHistorico');

const JANELA_MS = 7 * 24 * 60 * 60 * 1000;

async function calcularAtrasoSemana() {
  const db = getDb();
  const desde = new Date(Date.now() - JANELA_MS).toISOString();

  const [rsFlex, rsTurbo, rsTodos] = await Promise.all([
    db.execute({
      sql: `SELECT coletado_em AS resolvido, deadline, tipo, date_created FROM historico_flex
            WHERE coletado_em >= ? AND deadline IS NOT NULL AND categoria IN ('coletado', 'entregue')`,
      args: [desde],
    }),
    db.execute({
      sql: `SELECT resolvido_em AS resolvido, deadline FROM historico_turbo_live
            WHERE resolvido_em >= ? AND deadline IS NOT NULL AND categoria IN ('coletado', 'entregue')`,
      args: [desde],
    }),
    db.execute({
      sql: `SELECT coletado_em AS resolvido, prazo_entrega AS deadline, marketplace FROM historico_todos
            WHERE coletado_em >= ? AND prazo_entrega IS NOT NULL AND categoria IN ('coletado', 'entregue')`,
      args: [desde],
    }),
  ]);

  let totalMs = 0;
  let pedidosAtrasados = 0;
  let flexSemPrazoOficial = 0;
  const porDia = {};
  const somar = (row, origem) => {
    if (!row.resolvido || !row.deadline) return;
    const atrasoMs = new Date(row.resolvido).getTime() - new Date(row.deadline).getTime();
    if (!(atrasoMs > 0)) return;
    if (origem === 'flex' && prazoEhCalculado(row)) { flexSemPrazoOficial += 1; return; }
    totalMs += atrasoMs;
    pedidosAtrasados += 1;
    const dia = dataFusoLoja(row.resolvido);
    porDia[dia] = porDia[dia] || {};
    porDia[dia][origem] = (porDia[dia][origem] || 0) + 1;
  };
  rsFlex.rows.forEach((r) => somar(r, !r.tipo || r.tipo === 'flex' ? 'flex' : 'ml_turbo'));
  rsTurbo.rows.forEach((r) => somar(r, 'shopee_turbo'));
  rsTodos.rows.forEach((r) => somar(r, r.marketplace === 'shopee' ? 'shopee' : 'ml'));

  return {
    total_ms: totalMs,
    pedidos_atrasados: pedidosAtrasados,
    flex_sem_prazo_oficial: flexSemPrazoOficial,
    por_dia: porDia,
    janela_desde: desde,
    calculado_em: new Date().toISOString(),
  };
}

module.exports = { calcularAtrasoSemana };
