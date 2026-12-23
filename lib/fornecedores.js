// lib/fornecedores.js
// Painel de Fornecedores (public/fornecedores.html). Regras do Ricardo,
// 23/12/2026:
//   - meta: pelo menos 5 fornecedores por insumo a cada trimestre do
//     calendário (jan-mar, abr-jun, jul-set, out-dez);
//   - insumos: rolo de carpete, madeira/MDF, adesivo e embalagem;
//   - a busca só SUGERE; a meta conta só fornecedor que a equipe CONFIRMOU
//     no trimestre;
//   - de cada fornecedor: contato, cotação, avaliação e anexo (link).
//
// Busca (Ricardo, 23/12/2026): a API do Google fecha em 01/01/2027, então a
// busca é feita no Claude (site) ou no Gemini do Chrome, sem chave nem custo:
// a tela copia um pedido pronto (pedidoParaIa), a pessoa cola a tabela da
// resposta e cada linha vira sugestão (importarSugestoes). O painel não chama
// nenhuma API externa. Os termos de cada insumo ficam editáveis na tela (kv).

const { getDb } = require('./db');
const { kvGet, kvSet } = require('./kv');

const META_POR_INSUMO = 5;
const INSUMOS = [
  { chave: 'carpete', nome: 'Rolo de carpete', termo: 'fornecedor rolo de carpete atacado' },
  { chave: 'madeira', nome: 'Madeira/MDF', termo: 'fornecedor chapa MDF madeira atacado' },
  { chave: 'adesivo', nome: 'Adesivo', termo: 'fornecedor adesivo em rolo atacado' },
  { chave: 'embalagem', nome: 'Embalagem', termo: 'fornecedor embalagem caixa papelão atacado' },
];
const CHAVES_INSUMO = new Set(INSUMOS.map((i) => i.chave));
const STATUS = new Set(['sugerido', 'confirmado', 'descartado']);

const CHAVE_CONFIG = 'entrega_turbo:fornecedores_config';

