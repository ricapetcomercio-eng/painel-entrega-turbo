// lib/meuEstoque.js
// Tela "Meu Estoque" (public/meu-estoque.html, pedido do Ricardo em
// 22/12/2026): visão simples do estoque por grupo, produto e tamanho, com as
// peças vendidas num mês ou num dia. SÓ LEITURA, e só quando alguém abre.
//
// - "Tem hoje" = estoque_saldo atual. O sistema não guarda saldo de meses
//   passados, então ele é sempre o de agora, seja qual for o período.
// - Full (Ricardo, 22/12/2026): venda do Full também desconta, e as peças que
//   estão no Full entram na soma. "No Full" = foto diária da API (lib/fullApi.js)
//   ou, sem ela, o último relatório enviado na tela (kv
//   entrega_turbo:estoque_full, um por marketplace) − vendas do Full
//   depois dele. "Com você" = saldo + as baixas de venda do Full, porque
//   essas peças não saíram daqui. A tela mostra Empresa, Full ou a soma dos
//   dois (pedido do Ricardo). Sem os dois relatórios, a soma é só o saldo.
//   Nada disso grava saldo.
//   Mandar peça daqui para o Full só aparece certo com contagem e relatório
//   novos: o sistema não registra essa transferência.
// - "Vendeu" = peças vendidas pela DATA DA VENDA (fuso de SP), sem canceladas
//   e sem devolvidas com reembolso, mesma regra do BI (lib/biVendas.js), com
//   o kit virando peças (coluna UNIDADE) e na linha do catálogo, mesma regra
//   da baixa (lib/estoqueSaldo.js).
// - Montado na hora (lib/montagem.js): o produto aparece com as vendas e sem
//   saldo; quem baixa é o sem carpete (`usou` = montados no período) e o rolo
//   (`rolos`: contado − usado em venda que saiu da empresa, desde a contagem).
// - Dias fechados vêm de bi_vendas_dia; hoje e ontem são somados na hora
//   (bi_vendas_dia só é refeita a cada 6h).

const { getDb } = require('./db');
const { kvGet, kvSet } = require('./kv');
const { buscarProdutoPorSku, NAO_MAPEADO } = require('./tabelaProdutos');
const { resolverLinhasCatalogo, obterMontados } = require('./estoqueSaldo');
const { PRODUTO_ROLO, ehFull, rolosContados } = require('./montagem');
const { comRegraNova } = require('./estoqueCalculo');
const { lerFullApi } = require('./fullApi');
const { garantirTabelasBi, garantirColunaReembolso, agregarLinhas, inicioDiaSpTs, somarDias, hojeSaoPaulo } = require('./biVendas');
const catalogo = require('../public/catalog.json');

const noCatalogo = (p, c, t) => !!(catalogo[p] && catalogo[p][c] && catalogo[p][c].includes(t));
const semAcento = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
// Produtos com SKU na tabela: os outros nunca vendem, não precisam de medida.
const vendidos = new Set(Object.values(require('./tabelaProdutos.json')).map((p) => semAcento(p.produto)));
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

const CHAVE_FULL = 'entrega_turbo:estoque_full';
const MARKETPLACES_FULL = ['mercado_livre', 'shopee'];

/** Guarda o relatório do Full de UM marketplace (substitui o anterior dele). */
async function gravarRelatorioFull(corpo) {
  const { marketplace, linhas } = corpo || {};
  if (!MARKETPLACES_FULL.includes(marketplace)) throw new Error('Marketplace inválido.');
  if (!Array.isArray(linhas) || !linhas.length || linhas.length > 3000) throw new Error('Relatório vazio ou grande demais.');
  const texto = (v) => String(v == null ? '' : v).trim().slice(0, 80) || '-';
  const soma = new Map();
  for (const l of linhas) {
    const qtd = Number(l && l.qtd);
    if (!l || !l.produto || !Number.isFinite(qtd) || qtd < 0 || qtd > 1e6) throw new Error('O relatório tem uma linha com quantidade inválida.');
    const k = [texto(l.produto), texto(l.cor), texto(l.tamanho), l.empresa ? texto(l.empresa) : ''].join('|');
    soma.set(k, (soma.get(k) || 0) + qtd);
  }
  const itens = [...soma].filter(([, q]) => q > 0).map(([k, q]) => { const [produto, cor, tamanho, empresa] = k.split('|'); return { produto, cor, tamanho, empresa: empresa || null, qtd: q }; });
  const atual = (await kvGet(CHAVE_FULL)) || {};
  atual[marketplace] = { em: new Date().toISOString(), itens };
  await kvSet(CHAVE_FULL, atual);
  return { marketplace, em: atual[marketplace].em, pecas: itens.reduce((s, i) => s + i.qtd, 0) };
}

