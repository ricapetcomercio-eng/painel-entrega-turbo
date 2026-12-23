// lib/estoqueSaldo.js
// Saldo de estoque que desce sozinho a cada venda gravada em historico_todos
// (ver lib/historicoTodos.js) e volta a subir se o pedido for cancelado ou
// devolvido depois. Começa do valor da última contagem física importada do
// painel-estoque-adesivo (importarContagemFisica) e manda um balanço
// mensal pra mesma planilha Google que a contagem física já usa
// (enviarBalancoMensalSeNecessario / enviarBalancoAgora), reaproveitando o
// Apps Script "EstoqueMobile_Corrigido.gs" já publicado (aba "Estoque
// Ricapet") — não muda nada do lado do Apps Script, só posta no mesmo
// formato que estoque.html já posta.
//
// Variáveis de ambiente necessárias:
//   JSONBIN_ESTOQUE_API_KEY, JSONBIN_ESTOQUE_BIN_ID — mesmas credenciais já
//     hardcoded em estoque.html (painel-estoque-adesivo), duplicadas aqui.
//   GOOGLE_SHEETS_WEBAPP_URL — mesma URL já hardcoded em estoque.html.

const fs = require('fs');
const path = require('path');
const { getDb } = require('./db');
const { kvGet, kvSet } = require('./kv');
const { buscarProdutoPorSku, NAO_MAPEADO } = require('./tabelaProdutos');
const { PRODUTO_ROLO, TAMANHO_ROLO, CORES_ROLO, AREA_M2_POR_PECA, ehFull, rolosContados } = require('./montagem');

// catalog.json vivia só em painel-estoque-adesivo (projeto Vercel separado,
// já desligado); agora que index.html/estoque.html daquele projeto viraram
// public/estoque.html etc. neste repo, o catálogo também mora aqui — lido
// direto do disco (mesmo deploy) em vez de um fetch HTTP pra outro domínio.
function lerCatalogo() {
  const conteudo = fs.readFileSync(path.join(__dirname, '../public/catalog.json'), 'utf8');
  return JSON.parse(conteudo);
}

