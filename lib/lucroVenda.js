// lib/lucroVenda.js
// Tela "Lucro por venda" (public/lucro.html, dez/2026, pedido do Ricardo,
// inspirada no painel do Seconds). Regras aprovadas pelo Ricardo em 18/12/2026:
//
//   lucro bruto   = venda − comissão − frete − CMV − imposto
//   lucro líquido = lucro bruto − custo fixo
//
//   - venda: Σ preço × quantidade dos itens (mesma base do BI Estratégico).
//   - comissão e frete: valores REAIS de cada pedido, buscados no marketplace
//     (ML: order_items[].sale_fee × qtd e /shipments/{id}/costs; Shopee:
//     get_escrow_detail). Ficam em `lucro_pedido` (preenchida pela coleta).
//   - CMV = custo do produto (TABELA_AUXILIAR, lib/tabelaProdutos.js)
//         + "CMV extra" rateado: Comissão Costureiras, Insumos, Frete (FIXO
//           GERAL), grupo FRETE e MARKETING.
//   - imposto: 10% da venda.
//   - custo fixo rateado: grupos FIXO COM PESSOAL, FIXO GERAL (menos os 3
//     itens acima), IOF, PRESTADOR, SISTEMA, TARIFA BANCARIA, PRONAMP,
//     RETIRADAS/APORTES, SOCIOS, ADS*/AFILIADOS*/FULL* e CANCELAMENTO DE
//     TARIFAS. IMPOSTO fica de fora (já entra nos 10%).
//   - rateio: total do mês ÷ faturamento ML + Shopee do mesmo mês; cada venda
//     carrega esse % do seu valor.
//
// Os custos do mês vêm dos lançamentos do Fechamento Mensal (que o Ricardo já
// envia; são os lançamentos do Omie com grupo e categoria) — zero chamada
// nova ao Omie. Mês ainda sem fechamento usa a taxa do último mês fechado,
// marcada como "estimada" na tela.

const { getDb } = require('./db');
const { getMLAccessToken } = require('./mlAuth');
const { shopeeGet } = require('./shopeeAuth');

const IMPOSTO_PCT = 10;

const SQL_TABELA = [
  `CREATE TABLE IF NOT EXISTS lucro_pedido (
    id_unico TEXT PRIMARY KEY,
    marketplace TEXT,
    conta TEXT,
    order_id TEXT,
    date_created_ts INTEGER,
    comissao REAL,
    frete REAL,
    recebido REAL,
    erro TEXT,
    atualizado_ts INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_lucro_pedido_data ON lucro_pedido(date_created_ts)`,
];

