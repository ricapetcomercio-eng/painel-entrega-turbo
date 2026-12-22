// lib/biVendas.js
// BI Estratégico (public/bi.html) — tabelas PRÉ-AGREGADAS por dia, montadas
// só a partir do que a coleta já grava em `historico_todos` (Mercado Livre
// e Shopee, contas Ricapet e Thapets). Nenhuma chamada de API de
// marketplace aqui.
//
// Por que pré-agregar: a tela analisa 12 meses (e compara com o período
// anterior). Ler `historico_todos` inteiro a cada abertura custaria dezenas
// de milhares de linhas no Turso (cobra por linha lida, ver CLAUDE.md,
// Restrição nº 2) e CPU na Vercel (Restrição nº 1). Agregado por dia × canal
// × conta × SKU, a mesma análise lê poucas dezenas de milhares de linhas
// pequenas — e sem parsear o JSON de itens de cada pedido.
//
// Duas tabelas:
//   bi_vendas_dia  — 1 linha por dia × marketplace × conta × SKU (itens)
//   bi_pedidos_dia — 1 linha por dia × marketplace × conta (pedidos)
//
// Regras (aprovadas no planejamento, ver BI no CLAUDE.md):
//   - "dia" = data da venda no fuso de São Paulo (nunca UTC cru).
//   - faturamento bruto  = Σ preço unitário × quantidade de todos os pedidos;
//   - cancelado          = parte do bruto de pedidos cancelados (definitivo:
//                          flag `cancelado`, categoria 'cancelado' ou status
//                          cancelled/CANCELLED — "IN_CANCEL" ainda não conta);
//   - devolvido          = parte do bruto de pedidos com devolução (flag
//                          `devolvido`), quando o pedido não está cancelado;
//   - faturamento válido = bruto − cancelado − devolvido (calculado na leitura).
//   - Duplicidade: `historico_todos` já tem 1 linha por pedido (id_unico);
//     cada reagregação APAGA e regrava os dias processados inteiros, então
//     rodar de novo nunca soma em dobro, e mudança de status (cancelou,
//     devolveu) aparece na próxima reagregação daquele dia.
//   - Item sem preço unitário conta unidades, mas não faturamento (e entra
//     no contador `itens_sem_preco`, mostrado no painel de qualidade).
//   - SKU → produto/cor/tamanho NÃO é gravado aqui: a leitura usa a tabela
//     de SKU atual (lib/tabelaProdutos.js), então corrigir a TABELA_AUXILIAR
//     corrige o histórico inteiro sem reprocessar nada.

const { getDb } = require('./db');

const SQL_TABELAS = [
  `CREATE TABLE IF NOT EXISTS bi_vendas_dia (
    dia TEXT NOT NULL,
    marketplace TEXT NOT NULL,
    conta TEXT NOT NULL,
    sku TEXT NOT NULL,
    titulo TEXT,
    unidades REAL NOT NULL DEFAULT 0,
    fat_bruto REAL NOT NULL DEFAULT 0,
    unid_cancel REAL NOT NULL DEFAULT 0,
    fat_cancel REAL NOT NULL DEFAULT 0,
    unid_devol REAL NOT NULL DEFAULT 0,
    fat_devol REAL NOT NULL DEFAULT 0,
    itens_sem_preco INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (dia, marketplace, conta, sku)
  )`,
  `CREATE TABLE IF NOT EXISTS bi_pedidos_dia (
    dia TEXT NOT NULL,
    marketplace TEXT NOT NULL,
    conta TEXT NOT NULL,
    pedidos INTEGER NOT NULL DEFAULT 0,
    valor_pedidos REAL NOT NULL DEFAULT 0,
    ped_cancel INTEGER NOT NULL DEFAULT 0,
    valor_cancel REAL NOT NULL DEFAULT 0,
    ped_devol INTEGER NOT NULL DEFAULT 0,
    valor_devol REAL NOT NULL DEFAULT 0,
    ped_sem_itens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (dia, marketplace, conta)
  )`,
];

