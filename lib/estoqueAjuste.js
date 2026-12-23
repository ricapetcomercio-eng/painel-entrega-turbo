// lib/estoqueAjuste.js
// Ajuste manual do estoque da empresa (tela Meu Estoque, pedido do Ricardo em
// 23/12/2026: "incluir na tela de estoque o ajuste para aumentar e diminuir").
// Decisões dele, no mesmo dia:
// - vale só para o estoque da EMPRESA (estoque_saldo). O Full vem do
//   marketplace uma vez por dia e não é ajustado aqui;
// - ajuste direto na grade da tela, com − / + ou digitando o número, e um
//   "Salvar" para todos de uma vez; motivo OPCIONAL (Ricardo mudou de ideia no
//   mesmo dia: "o motivo pode ser opcional"); cada ajuste guarda quem fez,
//   quando, quanto e o saldo antes/depois (tabela estoque_ajuste);
// - pode ajustar quem tem a página Estoque liberada em Acessos.
// Até aqui o saldo só mudava por venda, estorno ou contagem física. A próxima
// contagem física continua substituindo o saldo inteiro (o ajuste feito antes
// dela deixa de contar, porque a contagem já é o número novo).

const { getDb } = require('./db');
const catalogo = require('../public/catalog.json');

const MOTIVOS = {
  producao: 'Produção',
  compra: 'Compra / entrada de mercadoria',
  perda: 'Perda / avaria',
  correcao: 'Correção de contagem',
  outro: 'Outro',
};
const MAX_QTD = 100000;
const MAX_TEXTO = 200;
const MAX_ITENS = 200;

const noCatalogo = (p, c, t) => !!(catalogo[p] && catalogo[p][c] && catalogo[p][c].includes(t));

let tabelaPronta = false;
async function garantirTabelaAjuste(db = getDb()) {
  if (tabelaPronta) return;
  await db.batch([
    `CREATE TABLE IF NOT EXISTS estoque_ajuste (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      produto TEXT NOT NULL, cor TEXT NOT NULL, tamanho TEXT NOT NULL,
      quantidade REAL NOT NULL,
      motivo TEXT, detalhe TEXT,
      por TEXT, em TEXT NOT NULL,
      saldo_antes REAL, saldo_depois REAL)`,
    'CREATE INDEX IF NOT EXISTS idx_estoque_ajuste_em ON estoque_ajuste(em)',
  ], 'write');
  tabelaPronta = true;
}

const texto = (v) => String(v == null ? '' : v).trim().slice(0, MAX_TEXTO);

/**
 * Valida e grava os ajustes: soma `quantidade` (negativa = diminui) no saldo de
 * cada linha e registra no histórico. Corpo: { itens: [{produto, cor, tamanho,
 * quantidade}], motivo?, detalhe? } (ou 1 item solto nos mesmos campos).
 * Motivo é opcional (Ricardo, 23/12/2026); quando vem, tem de ser da lista.
 */
async function ajustarEstoque(corpo, por, db = getDb()) {
  const c = corpo || {};
  const lista = Array.isArray(c.itens) ? c.itens : [c];
  if (!lista.length || lista.length > MAX_ITENS) throw new Error(`Envie de 1 a ${MAX_ITENS} ajustes por vez.`);
  const motivo = texto(c.motivo);
  const detalhe = texto(c.detalhe);
  if (motivo && !MOTIVOS[motivo]) throw new Error('Motivo desconhecido.');
  const soma = new Map();
  for (const i of lista) {
    const produto = texto(i && i.produto); const cor = texto(i && i.cor); const tamanho = texto(i && i.tamanho);
    const quantidade = Number(i && i.quantidade);
    if (!noCatalogo(produto, cor, tamanho)) throw new Error(`${produto || 'Produto'} ${cor} ${tamanho}: não está na lista da contagem.`);
    if (!Number.isInteger(quantidade) || quantidade === 0 || Math.abs(quantidade) > MAX_QTD) throw new Error(`${produto} ${cor} ${tamanho}: informe um número inteiro de peças, diferente de zero.`);
    const k = `${produto}|${cor}|${tamanho}`;
    soma.set(k, { produto, cor, tamanho, quantidade: ((soma.get(k) || {}).quantidade || 0) + quantidade });
  }
  const itens = [...soma.values()].filter((i) => i.quantidade !== 0);
  if (!itens.length) throw new Error('Nada para ajustar.');

  await garantirTabelaAjuste(db);
  const antes = new Map();
  const rs = await db.execute({
    sql: `SELECT produto, cor, tamanho, saldo FROM estoque_saldo WHERE ${itens.map(() => '(produto = ? AND cor = ? AND tamanho = ?)').join(' OR ')}`,
    args: itens.flatMap((i) => [i.produto, i.cor, i.tamanho]),
  });
  rs.rows.forEach((r) => antes.set(`${r.produto}|${r.cor}|${r.tamanho}`, Number(r.saldo) || 0));
  const em = new Date().toISOString();
  const quem = texto(por) || null;
  const feitos = itens.map((i) => {
    const a = antes.get(`${i.produto}|${i.cor}|${i.tamanho}`) || 0;
    return { ...i, motivo: motivo || null, detalhe: detalhe || null, por: quem, em, saldo_antes: a, saldo_depois: a + i.quantidade };
  });
  await db.batch(feitos.flatMap((f) => [
    {
      sql: `INSERT INTO estoque_saldo (produto, cor, tamanho, saldo, atualizado_em)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (produto, cor, tamanho) DO UPDATE SET
              saldo = estoque_saldo.saldo + ?,
              atualizado_em = excluded.atualizado_em`,
      args: [f.produto, f.cor, f.tamanho, f.quantidade, em, f.quantidade],
    },
    {
      sql: `INSERT INTO estoque_ajuste (produto, cor, tamanho, quantidade, motivo, detalhe, por, em, saldo_antes, saldo_depois)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [f.produto, f.cor, f.tamanho, f.quantidade, f.motivo, f.detalhe, quem, em, f.saldo_antes, f.saldo_depois],
    },
  ]), 'write');
  return feitos;
}

/** Últimos ajustes (mais novos primeiro). `desde` (ISO) filtra pela data, com índice. */
async function listarAjustes({ desde = null, limite = 50 } = {}, db = getDb()) {
  await garantirTabelaAjuste(db);
  const rs = await db.execute(desde
    ? { sql: 'SELECT * FROM estoque_ajuste WHERE em >= ? ORDER BY em DESC LIMIT ?', args: [desde, limite] }
    : { sql: 'SELECT * FROM estoque_ajuste ORDER BY em DESC LIMIT ?', args: [limite] });
  return rs.rows.map((r) => ({
    id: Number(r.id), produto: r.produto, cor: r.cor, tamanho: r.tamanho, quantidade: Number(r.quantidade),
    motivo: r.motivo, detalhe: r.detalhe || null, por: r.por || null, em: r.em,
    saldo_antes: r.saldo_antes == null ? null : Number(r.saldo_antes), saldo_depois: r.saldo_depois == null ? null : Number(r.saldo_depois),
  }));
}

module.exports = { ajustarEstoque, listarAjustes, garantirTabelaAjuste, MOTIVOS };
