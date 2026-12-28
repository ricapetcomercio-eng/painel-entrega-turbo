// lib/backup.js
// Cópia de segurança do banco (issue #255). Só LÊ. Quem chama é
// scripts/backup/backup_painel.py, no computador do Ricardo, com o CRON_SECRET;
// a cópia fica fora da Vercel e NUNCA neste repositório (é público).
//
// Lista de permissão: tabela nova só entra na cópia se for escrita aqui.
// Ficam de fora de propósito: ml_tokens, mp_tokens e shopee_tokens (chaves de
// acesso, que se refazem autorizando de novo) e as tabelas que o próprio
// sistema recalcula (bi_*, anuncio, lucro_pedido).

const { getDb } = require('./db');

// Só existem aqui: se sumirem, nenhuma API devolve.
const ESSENCIAIS = [
  'funcionarios', 'funcionarios_paginas', 'config_ponto', 'jornadas_ponto',
  'registros_ponto', 'solicitacoes_ponto', 'abonos_ponto', 'log_acessos',
  'bipagem_diaria', 'estoque_saldo', 'estoque_baixas', 'estoque_vendas_nao_mapeadas', 'estoque_ajuste',
  'appmax_pedidos', 'fornecedor', 'compra_omie', 'pagamento_omie', 'conta_aberta_omie', 'kv_simples',
];
// Dá para refazer pelos marketplaces, só que devagar: entra na cópia completa.
const HISTORICO = ['historico_todos', 'historico_flex', 'historico_turbo', 'historico_turbo_live'];
const PERMITIDAS = new Set([...ESSENCIAIS, ...HISTORICO]);

const LINHAS_POR_PAGINA = 500;
const BYTES_POR_PAGINA = 2.5 * 1024 * 1024; // a Vercel corta resposta acima de 4,5 MB

// Do kv saem chave de acesso e a última coleta (refeita a cada 5 min).
const FILTRO_KV = `lower(chave) NOT LIKE '%token%' AND lower(chave) NOT LIKE '%secret%'
  AND chave NOT LIKE 'entrega_turbo:ultima_coleta%'`;

async function listarTabelas({ completo = false } = {}) {
  const db = getDb();
  const rs = await db.execute("SELECT name, sql FROM sqlite_master WHERE type = 'table'");
  const criadas = new Map(rs.rows.map((r) => [r.name, r.sql]));
  const tabelas = [];
  for (const nome of completo ? [...ESSENCIAIS, ...HISTORICO] : ESSENCIAIS) {
    if (criadas.has(nome)) tabelas.push({ nome, sql: criadas.get(nome) });
  }
  return tabelas;
}

/** Uma página da tabela, em ordem de rowid (usa a chave interna: não varre a tabela a cada página). */
async function lerPagina(tabela, depoisDe = 0) {
  if (!PERMITIDAS.has(tabela)) throw new Error('Tabela fora da cópia de segurança.');
  const filtro = tabela === 'kv_simples' ? ` AND ${FILTRO_KV}` : '';
  const limite = tabela === 'kv_simples' ? 25 : LINHAS_POR_PAGINA;
  const rs = await getDb().execute({
    sql: `SELECT rowid AS _rowid_copia, * FROM ${tabela} WHERE rowid > ?${filtro} ORDER BY rowid LIMIT ?`,
    args: [Number(depoisDe) || 0, limite],
  });
  const linhas = [];
  let bytes = 0;
  let ultimo = Number(depoisDe) || 0;
  for (const r of rs.rows) {
    const { _rowid_copia: id, ...linha } = Object.fromEntries(rs.columns.map((c) => [c, r[c]]));
    const tamanho = Buffer.byteLength(JSON.stringify(linha));
    if (linhas.length && bytes + tamanho > BYTES_POR_PAGINA) break;
    linhas.push(linha);
    bytes += tamanho;
    ultimo = Number(id);
  }
  const terminou = linhas.length === rs.rows.length && rs.rows.length < limite;
  return { linhas, proximo: terminou ? null : ultimo };
}

/** Contagem física do estoque: fica no JSONBin, também sem outra cópia. */
async function lerContagemFisica() {
  const apiKey = process.env.JSONBIN_ESTOQUE_API_KEY;
  const binId = process.env.JSONBIN_ESTOQUE_BIN_ID;
  if (!apiKey || !binId) return null;
  const resp = await fetch(`https://api.jsonbin.io/v3/b/${binId}/latest`, { headers: { 'X-Master-Key': apiKey } });
  if (!resp.ok) throw new Error(`JSONBin respondeu ${resp.status} ao ler a contagem física.`);
  return (await resp.json()).record || null;
}

module.exports = { listarTabelas, lerPagina, lerContagemFisica };
