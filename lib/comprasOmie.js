// lib/comprasOmie.js
// Tela "Compras" (public/compras.html), pedido do Ricardo em 24/12/2026: todas
// as compras de fornecedor de cada mês, de todos os anos, vindas do Omie. Só o
// Ricardo acessa (super_admin). Decisões dele no mesmo dia:
// - conta como compra só MERCADORIA E INSUMO: as Contas a Pagar do Omie das
//   categorias que ele marca na própria tela (kv entrega_turbo:compras_config);
// - o mês é o da DATA DA COMPRA (data de emissão do lançamento; sem ela, a de
//   entrada/registro; sem as duas, o vencimento). Compra parcelada entra
//   inteira no mês em que foi feita, porque todas as parcelas têm a mesma data;
// - Ricapet e Thapets somadas, com filtro para ver só uma.
//
// Busca SOB DEMANDA (botão "Buscar do Omie"), nunca na coleta automática:
// ListarContasPagar sem filtro de data (o filtro do Omie é pela data de
// alteração, ver lib/omieContasPagar.js), 500 por página, em partes de até 8s.
// Cada passada completa marca as linhas com a mesma `rodada`; no fim, apaga o
// que não apareceu (lançamento excluído no Omie). Título CANCELADO não entra.
// A tela lê só a tabela compra_omie.
// Campos do Omie (data_emissao, data_entrada, categorias[] do rateio) seguem a
// documentação e ainda NÃO foram conferidos com resposta real: `diagnostico`
// na resposta conta qual data e quantos rateios apareceram.

const { getDb } = require('./db');
const { kvGet, kvSet } = require('./kv');
const { mapaCategorias, CHAVE_CATEGORIAS } = require('./lucroOmie');
const { getOmieConfig, resolverNomeFornecedor, CONTAS } = require('./omieContasPagar');

const CHAVE_CONFIG = 'entrega_turbo:compras_config';
const CHAVE_SYNC = 'entrega_turbo:compras_sync';
const CHAVE_NOMES = 'entrega_turbo:omie_fornecedores_nomes'; // mesmo cache do Fluxo de Caixa
const POR_PAGINA = 500;
const MAX_PAGINAS = 100;
const STATUS_FORA = new Set(['CANCELADO']);
const r2 = (v) => Math.round(v * 100) / 100;
const num = (v) => { const n = typeof v === 'string' ? Number(v.replace(',', '.')) : Number(v); return Number.isFinite(n) ? n : 0; };
const diaOmie = (s) => { const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(String(s || '')); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };

let tabelaPronta = false;
async function garantirTabela(db) {
  if (tabelaPronta) return;
  await db.batch([
    `CREATE TABLE IF NOT EXISTS compra_omie (
      conta TEXT NOT NULL, codigo_lancamento TEXT NOT NULL, categoria TEXT NOT NULL,
      dia TEXT NOT NULL, campo_data TEXT, valor REAL NOT NULL,
      fornecedor_codigo TEXT, documento TEXT, parcela TEXT, status TEXT,
      rodada INTEGER NOT NULL, atualizado_em TEXT,
      PRIMARY KEY (conta, codigo_lancamento, categoria))`,
    'CREATE INDEX IF NOT EXISTS idx_compra_omie_dia ON compra_omie(dia)',
    'CREATE INDEX IF NOT EXISTS idx_compra_omie_forn ON compra_omie(conta, fornecedor_codigo)',
  ], 'write');
  tabelaPronta = true;
}

