// lib/transparencia.js
// Base de dados da tela "Transparência Financeira" (public/transparencia.html).
//
// Fonte única: o Fechamento Mensal que o Ricardo já envia ao painel
// (lib/fechamento.js, kv entrega_turbo:fechamento:AAAA-MM). É o número que
// ele confere todo mês, cobre TODOS os canais (ML, Shopee, Amazon, Site...)
// e já é consolidado (Ricapet + Thapets) — por isso esta tela NÃO soma API
// de marketplace + Omie + planilha (seria contar a mesma venda duas vezes).
// Complemento opcional: pedidos/ticket médio de bi_pedidos_dia (só ML+Shopee).
//
// Custo: o fechamento de cada mês é um JSON grande (lançamentos, produtos).
// Em vez de ler todos os meses a cada abertura da tela, guardamos um resumo
// compacto em kv (CHAVE_CACHE) com uma "assinatura" do índice de fechamentos
// (mês + recebido_em). Enquanto ninguém reenviar um mês, a tela lê 2 linhas
// do kv; reenviou, a próxima abertura reconstrói o resumo uma vez.
//
// Nada aqui calcula margem/lucro: os cálculos ficam num lugar só,
// public/assets/transparencia-calc.js (mesmo código usado nos testes).

const { kvGet, kvSet } = require('./kv');
const { CHAVE_INDICE, PREFIXO_CHAVE } = require('./fechamento');

const CHAVE_CACHE = 'entrega_turbo:transparencia_base';
const CHAVE_PREMISSAS = 'entrega_turbo:transparencia_premissas';
const VERSAO_CACHE = 3;

