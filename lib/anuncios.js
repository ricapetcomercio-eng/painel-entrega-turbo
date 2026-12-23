// lib/anuncios.js
// Anúncios ativos do Mercado Livre e da Shopee (Ricapet e Thapets), para a
// tela Relatórios > Lucratividade (cópia do Seconds, pedido do Ricardo).
//
// Busca 1 vez por dia cada combinação marketplace × conta, em partes: a
// coleta (api/collect.js) chama `sincronizarAnuncios` a cada 10 min com teto
// de tempo; cada chamada avança uma combinação do ponto em que parou (estado
// em kv `entrega_turbo:anuncios_sync`). Quando uma combinação termina, os
// anúncios que não apareceram na passada do dia são apagados da tabela.
//
// Por anúncio (e variação, quando tem SKU próprio) guarda preço atual e o custo
// unitário cobrado pelo marketplace:
//   ML     comissão e T.O. (taxa fixa) de /sites/MLB/listing_prices (1 chamada
//          por combinação preço × tipo × categoria, reaproveitada na rodada);
//          frete = custo do frete grátis para o vendedor
//          (/users/{id}/shipping_options/free, 1 chamada por anúncio com frete
//          grátis).
//   Shopee a API não informa comissão nem frete por anúncio: a tela estima pela
//          média real das vendas Shopee da loja (lucro_pedido), marcada como
//          estimada.
// Campos das respostas ainda NÃO conferidos com resposta real de produção:
// conferir alguns anúncios com o Seconds/marketplace antes de confiar.

const { getDb } = require('./db');
const { kvGet, kvSet } = require('./kv');
const { getMLAccessToken } = require('./mlAuth');
const { shopeeGet } = require('./shopeeAuth');

const SELLER_IDS = { ricapet: '736787693', thapets: '1139210125' };
const COMBINACOES = [
  ['mercado_livre', 'ricapet'], ['mercado_livre', 'thapets'],
  ['shopee', 'ricapet'], ['shopee', 'thapets'],
];
const CHAVE_ESTADO = 'entrega_turbo:anuncios_sync';

const SQL_TABELA = [
  `CREATE TABLE IF NOT EXISTS anuncio (
    id_unico TEXT PRIMARY KEY,
    marketplace TEXT NOT NULL,
    conta TEXT NOT NULL,
    item_id TEXT NOT NULL,
    variacao_id TEXT,
    titulo TEXT,
    variacao TEXT,
    sku TEXT,
    preco REAL,
    status TEXT,
    tipo TEXT,
    logistica TEXT,
    frete_gratis INTEGER,
    comissao REAL,
    taxa_fixa REAL,
    frete REAL,
    estoque REAL,
    vendidos REAL,
    link TEXT,
    imagem TEXT,
    dia_sync TEXT,
    atualizado_ts INTEGER,
    erro TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS idx_anuncio_conta ON anuncio(marketplace, conta)',
];

let _ok = false;
async function garantirTabelaAnuncios(db = getDb()) {
  if (_ok) return;
  for (const sql of SQL_TABELA) await db.execute(sql);
  // Estoque no armazém da Shopee (Full), usado por lib/fullApi.js.
  const cols = await db.execute('PRAGMA table_info(anuncio)');
  if (!cols.rows.some((c) => c.name === 'estoque_full')) {
    try { await db.execute('ALTER TABLE anuncio ADD COLUMN estoque_full REAL'); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
  }
  _ok = true;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null));
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);

function hojeSP() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}

// ---------------- Mercado Livre ----------------
async function mlGet(path, token) {
  const resp = await fetch(`https://api.mercadolibre.com${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!resp.ok) throw new Error(`Erro ML ${path.split('?')[0]} (${resp.status})`);
  return resp.json();
}

const CAMPOS_ITEM = ['id', 'title', 'price', 'listing_type_id', 'category_id', 'status', 'shipping', 'variations', 'attributes', 'seller_custom_field', 'available_quantity', 'sold_quantity', 'permalink', 'thumbnail']
  .map((c) => `body.${c}`).join(',');

function skuDosAtributos(attrs) {
  const a = (attrs || []).find((x) => x && x.id === 'SELLER_SKU');
  return a ? (a.value_name || null) : null;
}

