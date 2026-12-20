// Configuração das telas de Relatórios (Indicadores Financeiros e Vendas,
// dez/2026) — pedido do Ricardo: "clonar" os relatórios do Seconds.
//
// Regra igual à do Seconds (lida nas configurações dele em 20/12/2026):
// custo fixo e imposto são % sobre o preço de venda, por conta; "lucro
// ideal" (% de lucro líquido) separa as vendas em com prejuízo / abaixo do
// ideal / acima do ideal. Os valores padrão abaixo são os da loja no Seconds
// (são %, não valores em R$). O Ricardo pode mudar tudo na tela.
//
// Diferente do Lucro por venda (lucro.html), que usa o custo fixo REAL do
// Omie rateado — as duas regras convivem de propósito.

const { kvGet, kvSet } = require('./kv');

const CHAVE = 'entrega_turbo:relatorios_config';
const CONTAS = ['ml_ricapet', 'ml_thapets', 'shopee_ricapet', 'shopee_thapets'];

const PADRAO = Object.freeze({
  contas: {
    ml_ricapet: { custo_fixo_pct: 15, imposto_pct: 15, lucro_ideal_pct: 20 },
    ml_thapets: { custo_fixo_pct: 15, imposto_pct: 8, lucro_ideal_pct: 30 },
    shopee_ricapet: { custo_fixo_pct: 15, imposto_pct: 15, lucro_ideal_pct: 30 },
    shopee_thapets: { custo_fixo_pct: 15, imposto_pct: 8, lucro_ideal_pct: 20 },
  },
  // Metas financeiras por conta (R$). Nunca têm valor no código.
  metas: {},
});

function pctValido(v, padrao) {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !isFinite(n) || n < 0 || n > 100) return padrao;
  return Math.round(n * 100) / 100;
}
function reaisOuNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return isFinite(n) && n >= 0 && n <= 1e10 ? Math.round(n * 100) / 100 : null;
}

// Lista de permissão: só estes campos.
function normalizarConfig(entrada) {
  const e = entrada && typeof entrada === 'object' ? entrada : {};
  const contas = {};
  const metas = {};
  CONTAS.forEach((c) => {
    const ec = (e.contas && e.contas[c]) || {};
    const pc = PADRAO.contas[c];
    contas[c] = {
      custo_fixo_pct: pctValido(ec.custo_fixo_pct, pc.custo_fixo_pct),
      imposto_pct: pctValido(ec.imposto_pct, pc.imposto_pct),
      lucro_ideal_pct: pctValido(ec.lucro_ideal_pct, pc.lucro_ideal_pct),
    };
    const em = (e.metas && e.metas[c]) || {};
    const periodicidade = ['diario', 'mensal', 'anual'].includes(em.periodicidade) ? em.periodicidade : 'mensal';
    metas[c] = { periodicidade, faturamento: reaisOuNull(em.faturamento), lucro_liquido: reaisOuNull(em.lucro_liquido) };
  });
  return { contas, metas };
}

async function lerConfigRelatorios() {
  const salvo = await kvGet(CHAVE);
  return { ...normalizarConfig(salvo || {}), atualizado_em: (salvo && salvo.atualizado_em) || null, atualizado_por: (salvo && salvo.atualizado_por) || null };
}

async function gravarConfigRelatorios(entrada, nome) {
  const cfg = { ...normalizarConfig(entrada), atualizado_em: new Date().toISOString(), atualizado_por: nome || null };
  await kvSet(CHAVE, cfg);
  return cfg;
}

module.exports = { CHAVE, CONTAS, PADRAO, normalizarConfig, lerConfigRelatorios, gravarConfigRelatorios };