let _tabelasOk = false;
async function garantirTabelasBi(db = getDb()) {
  if (_tabelasOk) return;
  for (const sql of SQL_TABELAS) await db.execute(sql);
  _tabelasOk = true;
}

// São Paulo não tem horário de verão desde 2019: UTC−3 fixo.
const OFFSET_SP_MS = 3 * 60 * 60 * 1000;
const DIA_MS = 24 * 60 * 60 * 1000;

function diaSaoPaulo(dataOuTs) {
  const ts = typeof dataOuTs === 'number' ? dataOuTs : new Date(dataOuTs).getTime();
  if (!Number.isFinite(ts)) return null;
  return new Date(ts - OFFSET_SP_MS).toISOString().slice(0, 10);
}
function inicioDiaSpTs(dia) { return Date.parse(dia + 'T00:00:00-03:00'); }
function somarDias(dia, n) { return new Date(Date.parse(dia + 'T12:00:00Z') + n * DIA_MS).toISOString().slice(0, 10); }
function hojeSaoPaulo() { return diaSaoPaulo(Date.now()); }

// Devolução só conta no faturamento quando houve REEMBOLSO ao comprador
// (Ricardo, 22/12/2026). historico_todos.devolucao_reembolsado: 1 = houve
// reembolso, 0 = não houve (ainda aberta ou vendedor ganhou), NULL = não
// conferido (pedido anterior à regra) — NULL também não conta. Gravado por
// marcarDevolucao (lib/historicoTodos.js) a cada rodada de devoluções.
function devolucaoReembolsada(row) {
  return Number(row.devolvido) === 1 && Number(row.devolucao_reembolsado) === 1;
}
// Cria a coluna na 1ª chamada de cada instância (sem passo manual).
let colunaReembolsoOk = false;
async function garantirColunaReembolso(db = getDb()) {
  if (colunaReembolsoOk) return;
  try {
    const rs = await db.execute('PRAGMA table_info(historico_todos)');
    if (!rs.rows.some((r) => r.name === 'devolucao_reembolsado')) {
      await db.execute('ALTER TABLE historico_todos ADD COLUMN devolucao_reembolsado INTEGER');
    }
    colunaReembolsoOk = true;
  } catch (err) {
    if (/duplicate column/i.test(String(err && err.message))) colunaReembolsoOk = true;
    else throw err;
  }
}

function pedidoCancelado(row) {
  const st = String(row.status_pedido || '').toLowerCase();
  return Number(row.cancelado) === 1 || row.categoria === 'cancelado' || st === 'cancelled';
}