/** Baixas valendo desde uma data: vendas do Full e as que gastam rolo (índice idx_estoque_baixas_aplicado). */
async function lerBaixas(db, desde) {
  const doRolo = [PRODUTO_ROLO.toLowerCase(), ...[...obterMontados().values()].map((m) => m.nome.toLowerCase())];
  await db.execute('CREATE INDEX IF NOT EXISTS idx_estoque_baixas_aplicado ON estoque_baixas(aplicado_em)');
  const rs = await db.execute({
    sql: `SELECT b.produto, b.cor, b.tamanho, b.quantidade, b.sku, b.aplicado_em, h.marketplace, h.conta, h.date_created_ts, h.forma_entrega
          FROM estoque_baixas b JOIN historico_todos h ON h.id_unico = b.id_unico
          WHERE b.aplicado_em >= ? AND b.revertido = 0
            AND (LOWER(h.forma_entrega) LIKE '%full%' OR LOWER(b.produto) IN (${doRolo.map(() => '?').join(',')}))`,
    args: [desde, ...doRolo],
  });
  return rs.rows;
}

async function lerDatasContagem() {
  const apiKey = process.env.JSONBIN_ESTOQUE_API_KEY;
  const binId = process.env.JSONBIN_ESTOQUE_BIN_ID;
  if (!apiKey || !binId) throw new Error('Contagem física não configurada.');
  const resp = await fetch(`https://api.jsonbin.io/v3/b/${binId}/latest`, { headers: { 'X-Master-Key': apiKey } });
  if (!resp.ok) throw new Error(`A contagem física não respondeu (${resp.status}).`);
  const est = ((await resp.json()).record || {}).estoque || {};
  return { stock: est.stock || {}, rolls: est.rolls || {}, geral: est.updatedAt || null };
}

/**
 * Preenche em cada item `voce` (estoque da empresa) e `full` (no Full). Só em
 * memória. `somando` = os dois relatórios chegaram, dá para mostrar a soma.
 */
async function aplicarFull(db, itens, pegar) {
  // Relatório enviado à mão só vale onde a API ainda não trouxe nada.
  const api = await lerFullApi();
  const rel = { ...((await kvGet(CHAVE_FULL)) || {}), ...api };
  const enviados = MARKETPLACES_FULL.filter((m) => rel[m]);
  const info = Object.fromEntries(MARKETPLACES_FULL.map((m) => [m, rel[m] ? rel[m].em : null]));
  info.automatico = MARKETPLACES_FULL.filter((m) => api[m]);
  info.sem_produto = MARKETPLACES_FULL.reduce((s, m) => s + ((api[m] && api[m].sem_produto) || 0), 0);

  const contagem = await lerDatasContagem();
  const contadoEm = (p, c, t) => { const cel = ((contagem.stock[p] || {})[c] || {})[t]; return (cel && cel.atualizadoEm) || contagem.geral; };
  const datas = enviados.map((m) => rel[m].em);
  itens.forEach((i) => { if (i.saldo != null) datas.push(contadoEm(i.produto, i.cor, i.tamanho)); });
  const rolos = rolosContados(contagem.rolls, contagem.geral);
  Object.values(rolos).forEach((r) => { datas.push(r.em); r.usado = 0; });
  const desde = datas.filter(Boolean).sort()[0];
  const todas = desde ? await lerBaixas(db, desde) : [];
  const baixas = todas.filter((b) => ehFull(b.forma_entrega));
  todas.filter((b) => !ehFull(b.forma_entrega)).forEach((b) => {
    comRegraNova({ ...b, quantidade: Number(b.quantidade) || 0 }).partes.forEach((p) => {
      const [produto, cor] = (p.linha || '').split('|');
      const r = produto === PRODUTO_ROLO && rolos[cor];
      if (r && r.em && b.aplicado_em >= r.em) r.usado += p.qtd;
    });
  });
  info.rolos = Object.entries(rolos).filter(([, r]) => r.m2 || r.usado).map(([cor, r]) => ({ cor, contado: r.m2, usado: Math.round(r.usado * 100) / 100, em: r.em }));
  info.rolo_sem_medida = [...obterMontados().values()].filter((m) => !m.area && vendidos.has(semAcento(m.nome))).map((m) => m.nome);

  itens.forEach((i) => { i.voce = i.saldo; });
  enviados.forEach((m) => rel[m].itens.forEach((r) => {
    resolverLinhasCatalogo(r, r.sku || null, r.qtd).forEach((l) => { pegar(l.produto, l.cor, l.tamanho).full += l.quantidade; });
  }));
  // Na API cada SKU foi lido numa hora; desconta só venda depois dessa hora.
  const lidoEm = new Map();
  MARKETPLACES_FULL.forEach((m) => { if (api[m]) api[m].itens.forEach((i) => lidoEm.set(`${m}|${i.conta}|${i.sku}`, i.em)); });
  baixas.forEach((b) => {
    const daqui = itens.get(`${b.produto}|${b.cor}|${b.tamanho}`);
    const inicio = contadoEm(b.produto, b.cor, b.tamanho);
    if (daqui && daqui.voce != null && inicio && b.aplicado_em >= inicio) daqui.voce += Number(b.quantidade) || 0;
    const desdeFull = rel[b.marketplace] && (lidoEm.get(`${b.marketplace}|${b.conta}|${String(b.sku || '').trim()}`) || rel[b.marketplace].em);
    // Pela hora da venda: a coleta grava minutos depois, e a leitura já veio sem ela.
    if (desdeFull && Number(b.date_created_ts) > Date.parse(desdeFull)) {
      comRegraNova({ ...b, quantidade: Number(b.quantidade) || 0 }).partes.forEach((p) => {
        const i = itens.get(p.linha);
        if (i) i.full -= p.qtd;
      });
    }
  });
  itens.forEach((i) => { i.full = Math.max(0, i.full); });
  return { ...info, somando: enviados.length === MARKETPLACES_FULL.length };
}

