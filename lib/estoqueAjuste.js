// lib/estoqueAjuste.js
// Ajuste manual do estoque da empresa (tela Meu Estoque, pedido do Ricardo em
// 23/12/2026: "incluir na tela de estoque o ajuste para aumentar e diminuir").
// Decisões dele, no mesmo dia:
// - vale só para o estoque da EMPRESA (estoque_saldo). O Full vem do
//   marketplace uma vez por dia e não é ajustado aqui;
// - motivo obrigatório; cada ajuste guarda quem fez, quando, quanto e o
//   saldo antes/depois (tabela estoque_ajuste, histórico na tela);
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

const noCatalogo = (p, c, t) => !!(catalogo[p] && catalogo[p][c] && catalogo[p][c].includes(t));

let tabelaPronta = false;
async function garantirTabelaAjuste(db = getDb()) {
  if (tabelaPronta) return;
  await db.batch([
    `CREATE TABLE IF NOT EXISTS estoque_ajuste (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      produto TEXT NOT NULL, cor TEXT NOT NULL, tamanho TEXT NOT NULL,
      quantidade REAL NOT NULL,
      motivo TEXT NOT NULL, detalhe TEXT,
      por TEXT, em TEXT NOT NULL,
      saldo_antes REAL, saldo_depois REAL)`,
    'CREATE INDEX IF NOT EXISTS idx_estoque_ajuste_em ON estoque_ajuste(em)',
  ], 'write');
  tabelaPronta = true;
}

const texto = (v) => String(v == null ? '' : v).trim().slice(0, MAX_TEXTO);

/** Valida e grava 1 ajuste: soma `quantidade` (negativa = diminui) no saldo e registra no histórico. */
async function ajustarEstoque(corpo, por, db = getDb()) {
  const produto = texto(corpo && corpo.produto);
  const cor = texto(corpo && corpo.cor);
  const tamanho = texto(corpo && corpo.tamanho);
  const quantidade = Number(corpo && corpo.quantidade);
  const motivo = texto(corpo && corpo.motivo);
  const detalhe = texto(corpo && corpo.detalhe);
  if (!noCatalogo(produto, cor, tamanho)) throw new Error('Esse produto, cor e tamanho não estão na lista da contagem.');
  if (!Number.isInteger(quantidade) || quantidade === 0 || Math.abs(quantidade) > MAX_QTD) throw new Error('Informe uma quantidade inteira de peças, diferente de zero.');
  if (!MOTIVOS[motivo]) throw new Error('Escolha o motivo do ajuste.');
  if (motivo === 'outro' && !detalhe) throw new Error('Escreva o motivo do ajuste.');

  await garantirTabelaAjuste(db);
  const rs = await db.execute({ sql: 'SELECT saldo FROM estoque_saldo WHERE produto = ? AND cor = ? AND tamanho = ?', args: [produto, cor, tamanho] });
  const antes = rs.rows.length ? Number(rs.rows[0].saldo) || 0 : 0;
  const depois = antes + quantidade;
  const em = new Date().toISOString();
  await db.batch([
    {
      sql: `INSERT INTO estoque_saldo (produto, cor, tamanho, saldo, atualizado_em)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (produto, cor, tamanho) DO UPDATE SET
              saldo = estoque_saldo.saldo + ?,
              atualizado_em = excluded.atualizado_em`,
      args: [produto, cor, tamanho, quantidade, em, quantidade],
    },
    {
      sql: `INSERT INTO estoque_ajuste (produto, cor, tamanho, quantidade, motivo, detalhe, por, em, saldo_antes, saldo_depois)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [produto, cor, tamanho, quantidade, motivo, detalhe || null, texto(por) || null, em, antes, depois],
    },
  ], 'write');
  return { produto, cor, tamanho, quantidade, motivo, detalhe: detalhe || null, por: texto(por) || null, em, saldo_antes: antes, saldo_depois: depois };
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