let _tabelaOk = false;
async function garantirTabelaLucro(db = getDb()) {
  if (_tabelaOk) return;
  for (const sql of SQL_TABELA) await db.execute(sql);
  // Dez/2026 (Relatórios, igual ao Seconds): data de aprovação do pagamento
  // e detalhe da comissão/frete (JSON) de cada pedido.
  for (const col of ['aprovado_ts INTEGER', 'detalhe TEXT']) {
    try { await db.execute(`ALTER TABLE lucro_pedido ADD COLUMN ${col}`); } catch (err) {
      if (!/duplicate column/i.test(String(err.message || err))) throw err;
    }
  }
  _tabelaOk = true;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const r2 = (v) => Math.round(v * 100) / 100;

// ---------- Classificação dos lançamentos (decisão do Ricardo, 18/12/2026) ----------
function normalizar(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
}
const GRUPOS_FIXO = new Set(['FIXO COM PESSOAL', 'FIXO GERAL', 'IOF', 'PRESTADOR', 'SISTEMA', 'TARIFA BANCARIA', 'PRONAMP', 'RETIRADAS/APORTES', 'SOCIOS']);
const GRUPOS_CMV_EXTRA = new Set(['FRETE', 'MARKETING']);
const CATEGORIAS_CMV_EXTRA_EM_FIXO_GERAL = new Set(['COMISSAO COSTUREIRAS', 'INSUMOS', 'FRETE']);
const GRUPOS_FORA = new Set(['IMPOSTO']);
// Ricardo, 18/12/2026: anúncios (ADS ML/ADS SHOPEE ...), afiliados, Full e
// cancelamento de tarifas entram no custo fixo, de qualquer conta (Ricapet/Thapets).
// Também (mesmo dia): MINHA PAGINA*, SITE e lançamento sem REFERENCIA no
// Fechamento entram no custo fixo; grupos que começam com IMPOSTO (ex.:
// IMPOSTOS ML) ficam fora, porque já estão nos 10% de imposto.
const PREFIXOS_FIXO = ['ADS ', 'AFILIADOS', 'FULL ', 'MINHA PAGINA'];
const GRUPOS_FIXO_EXTRA = new Set(['CANCELAMENTO DE TARIFAS', 'SITE', '']);

/** 'fixo' | 'cmv_extra' | 'fora' | null (grupo ainda não classificado). */
function classificarLancamento(referencia, categoria) {
  const g = normalizar(referencia);
  const c = normalizar(categoria);
  if (g === 'FIXO GERAL' && CATEGORIAS_CMV_EXTRA_EM_FIXO_GERAL.has(c)) return 'cmv_extra';
  if (GRUPOS_CMV_EXTRA.has(g)) return 'cmv_extra';
  if (GRUPOS_FIXO.has(g) || GRUPOS_FIXO_EXTRA.has(g) || PREFIXOS_FIXO.some((p) => g.startsWith(p))) return 'fixo';
  if (GRUPOS_FORA.has(g) || g.startsWith('IMPOSTO')) return 'fora';
  return null;
}

/** Soma os lançamentos de um fechamento por classificação. */
function somarCustosDoFechamento(fechamento) {
  const out = { custo_fixo: 0, cmv_extra: 0, fora: 0, nao_classificados: [] };
  const naoClass = new Map();
  for (const l of (fechamento && fechamento.lancamentos) || []) {
    const valor = Math.abs(num(l.valor));
    if (!valor) continue;
    const tipo = classificarLancamento(l.referencia, l.categoria);
    if (tipo === 'fixo') out.custo_fixo += valor;
    else if (tipo === 'cmv_extra') out.cmv_extra += valor;
    else if (tipo === 'fora') out.fora += valor;
    else {
      const ch = `${l.referencia || '(sem grupo)'}|${l.categoria || ''}`;
      naoClass.set(ch, (naoClass.get(ch) || 0) + valor);
    }
  }
  out.custo_fixo = r2(out.custo_fixo);
  out.cmv_extra = r2(out.cmv_extra);
  out.fora = r2(out.fora);
  out.nao_classificados = [...naoClass.entries()]
    .map(([ch, valor]) => { const [referencia, categoria] = ch.split('|'); return { referencia, categoria, valor: r2(valor) }; })
    .sort((a, b) => b.valor - a.valor);
  return out;
}

// ---------- Custos reais de cada pedido nos marketplaces ----------
async function mlFetch(path, token) {
  const resp = await fetch(`https://api.mercadolibre.com${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!resp.ok) throw new Error(`Erro ML ${path} (${resp.status})`);
  return resp.json();
}

/** ML: comissão = Σ sale_fee × quantidade; frete = custo do vendedor no envio. */
function custosDoPedidoMl(pedido, custosEnvio) {
  const comissao = (pedido.order_items || []).reduce((s, it) => s + num(it.sale_fee) * (num(it.quantity) || 1), 0);
  const remetente = custosEnvio && Array.isArray(custosEnvio.senders) ? custosEnvio.senders[0] : null;
  const frete = remetente ? Math.max(0, num(remetente.cost)) : 0;
  return { comissao: r2(comissao), frete: r2(frete), recebido: null, aprovado_ts: aprovacaoMl(pedido), detalhe: detalheMl(pedido, custosEnvio) };
}

/** Data de aprovação do pagamento (ML): 1º pagamento aprovado; senão, data de fechamento. */
function aprovacaoMl(pedido) {
  const datas = (pedido.payments || [])
    .filter((p) => p && p.status === 'approved' && p.date_approved)
    .map((p) => Date.parse(p.date_approved)).filter(Number.isFinite);
  if (datas.length) return Math.min(...datas);
  const fechado = Date.parse(pedido.date_closed || '');
  return Number.isFinite(fechado) ? fechado : null;
}

/** Detalhe para as janelas de comissão/frete (só os campos que a tela mostra). */
function detalheMl(pedido, custosEnvio) {
  const itens = (pedido.order_items || []).map((it) => ({
    titulo: (it.item && it.item.title) || null,
    qtd: num(it.quantity) || 1,
    preco: num(it.unit_price),
    tarifa: num(it.sale_fee),
    tipo: it.listing_type_id || null,
  }));
  const rem = custosEnvio && Array.isArray(custosEnvio.senders) ? custosEnvio.senders[0] : null;
  const envio = custosEnvio ? {
    total: typeof custosEnvio.gross_amount === 'number' ? r2(custosEnvio.gross_amount) : null,
    comprador: custosEnvio.receiver && typeof custosEnvio.receiver.cost === 'number' ? r2(custosEnvio.receiver.cost) : null,
    vendedor: rem ? r2(Math.max(0, num(rem.cost))) : 0,
    desconto: rem && Array.isArray(rem.discounts) ? r2(rem.discounts.reduce((s, d) => s + num(d.promoted_amount), 0)) : 0,
  } : null;
  return { mk: 'ml', itens, envio };
}

async function buscarCustosMl(conta, orderId, shipmentId) {
  const token = await getMLAccessToken(conta);
  const pedido = await mlFetch(`/orders/${orderId}`, token);
  const shipId = shipmentId || (pedido.shipping && pedido.shipping.id);
  const custosEnvio = shipId ? await mlFetch(`/shipments/${shipId}/costs`, token) : null;
  return custosDoPedidoMl(pedido, custosEnvio);
}

/** Shopee: tudo vem do detalhe do repasse (escrow). */
function custosDoEscrowShopee(inc) {
  const comissao = num(inc.commission_fee) + num(inc.service_fee) + num(inc.seller_transaction_fee) + num(inc.order_ams_commission_fee);
  let frete;
  if (typeof inc.final_shipping_fee === 'number') frete = Math.max(0, -inc.final_shipping_fee);
  else frete = Math.max(0, num(inc.actual_shipping_fee) - num(inc.shopee_shipping_rebate) - num(inc.buyer_paid_shipping_fee));
  const campos = ['commission_fee', 'service_fee', 'seller_transaction_fee', 'order_ams_commission_fee',
    'actual_shipping_fee', 'shopee_shipping_rebate', 'buyer_paid_shipping_fee', 'final_shipping_fee',
    'reverse_shipping_fee', 'escrow_amount'];
  const detalhe = { mk: 'shopee' };
  campos.forEach((c) => { if (typeof inc[c] === 'number') detalhe[c] = r2(inc[c]); });
  return { comissao: r2(comissao), frete: r2(frete), recebido: typeof inc.escrow_amount === 'number' ? r2(inc.escrow_amount) : null, detalhe };
}

/**
 * Shopee: data do pagamento (pay_time) de vários pedidos numa chamada só
 * (get_order_detail aceita até 50). O escrow não traz essa data.
 */
async function buscarPagamentoShopee(loja, orderSns) {
  const out = new Map();
  for (let i = 0; i < orderSns.length; i += 50) {
    const lote = orderSns.slice(i, i + 50);
    const d = await shopeeGet(loja, '/api/v2/order/get_order_detail', {
      order_sn_list: lote.join(','),
      response_optional_fields: 'pay_time',
    });
    ((d && d.response && d.response.order_list) || []).forEach((o) => {
      if (o && o.pay_time) out.set(String(o.order_sn), Number(o.pay_time) * 1000);
    });
  }
  return out;
}

async function buscarCustosShopee(loja, orderSn) {
  const d = await shopeeGet(loja, '/api/v2/payment/get_escrow_detail', { order_sn: orderSn });
  const inc = d && d.response && d.response.order_income;
  if (!inc) throw new Error(`Shopee sem order_income (${(d && (d.error || d.message)) || 'resposta vazia'})`);
  return custosDoEscrowShopee(inc);
}

// ---------- Preenchimento pela coleta (api/collect.js) ----------
const DIAS_JANELA = 35; // Ricardo, 18/12/2026: o mês inteiro se completa sozinho (era 7)
const IDADE_MINIMA_MS = 2 * 60 * 60 * 1000; // frete do ML pode mudar logo depois da venda
const NOVA_TENTATIVA_MS = 6 * 60 * 60 * 1000; // pedido que falhou: tenta de novo depois de 6h

/** Pedidos dos últimos dias ainda sem custos gravados (mais recentes primeiro). */
async function listarSemCustos(marketplace, limite, db = getDb()) {
  await garantirTabelaLucro(db);
  const agora = Date.now();
  const rs = await db.execute({
    sql: `SELECT h.id_unico, h.marketplace, h.conta, h.order_id, h.shipment_id, h.date_created_ts
          FROM historico_todos h
          LEFT JOIN lucro_pedido l ON l.id_unico = h.id_unico
          WHERE h.date_created_ts >= ? AND h.date_created_ts <= ?
            AND h.marketplace = ?
            AND (l.id_unico IS NULL OR (l.erro IS NOT NULL AND l.atualizado_ts < ?)
                 OR (l.erro IS NULL AND l.detalhe IS NULL))
            AND COALESCE(h.cancelado, 0) = 0
            AND (h.categoria IS NULL OR h.categoria <> 'cancelado')
          ORDER BY (l.id_unico IS NULL) DESC, h.date_created_ts DESC
          LIMIT ?`,
    args: [agora - DIAS_JANELA * 24 * 60 * 60 * 1000, agora - IDADE_MINIMA_MS, marketplace, agora - NOVA_TENTATIVA_MS, limite],
  });
  return rs.rows;
}

async function gravarCustos(linhas, db = getDb()) {
  if (!linhas.length) return;
  const agora = Date.now();
  await db.batch(linhas.map((l) => ({
    sql: `INSERT OR REPLACE INTO lucro_pedido
          (id_unico, marketplace, conta, order_id, date_created_ts, comissao, frete, recebido, erro, atualizado_ts, aprovado_ts, detalhe)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [l.id_unico, l.marketplace, l.conta, String(l.order_id), l.date_created_ts,
      l.comissao ?? null, l.frete ?? null, l.recebido ?? null, l.erro || null, agora,
      l.aprovado_ts ?? null, l.detalhe ? JSON.stringify(l.detalhe) : null],
  })), 'write');
}

