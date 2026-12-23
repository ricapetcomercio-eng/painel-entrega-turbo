// lib/fullApi.js
// Estoque no Full direto da API, 1x por dia (pedido do Ricardo, 22/12/2026),
// para a tela Meu Estoque não depender do relatório enviado à mão.
//
// Mercado Livre: anúncios em fulfillment da conta → inventory_id de cada
// anúncio/variação → /inventories/{id}/stock/fulfillment (1 chamada por
// inventory_id). Conta "disponível" + "em transferência", mesma soma do
// relatório do fechamento (Aptas para venda + Em transferência).
// Shopee: sem chamada nova. lib/anuncios.js já lê todo dia o estoque de cada
// anúncio; quando a resposta traz `shopee_stock` (estoque no armazém da
// Shopee), ele fica em anuncio.estoque_full. Campo ainda NÃO conferido com
// resposta real: se não vier, continua valendo o relatório enviado na tela.
//
// Roda em partes dentro da coleta (teto de tempo), com o estado em kv. Só
// publica uma conta quando ela termina: até lá vale a foto anterior.

const { getDb } = require('./db');
const { kvGet, kvSet } = require('./kv');
const { getMLAccessToken } = require('./mlAuth');
const { garantirTabelaAnuncios } = require('./anuncios');
const { buscarProdutoPorSku, NAO_MAPEADO } = require('./tabelaProdutos');

const SELLER_IDS = { ricapet: '736787693', thapets: '1139210125' };
const CONTAS = Object.keys(SELLER_IDS);
const CHAVE_ESTADO = 'entrega_turbo:full_api_estado';
const CHAVE_DADOS = 'entrega_turbo:full_api';
const MAX_TENTATIVAS = 5;
const PARALELO = 4;

const hojeSP = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());