const SQL_TABELA = [
  `CREATE TABLE IF NOT EXISTS fornecedor (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    insumo TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'sugerido',
    origem TEXT NOT NULL DEFAULT 'manual',
    nome TEXT,
    site TEXT,
    dominio TEXT,
    trecho TEXT,
    telefone TEXT,
    email TEXT,
    cidade TEXT,
    preco TEXT,
    pedido_minimo TEXT,
    prazo TEXT,
    frete TEXT,
    pagamento TEXT,
    nota INTEGER,
    observacao TEXT,
    anexo TEXT,
    criado_em TEXT,
    criado_por TEXT,
    atualizado_em TEXT,
    atualizado_por TEXT,
    confirmado_em TEXT,
    confirmado_por TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS idx_fornecedor_insumo ON fornecedor(insumo, status)',
  // Mesma empresa (mesmo site) não volta como sugestão nova do mesmo insumo.
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_fornecedor_dominio ON fornecedor(insumo, dominio) WHERE dominio IS NOT NULL',
];

let _ok = false;
async function garantirTabelaFornecedores(db = getDb()) {
  if (_ok) return;
  for (const sql of SQL_TABELA) await db.execute(sql);
  _ok = true;
}

// Trimestre do calendário no fuso de São Paulo: "2026-T4", com início/fim (AAAA-MM-DD).
const FMT_DIA_SP = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' });
function trimestreDe(data = new Date()) {
  const dia = FMT_DIA_SP.format(new Date(data));
  const ano = Number(dia.slice(0, 4));
  const t = Math.floor((Number(dia.slice(5, 7)) - 1) / 3) + 1;
  const mesIni = (t - 1) * 3 + 1;
  const ultimoDia = new Date(Date.UTC(ano, mesIni + 2, 0)).getUTCDate();
  const p = (n) => String(n).padStart(2, '0');
  return { id: `${ano}-T${t}`, inicio: `${ano}-${p(mesIni)}-01`, fim: `${ano}-${p(mesIni + 2)}-${p(ultimoDia)}` };
}

function texto(v, max = 500) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

function dominioDe(url) {
  try {
    const u = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
    return u.hostname.replace(/^www\./i, '').toLowerCase() || null;
  } catch (e) {
    return null;
  }
}

// Só aceita link http(s): o anexo e o site viram <a href> na tela.
function link(v) {
  const s = texto(v, 1000);
  if (!s) return null;
  const comEsquema = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  try { const u = new URL(comEsquema); return /^https?:$/.test(u.protocol) ? u.href : null; } catch (e) { return null; }
}

async function lerConfig() {
  const salvo = (await kvGet(CHAVE_CONFIG)) || {};
  const termos = salvo.termos || {};
  return {
    insumos: INSUMOS.map((i) => ({ chave: i.chave, nome: i.nome, termo: texto(termos[i.chave], 200) || i.termo, termo_padrao: i.termo })),
    atualizado_em: salvo.atualizado_em || null,
  };
}

async function gravarTermos(entrada, nome) {
  const atual = (await kvGet(CHAVE_CONFIG)) || {};
  const termos = { ...(atual.termos || {}) };
  Object.entries(entrada || {}).forEach(([chave, termo]) => {
    if (!CHAVES_INSUMO.has(chave)) return;
    const t = texto(termo, 200);
    if (t) termos[chave] = t; else delete termos[chave];
  });
  await kvSet(CHAVE_CONFIG, { termos, atualizado_em: new Date().toISOString(), atualizado_por: nome || null });
  return lerConfig();
}

// Pedido pronto para colar no Claude (site) ou no Gemini do Chrome. A
// resposta vem numa tabela com estas colunas, nesta ordem.
const COLUNAS_IA = ['Nome', 'Site', 'Telefone/WhatsApp', 'E-mail', 'Cidade/UF'];
function pedidoParaIa(insumo, termo, quantidade = 10) {
  const i = INSUMOS.find((x) => x.chave === insumo);
  if (!i) throw new Error('Insumo desconhecido.');
  return `Pesquise na internet ${quantidade} fornecedores no Brasil que vendem "${termo || i.termo}" `
    + `(insumo: ${i.nome}) para empresas, de preferência fábricas ou atacadistas. `
    + `Responda só com uma tabela, uma linha por fornecedor, colunas nesta ordem: ${COLUNAS_IA.join(' | ')}. `
    + 'Use o site oficial da empresa (não marketplace). Deixe vazio o que não encontrar; não invente telefone nem e-mail.';
}

// Lê o texto colado da resposta da IA: tabela em markdown (| a | b |),
// copiada da tela (separada por tabulação) ou linhas com " | ".
function lerTabelaColada(textoColado) {
  const linhas = [];
  String(textoColado || '').split(/\r?\n/).forEach((bruta) => {
    const l = bruta.trim();
    if (!l) return;
    let cels;
    if (l.includes('\t')) cels = l.split('\t');
    else if (l.includes('|')) cels = l.replace(/^\|/, '').replace(/\|$/, '').split('|');
    else return;
    cels = cels.map((c) => c.trim().replace(/\*\*/g, '').replace(/^\[([^\]]*)\]\(([^)]*)\)$/, '$2').trim());
    if (cels.every((c) => /^:?-{2,}:?$/.test(c) || !c)) return; // linha |---|---|
    // Tabela com coluna de número na frente ("1 | Empresa | ..." ou "# | Nome | ...").
    if (/^(\d{1,3}\.?|#|nº|n\.?)$/i.test(cels[0]) && cels.length > COLUNAS_IA.length) cels = cels.slice(1);
    if (/^nome/i.test(cels[0]) && /site/i.test(cels[1] || '')) return; // cabeçalho
    const [nome, site, telefone, email, cidade] = cels;
    if (!texto(nome)) return;
    linhas.push({ nome, site, telefone, email, cidade });
  });
  return linhas;
}

// Grava cada linha como sugestão. Site já cadastrado para o insumo não repete.
async function importarSugestoes(insumo, textoColado, por, db = getDb()) {
  if (!CHAVES_INSUMO.has(insumo)) throw new Error('Escolha o insumo.');
  await garantirTabelaFornecedores(db);
  const linhas = lerTabelaColada(textoColado);
  if (!linhas.length) throw new Error('Não achei nenhuma linha de tabela no texto colado. Copie a tabela inteira da resposta da IA.');
  const agora = new Date().toISOString();
  let novos = 0;
  for (const l of linhas.slice(0, 50)) {
    const site = link(l.site);
    const rs = await db.execute({
      sql: `INSERT OR IGNORE INTO fornecedor (insumo, status, origem, nome, site, dominio, telefone, email, cidade, criado_em, criado_por)
            VALUES (?, 'sugerido', 'ia', ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [insumo, texto(l.nome, 300), site, site ? dominioDe(site) : null, texto(l.telefone, 300), texto(l.email, 300), texto(l.cidade, 300), agora, por || null],
    });
    novos += Number(rs.rowsAffected || 0);
  }
  return { insumo, linhas: linhas.length, novos, repetidos: Math.min(linhas.length, 50) - novos };
}