/**
 * Busca e grava comissão/frete de pedidos novos, com teto de tempo por
 * marketplace. Pedido que falha fica gravado com `erro` e só é tentado de novo
 * depois de 6h (não trava a fila); a tela mostra como "custos pendentes".
 */
async function preencherCustosPedidos({ tempoMaxMs = 4000, concorrencia = 4, db = getDb() } = {}) {
  const resumo = { mercado_livre: 0, shopee: 0, erros: 0 };
  for (const mk of ['mercado_livre', 'shopee']) {
    const pendentes = await listarSemCustos(mk, 60, db);
    await processarPendentes(mk, pendentes, resumo, { tempoMaxMs, concorrencia, db });
  }
  return resumo;
}

/** Busca e grava comissão/frete de uma lista de pedidos de um marketplace. */
async function processarPendentes(mk, pendentes, resumo, { tempoMaxMs, concorrencia, db }) {
  const buscar = mk === 'mercado_livre'
    ? (p) => buscarCustosMl(p.conta, p.order_id, p.shipment_id)
    : (p) => buscarCustosShopee(p.conta, String(p.order_id));
  const inicio = Date.now();
  // Shopee: data do pagamento em lote (1 chamada a cada 50 pedidos, por loja).
  const pagamentos = new Map();
  if (mk === 'shopee' && pendentes.length) {
    const porLoja = {};
    pendentes.forEach((p) => { (porLoja[p.conta] = porLoja[p.conta] || []).push(String(p.order_id)); });
    for (const [loja, sns] of Object.entries(porLoja)) {
      try { (await buscarPagamentoShopee(loja, sns)).forEach((v, k) => pagamentos.set(k, v)); } catch (_) { /* sem data: tela usa a do pedido */ }
    }
  }
  for (let i = 0; i < pendentes.length; i += concorrencia) {
    if (Date.now() - inicio >= tempoMaxMs) break;
    const lote = pendentes.slice(i, i + concorrencia);
    const resultados = await Promise.all(lote.map(async (p) => {
      try {
        const r = await buscar(p);
        if (mk === 'shopee') r.aprovado_ts = pagamentos.get(String(p.order_id)) || null;
        return { ...p, ...r };
      } catch (err) {
        resumo.erros += 1;
        return { ...p, erro: String(err.message || err).slice(0, 200) };
      }
    }));
    await gravarCustos(resultados, db);
    resumo[mk] += resultados.length;
    resultados.filter((r) => r.erro).forEach((r) => { (resumo.falhas = resumo.falhas || []).push({ id: r.id_unico, erro: r.erro }); });
  }
}

