// lib/historicoFlex.js
// Grava/atualiza pedidos Flex no histórico (tabela historico_flex no Turso
// — migrado do Redis compartilhado, que estourava cota). Sempre reflete o
// status mais atual de cada pedido. Usado tanto pela coleta contínua
// (api/collect.js) quanto pelo backfill via API (api/backfill-flex-api.js).

const { getDb } = require('./db');
const { calcularDeadline } = require('./mlFlexOrders');

function linhaParaPedido(row) {
  return {
    marketplace: row.marketplace,
    conta: row.conta,
    order_id: row.order_id,
    date_created: row.date_created,
    total_amount: row.total_amount,
    shipment_id: row.shipment_id,
    coletado: row.coletado === 1 ? true : row.coletado === 0 ? false : null,
    categoria: row.categoria,
    tipo: row.tipo || 'flex',
    // Prefere o deadline gravado (SLA oficial do ML ou já calculado no momento
    // da verificação) — só recalcula na leitura pra registros antigos que
    // ainda não tinham essa coluna preenchida.
    deadline: row.deadline || calcularDeadline(row.tipo || 'flex', row.date_created),
    coletado_em: row.coletado_em,
    entregue_em: row.entregue_em,
    horas_ate_coleta: row.horas_ate_coleta,
    horas_ate_entrega: row.horas_ate_entrega,
    itens: row.itens ? JSON.parse(row.itens) : [],
  };
}

async function registrarHistoricoFlex(pedidos) {
  if (!pedidos || pedidos.length === 0) return { gravados: 0 };
  const db = getDb();

  for (const pedido of pedidos) {
    const idUnico = `mercado_livre:${pedido.order_id}`;
    const dateCreatedTs = new Date(pedido.date_created).getTime();
    const coletadoInt = pedido.coletado === true ? 1 : pedido.coletado === false ? 0 : null;

    // A cláusula CASE abaixo evita REGREDIR uma categoria já resolvida
    // (coletado/entregue/...) de volta pra "aguardando" — sem isso, um
    // pedido marcado como "coletado" pela bipagem no galpão (ver
    // api/marcar-coletado.js, chamado pelo checkout_bipagem.py) podia ser
    // sobrescrito de volta pra "aguardando" pelo próximo ciclo de
    // descoberta/reverificação aqui embaixo, porque a API do ML só
    // registra a coleta bem depois (quando o motorista bipa do lado dele,
    // não quando o pacote é bipado aqui) — confirmado com um pedido real
    // (bipado 12:58, API do ML ainda "ready_to_ship" horas depois).
    // Progresso pra frente (aguardando->coletado, coletado->entregue etc.)
    // continua liberado normalmente.
    await db.execute({
      sql: `INSERT INTO historico_flex (
              id_unico, marketplace, conta, order_id, date_created, date_created_ts,
              total_amount, shipment_id, coletado, categoria, tipo, deadline, status_envio,
              coletado_em, entregue_em, horas_ate_coleta, horas_ate_entrega, itens
            ) VALUES (?, 'mercado_livre', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
            ON CONFLICT(id_unico) DO UPDATE SET
              conta = excluded.conta,
              order_id = excluded.order_id,
              date_created = excluded.date_created,
              date_created_ts = excluded.date_created_ts,
              total_amount = excluded.total_amount,
              shipment_id = excluded.shipment_id,
              coletado = CASE
                WHEN historico_flex.categoria IS NOT NULL AND historico_flex.categoria != 'aguardando' AND excluded.categoria = 'aguardando'
                  THEN historico_flex.coletado ELSE excluded.coletado END,
              categoria = CASE
                WHEN historico_flex.categoria IS NOT NULL AND historico_flex.categoria != 'aguardando' AND excluded.categoria = 'aguardando'
                  THEN historico_flex.categoria ELSE excluded.categoria END,
              tipo = excluded.tipo,
              -- Pedido já resolvido mantém o prazo guardado enquanto esperava
              -- (SLA oficial do ML); o ML não é consultado de novo depois.
              deadline = CASE
                WHEN historico_flex.deadline IS NOT NULL AND excluded.categoria != 'aguardando'
                  THEN historico_flex.deadline ELSE excluded.deadline END,
              coletado_em = CASE
                WHEN historico_flex.categoria IS NOT NULL AND historico_flex.categoria != 'aguardando' AND excluded.categoria = 'aguardando'
                  THEN historico_flex.coletado_em ELSE excluded.coletado_em END,
              entregue_em = CASE
                WHEN historico_flex.categoria IS NOT NULL AND historico_flex.categoria != 'aguardando' AND excluded.categoria = 'aguardando'
                  THEN historico_flex.entregue_em ELSE excluded.entregue_em END,
              horas_ate_coleta = excluded.horas_ate_coleta,
              horas_ate_entrega = excluded.horas_ate_entrega,
              itens = excluded.itens`,
      args: [
        idUnico, pedido.conta || null, String(pedido.order_id), pedido.date_created, dateCreatedTs,
        pedido.total_amount, pedido.shipment_id ? String(pedido.shipment_id) : null, coletadoInt,
        pedido.categoria || (pedido.coletado ? 'coletado' : 'aguardando'),
        pedido.tipo || 'flex',
        pedido.deadline || null,
        pedido.coletado_em || null, pedido.entregue_em || null,
        typeof pedido.horas_ate_coleta === 'number' ? pedido.horas_ate_coleta : null,
        typeof pedido.horas_ate_entrega === 'number' ? pedido.horas_ate_entrega : null,
        JSON.stringify(pedido.itens || []),
      ],
    });
  }

  return { gravados: pedidos.length };
}