const CAMPOS_EDITAVEIS = ['nome', 'telefone', 'email', 'cidade', 'preco', 'pedido_minimo', 'prazo', 'frete', 'pagamento', 'observacao'];

async function salvarFornecedor(entrada, nomeUsuario, db = getDb()) {
  await garantirTabelaFornecedores(db);
  const e = entrada && typeof entrada === 'object' ? entrada : {};
  const agora = new Date().toISOString();
  const valores = {};
  CAMPOS_EDITAVEIS.forEach((c) => { if (c in e) valores[c] = texto(e[c], c === 'observacao' ? 2000 : 300); });
  if ('site' in e) { valores.site = link(e.site); valores.dominio = valores.site ? dominioDe(valores.site) : null; }
  if ('anexo' in e) valores.anexo = link(e.anexo);
  if ('nota' in e) { const n = parseInt(e.nota, 10); valores.nota = n >= 1 && n <= 5 ? n : null; }

  let atual = null;
  if (e.id != null) {
    const rs = await db.execute({ sql: 'SELECT * FROM fornecedor WHERE id = ?', args: [Number(e.id)] });
    atual = rs.rows[0] || null;
    if (!atual) throw new Error('Fornecedor não encontrado.');
  } else {
    if (!CHAVES_INSUMO.has(e.insumo)) throw new Error('Escolha o insumo.');
    if (!valores.nome) throw new Error('Informe o nome do fornecedor.');
  }
  if ('status' in e) {
    if (!STATUS.has(e.status)) throw new Error('Situação inválida.');
    valores.status = e.status;
    if (e.status === 'confirmado' && (!atual || atual.status !== 'confirmado')) { valores.confirmado_em = agora; valores.confirmado_por = nomeUsuario || null; }
    if (e.status !== 'confirmado') { valores.confirmado_em = null; valores.confirmado_por = null; }
  }
  valores.atualizado_em = agora;
  valores.atualizado_por = nomeUsuario || null;

  try {
    if (atual) {
      const cols = Object.keys(valores);
      await db.execute({ sql: `UPDATE fornecedor SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, args: [...cols.map((c) => valores[c]), atual.id] });
      return atual.id;
    }
    const novo = { insumo: e.insumo, origem: 'manual', status: valores.status || 'confirmado', criado_em: agora, criado_por: nomeUsuario || null, ...valores };
    if (novo.status === 'confirmado' && !novo.confirmado_em) { novo.confirmado_em = agora; novo.confirmado_por = nomeUsuario || null; }
    const cols = Object.keys(novo);
    const rs = await db.execute({ sql: `INSERT INTO fornecedor (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, args: cols.map((c) => novo[c]) });
    return Number(rs.lastInsertRowid);
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw new Error('Esse site já está cadastrado para este insumo.');
    throw err;
  }
}

// Tudo que a tela precisa numa chamada só (tabela pequena: dezenas de linhas por trimestre).
async function lerPainel(db = getDb()) {
  await garantirTabelaFornecedores(db);
  const tri = trimestreDe();
  const [rs, config] = await Promise.all([
    db.execute('SELECT * FROM fornecedor ORDER BY insumo, status, COALESCE(confirmado_em, criado_em) DESC'),
    lerConfig(),
  ]);
  const fornecedores = rs.rows.map((r) => ({ ...r }));
  const doTrimestre = (f) => f.status === 'confirmado' && f.confirmado_em && FMT_DIA_SP.format(new Date(f.confirmado_em)) >= tri.inicio && FMT_DIA_SP.format(new Date(f.confirmado_em)) <= tri.fim;
  const metas = INSUMOS.map((i) => ({
    insumo: i.chave,
    nome: i.nome,
    confirmados: fornecedores.filter((f) => f.insumo === i.chave && doTrimestre(f)).length,
    sugeridos: fornecedores.filter((f) => f.insumo === i.chave && f.status === 'sugerido').length,
    meta: META_POR_INSUMO,
  }));
  return {
    trimestre: tri,
    meta_por_insumo: META_POR_INSUMO,
    metas,
    fornecedores: fornecedores.map((f) => ({ ...f, do_trimestre: doTrimestre(f) })),
    config: { ...config, insumos: config.insumos.map((i) => ({ ...i, pedido_ia: pedidoParaIa(i.chave, i.termo) })) },
  };
}

module.exports = {
  INSUMOS, META_POR_INSUMO, garantirTabelaFornecedores, trimestreDe, lerPainel, salvarFornecedor,
  importarSugestoes, lerTabelaColada, pedidoParaIa, gravarTermos, lerConfig, dominioDe, link,
};