/**
 * Botão "Buscar agora" dos Relatórios: busca comissão/frete das vendas pedidas
 * (no máximo MAX_SOB_DEMANDA por clique, teto de tempo), sem esperar a coleta.
 */
const MAX_SOB_DEMANDA = 40;
async function preencherCustosDe(ids, { tempoMaxMs = 8000, concorrencia = 4, db = getDb() } = {}) {
  await garantirTabelaLucro(db);
  const validos = [...new Set((ids || []).map(String))]
    .filter((id) => /^(mercado_livre|shopee):[A-Za-z0-9_-]{1,40}$/.test(id))
    .slice(0, MAX_SOB_DEMANDA);
  const resumo = { mercado_livre: 0, shopee: 0, erros: 0, pedidos: validos.length };
  if (!validos.length) return resumo;
  const rs = await db.execute({
    sql: `SELECT id_unico, marketplace, conta, order_id, shipment_id, date_created_ts FROM historico_todos
          WHERE id_unico IN (${validos.map(() => '?').join(',')})`,
    args: validos,
  });
  const fim = Date.now() + tempoMaxMs;
  for (const mk of ['mercado_livre', 'shopee']) {
    const lista = rs.rows.filter((r) => r.marketplace === mk);
    const resta = fim - Date.now();
    if (!lista.length || resta <= 0) continue;
    await processarPendentes(mk, lista, resumo, { tempoMaxMs: resta, concorrencia, db });
  }
  return resumo;
}

module.exports = {
  IMPOSTO_PCT,
  garantirTabelaLucro,
  classificarLancamento,
  somarCustosDoFechamento,
  custosDoPedidoMl,
  custosDoEscrowShopee,
  preencherCustosPedidos,
  preencherCustosDe,
  MAX_SOB_DEMANDA,
};