/**
 * Lista os registros dos últimos N (padrão 48h) — usado tanto pra montar o
 * "snapshot ao vivo" (sem precisar rebuscar tudo na API do ML) quanto pra
 * achar quais pedidos ainda estão "aguardando" e precisam ser reverificados.
 *
 * Inclui TAMBÉM qualquer pedido "aguardando" COM shipment_id, independente
 * da idade — sem isso, um pedido que ainda não foi coletado depois de 48h
 * (exatamente o caso que mais precisa de atenção) sumia do painel E parava
 * de ser reverificado contra a API do ML. Confirmado com um pedido real
 * preso há mais de 2 dias, ainda "ready_to_ship" na Shopee/ML.
 *
 * ⚠️ Exige shipment_id porque sem ele nunca dá pra reverificar de verdade
 * (verificarFlex não tem o que consultar) — sem essa condição, registros
 * órfãos bem antigos (de dez/2025, de antes da migração pro Turso, sem
 * shipment_id gravado) voltavam a aparecer como "aguardando" pra sempre,
 * mesmo já cancelados/resolvidos de verdade há meses.
 *
 * Teto de 15 dias (`IDADE_MAXIMA_AGUARDANDO_MS`, mesmo valor de
 * lib/historicoTodos.js): sem ele o `OR` impedia o uso do índice de data e
 * cada chamada (2 por ciclo do Flex, a cada 5 min) varria o histórico
 * INTEIRO da tabela — uma das causas prováveis do estouro da cota de leituras do
 * Turso em out/2026 (503M linhas lidas em 30 dias, plano grátis bloqueou
 * tudo). Pedido "aguardando" há mais de 15 dias sai da TV e da
 * reverificação — decisão do Ricardo (27/10/2026).
 */
const IDADE_MAXIMA_AGUARDANDO_MS = 15 * 24 * 60 * 60 * 1000;

async function listarRecentes(horasRetroativas = 48) {
  const db = getDb();
  const desde = Date.now() - horasRetroativas * 60 * 60 * 1000;
  const limiteMaximo = Date.now() - IDADE_MAXIMA_AGUARDANDO_MS;
  const rs = await db.execute({
    sql: "SELECT * FROM historico_flex WHERE date_created_ts >= ? AND (date_created_ts >= ? OR (categoria = 'aguardando' AND shipment_id IS NOT NULL)) ORDER BY date_created_ts ASC",
    args: [limiteMaximo, desde],
  });
  return rs.rows.map(linhaParaPedido);
}

// Pedidos Flex/Turbo/Agora do ML criados num período (filtra pela coluna com
// índice, date_created_ts). Usado pela tela Status dos Pedidos, que junta
// isto com historico_todos: o Flex é atualizado a cada 5 min (a coleta de
// "Todos os pedidos" ML só a cada 10 min) e a bipagem sempre marca aqui.
async function listarPorPeriodo(deMs, ateMs) {
  const db = getDb();
  const rs = await db.execute({
    sql: 'SELECT * FROM historico_flex WHERE date_created_ts >= ? AND date_created_ts <= ?',
    args: [deMs, ateMs],
  });
  return rs.rows.map(linhaParaPedido);
}

// Conferência de entrega (dez/2026): Flex já coletado, ainda sem entrega
// registrada, dos últimos `dias` (filtra por date_created_ts, com índice).
async function listarColetadosSemEntrega(dias = 7) {
  const db = getDb();
  const rs = await db.execute({
    sql: "SELECT * FROM historico_flex WHERE date_created_ts >= ? AND categoria = 'coletado' AND shipment_id IS NOT NULL ORDER BY date_created_ts ASC",
    args: [Date.now() - dias * 24 * 60 * 60 * 1000],
  });
  return rs.rows.map(linhaParaPedido);
}

module.exports = { registrarHistoricoFlex, listarRecentes, listarPorPeriodo, listarColetadosSemEntrega };