async function chamarOmie(caminho, call, param, { appKey, appSecret }) {
  const resp = await fetch(`https://app.omie.com/api/v1/${caminho}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ call, app_key: appKey, app_secret: appSecret, param: [param] }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.faultstring) {
    const msg = data.faultstring || `HTTP ${resp.status}`;
    if (/n[aã]o existem registros/i.test(msg)) return null;
    throw new Error(`Omie ${call} (${msg})`);
  }
  return data;
}

/** Linhas de um título: uma por categoria (rateio), com a data da compra. */
function linhasDoTitulo(t, diag) {
  if (STATUS_FORA.has(String(t.status_titulo || '').toUpperCase())) return [];
  const codigo = t.codigo_lancamento_omie != null ? String(t.codigo_lancamento_omie) : null;
  if (!codigo) return [];
  let dia = diaOmie(t.data_emissao); let campo = 'data_emissao';
  if (!dia) { dia = diaOmie(t.data_entrada); campo = 'data_entrada'; }
  if (!dia) { dia = diaOmie(t.data_vencimento); campo = 'data_vencimento'; }
  if (!dia) { diag.sem_data++; return []; }
  diag.por_campo[campo] = (diag.por_campo[campo] || 0) + 1;
  const total = num(t.valor_documento);
  const base = { codigo, dia, campo, fornecedor: t.codigo_cliente_fornecedor != null ? String(t.codigo_cliente_fornecedor) : null,
    documento: t.numero_documento || null, parcela: t.numero_parcela || null, status: t.status_titulo || null };
  const rateio = Array.isArray(t.categorias) ? t.categorias.filter((c) => c && c.codigo_categoria) : [];
  if (rateio.length > 1) {
    diag.com_rateio++;
    return rateio.map((c) => ({ ...base, categoria: String(c.codigo_categoria),
      valor: r2(c.valor != null ? num(c.valor) : total * num(c.percentual) / 100) }));
  }
  const cat = t.codigo_categoria || (rateio[0] && rateio[0].codigo_categoria) || '';
  return [{ ...base, categoria: String(cat || 'sem categoria'), valor: r2(total) }];
}

/**
 * Uma parte da busca de uma conta (até `tempoMaxMs`). Chamar de novo até
 * `pronto`. Etapas: páginas de ListarContasPagar → limpeza → nomes dos fornecedores.
 */
async function sincronizarCompras(conta, { tempoMaxMs = 8000, recomecar = false } = {}) {
  if (!CONTAS.includes(conta)) throw new Error('Conta inválida.');
  const db = getDb();
  await garantirTabela(db);
  const fim = Date.now() + tempoMaxMs;
  const cfg = getOmieConfig(conta);
  const todos = (await kvGet(CHAVE_SYNC)) || {};
  let st = todos[conta] || {};
  if (recomecar || !st.rodada || st.etapa === 'pronto') {
    st = { rodada: Date.now(), etapa: 'paginas', pagina: 1, total_paginas: null, titulos: 0, inicio: new Date().toISOString(),
      diagnostico: { por_campo: {}, com_rateio: 0, sem_data: 0 } };
    await mapaCategorias(conta, cfg); // atualiza os nomes das categorias (cache de 7 dias)
  }
  const salvar = async () => { todos[conta] = st; await kvSet(CHAVE_SYNC, todos); };

  while (st.etapa === 'paginas' && Date.now() < fim) {
    const data = await chamarOmie('financas/contapagar/', 'ListarContasPagar',
      { pagina: st.pagina, registros_por_pagina: POR_PAGINA, apenas_importado_api: 'N' }, cfg);
    const titulos = (data && data.conta_pagar_cadastro) || [];
    st.total_paginas = (data && data.total_de_paginas) || st.pagina;
    const agora = new Date().toISOString();
    const linhas = titulos.flatMap((t) => linhasDoTitulo(t, st.diagnostico));
    for (let i = 0; i < linhas.length; i += 200) {
      await db.batch(linhas.slice(i, i + 200).map((l) => ({
        sql: `INSERT INTO compra_omie (conta, codigo_lancamento, categoria, dia, campo_data, valor, fornecedor_codigo, documento, parcela, status, rodada, atualizado_em)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (conta, codigo_lancamento, categoria) DO UPDATE SET
                dia = excluded.dia, campo_data = excluded.campo_data, valor = excluded.valor,
                fornecedor_codigo = excluded.fornecedor_codigo, documento = excluded.documento,
                parcela = excluded.parcela, status = excluded.status, rodada = excluded.rodada,
                atualizado_em = excluded.atualizado_em`,
        args: [conta, l.codigo, l.categoria, l.dia, l.campo, l.valor, l.fornecedor, l.documento, l.parcela, l.status, st.rodada, agora],
      })), 'write');
    }
    st.titulos += titulos.length;
    if (!titulos.length || st.pagina >= st.total_paginas || st.pagina >= MAX_PAGINAS) {
      st.truncado = st.pagina >= MAX_PAGINAS && st.pagina < st.total_paginas;
      st.etapa = 'limpar';
    } else st.pagina++;
  }

  if (st.etapa === 'limpar') {
    // Só limpa depois de uma passada inteira: o que não apareceu foi excluído no Omie.
    if (!st.truncado) await db.execute({ sql: 'DELETE FROM compra_omie WHERE conta = ? AND rodada <> ?', args: [conta, st.rodada] });
    st.etapa = 'nomes';
  }

  if (st.etapa === 'nomes') {
    const chave = `${CHAVE_NOMES}:${conta}`;
    let cache = {};
    try { cache = (await kvGet(chave)) || {}; } catch (_) { cache = {}; }
    const rs = await db.execute({ sql: 'SELECT DISTINCT fornecedor_codigo AS c FROM compra_omie WHERE conta = ? AND fornecedor_codigo IS NOT NULL', args: [conta] });
    const falta = rs.rows.map((r) => r.c).filter((c) => !cache[c] || !cache[c].nome);
    st.falhas_nome = st.falhas_nome || [];
    const tentar = falta.filter((c) => !st.falhas_nome.includes(c));
    let novos = 0;
    for (const c of tentar) {
      if (Date.now() >= fim) break;
      const nome = await resolverNomeFornecedor(cfg.appKey, cfg.appSecret, c);
      if (nome) { cache[c] = { nome, em: Date.now() }; novos++; } else st.falhas_nome.push(c);
    }
    if (novos) { try { await kvSet(chave, cache); } catch (_) { /* cache é opcional */ } }
    st.nomes_faltando = falta.filter((c) => !cache[c]).length;
    if (!tentar.some((c) => !cache[c] && !st.falhas_nome.includes(c))) { st.etapa = 'pronto'; st.fim = new Date().toISOString(); }
  }

  await salvar();
  return { conta, etapa: st.etapa, pronto: st.etapa === 'pronto', pagina: st.pagina, total_paginas: st.total_paginas,
    titulos: st.titulos, nomes_faltando: st.nomes_faltando || 0, truncado: !!st.truncado, diagnostico: st.diagnostico };
}

/** Nomes das categorias por conta: { codigo: "Grupo › Categoria" }, só do cache. */
async function nomesCategorias() {
  const saida = {};
  for (const conta of CONTAS) {
    const cache = await kvGet(`${CHAVE_CATEGORIAS}:${conta}`).catch(() => null);
    const mapa = (cache && cache.mapa) || {};
    saida[conta] = Object.fromEntries(Object.entries(mapa).map(([cod, c]) =>
      [cod, c.grupo && c.grupo !== c.categoria ? `${c.grupo} › ${c.categoria}` : c.categoria || cod]));
  }
  return saida;
}

/** Totais por mês × conta × categoria, de todos os anos (a tela filtra e soma). */
async function resumoCompras() {
  const db = getDb();
  await garantirTabela(db);
  const [rs, config, sync, categorias] = await Promise.all([
    db.execute(`SELECT substr(dia, 1, 7) AS mes, conta, categoria, SUM(valor) AS valor, COUNT(DISTINCT codigo_lancamento) AS qtd
                FROM compra_omie GROUP BY 1, 2, 3`),
    kvGet(CHAVE_CONFIG), kvGet(CHAVE_SYNC), nomesCategorias(),
  ]);
  return {
    linhas: rs.rows.map((r) => [r.mes, r.conta, r.categoria, r2(Number(r.valor) || 0), Number(r.qtd) || 0]),
    categorias,
    config: { categorias: ((config && config.categorias) || []) },
    sync: Object.fromEntries(CONTAS.map((c) => [c, sync && sync[c] ? { etapa: sync[c].etapa, fim: sync[c].fim || null, inicio: sync[c].inicio || null, titulos: sync[c].titulos || 0, truncado: !!sync[c].truncado, diagnostico: sync[c].diagnostico || null } : null])),
  };
}

/** Lançamentos de um mês (AAAA-MM), com o nome do fornecedor do cache. */
async function comprasDoMes(mes) {
  if (!/^\d{4}-\d{2}$/.test(String(mes || ''))) throw new Error('Mês inválido.');
  const db = getDb();
  await garantirTabela(db);
  const [a, m] = mes.split('-').map(Number);
  const prox = new Date(Date.UTC(a, m, 1)).toISOString().slice(0, 7);
  const rs = await db.execute({ sql: 'SELECT conta, codigo_lancamento, categoria, dia, valor, fornecedor_codigo, documento, parcela, status FROM compra_omie WHERE dia >= ? AND dia < ? ORDER BY dia', args: [`${mes}-01`, `${prox}-01`] });
  const nomes = {};
  for (const conta of CONTAS) {
    const cache = await kvGet(`${CHAVE_NOMES}:${conta}`).catch(() => null);
    nomes[conta] = cache || {};
  }
  return rs.rows.map((r) => ({
    conta: r.conta, lancamento: r.codigo_lancamento, categoria: r.categoria, dia: r.dia, valor: Number(r.valor) || 0,
    fornecedor: (r.fornecedor_codigo && nomes[r.conta][r.fornecedor_codigo] && nomes[r.conta][r.fornecedor_codigo].nome) || (r.fornecedor_codigo ? `Fornecedor #${r.fornecedor_codigo}` : '—'),
    documento: r.documento || null, parcela: r.parcela || null, status: r.status || null,
  }));
}