/** Minúsculas, sem acento e sem espaço repetido — só pra comparar nomes. */
function normalizarNome(texto) {
  return String(texto == null ? '' : texto)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

let montados = null;
/** Produto montado na hora (nome normalizado) -> { linha "Sem Carpete", m² por peça ou null }. */
function obterMontados() {
  if (montados) return montados;
  const catalogo = lerCatalogo();
  const nomes = new Set(Object.keys(catalogo).map(normalizarNome));
  const areas = new Map(Object.entries(AREA_M2_POR_PECA).map(([p, a]) => [normalizarNome(p), a]));
  montados = new Map();
  for (const produto of Object.keys(catalogo)) {
    const m = produto.match(/^(.*) Sem Carpete$/);
    if (!m || nomes.has(normalizarNome(m[1]))) continue; // o produto pronto também é contado
    const cor = Object.keys(catalogo[produto])[0];
    montados.set(normalizarNome(m[1]), { nome: m[1], linha: { produto, cor, tamanho: catalogo[produto][cor][0] }, area: areas.get(normalizarNome(m[1])) || null });
  }
  return montados;
}

let indiceCatalogo = null;
/** Mapa "produto|cor|tamanho" normalizado -> nomes exatos do catalog.json. */
function obterIndiceCatalogo() {
  if (indiceCatalogo) return indiceCatalogo;
  const catalogo = lerCatalogo();
  const indice = new Map();
  for (const produto of Object.keys(catalogo)) {
    for (const cor of Object.keys(catalogo[produto] || {})) {
      for (const tamanho of catalogo[produto][cor] || []) {
        indice.set([produto, cor, tamanho].map(normalizarNome).join('|'), { produto, cor, tamanho });
      }
    }
  }
  indiceCatalogo = indice;
  return indice;
}

/**
 * A TABELA_AUXILIAR (tabelaProdutos.json) e o catálogo da contagem física
 * (catalog.json) não escrevem os nomes igual — "50x30" × "50X30", "Arranhador
 * De Braço" × "Arranhador de Braço"... e estoque_saldo diferencia maiúscula
 * de minúscula, então a baixa caía numa linha "fantasma" em vez da linha
 * contada (issue #249). Aqui a baixa é apontada pra linha do catálogo
 * quando existe uma equivalente; se não existir, continua como antes (linha
 * com os nomes da tabela).
 *
 * Arranhador de Braço: o catálogo separa Lado Direito/Lado Esquerdo e o SKU
 * diz o lado na última letra (…AzulD, …Cinza_E, …AzulD-690) — confirmado
 * pelo dono do projeto. SKU de par ("_Par") são duas linhas: ver
 * resolverLinhasCatalogo.
 */
function resolverLinhaCatalogo(info, sku) {
  let produto = info.produto;
  if (normalizarNome(produto) === 'arranhador de braco' && sku && !/par/i.test(sku)) {
    const lado = String(sku).trim().match(/([DE])(?:-\d+)?$/i);
    if (lado) produto = lado[1].toUpperCase() === 'D' ? 'Arranhador de Braço Lado Direito' : 'Arranhador de Braço Lado Esquerdo';
  }
  const chave = [produto, info.cor, info.tamanho].map(normalizarNome).join('|');
  return obterIndiceCatalogo().get(chave) || { produto: info.produto, cor: info.cor, tamanho: info.tamanho };
}

/**
 * Linhas do catálogo que uma venda (já em peças) movimenta. É uma só, menos no
 * par do Arranhador de Braço = 1 direito + 1 esquerdo (Ricardo, 22/12/2026).
 * O modelo Simples não tem lado no catálogo e continua numa linha só.
 * `montar` (venda que sai da empresa): produto montado na hora vira 1 sem
 * carpete + m² no rolo da cor (lib/montagem.js).
 */
function resolverLinhasCatalogo(info, sku, pecas, { montar = false } = {}) {
  const montado = montar && obterMontados().get(normalizarNome(info.produto));
  if (montado) {
    const linhas = [{ ...montado.linha, quantidade: pecas }];
    const cor = CORES_ROLO.find((c) => normalizarNome(c) === normalizarNome(info.cor));
    if (montado.area && cor) linhas.push({ produto: PRODUTO_ROLO, cor, tamanho: TAMANHO_ROLO, quantidade: Math.round(pecas * montado.area * 1e4) / 1e4 });
    return linhas;
  }
  if (normalizarNome(info.produto) === 'arranhador de braco' && /par/i.test(sku || '')) {
    const lados = ['Direito', 'Esquerdo'].map((l) => obterIndiceCatalogo().get(
      [`Arranhador de Braço Lado ${l}`, info.cor, info.tamanho].map(normalizarNome).join('|')));
    if (lados.every(Boolean)) return lados.map((l) => ({ ...l, quantidade: pecas / 2 }));
  }
  return [{ ...resolverLinhaCatalogo(info, sku), quantidade: pecas }];
}

/**
 * historico_todos é gravado via upsert (mesmo pedido pode ser regravado
 * várias vezes conforme o status muda) — por isso cada item vendido só
 * pode gerar UMA linha em estoque_baixas (chave id_unico+item_index).
 * Um pedido cancelado/devolvido nunca chega a criar linha; se já tinha
 * baixa aplicada de quando ainda era vendável, ela é revertida aqui.
 */
async function reconciliarEstoque(pedidos) {
  if (!pedidos || pedidos.length === 0) return { processados: 0 };
  const db = getDb();
  const agora = new Date().toISOString();
  let processados = 0;

  for (const pedido of pedidos) {
    const marketplace = pedido.marketplace || 'mercado_livre';
    const idUnico = `${marketplace}:${pedido.order_id}`;
    const naoVendavel = !!pedido.cancelado || !!pedido.devolvido;

    if (naoVendavel) {
      await reverterBaixasDoPedido(idUnico);
      continue;
    }

    const jaProcessado = await db.execute({
      sql: 'SELECT 1 FROM estoque_baixas WHERE id_unico = ? LIMIT 1',
      args: [idUnico],
    });
    if (jaProcessado.rows.length > 0) continue; // já decidido numa execução anterior

    const itens = pedido.itens || [];
    for (let i = 0; i < itens.length; i++) {
      const item = itens[i] || {};
      const quantidadeVendida = Number(item.quantidade) || 0;
      if (quantidadeVendida <= 0) continue;

      const info = buscarProdutoPorSku(item.sku);
      if (info === NAO_MAPEADO) {
        await db.execute({
          sql: `INSERT INTO estoque_vendas_nao_mapeadas
                  (id_unico, item_index, sku, quantidade, marketplace, conta, registrado_em)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id_unico, item_index) DO NOTHING`,
          args: [idUnico, i, item.sku || null, quantidadeVendida, marketplace, pedido.conta || null, agora],
        });
        continue;
      }

      // Kit/par sai do estoque com todas as peças: KIT20 vendido 1x = 20
      // peças (coluna UNIDADE da TABELA_AUXILIAR, issue #250). A quantidade
      // já multiplicada é a que fica em estoque_baixas, então o estorno
      // (reverterBaixasDoPedido) devolve o mesmo tanto.
      const pecas = quantidadeVendida * (Number(info.unidades) >= 1 ? Number(info.unidades) : 1);
      const linhas = resolverLinhasCatalogo(info, item.sku, pecas, { montar: !ehFull(pedido.forma_entrega) });

      // Par ou montagem: a 2ª linha usa item_index + 1000 (a chave é pedido + item_index).
      for (let parte = 0; parte < linhas.length; parte++) {
        const linha = linhas[parte];
        const quantidade = linha.quantidade;
        await db.execute({
          sql: `INSERT INTO estoque_saldo (produto, cor, tamanho, saldo, atualizado_em)
                VALUES (?, ?, ?, -?, ?)
                ON CONFLICT(produto, cor, tamanho) DO UPDATE SET
                  saldo = estoque_saldo.saldo - ?,
                  atualizado_em = ?`,
          args: [linha.produto, linha.cor, linha.tamanho, quantidade, agora, quantidade, agora],
        });
        await db.execute({
          sql: `INSERT INTO estoque_baixas
                  (id_unico, item_index, produto, cor, tamanho, quantidade, sku, aplicado_em, revertido)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
                ON CONFLICT(id_unico, item_index) DO NOTHING`,
          args: [idUnico, i + parte * 1000, linha.produto, linha.cor, linha.tamanho, quantidade, item.sku || null, agora],
        });
      }
    }
    processados++;
  }

  return { processados };
}

/**
 * Devolve pro saldo qualquer baixa ainda não revertida desse pedido.
 * Chamada tanto por reconciliarEstoque (pedido já vem cancelado/devolvido
 * no upsert) quanto por marcarDevolucao em lib/historicoTodos.js (devolução
 * que só é descoberta depois, por um processo de enriquecimento separado —
 * não passa por registrarHistoricoTodos).
 */
async function reverterBaixasDoPedido(idUnico) {
  const db = getDb();
  const rs = await db.execute({
    sql: 'SELECT item_index, produto, cor, tamanho, quantidade FROM estoque_baixas WHERE id_unico = ? AND revertido = 0',
    args: [idUnico],
  });
  if (rs.rows.length === 0) return 0;

  const agora = new Date().toISOString();
  for (const row of rs.rows) {
    await db.execute({
      sql: `INSERT INTO estoque_saldo (produto, cor, tamanho, saldo, atualizado_em)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(produto, cor, tamanho) DO UPDATE SET
              saldo = estoque_saldo.saldo + ?,
              atualizado_em = ?`,
      args: [row.produto, row.cor, row.tamanho, row.quantidade, agora, row.quantidade, agora],
    });
  }
  await db.execute({
    sql: 'UPDATE estoque_baixas SET revertido = 1, revertido_em = ? WHERE id_unico = ? AND revertido = 0',
    args: [agora, idUnico],
  });
  return rs.rows.length;
}

/**
 * Busca a contagem física mais recente salva pelo painel-estoque-adesivo
 * (JSONBin, chave "estoque.stock") e usa como novo valor de saldo — sempre
 * sobrescreve (a contagem física é a verdade nova), não tenta reconciliar
 * com baixas antigas.
 *
 * O JSONBin só guarda contagem pras combinações produto/cor/tamanho que
 * alguém já digitou pelo menos uma vez — a maioria do catálogo nunca foi
 * contada e não aparece lá. Por isso usamos também catalog.json (publicado
 * pelo painel-estoque-adesivo, gerado de estoque.html via
 * scripts/gerar_catalog_json.py naquele repo) como a lista COMPLETA de
 * produto/cor/tamanho que existem — cada combinação sem contagem salva
 * ainda entra em estoque_saldo com saldo 0, em vez de simplesmente não
 * existir. Sem isso o saldo automático fica bem menor que o catálogo real
 * (e menor que a planilha "Estoque Ricapet", que sempre lista tudo).
 */
async function importarContagemFisica() {
  const apiKey = process.env.JSONBIN_ESTOQUE_API_KEY;
  const binId = process.env.JSONBIN_ESTOQUE_BIN_ID;
  if (!apiKey || !binId) {
    throw new Error('Faltam as variáveis de ambiente JSONBIN_ESTOQUE_API_KEY e/ou JSONBIN_ESTOQUE_BIN_ID.');
  }

  const respJsonbin = await fetch(`https://api.jsonbin.io/v3/b/${binId}/latest`, { headers: { 'X-Master-Key': apiKey } });
  if (!respJsonbin.ok) throw new Error(`JSONBin respondeu ${respJsonbin.status} ao buscar a contagem física.`);

  const json = await respJsonbin.json();
  const stock = (json.record && json.record.estoque && json.record.estoque.stock) || {};
  // Sem nenhum produto contado, importar zeraria o saldo de tudo.
  if (!Object.keys(stock).length) throw new Error('A contagem física veio vazia; o saldo não foi alterado.');
  const catalogo = lerCatalogo();

  const db = getDb();
  const agora = new Date().toISOString();
  let atualizados = 0;

  for (const produto of Object.keys(catalogo)) {
    for (const cor of Object.keys(catalogo[produto] || {})) {
      for (const tamanho of catalogo[produto][cor] || []) {
        const entrada = stock[produto] && stock[produto][cor] && stock[produto][cor][tamanho];
        const saldo = Number(entrada && entrada.proprio) || 0;
        await db.execute({
          sql: `INSERT INTO estoque_saldo (produto, cor, tamanho, saldo, atualizado_em)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(produto, cor, tamanho) DO UPDATE SET
                  saldo = excluded.saldo,
                  atualizado_em = excluded.atualizado_em`,
          args: [produto, cor, tamanho, saldo, agora],
        });
        atualizados++;
      }
    }
  }

  // Rolos: a contagem é em rolos, o saldo em m².
  for (const [cor, r] of Object.entries(rolosContados(json.record.estoque.rolls))) {
    await db.execute({
      sql: `INSERT INTO estoque_saldo (produto, cor, tamanho, saldo, atualizado_em)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(produto, cor, tamanho) DO UPDATE SET
              saldo = excluded.saldo,
              atualizado_em = excluded.atualizado_em`,
      args: [PRODUTO_ROLO, cor, TAMANHO_ROLO, r.m2, agora],
    });
  }

  return { atualizados };
}

/**
 * Igual importarContagemFisica, mas só PREENCHE combinações produto/cor/
 * tamanho que ainda não existem em estoque_saldo (saldo 0) — nunca
 * sobrescreve uma linha que já existe. Usada uma vez pra completar o
 * catálogo depois que catalog.json passou a existir, sem perder baixas de
 * venda já aplicadas nas combinações que já estavam sendo rastreadas.
 * importarContagemFisica continua sendo o jeito certo de definir um novo
 * baseline de verdade (contagem física nova por cima de tudo).
 */
async function completarCatalogoFaltante() {
  const catalogo = lerCatalogo();

  const db = getDb();
  const agora = new Date().toISOString();
  const antes = (await db.execute('SELECT COUNT(*) AS n FROM estoque_saldo')).rows[0].n;

  for (const produto of Object.keys(catalogo)) {
    for (const cor of Object.keys(catalogo[produto] || {})) {
      for (const tamanho of catalogo[produto][cor] || []) {
        await db.execute({
          sql: `INSERT INTO estoque_saldo (produto, cor, tamanho, saldo, atualizado_em)
                VALUES (?, ?, ?, 0, ?)
                ON CONFLICT(produto, cor, tamanho) DO NOTHING`,
          args: [produto, cor, tamanho, agora],
        });
      }
    }
  }

  const depois = (await db.execute('SELECT COUNT(*) AS n FROM estoque_saldo')).rows[0].n;
  return { adicionados: depois - antes, total: depois };
}

/**
 * Lê de volta o bloco mais recente já gravado na aba "Estoque Ricapet"
 * (via o doGet do mesmo Apps Script que enviarParaPlanilha/gravarNoSheets
 * já usa) e usa como novo valor de saldo — sempre sobrescreve, igual
 * importarContagemFisica. Complementa a importação do JSONBin: cobre
 * contagens que tenham sido feitas/editadas direto na planilha, sem passar
 * pelo painel-estoque-adesivo.
 */
async function importarSaldoDaPlanilha() {
  const url = process.env.GOOGLE_SHEETS_WEBAPP_URL;
  if (!url) throw new Error('Falta a variável de ambiente GOOGLE_SHEETS_WEBAPP_URL.');

  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Planilha respondeu ${resp.status} ao buscar o saldo.`);
  const json = await resp.json();
  if (!json.ok) throw new Error('doGet da planilha retornou erro: ' + json.error);

  const db = getDb();
  const agora = new Date().toISOString();
  let atualizados = 0;

  for (const linha of json.linhas || []) {
    const tamanho = linha.medida === 'única' ? '-' : linha.medida;
    const saldo = Number(linha.qtd) || 0;
    await db.execute({
      sql: `INSERT INTO estoque_saldo (produto, cor, tamanho, saldo, atualizado_em)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(produto, cor, tamanho) DO UPDATE SET
              saldo = excluded.saldo,
              atualizado_em = excluded.atualizado_em`,
      args: [linha.produto, linha.cor, tamanho, saldo, agora],
    });
    atualizados++;
  }

  return { data_do_bloco: json.data, atualizados };
}

/** Linhas no mesmo formato que buildRowsForSheet() já usa em estoque.html. */
async function gerarLinhasBalanco() {
  const db = getDb();
  // Rolo fica fora: a planilha tem as linhas de rolo dela, em rolos e não em m².
  const rs = await db.execute({ sql: 'SELECT produto, cor, tamanho, saldo FROM estoque_saldo WHERE produto <> ? ORDER BY produto, tamanho, cor', args: [PRODUTO_ROLO] });
  return rs.rows.map((r) => ({
    produto: r.produto,
    cor: r.cor,
    medida: r.tamanho === '-' ? 'única' : r.tamanho,
    ricapet: r.saldo,
    full: 0,
  }));
}

async function enviarParaPlanilha(rows) {
  const url = process.env.GOOGLE_SHEETS_WEBAPP_URL;
  if (!url) throw new Error('Falta a variável de ambiente GOOGLE_SHEETS_WEBAPP_URL.');
  const resp = await fetch(url, {
    method: 'POST',
    body: JSON.stringify({ rows, data: new Date().toISOString() }),
  });
  let json = {};
  try { json = await resp.json(); } catch (e) { /* corpo vazio/inesperado */ }
  if (!resp.ok || !json.ok) throw new Error('Apps Script recusou o envio do balanço: ' + JSON.stringify(json));
  return json;
}

async function enviarBalancoAgora() {
  const rows = await gerarLinhasBalanco();
  return enviarParaPlanilha(rows);
}

/** Chamada a cada ciclo do collect.js — só envia de fato uma vez por mês. */
async function enviarBalancoMensalSeNecessario() {
  const mesAtual = new Date().toISOString().slice(0, 7); // 'YYYY-MM'
  const ultimoMesEnviado = await kvGet('entrega_turbo:balanco_mensal_ultimo_mes');
  if (ultimoMesEnviado === mesAtual) {
    return { pulado: true, motivo: `Balanço de ${mesAtual} já enviado.` };
  }
  const resultado = await enviarBalancoAgora();
  await kvSet('entrega_turbo:balanco_mensal_ultimo_mes', mesAtual);
  return { pulado: false, mes: mesAtual, resultado };
}

/**
 * Correção pontual, única: a planilha TABELA_PRODUTOS tinha uma linha
 * duplicada do SKU ArranhadorAdesivo_Bege200x50 com a coluna COR errada
 * ("Arranhador Adesivo" em vez de "Bege") — como o gerador de
 * tabelaProdutos.json usa a última ocorrência do SKU, isso criou uma
 * linha "Arranhador Adesivo / Arranhador Adesivo / 200x50" em
 * estoque_saldo antes da planilha ser corrigida. Já corrigido na
 * planilha e no tabelaProdutos.json — isto só limpa o que já tinha sido
 * gravado errado: soma o saldo da linha errada na linha certa (Bege) e
 * corrige as baixas já registradas, pra não perder nem duplicar nada.
 */
async function corrigirCorArranhadorAdesivoBege() {
  const db = getDb();
  const errado = { produto: 'Arranhador Adesivo', cor: 'Arranhador Adesivo', tamanho: '200x50' };
  const certo = { produto: 'Arranhador Adesivo', cor: 'Bege', tamanho: '200x50' };
  const agora = new Date().toISOString();

  const linhaErrada = (await db.execute({
    sql: 'SELECT saldo FROM estoque_saldo WHERE produto = ? AND cor = ? AND tamanho = ?',
    args: [errado.produto, errado.cor, errado.tamanho],
  })).rows[0];

  let saldoMovido = 0;
  if (linhaErrada) {
    saldoMovido = linhaErrada.saldo;
    await db.execute({
      sql: `INSERT INTO estoque_saldo (produto, cor, tamanho, saldo, atualizado_em)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(produto, cor, tamanho) DO UPDATE SET
              saldo = estoque_saldo.saldo + ?,
              atualizado_em = ?`,
      args: [certo.produto, certo.cor, certo.tamanho, saldoMovido, agora, saldoMovido, agora],
    });
    await db.execute({
      sql: 'DELETE FROM estoque_saldo WHERE produto = ? AND cor = ? AND tamanho = ?',
      args: [errado.produto, errado.cor, errado.tamanho],
    });
  }

  await db.execute({
    sql: 'UPDATE estoque_baixas SET produto = ?, cor = ?, tamanho = ? WHERE produto = ? AND cor = ? AND tamanho = ?',
    args: [certo.produto, certo.cor, certo.tamanho, errado.produto, errado.cor, errado.tamanho],
  });

  return { linha_errada_encontrada: !!linhaErrada, saldo_movido_para_bege: saldoMovido };
}

module.exports = {
  reconciliarEstoque,
  resolverLinhaCatalogo,
  resolverLinhasCatalogo,
  obterMontados,
  reverterBaixasDoPedido,
  importarContagemFisica,
  importarSaldoDaPlanilha,
  completarCatalogoFaltante,
  corrigirCorArranhadorAdesivoBege,
  gerarLinhasBalanco,
  enviarBalancoAgora,
  enviarBalancoMensalSeNecessario,
};