/** Vendas que saíram do Full, por dia × SKU (mesma regra de canceladas/devolvidas). */
async function lerVendasFull(db, de, ate) {
  const rs = await db.execute({
    sql: `SELECT marketplace, conta, date_created, date_created_ts, total_amount, cancelado, categoria,
                 status_pedido, devolvido, devolucao_reembolsado, itens
          FROM historico_todos WHERE date_created_ts >= ? AND date_created_ts < ? AND LOWER(forma_entrega) LIKE '%full%'`,
    args: [inicioDiaSpTs(de), inicioDiaSpTs(somarDias(ate, 1))],
  });
  return agregarLinhas(rs.rows).vendas.map((v) => ({ dia: v.dia, sku: v.sku, qtd: v.unidades - v.unid_cancel - v.unid_devol }));
}

async function montarMeuEstoque(filtro) {
  const db = getDb();
  const hoje = hojeSaoPaulo();
  const periodo = montarPeriodo(filtro, hoje);
  await Promise.all([garantirTabelasBi(db), garantirColunaReembolso(db)]);
  const [rsSaldo, vendas, vendasAnt, rsPrimeiro, vendasFull, vendasFullAnt] = await Promise.all([
    db.execute('SELECT produto, cor, tamanho, saldo FROM estoque_saldo'),
    lerVendas(db, periodo.de, periodo.ate, hoje),
    lerVendas(db, periodo.ant_de, periodo.ant_ate, hoje),
    db.execute('SELECT MIN(dia) AS dia FROM bi_vendas_dia'),
    lerVendasFull(db, periodo.de, periodo.ate),
    lerVendasFull(db, periodo.ant_de, periodo.ant_ate),
  ]);

  const itens = new Map();
  const pegar = (produto, cor, tamanho) => {
    const k = `${produto}|${cor}|${tamanho}`;
    // Fora do catálogo ninguém conta: o saldo dessa linha não quer dizer nada.
    if (!itens.has(k)) itens.set(k, { produto, cor, tamanho, saldo: null, voce: null, full: 0, vendeu: 0, vendeu_ant: 0, vendeu_full: 0, vendeu_full_ant: 0 });
    return itens.get(k);
  };
  rsSaldo.rows.forEach((r) => { if (noCatalogo(r.produto, r.cor, r.tamanho)) pegar(r.produto, r.cor, r.tamanho).saldo = Number(r.saldo) || 0; });

  const porDia = {};
  const porDiaFull = {};
  let semProduto = 0;
  const somar = (lista, campo) => lista.forEach((v) => {
    if (!v.qtd) return;
    const info = buscarProdutoPorSku(v.sku);
    if (info === NAO_MAPEADO) { if (campo === 'vendeu') semProduto += v.qtd; return; }
    const pecas = v.qtd * (Number(info.unidades) >= 1 ? Number(info.unidades) : 1);
    resolverLinhasCatalogo(info, v.sku, pecas).forEach((l) => { pegar(l.produto, l.cor, l.tamanho)[campo] += l.quantidade; });
    const dias = campo === 'vendeu' ? porDia : campo === 'vendeu_full' ? porDiaFull : null;
    if (dias) dias[v.dia] = (dias[v.dia] || 0) + pecas;
    // Sem carpete usado na montagem: vendas do período menos as do Full.
    if (campo === 'vendeu' || campo === 'vendeu_full') {
      const m = resolverLinhasCatalogo(info, v.sku, pecas, { montar: true })[0];
      if (/ Sem Carpete$/.test(m.produto) && semAcento(m.produto) !== semAcento(info.produto)) {
        const i = pegar(m.produto, m.cor, m.tamanho);
        i.usou = (i.usou || 0) + (campo === 'vendeu' ? pecas : -pecas);
      }
    }
  });
  somar(vendas, 'vendeu');
  somar(vendasAnt, 'vendeu_ant');
  somar(vendasFull, 'vendeu_full');
  somar(vendasFullAnt, 'vendeu_full_ant');

  let full;
  try {
    full = await aplicarFull(db, itens, pegar);
  } catch (err) {
    full = { somando: false, erro: err.message };
  }

  itens.forEach((i) => { if (obterMontados().has(semAcento(i.produto))) i.montado = true; });

  return { full, hoje, periodo, primeiro_dia_vendas: rsPrimeiro.rows[0].dia || null, vendas_sem_produto: semProduto, por_dia: porDia, por_dia_full: porDiaFull, itens: [...itens.values()] };
}

module.exports = { montarMeuEstoque, montarPeriodo, gravarRelatorioFull };