/** Um anúncio ML vira 1 linha, ou 1 por variação quando as variações têm SKU. */
function linhasDoItemMl(conta, item) {
  const logistica = item.shipping && item.shipping.logistic_type ? item.shipping.logistic_type : null;
  const freteGratis = !!(item.shipping && item.shipping.free_shipping);
  const base = {
    marketplace: 'mercado_livre', conta, item_id: String(item.id), titulo: item.title || null,
    status: item.status || null, tipo: item.listing_type_id || null, categoria: item.category_id || null,
    logistica, frete_gratis: freteGratis, link: item.permalink || null, imagem: item.thumbnail || null,
    vendidos: num(item.sold_quantity),
  };
  const skuItem = skuDosAtributos(item.attributes) || item.seller_custom_field || null;
  const variacoes = Array.isArray(item.variations) ? item.variations : [];
  const comSku = variacoes.filter((v) => skuDosAtributos(v.attributes) || v.seller_custom_field);
  if (comSku.length) {
    return comSku.map((v) => ({
      ...base,
      variacao_id: String(v.id),
      variacao: (v.attribute_combinations || []).map((c) => c.value_name).filter(Boolean).join(' / ') || null,
      sku: skuDosAtributos(v.attributes) || v.seller_custom_field || null,
      preco: num(v.price) != null ? num(v.price) : num(item.price),
      estoque: num(v.available_quantity),
      vendidos: num(v.sold_quantity) != null ? num(v.sold_quantity) : base.vendidos,
    }));
  }
  return [{ ...base, variacao_id: null, variacao: null, sku: skuItem, preco: num(item.price), estoque: num(item.available_quantity) }];
}

async function taxasMl(token, cache, preco, tipo, categoria) {
  const chave = `${preco}|${tipo}|${categoria}`;
  if (!cache.has(chave)) {
    cache.set(chave, (async () => {
      const d = await mlGet(`/sites/MLB/listing_prices?price=${encodeURIComponent(preco)}&listing_type_id=${encodeURIComponent(tipo)}&category_id=${encodeURIComponent(categoria)}`, token);
      const o = Array.isArray(d) ? d[0] : d;
      const total = num(o && o.sale_fee_amount) || 0;
      const fixa = num(o && o.sale_fee_details && o.sale_fee_details.fixed_fee) || 0;
      return { comissao: r2(total - fixa), taxa_fixa: r2(fixa) };
    })());
  }
  return cache.get(chave);
}

async function freteMl(token, conta, itemId) {
  const d = await mlGet(`/users/${SELLER_IDS[conta]}/shipping_options/free?item_id=${itemId}`, token);
  const c = d && d.coverage && d.coverage.all_country;
  return c ? r2(num(c.list_cost) || 0) : null;
}

async function listarIdsMl(token, conta, estado, fim) {
  while (Date.now() < fim) {
    const scroll = estado.scroll_id ? `&scroll_id=${encodeURIComponent(estado.scroll_id)}` : '';
    const d = await mlGet(`/users/${SELLER_IDS[conta]}/items/search?status=active&search_type=scan&limit=100${scroll}`, token);
    const ids = d.results || [];
    estado.scroll_id = d.scroll_id || null;
    estado.ids.push(...ids.map(String));
    if (!ids.length || !estado.scroll_id) { estado.fase = 'detalhar'; estado.scroll_id = null; estado.ids = [...new Set(estado.ids)]; return; }
  }
}

async function detalharMl(token, conta, estado, fim, db, dia) {
  const cache = new Map();
  while (estado.pos < estado.ids.length && Date.now() < fim) {
    const lote = estado.ids.slice(estado.pos, estado.pos + 20);
    const data = await mlGet(`/items/bulk?ids=${lote.join(',')}&attributes=${CAMPOS_ITEM}`, token);
    const itens = (Array.isArray(data) ? data : [])
      .filter((e) => e && (e.status_code == null || Number(e.status_code) === 200) && e.body && e.body.id)
      .map((e) => e.body);
    const linhas = [];
    await Promise.all(itens.map(async (item) => {
      const ls = linhasDoItemMl(conta, item);
      let frete = null; let erroFrete = null;
      if (ls[0].frete_gratis) { try { frete = await freteMl(token, conta, item.id); } catch (e) { erroFrete = e.message; } } else frete = 0;
      for (const l of ls) {
        let taxas = { comissao: null, taxa_fixa: null }; let erro = erroFrete;
        try { if (l.preco != null && l.tipo && l.categoria) taxas = await taxasMl(token, cache, l.preco, l.tipo, l.categoria); } catch (e) { erro = e.message; }
        linhas.push({ ...l, ...taxas, frete, erro });
      }
    }));
    await gravarLinhas(db, linhas, dia);
    estado.pos += lote.length;
    estado.gravados = (estado.gravados || 0) + linhas.length;
  }
  if (estado.pos >= estado.ids.length) estado.fase = 'fechar';
}

