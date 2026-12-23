// lib/meuEstoque.js
// Tela "Meu Estoque" (public/meu-estoque.html, pedido do Ricardo em
// 22/12/2026): visão simples do estoque por grupo, produto e tamanho, com as
// peças vendidas num mês ou num dia. SÓ LEITURA, e só quando alguém abre.
//
// - "Tem hoje" = estoque_saldo atual. O sistema não guarda saldo de meses
//   passados, então ele é sempre o de agora, seja qual for o período.
// - "Vendeu" = peças vendidas pela DATA DA VENDA (fuso de SP), sem canceladas
//   e sem devolvidas com reembolso, mesma regra do BI (lib/biVendas.js), com
//   o kit virando peças (coluna UNIDADE) e na linha do catálogo, mesma regra
//   da baixa (lib/estoqueSaldo.js).
// - Dias fechados vêm de bi_vendas_dia; hoje e ontem são somados na hora
//   (bi_vendas_dia só é refeita a cada 6h).

const { getDb } = require('./db');
const { buscarProdutoPorSku, NAO_MAPEADO } = require('./tabelaProdutos');
const { resolverLinhaCatalogo } = require('./estoqueSaldo');
const { garantirTabelasBi, garantirColunaReembolso, agregarLinhas, inicioDiaSpTs, somarDias, hojeSaoPaulo } = require('./biVendas');
const catalogo = require('../public/catalog.json');

const noCatalogo = (p, c, t) => !!(catalogo[p] && catalogo[p][c] && catalogo[p][c].includes(t));
const ultimoDiaDoMes = (mes) => { const [a, m] = mes.split('-').map(Number); return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10); };
const mesAnterior = (mes) => { const [a, m] = mes.split('-').map(Number); return new Date(Date.UTC(a, m - 2, 1)).toISOString().slice(0, 7); };
const menor = (a, b) => (a < b ? a : b);

/** Período pedido e o de comparação. Mês em andamento compara com os mesmos dias do mês anterior. */
function montarPeriodo({ mes, dia }, hoje = hojeSaoPaulo()) {
  if (dia !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || Number.isNaN(Date.parse(dia)) || somarDias(dia, 0) !== dia) throw new Error('Dia inválido.');
    if (dia > hoje) throw new Error('Esse dia ainda não chegou.');
    return { de: dia, ate: dia, ant_de: somarDias(dia, -1), ant_ate: somarDias(dia, -1), parcial: dia === hoje };
  }
  const m = mes || hoje.slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new Error('Mês inválido.');
  if (m > hoje.slice(0, 7)) throw new Error('Esse mês ainda não chegou.');
  const fim = ultimoDiaDoMes(m);
  const ate = menor(fim, hoje);
  const ant = mesAnterior(m);
  const fimAnt = ultimoDiaDoMes(ant);
  const parcial = ate < fim || ate === hoje;
  return { de: `${m}-01`, ate, ant_de: `${ant}-01`, ant_ate: parcial ? menor(`${ant}-${ate.slice(8)}`, fimAnt) : fimAnt, parcial };
}

/** Peças por dia × SKU entre dois dias, já sem canceladas/devolvidas. */
async function lerVendas(db, de, ate, hoje) {
  const aoVivoDesde = somarDias(hoje, -1);
  const saida = [];
  if (de < aoVivoDesde) {
    const rs = await db.execute({
      sql: `SELECT dia, sku, SUM(unidades - unid_cancel - unid_devol) AS qtd FROM bi_vendas_dia
            WHERE dia >= ? AND dia <= ? GROUP BY dia, sku`,
      args: [de, menor(ate, somarDias(aoVivoDesde, -1))],
    });
    rs.rows.forEach((r) => saida.push({ dia: r.dia, sku: r.sku, qtd: Number(r.qtd) || 0 }));
  }
  if (ate >= aoVivoDesde) {
    const ini = de > aoVivoDesde ? de : aoVivoDesde;
    const rs = await db.execute({
      sql: `SELECT marketplace, conta, date_created, date_created_ts, total_amount, cancelado, categoria,
                   status_pedido, devolvido, devolucao_reembolsado, itens
            FROM historico_todos WHERE date_created_ts >= ? AND date_created_ts < ?`,
      args: [inicioDiaSpTs(ini), inicioDiaSpTs(somarDias(ate, 1))],
    });
    agregarLinhas(rs.rows).vendas.forEach((v) => saida.push({ dia: v.dia, sku: v.sku, qtd: v.unidades - v.unid_cancel - v.unid_devol }));
  }
  return saida;
}

async function montarMeuEstoque(filtro) {
  const db = getDb();
  const hoje = hojeSaoPaulo();
  const periodo = montarPeriodo(filtro, hoje);
  await Promise.all([garantirTabelasBi(db), garantirColunaReembolso(db)]);
  const [rsSaldo, vendas, vendasAnt, rsPrimeiro] = await Promise.all([
    db.execute('SELECT produto, cor, tamanho, saldo FROM estoque_saldo'),
    lerVendas(db, periodo.de, periodo.ate, hoje),
    lerVendas(db, periodo.ant_de, periodo.ant_ate, hoje),
    db.execute('SELECT MIN(dia) AS dia FROM bi_vendas_dia'),
  ]);

  const itens = new Map();
  const pegar = (produto, cor, tamanho) => {
    const k = `${produto}|${cor}|${tamanho}`;
    // Fora do catálogo ninguém conta: o saldo dessa linha não quer dizer nada.
    if (!itens.has(k)) itens.set(k, { produto, cor, tamanho, saldo: null, vendeu: 0, vendeu_ant: 0 });
    return itens.get(k);
  };
  rsSaldo.rows.forEach((r) => { if (noCatalogo(r.produto, r.cor, r.tamanho)) pegar(r.produto, r.cor, r.tamanho).saldo = Number(r.saldo) || 0; });

  const porDia = {};
  let semProduto = 0;
  const somar = (lista, campo) => lista.forEach((v) => {
    if (!v.qtd) return;
    const info = buscarProdutoPorSku(v.sku);
    if (info === NAO_MAPEADO) { if (campo === 'vendeu') semProduto += v.qtd; return; }
    const pecas = v.qtd * (Number(info.unidades) >= 1 ? Number(info.unidades) : 1);
    const l = resolverLinhaCatalogo(info, v.sku);
    pegar(l.produto, l.cor, l.tamanho)[campo] += pecas;
    if (campo === 'vendeu') porDia[v.dia] = (porDia[v.dia] || 0) + pecas;
  });
  somar(vendas, 'vendeu');
  somar(vendasAnt, 'vendeu_ant');

  return { hoje, periodo, primeiro_dia_vendas: rsPrimeiro.rows[0].dia || null, vendas_sem_produto: semProduto, por_dia: porDia, itens: [...itens.values()] };
}

module.exports = { montarMeuEstoque, montarPeriodo };
