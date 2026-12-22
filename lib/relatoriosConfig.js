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
// Ajuste por anúncio (janela "Editar Lucratividade" do Seconds): separado da
// configuração por conta, para salvar a Parametrização % não apagar os ajustes.
const CHAVE_ANUNCIOS = 'entrega_turbo:relatorios_ajuste_anuncio';
const RE_CHAVE_ANUNCIO = /^(mercado_livre|shopee):(ricapet|thapets):[A-Za-z0-9_-]{1,40}$/;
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

function pctOuNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return isFinite(n) && n >= 0 && n <= 100 ? Math.round(n * 100) / 100 : null;
}
function reaisComSinal(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return isFinite(n) && Math.abs(n) <= 1e6 ? Math.round(n * 100) / 100 : null;
}
// Lista de permissão do ajuste de um anúncio. Campo vazio = usa o da conta.
function normalizarAjuste(e) {
  const a = e && typeof e === 'object' ? e : {};
  const out = {
    custo_fixo_pct: pctOuNull(a.custo_fixo_pct),
    imposto_pct: pctOuNull(a.imposto_pct),
    lucro_ideal_pct: pctOuNull(a.lucro_ideal_pct),
    valor_adicional: reaisComSinal(a.valor_adicional),
    desconto_comissao_pct: pctOuNull(a.desconto_comissao_pct),
  };
  return Object.values(out).every((v) => v === null) ? null : out;
}

async function lerAjustesAnuncios() {
  const salvo = await kvGet(CHAVE_ANUNCIOS);
  const out = {};
  Object.entries((salvo && salvo.anuncios) || {}).forEach(([k, v]) => {
    const n = RE_CHAVE_ANUNCIO.test(k) ? normalizarAjuste(v) : null;
    if (n) out[k] = { ...n, atualizado_em: v.atualizado_em || null, atualizado_por: v.atualizado_por || null };
  });
  return out;
}

async function gravarAjusteAnuncio(chave, ajuste, nome) {
  if (!RE_CHAVE_ANUNCIO.test(String(chave || ''))) throw new Error('Anúncio inválido.');
  const atuais = await lerAjustesAnuncios();
  const n = normalizarAjuste(ajuste);
  if (n) atuais[chave] = { ...n, atualizado_em: new Date().toISOString(), atualizado_por: nome || null };
  else delete atuais[chave];
  await kvSet(CHAVE_ANUNCIOS, { anuncios: atuais });
  return n;
}

// Custo do produto digitado no painel (botão "Informar custos" dos avisos de
// "produto sem custo" e planilha enviada). Vale em todas as telas e, quando o
// SKU também tem custo na TABELA_AUXILIAR, vale o daqui (Ricardo, 22/12/2026).
const CHAVE_CUSTOS_SKU = 'entrega_turbo:relatorios_custo_sku';
// SKU do marketplace como vem (pode ter parênteses, acento, +, ´ etc.), ou a chave
// de venda sem SKU ("anuncio:<código>" / "titulo:<título>"). Só recusa
// caractere de controle e <>, e nomes que mexem no protótipo do objeto.
const RE_SKU = /^[^\u0000-\u001f\u007f<>]{1,160}$/;
const SKU_PROIBIDO = new Set(['__proto__', 'constructor', 'prototype']);
const skuValido = (sku) => RE_SKU.test(sku) && !SKU_PROIBIDO.has(sku);
async function lerCustosSku() {
  const salvo = await kvGet(CHAVE_CUSTOS_SKU);
  const out = {};
  Object.entries((salvo && salvo.skus) || {}).forEach(([sku, v]) => {
    if (skuValido(sku) && v && typeof v.custo === 'number' && v.custo >= 0 && v.custo <= 100000) out[sku] = { custo: v.custo, atualizado_em: v.atualizado_em || null, atualizado_por: v.atualizado_por || null };
  });
  return out;
}
/** Grava vários custos de uma vez ({ sku: custo|null }); null apaga. */
async function gravarCustosSku(entrada, nome) {
  if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) throw new Error('Nada para salvar.');
  const pares = Object.entries(entrada);
  if (!pares.length || pares.length > 500) throw new Error('Envie de 1 a 500 SKUs.');
  const atuais = await lerCustosSku();
  const agora = new Date().toISOString();
  for (const [bruto, valor] of pares) {
    const sku = String(bruto).trim();
    if (!skuValido(sku)) throw new Error(`SKU inválido: ${String(sku).slice(0, 60)}`);
    if (valor === null || valor === '') { delete atuais[sku]; continue; }
    const n = typeof valor === 'number' ? valor : Number(String(valor).replace(',', '.'));
    if (!Number.isFinite(n) || n < 0 || n > 100000) throw new Error(`Custo inválido para ${sku}.`);
    atuais[sku] = { custo: Math.round(n * 100) / 100, atualizado_em: agora, atualizado_por: nome || null };
  }
  await kvSet(CHAVE_CUSTOS_SKU, { skus: atuais });
  return atuais;
}

async function lerConfigRelatorios() {
  const [salvo, anuncios, custosSku] = await Promise.all([kvGet(CHAVE), lerAjustesAnuncios(), lerCustosSku()]);
  return { ...normalizarConfig(salvo || {}), anuncios, custos_sku: custosSku, atualizado_em: (salvo && salvo.atualizado_em) || null, atualizado_por: (salvo && salvo.atualizado_por) || null };
}

async function gravarConfigRelatorios(entrada, nome) {
  const cfg = { ...normalizarConfig(entrada), atualizado_em: new Date().toISOString(), atualizado_por: nome || null };
  await kvSet(CHAVE, cfg);
  const [anuncios, custosSku] = await Promise.all([lerAjustesAnuncios(), lerCustosSku()]);
  return { ...cfg, anuncios, custos_sku: custosSku };
}

module.exports = { CHAVE, CONTAS, PADRAO, normalizarConfig, normalizarAjuste, lerConfigRelatorios, gravarConfigRelatorios, gravarAjusteAnuncio, lerCustosSku, gravarCustosSku };
