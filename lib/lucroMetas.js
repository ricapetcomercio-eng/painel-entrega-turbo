// Metas da aba "Metas" de public/lucro.html (dez/2026, pedido do Ricardo).
//
// Meta = % de cada custo sobre o faturamento + custo fixo em R$ por mês,
// digitados pelo Ricardo na própria tela. Atingido = calculado no navegador
// com os mesmos números da aba Vendas (comissão/frete reais, CMV do produto,
// imposto, CMV extra e custo fixo do Omie). Decisões do Ricardo (19/12/2026):
// frete entra junto da comissão; "custo variável" = CMV extra do Omie; só
// faturamento ML + Shopee.
//
// Os % padrão são só o ponto de partida da tela. Valores em R$ (custo fixo,
// faturamento) NUNCA ficam no código (repo público): começam vazios e o
// Ricardo digita na tela. Guardado em kv (1 linha).

const { kvGet, kvSet } = require('./kv');

const CHAVE_METAS = 'entrega_turbo:lucro_metas';

const METAS_PADRAO = Object.freeze({
  comissao_frete_pct: 25,
  cmv_pct: 25,
  imposto_pct: 10,
  variavel_pct: 12,
  custo_fixo_mes: null,
  faturamento_meta_mes: null,
  cenarios: [],
});

function numeroOuNull(v, max) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!isFinite(n) || n < 0 || n > max) return null;
  return Math.round(n * 100) / 100;
}

// Lista de permissão: só estes campos, com faixa válida.
function normalizarMetas(entrada) {
  const e = entrada && typeof entrada === 'object' ? entrada : {};
  const pct = (campo) => {
    const n = numeroOuNull(e[campo], 100);
    return n === null ? METAS_PADRAO[campo] : n;
  };
  const cenarios = Array.isArray(e.cenarios)
    ? [...new Set(e.cenarios.map((v) => numeroOuNull(v, 1e9)).filter((v) => v && v > 0))].sort((a, b) => a - b).slice(0, 8)
    : [];
  return {
    comissao_frete_pct: pct('comissao_frete_pct'),
    cmv_pct: pct('cmv_pct'),
    imposto_pct: pct('imposto_pct'),
    variavel_pct: pct('variavel_pct'),
    custo_fixo_mes: numeroOuNull(e.custo_fixo_mes, 1e9),
    faturamento_meta_mes: numeroOuNull(e.faturamento_meta_mes, 1e10),
    cenarios,
  };
}

async function lerMetasLucro() {
  const salvo = await kvGet(CHAVE_METAS);
  const metas = normalizarMetas(salvo || {});
  return { ...metas, atualizado_em: (salvo && salvo.atualizado_em) || null, atualizado_por: (salvo && salvo.atualizado_por) || null };
}

async function gravarMetasLucro(entrada, nome) {
  const metas = { ...normalizarMetas(entrada), atualizado_em: new Date().toISOString(), atualizado_por: nome || null };
  await kvSet(CHAVE_METAS, metas);
  return metas;
}

module.exports = { CHAVE_METAS, METAS_PADRAO, normalizarMetas, lerMetasLucro, gravarMetasLucro };
