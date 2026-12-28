// lib/comprasOmie.js
// Tela "Compras" (public/compras.html): compras de fornecedor de cada mês, de
// todos os anos, vindas do Omie, Ricapet + Thapets (com filtro).
//
// Fonte (Ricardo, 28/12/2026, "não estão batendo" com a planilha dele): o
// RECEBIMENTO DE NF-e do Omie (produtos/recebimentonfe/, ListarRecebimentos),
// igual ao relatório que ele usa, e o mês é o da DATA DO RECEBIMENTO da nota.
// Nota cancelada não entra; nota ainda sem data de recebimento também não
// (fica contada em `diagnostico.sem_recebimento`). Valor = valor total da NF.
// Até 28/12/2026 a fonte era Contas a Pagar por categoria (data de emissão do
// título): a 1ª busca nova apaga essas linhas antigas.
//
// Busca SOB DEMANDA (botão "Buscar do Omie"), nunca na coleta automática,
// em partes de até 8s. Cada passada completa marca as linhas com a mesma
// `rodada`; no fim, apaga o que não apareceu (nota excluída no Omie).
// Os nomes dos campos do ListarRecebimentos seguem a documentação do Omie e
// ainda NÃO foram conferidos com resposta real: a leitura aceita variações e
// `diagnostico` guarda as chaves que vieram, para ajustar se preciso.

const { getDb } = require('./db');
const { kvGet, kvSet } = require('./kv');
const { getOmieConfig, resolverNomeFornecedor, CONTAS } = require('./omieContasPagar');

const CHAVE_CONFIG = 'entrega_turbo:compras_config';
const CHAVE_SYNC = 'entrega_turbo:compras_sync';
const CHAVE_NOMES = 'entrega_turbo:omie_fornecedores_nomes'; // mesmo cache do Fluxo de Caixa
const POR_PAGINA = 100;
const MAX_PAGINAS = 500;
const CAT_NFE = 'NFE';
const NOME_NFE = 'NF-e recebida';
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
  try { await db.execute('ALTER TABLE compra_omie ADD COLUMN fornecedor_nome TEXT'); } catch (_) { /* já existe */ }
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

// Primeiro campo presente entre os nomes aceitos (a resposta real ainda não foi conferida).
const pegar = (obj, nomes) => { for (const n of nomes) if (obj && obj[n] != null && obj[n] !== '') return obj[n]; return null; };
const porPadrao = (obj, re) => { for (const [k, v] of Object.entries(obj || {})) if (re.test(k) && v != null && v !== '') return v; return null; };

/** Uma nota recebida → linha de compra (ou null), contando no diagnóstico. */
function linhaDaNota(r, diag) {
  const cabec = r.cabec || r.cabecalho || r;
  const info = r.infoCadastro || r.info || {};
  for (const k of Object.keys(cabec)) diag.campos_cabec[k] = 1;
  for (const k of Object.keys(info)) diag.campos_info[k] = 1;
  const id = pegar(cabec, ['nIdReceb', 'nIdRecebimento', 'nCodReceb']);
  if (id == null) { diag.sem_id++; return null; }
  const etapa = String(pegar(cabec, ['cEtapa', 'cDescEtapa', 'cStatus']) || '');
  if (etapa) diag.etapas[etapa] = (diag.etapas[etapa] || 0) + 1;
  const cancelada = String(pegar(info, ['cCancelada', 'cCancelado']) || porPadrao(info, /^cCancel/i) || '').toUpperCase() === 'S'
    || /cancel/i.test(String(pegar(cabec, ['cDescEtapa']) || ''));
  if (cancelada) { diag.canceladas++; return null; }
  const dRec = pegar(info, ['dRec', 'dRecebimento', 'dDtRecebimento']) || pegar(cabec, ['dRec', 'dRecebimento', 'dDtRecebimento'])
    || porPadrao(info, /^d(dt)?rec/i);
  const dia = diaOmie(dRec);
  if (!dia) { diag.sem_recebimento++; return null; }
  const valor = num(pegar(cabec, ['nValorNFe', 'nValorNF', 'nValorTotal', 'nValorNota', 'nTotalNFe'])
    ?? porPadrao(cabec, /^nValor/i) ?? pegar(r.totais || {}, ['nValorTotal', 'vNF', 'nTotalNF']));
  if (!valor) diag.sem_valor++;
  const forn = pegar(cabec, ['nIdFornecedor', 'nCodFornecedor', 'nCodCli']);
  return {
    codigo: String(id), dia, valor: r2(valor),
    fornecedor: forn != null ? String(forn) : null,
    nome: pegar(cabec, ['cRazaoSocial', 'cNome', 'cNomeFantasia']) || null,
    documento: pegar(cabec, ['cNumeroNFe', 'cNumeroNF', 'cNumero']) != null ? String(pegar(cabec, ['cNumeroNFe', 'cNumeroNF', 'cNumero'])) : null,
    status: etapa || null,
  };
}