function norm(s) {
  return String(s == null ? '' : s)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Linhas do quadro de metas da planilha (Faturamento Bruto, Taxas Mkt Place,
// CMV, Contribuição, Custos fixos, Lucro liquido) -> campo fixo.
function campoMeta(linha) {
  const n = norm(linha);
  if (n.startsWith('taxa')) return 'taxas';
  if (n.startsWith('cmv')) return 'cmv';
  if (n.startsWith('contribu')) return 'contribuicao';
  if (n.startsWith('custo')) return 'custos_fixos';
  if (n.startsWith('lucro')) return 'lucro_liquido';
  if (n.startsWith('faturam')) return 'faturamento';
  return null;
}

// Chave do grupo de custo de um lançamento. O layout da planilha mudou com
// o tempo (ver ler_lancamentos em scripts/fechamento/enviar_fechamento.py):
//   abr/2026+     REFERENCIA (grupo) + CATEGORIA (detalhe)  -> "GRUPO › Detalhe"
//   out/23-mar/26 só o grupo vem em "categoria"              -> "GRUPO"
//   até set/2023  só a descrição livre ("onde")               -> descrição
function chaveLancamento(l) {
  const ref = String(l.referencia || '').trim();
  const cat = String(l.categoria || '').trim();
  if (ref && cat) return { chave: `${ref} › ${cat}`, origem: 'referencia' };
  if (ref || cat) return { chave: ref || cat, origem: 'categoria' };
  const onde = String(l.onde || '').trim();
  return { chave: onde || '(sem descrição)', origem: 'descricao' };
}

function compactarMes(f) {
  const r = f.resumo || {};
  const metas = {};
  (f.metas || []).forEach((m) => {
    const c = campoMeta(m.linha);
    if (c && metas[c] === undefined) metas[c] = num(m.valor);
  });

  const grupos = new Map();
  let lancTotal = 0;
  (f.lancamentos || []).forEach((l) => {
    const v = num(l.valor);
    if (v === null) return;
    const { chave, origem } = chaveLancamento(l);
    const k = norm(chave);
    const g = grupos.get(k) || { chave: k, rotulo: chave, origem, valor: 0, qtd: 0 };
    g.valor += v; g.qtd += 1;
    grupos.set(k, g);
    lancTotal += v;
  });

  const canais = (f.faturamento_canais || []).map((c) => ({
    canal: c.canal,
    total: num(c.total) !== null ? c.total : (c.categorias || []).reduce((s, x) => s + (num(x.valor) || 0), 0),
  }));

  let variacoes = 0; let produtos = 0;
  (f.produtos || []).forEach((canal) => (canal.produtos || []).forEach((p) => {
    if (p.total && (p.total.unidades || 0) > 0) produtos += 1;
    (p.variacoes || []).forEach((v) => { if ((v.unidades || 0) > 0) variacoes += 1; });
  }));

  // Peças vendidas no mês (todos os canais do fechamento): total geral da
  // planilha; sem ele, soma dos totais por produto. null = mês sem produtos.
  // A soma por produto fica guardada também, pra tela avisar quando as duas
  // contagens divergem (sinal de planilha com total contado em dobro).
  let somaProdutos = null;
  if ((f.produtos || []).length) {
    somaProdutos = 0;
    (f.produtos || []).forEach((canal) => (canal.produtos || []).forEach((p) => { somaProdutos += num(p.total && p.total.unidades) || 0; }));
  }
  let unidades = f.produtos_total_geral ? num(f.produtos_total_geral.unidades) : null;
  if (unidades === null) unidades = somaProdutos;

  const investimentos = (f.investimentos || []).filter((i) => num(i.valor) !== null);
  const bonus = (r.bonus || []).reduce((s, b) => s + (num(b.valor) || 0), 0);

  return {
    mes: f.mes,
    recebido_em: f.recebido_em || null,
    resumo: {
      faturamento_bruto: num(r.faturamento_bruto),
      lucro_bruto: num(r.lucro_bruto),
      custos_mensais: num(r.custos_mensais),
      lucro_liquido: num(r.lucro_liquido),
      lucro_empresa: num(r.lucro_empresa),
      retirada_socios: num(r.retirada_socios),
      retirada_no_custo: !!(r.retirada_socios_texto && /consider/i.test(norm(r.retirada_socios_texto))),
      bonus_total: bonus,
    },
    metas,
    canais,
    custos: [...grupos.values()].map((g) => ({ ...g, valor: Math.round(g.valor * 100) / 100 })),
    lancamentos_total: Math.round(lancTotal * 100) / 100,
    investimentos_total: Math.round(investimentos.reduce((s, i) => s + i.valor, 0) * 100) / 100,
    investimentos: investimentos.slice(0, 40).map((i) => ({ valor: i.valor, descricao: i.descricao })),
    produtos_vendidos: produtos,
    variacoes_vendidas: variacoes,
    unidades_vendidas: unidades,
    unidades_soma_produtos: somaProdutos,
    conferencia_erro: (f.conferencias || []).some((c) => c.status === 'erro'),
  };
}

function assinaturaIndice(indice) {
  return VERSAO_CACHE + '|' + indice.map((x) => `${x.mes}@${x.recebido_em || ''}`).join(',');
}

// Resumo compacto de TODOS os meses do fechamento (com cache, ver topo).
async function lerBaseFechamento(db) {
  const indice = (await kvGet(CHAVE_INDICE)) || [];
  if (!Array.isArray(indice) || !indice.length) return { meses: [], de_cache: false };
  const assinatura = assinaturaIndice(indice);
  const cache = await kvGet(CHAVE_CACHE);
  if (cache && cache.assinatura === assinatura && Array.isArray(cache.meses)) {
    return { meses: cache.meses, de_cache: true, gerado_em: cache.gerado_em };
  }
  // Reconstrói: 1 consulta só, lendo as linhas do kv pela chave primária.
  const chaves = indice.map((x) => PREFIXO_CHAVE + x.mes);
  const meses = [];
  for (let i = 0; i < chaves.length; i += 60) {
    const lote = chaves.slice(i, i + 60);
    const rs = await db.execute({
      sql: `SELECT chave, valor FROM kv_simples WHERE chave IN (${lote.map(() => '?').join(',')})`,
      args: lote,
    });
    rs.rows.forEach((row) => {
      try { const f = JSON.parse(row.valor); if (f && f.mes) meses.push(compactarMes(f)); } catch (e) { /* mês ilegível fica de fora */ }
    });
  }
  meses.sort((a, b) => (a.mes < b.mes ? -1 : 1));
  const gerado_em = new Date().toISOString();
  try { await kvSet(CHAVE_CACHE, { assinatura, gerado_em, meses }); } catch (e) { /* sem cache, segue */ }
  return { meses, de_cache: false, gerado_em };
}

// Pedidos e faturamento de pedidos por mês (ML + Shopee), das tabelas do BI.
// ~1 linha por dia × canal × conta (poucos milhares de linhas em 4 anos).
async function lerPedidosMensais(db, desdeMes) {
  try {
    const rs = await db.execute({
      sql: `SELECT substr(dia, 1, 7) AS mes, marketplace, conta,
                   SUM(pedidos) AS pedidos, SUM(valor_pedidos) AS valor,
                   SUM(ped_cancel) AS ped_cancel, SUM(valor_cancel) AS valor_cancel,
                   SUM(ped_devol) AS ped_devol, SUM(valor_devol) AS valor_devol,
                   MIN(dia) AS primeiro_dia, MAX(dia) AS ultimo_dia
            FROM bi_pedidos_dia WHERE dia >= ?
            GROUP BY 1, 2, 3 ORDER BY 1`,
      args: [desdeMes + '-01'],
    });
    const n = (v) => (typeof v === 'bigint' ? Number(v) : Number(v || 0));
    return rs.rows.map((r) => ({
      mes: r.mes, marketplace: r.marketplace, conta: r.conta,
      pedidos: n(r.pedidos), valor: n(r.valor), ped_cancel: n(r.ped_cancel), valor_cancel: n(r.valor_cancel),
      ped_devol: n(r.ped_devol), valor_devol: n(r.valor_devol), primeiro_dia: r.primeiro_dia, ultimo_dia: r.ultimo_dia,
    }));
  } catch (e) {
    if (/no such table/i.test(e.message)) return [];
    throw e;
  }
}

// ---------- premissas (editáveis na tela; nunca alteram o histórico)
const GRUPOS_CUSTO = [
  'publicidade', 'logistica', 'impostos', 'comissoes',
  'folha', 'encargos', 'aluguel', 'administrativo', 'outras_fixas',
  'financiamento', 'retirada', 'investimento', 'ignorar',
];
const RE_MES = /^\d{4}-(0[1-9]|1[0-2])$/;
const RE_DIA = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

const numOuNull = (v, min = -1e12, max = 1e12) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};
const txt = (v, max) => String(v == null ? '' : v).replace(/[<>]/g, '').slice(0, max);

const PREMISSAS_PADRAO = {
  mapa_custos: {},
  ipca: {},
  retirada: { tratar: 'separado', mostrar_apresentacao: true },
  equipe: {
    colaboradores: 6, folha_salarios: null, beneficios_pessoa: null,
    fgts_pct: 8, inss_patronal_pct: null, outros_encargos_pct: 0,
    jornada_atual_h: 44, jornada_nova_h: 42, data_jornada_nova: '2026-12-16',
    jornada_2027_h: 40, mes_jornada_2027: '2027-12',
    cobertura: 'reorganizar', he_adicional_pct: 50,
    novo_salario: null, novo_beneficios: null,
  },
  aumento: { pct: 5 },
  gatilho: { texto: '' },
  galpao: {
    mes_mudanca: null, aluguel_anterior: null, aluguel_atual: null, investimento_total: null,
    capacidade_anterior: null, capacidade_atual: null, unidade_capacidade: 'm²',
    skus_anterior: null, skus_atual: null,
  },
  projecao: { crescimento_mensal_pct: null, meses: 12 },
  // Aba "Pedidos × lucro": pessoas na equipe em cada ano (pra pedidos por
  // pessoa) e a faixa de variação considerada "se manteve".
  produtividade: { pessoas_por_ano: {}, tolerancia_pct: 5 },
  conclusao: null, // null = textos padrão da tela
};

function normalizarPremissas(p) {
  const e = (p && p.equipe) || {};
  const g = (p && p.galpao) || {};
  const out = {
    mapa_custos: {},
    ipca: {},
    retirada: {
      tratar: ['separado', 'custo', 'fora'].includes(p && p.retirada && p.retirada.tratar) ? p.retirada.tratar : 'separado',
      mostrar_apresentacao: !(p && p.retirada && p.retirada.mostrar_apresentacao === false),
    },
    equipe: {
      colaboradores: Math.round(numOuNull(e.colaboradores, 1, 200) || 6),
      folha_salarios: numOuNull(e.folha_salarios, 0, 1e8),
      beneficios_pessoa: numOuNull(e.beneficios_pessoa, 0, 1e6),
      fgts_pct: numOuNull(e.fgts_pct, 0, 100) ?? 8,
      inss_patronal_pct: numOuNull(e.inss_patronal_pct, 0, 100),
      outros_encargos_pct: numOuNull(e.outros_encargos_pct, 0, 100) ?? 0,
      jornada_atual_h: numOuNull(e.jornada_atual_h, 1, 80) ?? 44,
      jornada_nova_h: numOuNull(e.jornada_nova_h, 1, 80) ?? 42,
      data_jornada_nova: RE_DIA.test(e.data_jornada_nova) ? e.data_jornada_nova : '2026-12-16',
      jornada_2027_h: numOuNull(e.jornada_2027_h, 1, 80) ?? 40,
      mes_jornada_2027: RE_MES.test(e.mes_jornada_2027) ? e.mes_jornada_2027 : '2027-12',
      cobertura: ['reorganizar', 'horas_extras', 'contratacao'].includes(e.cobertura) ? e.cobertura : 'reorganizar',
      he_adicional_pct: numOuNull(e.he_adicional_pct, 0, 200) ?? 50,
      novo_salario: numOuNull(e.novo_salario, 0, 1e6),
      novo_beneficios: numOuNull(e.novo_beneficios, 0, 1e6),
    },
    aumento: { pct: numOuNull(p && p.aumento && p.aumento.pct, 0, 100) ?? 5 },
    gatilho: { texto: txt(p && p.gatilho && p.gatilho.texto, 600) },
    galpao: {
      mes_mudanca: RE_MES.test(g.mes_mudanca) ? g.mes_mudanca : null,
      aluguel_anterior: numOuNull(g.aluguel_anterior, 0, 1e8),
      aluguel_atual: numOuNull(g.aluguel_atual, 0, 1e8),
      investimento_total: numOuNull(g.investimento_total, 0, 1e9),
      capacidade_anterior: numOuNull(g.capacidade_anterior, 0, 1e9),
      capacidade_atual: numOuNull(g.capacidade_atual, 0, 1e9),
      unidade_capacidade: txt(g.unidade_capacidade || 'm²', 20),
      skus_anterior: numOuNull(g.skus_anterior, 0, 1e7),
      skus_atual: numOuNull(g.skus_atual, 0, 1e7),
    },
    projecao: {
      crescimento_mensal_pct: numOuNull(p && p.projecao && p.projecao.crescimento_mensal_pct, -50, 100),
      meses: Math.round(numOuNull(p && p.projecao && p.projecao.meses, 3, 36) || 12),
    },
    produtividade: { pessoas_por_ano: {}, tolerancia_pct: numOuNull(p && p.produtividade && p.produtividade.tolerancia_pct, 0, 50) ?? 5 },
    conclusao: null,
  };
  const ppa = (p && p.produtividade && p.produtividade.pessoas_por_ano) || {};
  Object.keys(ppa).forEach((ano) => {
    const v = numOuNull(ppa[ano], 1, 200);
    if (/^\d{4}$/.test(ano) && v !== null) out.produtividade.pessoas_por_ano[ano] = v;
  });
  const mapa = (p && p.mapa_custos) || {};
  Object.keys(mapa).slice(0, 3000).forEach((k) => {
    if (GRUPOS_CUSTO.includes(mapa[k])) out.mapa_custos[norm(k).slice(0, 200)] = mapa[k];
  });
  const ipca = (p && p.ipca) || {};
  Object.keys(ipca).forEach((ano) => {
    const v = numOuNull(ipca[ano], -10, 100);
    if (/^\d{4}$/.test(ano) && v !== null) out.ipca[ano] = v;
  });
  const c = p && p.conclusao;
  if (c && typeof c === 'object') {
    out.conclusao = {
      titulo: txt(c.titulo, 160),
      mensagens: (Array.isArray(c.mensagens) ? c.mensagens : []).slice(0, 4).map((m) => txt(m, 400)),
      conclusao: txt(c.conclusao, 900),
      final: txt(c.final, 400),
    };
  }
  return out;
}

async function lerPremissas() {
  const salvo = await kvGet(CHAVE_PREMISSAS);
  if (!salvo) return { ...PREMISSAS_PADRAO, salvo_em: null, salvo_por: null };
  return { ...normalizarPremissas(salvo), salvo_em: salvo.salvo_em || null, salvo_por: salvo.salvo_por || null };
}

async function gravarPremissas(bruto, nomeQuemSalvou) {
  const p = normalizarPremissas(bruto || {});
  const registro = { ...p, salvo_em: new Date().toISOString(), salvo_por: txt(nomeQuemSalvou, 60) };
  await kvSet(CHAVE_PREMISSAS, registro);
  return registro;
}

module.exports = {
  lerBaseFechamento, lerPedidosMensais, lerPremissas, gravarPremissas,
  compactarMes, normalizarPremissas, chaveLancamento, campoMeta, norm,
  GRUPOS_CUSTO, PREMISSAS_PADRAO, CHAVE_CACHE, CHAVE_PREMISSAS,
};
