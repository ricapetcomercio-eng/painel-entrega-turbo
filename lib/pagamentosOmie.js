// lib/pagamentosOmie.js
// Tela "Pagamentos" (public/pagamentos.html), pedido do Ricardo em 28/12/2026:
// ver mês a mês tudo o que foi PAGO no Omie (fornecedores, prestadores, todos
// os pagamentos), Ricapet + Thapets, e achar pagamento em duplicidade no mesmo
// mês.
//
// - Pagamento = movimento de saída (cNatureza "P") do ListarMovimentos
//   (financas/mf/) com data de pagamento; o mês é o da DATA DO PAGAMENTO. É a
//   mesma consulta que o Lucro por venda já usa (lib/lucroOmie.js), só que
//   aqui guarda cada pagamento, não só a soma.
// - Busca SOB DEMANDA (botão "Buscar do Omie"), nunca na coleta automática:
//   1 mês × 1 conta por vez, até 8s por chamada, a tela repete até terminar.
//   Ao fim do mês, apaga o que não apareceu de novo (pagamento estornado).
// - "Não pago" (Ricardo, 28/12/2026: "tudo que foi pago, tudo que não foi
//   pago e tudo que paguei em duplicidade"): na mesma busca, o
//   ListarMovimentos pelo VENCIMENTO do mês, só contas a pagar com valor em
//   aberto (não canceladas), gravadas em conta_aberta_omie. Atrasado = vencido
//   antes de hoje e ainda em aberto (calculado na tela).
// - Duplicidade (Ricardo, 28/12/2026, "dois níveis") é calculada na tela
//   (public/pagamentos.html), não aqui.
//
// ⚠️ Campos do ListarMovimentos (detalhes.nCodCliente, cNumDocFiscal,
// cNumTitulo, cNumParcela, dDtVenc, nCodTitulo...) seguem a documentação do
// Omie e ainda NÃO foram conferidos com resposta real: o estado da busca guarda
// `diagnostico` com os campos que vieram.

const { getDb } = require('./db');
const { kvGet, kvSet } = require('./kv');
const { mapaCategorias, CHAVE_CATEGORIAS } = require('./lucroOmie');
const { getOmieConfig, resolverNomeFornecedor, CONTAS } = require('./omieContasPagar');

const CHAVE_SYNC = 'entrega_turbo:pagamentos_sync';
const CHAVE_NOMES = 'entrega_turbo:omie_fornecedores_nomes'; // mesmo cache do Fluxo de Caixa e de Compras
const POR_PAGINA = 500;
const MAX_PAGINAS = 40;
const MAX_MESES_LEITURA = 24;
const r2 = (v) => Math.round(v * 100) / 100;
const num = (v) => { const n = typeof v === 'string' ? Number(v.replace(',', '.')) : Number(v); return Number.isFinite(n) ? n : 0; };
const diaOmie = (s) => { const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(String(s || '')); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };
const txt = (v) => (v == null || v === '' ? null : String(v).trim().slice(0, 120) || null);