/**
 * Uma parte da busca de uma conta (até `tempoMaxMs`). Chamar de novo até
 * `pronto`. Etapas: páginas do ListarRecebimentos → limpeza → nomes que faltam.
 */
async function sincronizarCompras(conta, { tempoMaxMs = 8000, recomecar = false } = {}) {
  if (!CONTAS.includes(conta)) throw new Error('Conta inválida.');
  const db = getDb();
  await garantirTabela(db);
  const fim = Date.now() + tempoMaxMs;
  const cfg = getOmieConfig(conta);
  const todos = (await kvGet(CHAVE_SYNC)) || {};
  let st = todos[conta] || {};
  if (recomecar || !st.rodada || st.etapa === 'pronto' || st.fonte !== 'nfe') {
    st = { fonte: 'nfe', rodada: Date.now(), etapa: 'paginas', pagina: 1, total_paginas: null, titulos: 0, inicio: new Date().toISOString(),
      diagnostico: { campos_cabec: {}, campos_info: {}, etapas: {}, canceladas: 0, sem_recebimento: 0, sem_valor: 0, sem_id: 0, chaves_resposta: [] } };
  }
  const salvar = async () => { todos[conta] = st; await kvSet(CHAVE_SYNC, todos); };

  while (st.etapa === 'paginas' && Date.now() < fim) {
    const data = await chamarOmie('produtos/recebimentonfe/', 'ListarRecebimentos',
      { nPagina: st.pagina, nRegistrosPorPagina: POR_PAGINA }, cfg);
    if (data && st.pagina === 1) st.diagnostico.chaves_resposta = Object.keys(data).slice(0, 20);
    const notas = (data && (data.recebimentos || data.recebimentosListagem || data.lista)) || [];
    st.total_paginas = (data && (data.nTotalPaginas || data.total_de_paginas)) || st.pagina;
    const agora = new Date().toISOString();
    const linhas = notas.map((n) => linhaDaNota(n, st.diagnostico)).filter(Boolean);
    for (let i = 0; i < linhas.length; i += 200) {
      await db.batch(linhas.slice(i, i + 200).map((l) => ({
        sql: `INSERT INTO compra_omie (conta, codigo_lancamento, categoria, dia, campo_data, valor, fornecedor_codigo, fornecedor_nome, documento, parcela, status, rodada, atualizado_em)
              VALUES (?, ?, ?, ?, 'recebimento', ?, ?, ?, ?, NULL, ?, ?, ?)
              ON CONFLICT (conta, codigo_lancamento, categoria) DO UPDATE SET
                dia = excluded.dia, campo_data = excluded.campo_data, valor = excluded.valor,
                fornecedor_codigo = excluded.fornecedor_codigo, fornecedor_nome = excluded.fornecedor_nome,
                documento = excluded.documento, status = excluded.status, rodada = excluded.rodada,
                atualizado_em = excluded.atualizado_em`,
        args: [conta, l.codigo, CAT_NFE, l.dia, l.valor, l.fornecedor, l.nome, l.documento, l.status, st.rodada, agora],
      })), 'write');
    }
    st.titulos += notas.length;
    if (!notas.length || st.pagina >= st.total_paginas || st.pagina >= MAX_PAGINAS) {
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
    const rs = await db.execute({ sql: "SELECT DISTINCT fornecedor_codigo AS c FROM compra_omie WHERE conta = ? AND fornecedor_codigo IS NOT NULL AND (fornecedor_nome IS NULL OR fornecedor_nome = '')", args: [conta] });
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

const nomeDe = (r, nomes) => r.fornecedor_nome
  || (r.fornecedor_codigo && nomes[r.conta] && nomes[r.conta][r.fornecedor_codigo] && nomes[r.conta][r.fornecedor_codigo].nome)
  || (r.fornecedor_codigo ? `Fornecedor #${r.fornecedor_codigo}` : '—');
async function cacheNomes() {
  const nomes = {};
  for (const conta of CONTAS) nomes[conta] = (await kvGet(`${CHAVE_NOMES}:${conta}`).catch(() => null)) || {};
  return nomes;
}

/** Totais por mês (do recebimento) × conta, de todos os anos (a tela filtra e soma). */
async function resumoCompras() {
  const db = getDb();
  await garantirTabela(db);
  const [rs, sync] = await Promise.all([
    db.execute({ sql: `SELECT substr(dia, 1, 7) AS mes, conta, SUM(valor) AS valor, COUNT(*) AS qtd
                FROM compra_omie WHERE categoria = ? GROUP BY 1, 2`, args: [CAT_NFE] }),
    kvGet(CHAVE_SYNC),
  ]);
  return {
    fonte: 'nfe',
    linhas: rs.rows.map((r) => [r.mes, r.conta, CAT_NFE, r2(Number(r.valor) || 0), Number(r.qtd) || 0]),
    // A tela antiga filtrava por categoria marcada; com NF-e tudo conta.
    categorias: Object.fromEntries(CONTAS.map((c) => [c, { [CAT_NFE]: NOME_NFE }])),
    config: { categorias: [NOME_NFE] },
    sync: Object.fromEntries(CONTAS.map((c) => [c, sync && sync[c] && sync[c].fonte === 'nfe' ? { etapa: sync[c].etapa, fim: sync[c].fim || null, inicio: sync[c].inicio || null, titulos: sync[c].titulos || 0, truncado: !!sync[c].truncado, diagnostico: sync[c].diagnostico || null } : null])),
  };
}

/** Notas recebidas num mês (AAAA-MM). */
async function comprasDoMes(mes) {
  if (!/^\d{4}-\d{2}$/.test(String(mes || ''))) throw new Error('Mês inválido.');
  const db = getDb();
  await garantirTabela(db);
  const [a, m] = mes.split('-').map(Number);
  const prox = new Date(Date.UTC(a, m, 1)).toISOString().slice(0, 7);
  const rs = await db.execute({ sql: 'SELECT conta, codigo_lancamento, categoria, dia, valor, fornecedor_codigo, fornecedor_nome, documento, parcela, status FROM compra_omie WHERE dia >= ? AND dia < ? AND categoria = ? ORDER BY dia', args: [`${mes}-01`, `${prox}-01`, CAT_NFE] });
  const nomes = await cacheNomes();
  return rs.rows.map((r) => ({
    conta: r.conta, lancamento: r.codigo_lancamento, categoria: r.categoria, dia: r.dia, valor: Number(r.valor) || 0,
    fornecedor: nomeDe(r, nomes), documento: r.documento || null, parcela: null, status: r.status || null,
  }));
}

/** Procura fornecedor pelo nome (ou código): total das notas recebidas, de todos os anos. */
const semAcento = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
async function comprasDoFornecedor(texto) {
  const busca = semAcento(texto);
  if (busca.length < 2) throw new Error('Digite pelo menos 2 letras do fornecedor.');
  const db = getDb();
  await garantirTabela(db);
  const nomes = await cacheNomes();
  const rs = await db.execute({
    sql: `SELECT conta, fornecedor_codigo, MAX(fornecedor_nome) AS fornecedor_nome, SUM(valor) AS valor, COUNT(*) AS qtd, MIN(dia) AS primeiro, MAX(dia) AS ultimo
          FROM compra_omie WHERE categoria = ? GROUP BY 1, 2`, args: [CAT_NFE] });
  const grupos = rs.rows.map((r) => ({ conta: r.conta, fornecedor: nomeDe(r, nomes), codigo: r.fornecedor_codigo, categoria: CAT_NFE,
    valor: r2(Number(r.valor) || 0), qtd: Number(r.qtd) || 0, primeiro: r.primeiro, ultimo: r.ultimo }))
    .filter((g) => g.codigo === busca || semAcento(g.fornecedor).includes(busca))
    .sort((x, y) => x.fornecedor.localeCompare(y.fornecedor, 'pt-BR') || y.valor - x.valor);
  return { fornecedores: new Set(grupos.map((g) => g.conta + ':' + g.codigo)).size, grupos };
}

/** Sobra da fonte antiga (categorias de Contas a Pagar); mantida para a rota não quebrar. */
async function gravarConfigCompras(corpo) {
  const lista = Array.isArray(corpo && corpo.categorias) ? corpo.categorias : null;
  if (!lista) throw new Error('Envie a lista de categorias.');
  const limpa = [...new Set(lista.map((c) => String(c || '').trim().slice(0, 200)).filter(Boolean))].slice(0, 500);
  await kvSet(CHAVE_CONFIG, { categorias: limpa, em: new Date().toISOString() });
  return { categorias: limpa };
}

module.exports = { sincronizarCompras, resumoCompras, comprasDoMes, comprasDoFornecedor, gravarConfigCompras, linhaDaNota };