async function mlGet(path, token) {
  const resp = await fetch(`https://api.mercadolibre.com${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(6000) });
  if (!resp.ok) { const e = new Error(`Erro ML ${path.split('?')[0].replace(/\d{5,}/g, '…')} (${resp.status})`); e.status = resp.status; throw e; }
  return resp.json();
}

const skuDe = (o) => {
  const a = (o.attributes || []).find((x) => x && x.id === 'SELLER_SKU');
  return (a && a.value_name) || o.seller_custom_field || null;
};

/** [inventory_id, sku] de um anúncio em fulfillment (1 por variação, quando tem). */
function inventariosDoItem(item) {
  if (!item || !item.shipping || item.shipping.logistic_type !== 'fulfillment') return [];
  const variacoes = (item.variations || []).filter((v) => v && v.inventory_id);
  if (variacoes.length) return variacoes.map((v) => [v.inventory_id, skuDe(v) || skuDe(item)]);
  return item.inventory_id ? [[item.inventory_id, skuDe(item)]] : [];
}

/** Peças no Full de uma resposta de estoque: disponíveis + em transferência. */
function pecasNoFull(r) {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  if (!r || r.available_quantity == null) throw new Error('Resposta de estoque sem quantidade.');
  const transferencia = (r.not_available_detail || []).filter((d) => d && d.status === 'transfer').reduce((s, d) => s + n(d.quantity), 0);
  return n(r.available_quantity) + transferencia;
}

/** Junta por SKU e separa o que não está na planilha de produtos. */
function montarItens(linhas) {
  const itens = new Map();
  let semProduto = 0;
  linhas.forEach(({ sku, qtd, em }) => {
    const info = buscarProdutoPorSku(sku);
    if (info === NAO_MAPEADO) { semProduto += qtd; return; }
    const pecas = qtd * (Number(info.unidades) >= 1 ? Number(info.unidades) : 1);
    const k = String(sku).trim();
    const i = itens.get(k) || { sku: k, produto: info.produto, cor: info.cor, tamanho: info.tamanho, qtd: 0, em };
    i.qtd += pecas;
    if (em > i.em) i.em = em;
    itens.set(k, i);
  });
  return { itens: [...itens.values()], sem_produto: semProduto };
}

async function avancarMl(conta, st, fim) {
  const token = await getMLAccessToken(conta);
  while (st.fase === 'listar' && Date.now() < fim) {
    const scroll = st.scroll ? `&scroll_id=${encodeURIComponent(st.scroll)}` : '';
    const d = await mlGet(`/users/${SELLER_IDS[conta]}/items/search?logistic_type=fulfillment&search_type=scan&limit=100${scroll}`, token);
    const ids = (d.results || []).map(String);
    st.ids.push(...ids);
    st.scroll = d.scroll_id || null;
    if (!ids.length || !st.scroll) { st.fase = 'detalhar'; st.ids = [...new Set(st.ids)]; st.scroll = null; }
  }
  while (st.fase === 'detalhar' && Date.now() < fim) {
    const lote = st.ids.slice(st.pos, st.pos + 20);
    if (lote.length) {
      const data = await mlGet(`/items/bulk?ids=${lote.join(',')}&attributes=${['id', 'inventory_id', 'shipping', 'variations', 'attributes', 'seller_custom_field'].map((c) => 'body.' + c).join(',')}`, token);
      const itens = (Array.isArray(data) ? data : []).filter((e) => e && e.body && e.body.id).map((e) => e.body);
      // O mesmo inventory_id aparece em mais de um anúncio: conta uma vez só.
      itens.flatMap(inventariosDoItem).forEach(([inv, sku]) => { if (!st.inv[inv]) st.inv[inv] = sku || ''; });
      st.pos += lote.length;
    }
    if (st.pos >= st.ids.length) { st.fase = 'estoque'; st.ids = []; st.fila = Object.keys(st.inv); st.linhas = []; }
  }
  while (st.fase === 'estoque' && st.fila.length && Date.now() < fim) {
    const lote = st.fila.slice(0, PARALELO);
    const rs = await Promise.allSettled(lote.map((inv) => mlGet(`/inventories/${encodeURIComponent(inv)}/stock/fulfillment`, token).then((r) => ({ inv, qtd: pecasNoFull(r) }))));
    const em = new Date().toISOString();
    const voltar = [];
    rs.forEach((r, i) => {
      if (r.status === 'fulfilled') { if (r.value.qtd > 0) st.linhas.push({ sku: st.inv[r.value.inv], qtd: r.value.qtd, em }); return; }
      if (r.reason && r.reason.status === 404) return; // código sem estoque no Full
      voltar.push(lote[i]);
    });
    st.fila = [...st.fila.slice(lote.length), ...voltar];
    if (voltar.length === lote.length) throw rs.find((r) => r.status === 'rejected').reason;
    await new Promise((ok) => setTimeout(ok, 150));
  }
  if (st.fase === 'estoque' && !st.fila.length) st.fase = 'fechar';
}

async function lerShopee(db, conta) {
  await garantirTabelaAnuncios(db);
  const rs = await db.execute({ sql: 'SELECT sku, estoque_full, atualizado_ts FROM anuncio WHERE marketplace = ? AND conta = ?', args: ['shopee', conta] });
  return rs.rows.filter((r) => r.estoque_full != null).map((r) => ({ sku: r.sku, qtd: Number(r.estoque_full) || 0, em: new Date(Number(r.atualizado_ts)).toISOString() }));
}

async function publicar(marketplace, conta, linhas) {
  const dados = (await kvGet(CHAVE_DADOS)) || {};
  dados[marketplace] = dados[marketplace] || {};
  dados[marketplace][conta] = { em: new Date().toISOString(), ...montarItens(linhas) };
  await kvSet(CHAVE_DADOS, dados);
}

/** Avança a busca do dia. Terminada, não chama API nenhuma até amanhã. */
async function sincronizarFull({ tempoMaxMs = 8000, db = getDb() } = {}) {
  const dia = hojeSP();
  const fim = Date.now() + tempoMaxMs;
  let estado = await kvGet(CHAVE_ESTADO);
  if (!estado || estado.dia !== dia) estado = { dia, ml: {}, shopee: {} };
  const passos = [];
  let mudou = false;

  for (const conta of CONTAS) {
    const st = estado.ml[conta] || (estado.ml[conta] = { fase: 'listar', ids: [], pos: 0, inv: {} });
    if (st.fase === 'pronto' || st.fase === 'erro') continue;
    if (Date.now() >= fim) break;
    mudou = true;
    try {
      await avancarMl(conta, st, fim);
      if (st.fase === 'fechar') {
        const achados = Object.keys(st.inv).length;
        // Lista vazia não apaga a foto anterior: pode ser resposta ruim da API.
        if (achados) await publicar('mercado_livre', conta, st.linhas);
        estado.ml[conta] = { fase: 'pronto', codigos: achados };
      }
    } catch (e) {
      st.tentativas = (st.tentativas || 0) + 1;
      passos.push({ conta, erro: e.message });
      if (st.tentativas >= MAX_TENTATIVAS) estado.ml[conta] = { fase: 'erro', ultimo_erro: e.message };
    }
    passos.push({ conta, fase: estado.ml[conta].fase, codigos: estado.ml[conta].codigos, faltam: (estado.ml[conta].fila || []).length });
  }

  // Shopee: aproveita a passada diária dos anúncios, quando ela terminar hoje.
  if (CONTAS.some((c) => !estado.shopee[c])) {
    const anuncios = (await kvGet('entrega_turbo:anuncios_sync')) || {};
    for (const conta of CONTAS) {
      const a = (anuncios.contas || {})[`shopee_${conta}`];
      if (estado.shopee[conta] || anuncios.dia !== dia || !a || a.fase !== 'pronto') continue;
      const linhas = await lerShopee(db, conta);
      const total = linhas.reduce((s, l) => s + l.qtd, 0);
      if (total > 0) await publicar('shopee', conta, linhas);
      estado.shopee[conta] = { com_campo: linhas.length, pecas: total };
      passos.push({ conta, shopee: estado.shopee[conta] });
      mudou = true;
    }
  }
  if (mudou) await kvSet(CHAVE_ESTADO, estado);
  return { passos };
}

/**
 * Foto da API por marketplace, só quando as duas contas já têm uma:
 * { em, itens:[{sku, conta, produto, cor, tamanho, qtd, em}], sem_produto }.
 */
async function lerFullApi() {
  const dados = (await kvGet(CHAVE_DADOS)) || {};
  const saida = {};
  for (const mk of ['mercado_livre', 'shopee']) {
    const contas = dados[mk] || {};
    // Conta da Shopee sem Full não publica; no ML as duas são obrigatórias.
    const presentes = CONTAS.filter((c) => contas[c]);
    if (!presentes.length || (mk === 'mercado_livre' && presentes.length < CONTAS.length)) continue;
    saida[mk] = {
      origem: 'api',
      em: presentes.map((c) => contas[c].em).sort()[0],
      sem_produto: presentes.reduce((s, c) => s + (contas[c].sem_produto || 0), 0),
      itens: presentes.flatMap((c) => contas[c].itens.map((i) => ({ ...i, conta: c }))),
    };
  }
  return saida;
}

module.exports = { sincronizarFull, lerFullApi, inventariosDoItem, pecasNoFull, montarItens };