function limitesDoMes(mes) {
  const [ano, m] = mes.split('-').map(Number);
  const ultimo = new Date(Date.UTC(ano, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return { de: `01/${mm}/${ano}`, ate: `${String(ultimo).padStart(2, '0')}/${mm}/${ano}` };
}

let tabelaPronta = false;
async function garantirTabela(db) {
  if (tabelaPronta) return;
  await db.batch([
    `CREATE TABLE IF NOT EXISTS pagamento_omie (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conta TEXT NOT NULL, mes TEXT NOT NULL, dia TEXT NOT NULL, valor REAL NOT NULL,
      fornecedor_codigo TEXT, documento TEXT, titulo TEXT, parcela TEXT,
      categoria TEXT, rateio TEXT, vencimento TEXT, emissao TEXT, codigo_titulo TEXT,
      status TEXT, rodada INTEGER NOT NULL, pagina INTEGER NOT NULL, atualizado_em TEXT)`,
    'CREATE INDEX IF NOT EXISTS idx_pagamento_omie_dia ON pagamento_omie(dia)',
    'CREATE INDEX IF NOT EXISTS idx_pagamento_omie_conta_mes ON pagamento_omie(conta, mes)',
    `CREATE TABLE IF NOT EXISTS conta_aberta_omie (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conta TEXT NOT NULL, mes TEXT NOT NULL, vencimento TEXT NOT NULL, valor REAL NOT NULL, valor_titulo REAL,
      fornecedor_codigo TEXT, documento TEXT, parcela TEXT, categoria TEXT, emissao TEXT,
      status TEXT, rodada INTEGER NOT NULL, pagina INTEGER NOT NULL, atualizado_em TEXT)`,
    'CREATE INDEX IF NOT EXISTS idx_conta_aberta_omie_venc ON conta_aberta_omie(vencimento)',
    'CREATE INDEX IF NOT EXISTS idx_conta_aberta_omie_conta_mes ON conta_aberta_omie(conta, mes)',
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

/** Um movimento do Omie → 1 pagamento (ou null se não for pagamento do mês). */
function pagamentoDoMovimento(mv, mes, diag) {
  const d = (mv && mv.detalhes) || {};
  const r = (mv && mv.resumo) || {};
  const natureza = String(d.cNatureza || '').toUpperCase();
  if (natureza && natureza !== 'P') return null; // só saída
  const dia = diaOmie(d.dDtPagamento);
  if (!dia) { diag.sem_data_pagamento++; return null; }
  if (dia.slice(0, 7) !== mes) return null; // o filtro do Omie não é confiável: confere aqui
  const valor = r2(Math.abs(num(r.nValPago != null ? r.nValPago : d.nValorTitulo)));
  if (!valor) return null;
  const rateio = Array.isArray(mv.categorias) ? mv.categorias.filter((c) => c && c.cCodCateg) : [];
  let categoria = d.cCodCateg || (rateio[0] && rateio[0].cCodCateg) || null;
  let rateioTxt = null;
  if (rateio.length > 1) {
    diag.com_rateio++;
    const total = rateio.reduce((s, c) => s + Math.abs(num(c.nDistrValor)), 0);
    const partes = rateio.map((c) => ({ c: String(c.cCodCateg),
      v: r2(total ? valor * Math.abs(num(c.nDistrValor)) / total : valor * num(c.nDistrPercentual) / 100) }));
    partes.sort((a, b) => b.v - a.v);
    categoria = partes[0].c; // a maior parte do rateio
    rateioTxt = JSON.stringify(partes);
  }
  const fornecedor = d.nCodCliente != null && d.nCodCliente !== '' ? String(d.nCodCliente) : null;
  if (!fornecedor) diag.sem_fornecedor++;
  return {
    dia, valor, fornecedor,
    documento: txt(d.cNumDocFiscal) || txt(d.cNumTitulo),
    titulo: txt(d.cNumTitulo), parcela: txt(d.cNumParcela),
    categoria: categoria != null ? String(categoria) : null, rateio: rateioTxt,
    vencimento: diaOmie(d.dDtVenc), emissao: diaOmie(d.dDtEmissao),
    codigo_titulo: d.nCodTitulo != null ? String(d.nCodTitulo) : null,
    status: txt(d.cStatus),
  };
}

const STATUS_SEM_ABERTO = new Set(['PAGO', 'LIQUIDADO', 'CANCELADO', 'RECEBIDO']);
/** Um movimento do Omie → 1 conta em aberto com vencimento no mês (ou null). */
function abertoDoMovimento(mv, mes, diag) {
  const d = (mv && mv.detalhes) || {};
  const r = (mv && mv.resumo) || {};
  const natureza = String(d.cNatureza || '').toUpperCase();
  if (natureza && natureza !== 'P') return null;
  const status = String(d.cStatus || '').toUpperCase();
  if (STATUS_SEM_ABERTO.has(status) || String(r.cLiquidado || '').toUpperCase() === 'S') return null;
  const venc = diaOmie(d.dDtVenc);
  if (!venc) { diag.aberto_sem_vencimento++; return null; }
  if (venc.slice(0, 7) !== mes) return null; // o filtro do Omie não é confiável: confere aqui
  const titulo = Math.abs(num(d.nValorTitulo));
  const aberto = r2(Math.abs(r.nValAberto != null ? num(r.nValAberto) : titulo - Math.abs(num(r.nValPago))));
  if (!aberto) return null;
  const rateio = Array.isArray(mv.categorias) ? mv.categorias.filter((c) => c && c.cCodCateg) : [];
  const categoria = d.cCodCateg || (rateio[0] && rateio[0].cCodCateg) || null;
  return {
    vencimento: venc, valor: aberto, valor_titulo: titulo ? r2(titulo) : null,
    fornecedor: d.nCodCliente != null && d.nCodCliente !== '' ? String(d.nCodCliente) : null,
    documento: txt(d.cNumDocFiscal) || txt(d.cNumTitulo), parcela: txt(d.cNumParcela),
    categoria: categoria != null ? String(categoria) : null, emissao: diaOmie(d.dDtEmissao), status: txt(d.cStatus),
  };
}

/**
 * Uma parte da busca de um mês de uma conta (até `tempoMaxMs`). A tela chama
 * de novo até `pronto`. Etapas: páginas → limpeza → nomes dos fornecedores.
 */
async function sincronizarPagamentosMes(conta, mes, { tempoMaxMs = 8000, recomecar = false } = {}) {
  if (!CONTAS.includes(conta)) throw new Error('Conta inválida.');
  if (!/^\d{4}-\d{2}$/.test(String(mes || ''))) throw new Error('Mês inválido.');
  const db = getDb();
  await garantirTabela(db);
  const fim = Date.now() + tempoMaxMs;
  const cfg = getOmieConfig(conta);
  const todos = (await kvGet(CHAVE_SYNC)) || {};
  const chave = `${conta}:${mes}`;
  let st = todos[chave] || {};
  if (recomecar || !st.rodada || st.etapa === 'pronto') {
    st = { rodada: Date.now(), etapa: 'paginas', pagina: 1, total_paginas: null, movimentos: 0, pagamentos: 0,
      pagina_aberto: 1, abertos: 0, inicio: new Date().toISOString(),
      diagnostico: { sem_data_pagamento: 0, sem_fornecedor: 0, com_rateio: 0, aberto_sem_vencimento: 0, campos_detalhes: [], campos_resumo: [], status_vistos: {} } };
    await mapaCategorias(conta, cfg); // nomes das categorias (cache de 7 dias)
  }
  const { de, ate } = limitesDoMes(mes);

  while (st.etapa === 'paginas' && Date.now() < fim) {
    const data = await chamarOmie('financas/mf/', 'ListarMovimentos',
      { nPagina: st.pagina, nRegPorPagina: POR_PAGINA, dDtPagtoDe: de, dDtPagtoAte: ate }, cfg);
    const movs = (data && data.movimentos) || [];
    st.total_paginas = (data && data.nTotPaginas) || st.pagina;
    if (!st.diagnostico.campos_detalhes.length && movs[0]) { st.diagnostico.campos_detalhes = Object.keys(movs[0].detalhes || {}).slice(0, 40); st.diagnostico.campos_resumo = Object.keys(movs[0].resumo || {}).slice(0, 20); }
    const pags = movs.map((mv) => pagamentoDoMovimento(mv, mes, st.diagnostico)).filter(Boolean);
    const agora = new Date().toISOString();
    // Repetir a mesma página (falha no meio) não duplica: apaga a parte dela antes.
    const ops = [{ sql: 'DELETE FROM pagamento_omie WHERE conta = ? AND mes = ? AND rodada = ? AND pagina = ?', args: [conta, mes, st.rodada, st.pagina] }];
    for (const p of pags) {
      ops.push({
        sql: `INSERT INTO pagamento_omie (conta, mes, dia, valor, fornecedor_codigo, documento, titulo, parcela, categoria, rateio, vencimento, emissao, codigo_titulo, status, rodada, pagina, atualizado_em)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [conta, mes, p.dia, p.valor, p.fornecedor, p.documento, p.titulo, p.parcela, p.categoria, p.rateio, p.vencimento, p.emissao, p.codigo_titulo, p.status, st.rodada, st.pagina, agora],
      });
    }
    for (let i = 0; i < ops.length; i += 200) await db.batch(ops.slice(i, i + 200), 'write');
    st.movimentos += movs.length;
    st.pagamentos += pags.length;
    if (!movs.length || st.pagina >= st.total_paginas || st.pagina >= MAX_PAGINAS) {
      st.truncado = st.pagina >= MAX_PAGINAS && st.pagina < st.total_paginas;
      st.etapa = 'abertos';
    } else st.pagina++;
  }

  // Contas a pagar com vencimento no mês e ainda em aberto.
  while (st.etapa === 'abertos' && Date.now() < fim) {
    const data = await chamarOmie('financas/mf/', 'ListarMovimentos',
      { nPagina: st.pagina_aberto, nRegPorPagina: POR_PAGINA, dDtVencDe: de, dDtVencAte: ate }, cfg);
    const movs = (data && data.movimentos) || [];
    const totalPag = (data && data.nTotPaginas) || st.pagina_aberto;
    for (const mv of movs) { const k = String((mv.detalhes || {}).cStatus || '—'); st.diagnostico.status_vistos[k] = (st.diagnostico.status_vistos[k] || 0) + 1; }
    const abertos = movs.map((mv) => abertoDoMovimento(mv, mes, st.diagnostico)).filter(Boolean);
    const agora = new Date().toISOString();
    const ops = [{ sql: 'DELETE FROM conta_aberta_omie WHERE conta = ? AND mes = ? AND rodada = ? AND pagina = ?', args: [conta, mes, st.rodada, st.pagina_aberto] }];
    for (const a of abertos) {
      ops.push({
        sql: `INSERT INTO conta_aberta_omie (conta, mes, vencimento, valor, valor_titulo, fornecedor_codigo, documento, parcela, categoria, emissao, status, rodada, pagina, atualizado_em)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [conta, mes, a.vencimento, a.valor, a.valor_titulo, a.fornecedor, a.documento, a.parcela, a.categoria, a.emissao, a.status, st.rodada, st.pagina_aberto, agora],
      });
    }
    for (let i = 0; i < ops.length; i += 200) await db.batch(ops.slice(i, i + 200), 'write');
    st.abertos += abertos.length;
    if (!movs.length || st.pagina_aberto >= totalPag || st.pagina_aberto >= MAX_PAGINAS) {
      if (st.pagina_aberto >= MAX_PAGINAS && st.pagina_aberto < totalPag) st.truncado = true;
      st.etapa = 'limpar';
    } else st.pagina_aberto++;
  }

  if (st.etapa === 'limpar') {
    // Só troca o mês depois de uma passada inteira.
    await db.batch([
      { sql: 'DELETE FROM pagamento_omie WHERE conta = ? AND mes = ? AND rodada <> ?', args: [conta, mes, st.rodada] },
      { sql: 'DELETE FROM conta_aberta_omie WHERE conta = ? AND mes = ? AND rodada <> ?', args: [conta, mes, st.rodada] },
    ], 'write');
    st.etapa = 'nomes';
  }

  if (st.etapa === 'nomes') {
    const chaveNomes = `${CHAVE_NOMES}:${conta}`;
    let cache = {};
    try { cache = (await kvGet(chaveNomes)) || {}; } catch (_) { cache = {}; }
    const rs = await db.execute({ sql: `SELECT fornecedor_codigo AS c FROM pagamento_omie WHERE conta = ? AND mes = ? AND fornecedor_codigo IS NOT NULL
      UNION SELECT fornecedor_codigo FROM conta_aberta_omie WHERE conta = ? AND mes = ? AND fornecedor_codigo IS NOT NULL`, args: [conta, mes, conta, mes] });
    const falta = rs.rows.map((r) => r.c).filter((c) => !cache[c] || !cache[c].nome);
    st.falhas_nome = st.falhas_nome || [];
    const tentar = falta.filter((c) => !st.falhas_nome.includes(c));
    let novos = 0;
    for (const c of tentar) {
      if (Date.now() >= fim) break;
      const nome = await resolverNomeFornecedor(cfg.appKey, cfg.appSecret, c);
      if (nome) { cache[c] = { nome, em: Date.now() }; novos++; } else st.falhas_nome.push(c);
    }
    if (novos) { try { await kvSet(chaveNomes, cache); } catch (_) { /* cache é opcional */ } }
    st.nomes_faltando = falta.filter((c) => !cache[c]).length;
    if (!tentar.some((c) => !cache[c] && !st.falhas_nome.includes(c))) { st.etapa = 'pronto'; st.fim = new Date().toISOString(); }
  }

  todos[chave] = st;
  // Guarda o estado só dos últimos 60 meses × conta (a chave não cresce sem fim).
  const chaves = Object.keys(todos).sort((a, b) => a.split(':')[1].localeCompare(b.split(':')[1]));
  while (chaves.length > 120) delete todos[chaves.shift()];
  await kvSet(CHAVE_SYNC, todos);
  return { conta, mes, etapa: st.etapa, pronto: st.etapa === 'pronto', pagina: st.pagina, total_paginas: st.total_paginas,
    pagamentos: st.pagamentos, abertos: st.abertos || 0, nomes_faltando: st.nomes_faltando || 0, truncado: !!st.truncado, diagnostico: st.diagnostico };
}

/** Pagamentos de um período de meses (AAAA-MM a AAAA-MM), com nomes do cache. */
async function pagamentosDoPeriodo(de, ate) {
  if (!/^\d{4}-\d{2}$/.test(String(de || '')) || !/^\d{4}-\d{2}$/.test(String(ate || ''))) throw new Error('Período inválido.');
  if (de > ate) throw new Error('O mês inicial é depois do final.');
  const [a1, m1] = de.split('-').map(Number);
  const [a2, m2] = ate.split('-').map(Number);
  if ((a2 - a1) * 12 + (m2 - m1) + 1 > MAX_MESES_LEITURA) throw new Error(`Escolha até ${MAX_MESES_LEITURA} meses.`);
  const db = getDb();
  await garantirTabela(db);
  const [rs, rsAb, sync] = await Promise.all([
    db.execute({ sql: `SELECT id, conta, dia, valor, fornecedor_codigo, documento, titulo, parcela, categoria, rateio, vencimento, emissao, status
                       FROM pagamento_omie WHERE dia >= ? AND dia <= ? ORDER BY dia, id`, args: [`${de}-01`, `${ate}-31`] }),
    db.execute({ sql: `SELECT id, conta, vencimento, valor, valor_titulo, fornecedor_codigo, documento, parcela, categoria, emissao, status
                       FROM conta_aberta_omie WHERE vencimento >= ? AND vencimento <= ? ORDER BY vencimento, id`, args: [`${de}-01`, `${ate}-31`] }),
    kvGet(CHAVE_SYNC),
  ]);
  const nomes = {};
  const categorias = {};
  for (const conta of CONTAS) {
    nomes[conta] = (await kvGet(`${CHAVE_NOMES}:${conta}`).catch(() => null)) || {};
    const cache = await kvGet(`${CHAVE_CATEGORIAS}:${conta}`).catch(() => null);
    categorias[conta] = (cache && cache.mapa) || {};
  }
  const nomeCat = (conta, cod) => {
    const c = cod && categorias[conta][cod];
    if (!c) return { grupo: cod ? 'Categoria desconhecida' : 'Sem categoria', categoria: cod ? `#${cod}` : 'Sem categoria' };
    return { grupo: c.grupo || c.categoria || '—', categoria: c.categoria || c.grupo || '—' };
  };
  const pagamentos = rs.rows.map((r) => {
    const cat = nomeCat(r.conta, r.categoria);
    let rateio = null;
    if (r.rateio) {
      try { rateio = JSON.parse(r.rateio).map((p) => ({ ...nomeCat(r.conta, p.c), valor: Number(p.v) || 0 })); } catch (_) { rateio = null; }
    }
    const n = r.fornecedor_codigo && nomes[r.conta][r.fornecedor_codigo];
    return {
      id: Number(r.id), conta: r.conta, dia: r.dia, valor: Number(r.valor) || 0,
      fornecedor_codigo: r.fornecedor_codigo || null,
      fornecedor: (n && n.nome) || (r.fornecedor_codigo ? `Fornecedor #${r.fornecedor_codigo}` : 'Sem fornecedor'),
      documento: r.documento || null, titulo: r.titulo || null, parcela: r.parcela || null,
      grupo: cat.grupo, categoria: cat.categoria, rateio,
      vencimento: r.vencimento || null, emissao: r.emissao || null, status: r.status || null,
    };
  });
  const nomeForn = (conta, cod) => {
    const n = cod && nomes[conta][cod];
    return (n && n.nome) || (cod ? `Fornecedor #${cod}` : 'Sem fornecedor');
  };
  const abertos = rsAb.rows.map((r) => {
    const cat = nomeCat(r.conta, r.categoria);
    return {
      id: Number(r.id), conta: r.conta, vencimento: r.vencimento, valor: Number(r.valor) || 0,
      valor_titulo: r.valor_titulo != null ? Number(r.valor_titulo) : null,
      fornecedor_codigo: r.fornecedor_codigo || null, fornecedor: nomeForn(r.conta, r.fornecedor_codigo),
      documento: r.documento || null, parcela: r.parcela || null, grupo: cat.grupo, categoria: cat.categoria,
      emissao: r.emissao || null, status: r.status || null,
    };
  });
  const buscas = {};
  for (const [k, v] of Object.entries(sync || {})) {
    const mes = k.split(':')[1];
    if (mes >= de && mes <= ate) buscas[k] = { etapa: v.etapa, fim: v.fim || null, pagamentos: v.pagamentos || 0, abertos: v.abertos || 0, com_abertos: v.pagina_aberto != null, truncado: !!v.truncado };
  }
  return { de, ate, pagamentos, abertos, buscas };
}

module.exports = { sincronizarPagamentosMes, pagamentosDoPeriodo, pagamentoDoMovimento, abertoDoMovimento, MAX_MESES_LEITURA };