// ---------------- Shopee ----------------
/** Peças no armazém da Shopee; null quando a resposta não traz esse campo. */
function fullShopee(info) {
  const lista = info && info.shopee_stock;
  return Array.isArray(lista) ? lista.reduce((s, l) => s + (num(l && l.stock) || 0), 0) : null;
}
function precoShopee(info) {
  const p = Array.isArray(info) ? info[0] : info;
  return p ? (num(p.current_price) != null ? num(p.current_price) : num(p.original_price)) : null;
}

async function listarIdsShopee(loja, estado, fim) {
  while (Date.now() < fim) {
    const d = await shopeeGet(loja, '/api/v2/product/get_item_list', { offset: estado.offset || 0, page_size: 100, item_status: 'NORMAL' });
    const r = d.response || {};
    estado.ids.push(...(r.item || []).map((i) => String(i.item_id)));
    if (!r.has_next_page) { estado.fase = 'detalhar'; estado.ids = [...new Set(estado.ids)]; return; }
    estado.offset = r.next_offset;
  }
}

async function detalharShopee(loja, estado, fim, db, dia) {
  while (estado.pos < estado.ids.length && Date.now() < fim) {
    const lote = estado.ids.slice(estado.pos, estado.pos + 50);
    const d = await shopeeGet(loja, '/api/v2/product/get_item_base_info', { item_id_list: lote.join(',') });
    const itens = (d.response && d.response.item_list) || [];
    const linhas = [];
    for (const it of itens) {
      const base = {
        marketplace: 'shopee', conta: loja, item_id: String(it.item_id), titulo: it.item_name || null,
        status: it.item_status || null, tipo: null, logistica: null, frete_gratis: null,
        comissao: null, taxa_fixa: null, frete: null, link: null,
        imagem: it.image && Array.isArray(it.image.image_url_list) ? it.image.image_url_list[0] || null : null,
        vendidos: null,
      };
      if (!it.has_model) {
        const estoque = it.stock_info_v2 && it.stock_info_v2.summary_info ? num(it.stock_info_v2.summary_info.total_available_stock) : null;
        linhas.push({ ...base, variacao_id: null, variacao: null, sku: it.item_sku || null, preco: precoShopee(it.price_info), estoque, estoque_full: fullShopee(it.stock_info_v2), erro: null });
        continue;
      }
      try {
        const m = await shopeeGet(loja, '/api/v2/product/get_model_list', { item_id: it.item_id });
        const resp = m.response || {};
        const tiers = resp.tier_variation || [];
        for (const mod of resp.model || []) {
          const nome = (mod.tier_index || []).map((ix, t) => (tiers[t] && tiers[t].option_list && tiers[t].option_list[ix] ? tiers[t].option_list[ix].option : null)).filter(Boolean).join(' / ');
          const estoque = mod.stock_info_v2 && mod.stock_info_v2.summary_info ? num(mod.stock_info_v2.summary_info.total_available_stock) : null;
          linhas.push({ ...base, variacao_id: String(mod.model_id), variacao: nome || null, sku: mod.model_sku || it.item_sku || null, preco: precoShopee(mod.price_info), estoque, estoque_full: fullShopee(mod.stock_info_v2), erro: null });
        }
      } catch (e) {
        linhas.push({ ...base, variacao_id: null, variacao: null, sku: it.item_sku || null, preco: null, estoque: null, erro: e.message });
      }
    }
    await gravarLinhas(db, linhas, dia);
    estado.pos += lote.length;
    estado.gravados = (estado.gravados || 0) + linhas.length;
  }
  if (estado.pos >= estado.ids.length) estado.fase = 'fechar';
}