function lerItens(texto) {
  if (!texto) return [];
  try { const v = JSON.parse(texto); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}

const r2 = (v) => Math.round(v * 100) / 100;

/**
 * Agrega pedidos (linhas cruas de historico_todos) em memória.
 * Exportada separada para teste.
 */
function agregarLinhas(linhas) {
  const vendas = new Map();
  const pedidos = new Map();
  for (const row of linhas) {
    const dia = diaSaoPaulo(row.date_created_ts || row.date_created);
    if (!dia) continue;
    const mk = row.marketplace || '?';
    const conta = row.conta || '?';
    const cancel = pedidoCancelado(row);
    const devol = !cancel && devolucaoReembolsada(row);
    const itens = lerItens(row.itens);

    const chP = `${dia}|${mk}|${conta}`;
    let p = pedidos.get(chP);
    if (!p) { p = { dia, marketplace: mk, conta, pedidos: 0, valor_pedidos: 0, ped_cancel: 0, valor_cancel: 0, ped_devol: 0, valor_devol: 0, ped_sem_itens: 0 }; pedidos.set(chP, p); }
    const valorPedido = Number(row.total_amount) || 0;
    p.pedidos += 1; p.valor_pedidos += valorPedido;
    if (cancel) { p.ped_cancel += 1; p.valor_cancel += valorPedido; }
    if (devol) { p.ped_devol += 1; p.valor_devol += valorPedido; }
    if (!itens.length) p.ped_sem_itens += 1;

    for (const item of itens) {
      const sku = item && item.sku ? String(item.sku).trim() : '';
      const qtd = Number(item && item.quantidade) || 0;
      const temPreco = item && typeof item.valor_unitario === 'number' && Number.isFinite(item.valor_unitario);
      const fat = temPreco ? item.valor_unitario * qtd : 0;
      const chV = `${dia}|${mk}|${conta}|${sku}`;
      let v = vendas.get(chV);
      if (!v) { v = { dia, marketplace: mk, conta, sku, titulo: (item && item.titulo) || null, unidades: 0, fat_bruto: 0, unid_cancel: 0, fat_cancel: 0, unid_devol: 0, fat_devol: 0, itens_sem_preco: 0 }; vendas.set(chV, v); }
      v.unidades += qtd; v.fat_bruto += fat;
      if (cancel) { v.unid_cancel += qtd; v.fat_cancel += fat; }
      if (devol) { v.unid_devol += qtd; v.fat_devol += fat; }
      if (!temPreco) v.itens_sem_preco += 1;
    }
  }
  return { vendas: [...vendas.values()], pedidos: [...pedidos.values()] };
}

/**
 * Reagrega os dias [de, ate] (AAAA-MM-DD, fuso SP) a partir de
 * historico_todos: apaga esses dias nas duas tabelas e grava de novo, numa
 * transação só. Lê só as colunas necessárias, filtrando pelo índice de data.
 */
async function reagregarDias(de, ate, db = getDb()) {
  await Promise.all([garantirTabelasBi(db), garantirColunaReembolso(db)]);
  const desdeTs = inicioDiaSpTs(de);
  const ateTs = inicioDiaSpTs(somarDias(ate, 1)) - 1;
  const rs = await db.execute({
    sql: `SELECT marketplace, conta, date_created, date_created_ts, total_amount, cancelado, categoria,
                 status_pedido, devolvido, devolucao_reembolsado, itens
          FROM historico_todos WHERE date_created_ts >= ? AND date_created_ts <= ?`,
    args: [desdeTs, ateTs],
  });
  const { vendas, pedidos } = agregarLinhas(rs.rows);
  const stmts = [
    { sql: 'DELETE FROM bi_vendas_dia WHERE dia >= ? AND dia <= ?', args: [de, ate] },
    { sql: 'DELETE FROM bi_pedidos_dia WHERE dia >= ? AND dia <= ?', args: [de, ate] },
  ];
  for (const v of vendas) {
    stmts.push({
      sql: `INSERT INTO bi_vendas_dia (dia, marketplace, conta, sku, titulo, unidades, fat_bruto, unid_cancel, fat_cancel, unid_devol, fat_devol, itens_sem_preco)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [v.dia, v.marketplace, v.conta, v.sku, v.titulo, v.unidades, r2(v.fat_bruto), v.unid_cancel, r2(v.fat_cancel), v.unid_devol, r2(v.fat_devol), v.itens_sem_preco],
    });
  }
  for (const p of pedidos) {
    stmts.push({
      sql: `INSERT INTO bi_pedidos_dia (dia, marketplace, conta, pedidos, valor_pedidos, ped_cancel, valor_cancel, ped_devol, valor_devol, ped_sem_itens)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [p.dia, p.marketplace, p.conta, p.pedidos, r2(p.valor_pedidos), p.ped_cancel, r2(p.valor_cancel), p.ped_devol, r2(p.valor_devol), p.ped_sem_itens],
    });
  }
  await db.batch(stmts, 'write');
  return { de, ate, pedidos_lidos: rs.rows.length, linhas_vendas: vendas.length, linhas_pedidos: pedidos.length };
}

module.exports = {
  garantirTabelasBi, reagregarDias, agregarLinhas, diaSaoPaulo, inicioDiaSpTs, somarDias, hojeSaoPaulo, pedidoCancelado,
  devolucaoReembolsada, garantirColunaReembolso,
};