/**
 * Procura fornecedor pelo nome (ou código) e devolve em quais categorias ele
 * foi lançado, de todos os anos, marcadas ou não (Ricardo, 24/12/2026: "está
 * faltando fornecedores, Inylbra não aparece"). Só lê: o cache de nomes
 * (1 kv por conta) e compra_omie pelo índice (conta, fornecedor_codigo).
 */
const semAcento = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
async function comprasDoFornecedor(texto) {
  const busca = semAcento(texto);
  if (busca.length < 2) throw new Error('Digite pelo menos 2 letras do fornecedor.');
  const db = getDb();
  await garantirTabela(db);
  const grupos = [];
  let fornecedores = 0;
  for (const conta of CONTAS) {
    const cache = (await kvGet(`${CHAVE_NOMES}:${conta}`).catch(() => null)) || {};
    const nomes = {};
    for (const [cod, v] of Object.entries(cache)) {
      if (cod === busca || semAcento(v && v.nome).includes(busca)) nomes[cod] = (v && v.nome) || `Fornecedor #${cod}`;
    }
    if (/^\d+$/.test(busca) && !nomes[busca]) nomes[busca] = `Fornecedor #${busca}`;
    const codigos = Object.keys(nomes).slice(0, 50);
    if (!codigos.length) continue;
    const rs = await db.execute({
      sql: `SELECT fornecedor_codigo, categoria, SUM(valor) AS valor, COUNT(DISTINCT codigo_lancamento) AS qtd, MIN(dia) AS primeiro, MAX(dia) AS ultimo
            FROM compra_omie WHERE conta = ? AND fornecedor_codigo IN (${codigos.map(() => '?').join(',')})
            GROUP BY 1, 2`,
      args: [conta, ...codigos],
    });
    fornecedores += new Set(rs.rows.map((r) => r.fornecedor_codigo)).size;
    for (const r of rs.rows) {
      grupos.push({ conta, fornecedor: nomes[r.fornecedor_codigo], categoria: r.categoria, valor: r2(Number(r.valor) || 0),
        qtd: Number(r.qtd) || 0, primeiro: r.primeiro, ultimo: r.ultimo });
    }
  }
  grupos.sort((a, b) => a.fornecedor.localeCompare(b.fornecedor, 'pt-BR') || b.valor - a.valor);
  return { fornecedores, grupos };
}

/** Categorias que contam como compra (lista de nomes "Grupo › Categoria"). */
async function gravarConfigCompras(corpo) {
  const lista = Array.isArray(corpo && corpo.categorias) ? corpo.categorias : null;
  if (!lista) throw new Error('Envie a lista de categorias.');
  const limpa = [...new Set(lista.map((c) => String(c || '').trim().slice(0, 200)).filter(Boolean))].slice(0, 500);
  await kvSet(CHAVE_CONFIG, { categorias: limpa, em: new Date().toISOString() });
  return { categorias: limpa };
}

module.exports = { sincronizarCompras, resumoCompras, comprasDoMes, comprasDoFornecedor, gravarConfigCompras, linhasDoTitulo };