// ---------------- Gravação ----------------
async function gravarLinhas(db, linhas, dia) {
  if (!linhas.length) return;
  const agora = Date.now();
  await db.batch(linhas.map((l) => ({
    sql: `INSERT OR REPLACE INTO anuncio (id_unico, marketplace, conta, item_id, variacao_id, titulo, variacao, sku, preco, status, tipo, logistica,
          frete_gratis, comissao, taxa_fixa, frete, estoque, vendidos, link, imagem, dia_sync, atualizado_ts, erro, estoque_full)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      `${l.marketplace}:${l.conta}:${l.item_id}:${l.variacao_id || '-'}`, l.marketplace, l.conta, l.item_id, l.variacao_id, l.titulo, l.variacao,
      l.sku, l.preco, l.status, l.tipo, l.logistica, l.frete_gratis == null ? null : (l.frete_gratis ? 1 : 0),
      l.comissao, l.taxa_fixa, l.frete, l.estoque, l.vendidos, l.link, l.imagem, dia, agora, l.erro || null, l.estoque_full == null ? null : l.estoque_full,
    ],
  })), 'write');
}

/**
 * Avança a busca diária dos anúncios (uma combinação por vez, até `tempoMaxMs`).
 * Devolve um resumo para o log da coleta; nada a fazer = { pronto: true }.
 */
async function sincronizarAnuncios({ tempoMaxMs = 8000, db = getDb(), tentarDeNovo = false } = {}) {
  await garantirTabelaAnuncios(db);
  const dia = hojeSP();
  const fim = Date.now() + tempoMaxMs;
  let estado = (await kvGet(CHAVE_ESTADO)) || {};
  if (estado.dia !== dia) estado = { dia, contas: {} };
  const resumo = { dia, passos: [] };
  // Botão "Buscar agora" dos Relatórios: combinação que parou em "erro" hoje
  // volta a ser tentada (a coleta automática não tenta de novo até amanhã).
  if (tentarDeNovo) {
    Object.values(estado.contas).forEach((st) => { if (st.fase === 'erro') { st.fase = 'listar'; st.ids = []; st.pos = 0; st.tentativas = 0; } });
  }

  for (const [mkt, conta] of COMBINACOES) {
    if (Date.now() >= fim) break;
    const chave = `${mkt}_${conta}`;
    const st = estado.contas[chave] || (estado.contas[chave] = { fase: 'listar', ids: [], pos: 0 });
    if (st.fase === 'pronto' || st.fase === 'erro') continue;
    try {
      if (mkt === 'mercado_livre') {
        const token = await getMLAccessToken(conta);
        if (st.fase === 'listar') await listarIdsMl(token, conta, st, fim);
        if (st.fase === 'detalhar') await detalharMl(token, conta, st, fim, db, dia);
      } else {
        if (st.fase === 'listar') await listarIdsShopee(conta, st, fim);
        if (st.fase === 'detalhar') await detalharShopee(conta, st, fim, db, dia);
      }
      if (st.fase === 'fechar') {
        // Só apaga o que sumiu se a passada do dia achou anúncios (evita
        // esvaziar a tela por uma resposta vazia da API).
        if (st.ids.length) {
          await db.execute({ sql: 'DELETE FROM anuncio WHERE marketplace = ? AND conta = ? AND (dia_sync IS NULL OR dia_sync <> ?)', args: [mkt, conta, dia] });
        }
        st.fase = 'pronto'; st.total = st.ids.length; st.ids = []; st.terminou_em = new Date().toISOString();
      }
    } catch (e) {
      st.tentativas = (st.tentativas || 0) + 1;
      st.ultimo_erro = e.message;
      if (st.tentativas >= 5) { st.fase = 'erro'; st.ids = []; }
      resumo.passos.push({ chave, erro: e.message });
    }
    resumo.passos.push({ chave, fase: st.fase, pos: st.pos, total: st.total || st.ids.length });
    break; // uma combinação por rodada
  }
  await kvSet(CHAVE_ESTADO, estado);
  resumo.pronto = COMBINACOES.every(([m, c]) => ['pronto', 'erro'].includes((estado.contas[`${m}_${c}`] || {}).fase));
  return resumo;
}

/** Resumo do estado da busca para a tela (sem a lista de ids). */
async function lerEstadoSync() {
  const e = (await kvGet(CHAVE_ESTADO)) || {};
  const contas = {};
  Object.entries(e.contas || {}).forEach(([k, v]) => {
    contas[k] = { fase: v.fase, pos: v.pos || 0, total: v.total || (v.ids ? v.ids.length : 0), terminou_em: v.terminou_em || null, ultimo_erro: v.ultimo_erro || null };
  });
  return { dia: e.dia || null, contas };
}

async function listarAnuncios(db = getDb()) {
  await garantirTabelaAnuncios(db);
  const rs = await db.execute('SELECT * FROM anuncio');
  return rs.rows.map((r) => ({
    marketplace: r.marketplace, conta: r.conta, item_id: r.item_id, variacao_id: r.variacao_id, titulo: r.titulo, variacao: r.variacao,
    sku: r.sku, preco: r.preco, status: r.status, tipo: r.tipo, logistica: r.logistica,
    frete_gratis: r.frete_gratis == null ? null : Number(r.frete_gratis) === 1,
    comissao: r.comissao, taxa_fixa: r.taxa_fixa, frete: r.frete, estoque: r.estoque, vendidos: r.vendidos,
    link: r.link, imagem: r.imagem, dia_sync: r.dia_sync, erro: r.erro,
  }));
}

module.exports = { sincronizarAnuncios, lerEstadoSync, listarAnuncios, garantirTabelaAnuncios, linhasDoItemMl, fullShopee };
