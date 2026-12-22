// lib/kv.js
// Substituto simples de get/set/del do Redis, usando a tabela kv_simples
// do Turso. Serializa valores automaticamente em JSON (o Upstash fazia
// isso de forma transparente; aqui replicamos o mesmo comportamento).

const { getDb } = require('./db');

// Falha passageira do Turso (ex.: "SQLITE_IOERR: disk I/O error", 22/12/2026,
// derrubou duas coletas): tenta de novo até 2 vezes. Só aqui, porque ler,
// gravar por chave e apagar por chave podem ser repetidos sem duplicar nada.
const ESPERAS_MS = [300, 1000];
function falhaPassageira(err) {
  return /SQLITE_IOERR|SQLITE_BUSY|disk I\/O error|ECONNRESET|ETIMEDOUT|fetch failed/i
    .test(`${(err && err.code) || ''} ${(err && err.message) || ''}`);
}
async function executar(comando) {
  for (let tentativa = 0; ; tentativa++) {
    try {
      return await getDb().execute(comando);
    } catch (err) {
      if (tentativa >= ESPERAS_MS.length || !falhaPassageira(err)) throw err;
      await new Promise((ok) => setTimeout(ok, ESPERAS_MS[tentativa]));
    }
  }
}

async function kvGet(chave) {
  const rs = await executar({ sql: 'SELECT valor FROM kv_simples WHERE chave = ?', args: [chave] });
  if (!rs.rows[0]) return null;
  const valor = rs.rows[0].valor;
  if (valor === null || valor === undefined) return null;
  try {
    return JSON.parse(valor);
  } catch (e) {
    return valor; // valor não-JSON (string simples) — devolve como veio
  }
}

async function kvSet(chave, valor) {
  const serializado = typeof valor === 'string' ? valor : JSON.stringify(valor);
  await executar({
    sql: `INSERT INTO kv_simples (chave, valor, atualizado_em) VALUES (?, ?, ?)
          ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor, atualizado_em = excluded.atualizado_em`,
    args: [chave, serializado, Date.now()],
  });
}

async function kvDel(chave) {
  await executar({ sql: 'DELETE FROM kv_simples WHERE chave = ?', args: [chave] });
}

module.exports = { kvGet, kvSet, kvDel };
