// api/debug.js
// Rota de diagnóstico consolidada — combina várias checagens pontuais num
// único arquivo, para não gastar mais "slots" de Serverless Function no
// plano Hobby da Vercel (limite de 12 por deployment). Sempre que precisar
// de mais uma checagem rápida, adicione um novo "tipo" aqui em vez de criar
// um arquivo novo.
//
// Uso:
//   /api/debug?tipo=ml-claims&conta=ricapet&dias=30&secret=SEU_CRON_SECRET
//   /api/debug?tipo=shopee-returns&loja=thapets&secret=SEU_CRON_SECRET

const { getMLAccessToken } = require('../lib/mlAuth');
const { shopeeGet } = require('../lib/shopeeAuth');
const { getDb } = require('../lib/db');
const { getRedis } = require('../lib/redis');
const { kvGet, kvSet, kvDel } = require('../lib/kv');
const { getOmieConfig, listarTitulosPorDia } = require('../lib/omieContasPagar');
const { resolverPedidoBipagem, resolverBipagensPendentes } = require('../lib/bipagemResolver');
const { resumirClaimsPeriodo } = require('../lib/mlClaims');
const { importarContagemFisica, importarSaldoDaPlanilha, completarCatalogoFaltante, corrigirCorArranhadorAdesivoBege, enviarBalancoAgora } = require('../lib/estoqueSaldo');
const { montarCalculoEstoque } = require('../lib/estoqueCalculo');
const backup = require('../lib/backup');
const { montarMeuEstoque, gravarRelatorioFull } = require('../lib/meuEstoque');
const { ajustarEstoque, listarAjustes, MOTIVOS: MOTIVOS_AJUSTE } = require('../lib/estoqueAjuste');
const { dataFusoLoja, isoDeDiaHoraLoja, resolverMarcacoes } = require('../lib/registrosPonto');
const { normalizarFechamento, gravarFechamento, lerFechamentos } = require('../lib/fechamento');
const { lerBaseFechamento, lerPedidosMensais, lerPremissas: lerPremissasTransparencia, gravarPremissas: gravarPremissasTransparencia } = require('../lib/transparencia');
const { gravarMetasLucro } = require('../lib/lucroMetas');
const fornecedores = require('../lib/fornecedores');
const comprasOmie = require('../lib/comprasOmie');
const pagamentosOmie = require('../lib/pagamentosOmie');
const { gravarConfigRelatorios, gravarAjusteAnuncio, gravarCustosSku } = require('../lib/relatoriosConfig');
const { preencherCustosDe, MAX_SOB_DEMANDA } = require('../lib/lucroVenda');
const { sincronizarAnuncios } = require('../lib/anuncios');

const TABELAS_SQL = [
  `CREATE TABLE IF NOT EXISTS kv_simples (
    chave TEXT PRIMARY KEY,
    valor TEXT,
    atualizado_em INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS shopee_tokens (
    loja TEXT PRIMARY KEY,
    access_token TEXT,
    refresh_token TEXT,
    shop_id TEXT,
    expires_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS ml_tokens (
    conta TEXT PRIMARY KEY,
    access_token TEXT,
    refresh_token TEXT,
    user_id TEXT,
    expires_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS mp_tokens (
    conta TEXT PRIMARY KEY,
    access_token TEXT,
    refresh_token TEXT,
    user_id TEXT,
    expires_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS historico_flex (
    id_unico TEXT PRIMARY KEY,
    marketplace TEXT,
    conta TEXT,
    order_id TEXT,
    date_created TEXT,
    date_created_ts INTEGER,
    total_amount REAL,
    shipment_id TEXT,
    coletado INTEGER,
    categoria TEXT,
    tipo TEXT,
    deadline TEXT,
    status_envio TEXT,
    coletado_em TEXT,
    entregue_em TEXT,
    horas_ate_coleta REAL,
    horas_ate_entrega REAL,
    itens TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_historico_flex_data ON historico_flex(date_created_ts)`,
  `CREATE TABLE IF NOT EXISTS historico_todos (
    id_unico TEXT PRIMARY KEY,
    marketplace TEXT,
    conta TEXT,
    order_id TEXT,
    date_created TEXT,
    date_created_ts INTEGER,
    total_amount REAL,
    forma_entrega TEXT,
    status_envio TEXT,
    status_pedido TEXT,
    cancelado INTEGER,
    estado TEXT,
    cidade TEXT,
    categoria TEXT,
    coletado INTEGER,
    coletado_em TEXT,
    entregue_em TEXT,
    horas_ate_coleta REAL,
    horas_ate_entrega REAL,
    prazo_entrega TEXT,
    atrasado INTEGER,
    devolvido INTEGER,
    devolucao_claim_id TEXT,
    devolucao_status TEXT,
    devolucao_reason_id TEXT,
    reclamado INTEGER,
    reclamacao_claim_id TEXT,
    reclamacao_status TEXT,
    reclamacao_motivo TEXT,
    reclamacao_tipo TEXT,
    itens TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_historico_todos_data ON historico_todos(date_created_ts)`,
  `CREATE TABLE IF NOT EXISTS historico_turbo (
    id_unico TEXT PRIMARY KEY,
    marketplace TEXT,
    conta TEXT,
    order_id TEXT,
    date_created TEXT,
    date_created_ts INTEGER,
    total_amount REAL,
    estado TEXT,
    cidade TEXT,
    itens TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_historico_turbo_data ON historico_turbo(date_created_ts)`,
  `CREATE TABLE IF NOT EXISTS historico_turbo_live (
    id_unico TEXT PRIMARY KEY,
    marketplace TEXT,
    conta TEXT,
    order_id TEXT,
    date_created TEXT,
    date_created_ts INTEGER,
    total_amount REAL,
    categoria TEXT,
    status_pedido TEXT,
    resolvido_em TEXT,
    deadline TEXT,
    itens TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_historico_turbo_live_data ON historico_turbo_live(date_created_ts)`,
  `CREATE TABLE IF NOT EXISTS estoque_saldo (
    produto TEXT NOT NULL,
    cor TEXT NOT NULL,
    tamanho TEXT NOT NULL,
    saldo REAL NOT NULL DEFAULT 0,
    atualizado_em TEXT,
    PRIMARY KEY (produto, cor, tamanho)
  )`,
  `CREATE TABLE IF NOT EXISTS estoque_baixas (
    id_unico TEXT NOT NULL,
    item_index INTEGER NOT NULL,
    produto TEXT,
    cor TEXT,
    tamanho TEXT,
    quantidade REAL,
    sku TEXT,
    aplicado_em TEXT,
    revertido INTEGER NOT NULL DEFAULT 0,
    revertido_em TEXT,
    PRIMARY KEY (id_unico, item_index)
  )`,
  `CREATE TABLE IF NOT EXISTS estoque_vendas_nao_mapeadas (
    id_unico TEXT NOT NULL,
    item_index INTEGER NOT NULL,
    sku TEXT,
    quantidade REAL,
    marketplace TEXT,
    conta TEXT,
    registrado_em TEXT,
    PRIMARY KEY (id_unico, item_index)
  )`,
  `CREATE TABLE IF NOT EXISTS funcionarios (
    id TEXT PRIMARY KEY,
    nome TEXT NOT NULL,
    pin_hash TEXT NOT NULL,
    ativo INTEGER NOT NULL DEFAULT 1,
    criado_em TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS registros_ponto (
    id TEXT PRIMARY KEY,
    funcionario_id TEXT NOT NULL,
    tipo TEXT NOT NULL,
    registrado_em TEXT NOT NULL,
    metodo_validacao TEXT NOT NULL,
    latitude REAL,
    longitude REAL,
    distancia_metros REAL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_registros_ponto_funcionario ON registros_ponto(funcionario_id, registrado_em)`,
  `CREATE TABLE IF NOT EXISTS solicitacoes_ponto (
    id TEXT PRIMARY KEY,
    funcionario_id TEXT NOT NULL,
    data_referente TEXT NOT NULL,
    motivo TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pendente',
    criada_em TEXT NOT NULL,
    resolvida_em TEXT,
    resolvida_por TEXT,
    resposta_admin TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_solicitacoes_ponto_func ON solicitacoes_ponto(funcionario_id, data_referente)`,
  `CREATE TABLE IF NOT EXISTS jornadas_ponto (
    funcionario_id TEXT NOT NULL,
    dia_semana INTEGER NOT NULL,
    minutos_previstos INTEGER NOT NULL DEFAULT 0,
    entrada_ref TEXT,
    saida_ref TEXT,
    intervalo_min INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (funcionario_id, dia_semana)
  )`,
  `CREATE TABLE IF NOT EXISTS abonos_ponto (
    funcionario_id TEXT NOT NULL,
    data TEXT NOT NULL,
    tipo TEXT NOT NULL,
    observacao TEXT,
    criado_por TEXT,
    criado_em TEXT NOT NULL,
    PRIMARY KEY (funcionario_id, data)
  )`,
  // Relatório de bipagem (checkout_bipagem.py, C:\RobotOmie, local) —
  // enviado 1x por dia por enviar_relatorio_bipagem_nuvem.py, pra alimentar
  // um dashboard futuro sem depender de login manual no sistema local.
  `CREATE TABLE IF NOT EXISTS bipagem_diaria (
    id_unico TEXT PRIMARY KEY,
    empresa TEXT NOT NULL,
    data TEXT NOT NULL,
    hora TEXT,
    cliente TEXT,
    n_id_pedido TEXT,
    n_id_nfe TEXT,
    tipo_envio TEXT,
    bipado_por TEXT,
    bipado_ip TEXT,
    marcado_manualmente INTEGER,
    bipado_em_ts INTEGER,
    atualizado_em TEXT,
    order_id_resolvido TEXT,
    marketplace_resolvido TEXT,
    resolvido_em TEXT,
    resolver_erro TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bipagem_diaria_data ON bipagem_diaria(data)`,
  `CREATE INDEX IF NOT EXISTS idx_bipagem_diaria_ts ON bipagem_diaria(bipado_em_ts)`,
  // Controle de acesso por página (tela Acessos, só super_admin) — presença
  // de linha = acesso liberado. Sem linha nenhuma = sem acesso a nada (o
  // próprio flag admin continua controlando só o login em si).
  `CREATE TABLE IF NOT EXISTS funcionarios_paginas (
    funcionario_id TEXT NOT NULL,
    pagina TEXT NOT NULL,
    concedida_em TEXT NOT NULL,
    concedida_por TEXT,
    PRIMARY KEY (funcionario_id, pagina)
  )`,
];

// Colunas adicionadas depois que as tabelas de ponto já existiam. ALTER é
// idempotente aqui: se a coluna já existe o Turso rejeita com "duplicate
// column name" e a gente ignora (dá pra rodar criar-tabelas de novo à vontade).
const ALTERS_PONTO = [
  "ALTER TABLE funcionarios ADD COLUMN admin INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE funcionarios ADD COLUMN cpf TEXT",
  "ALTER TABLE funcionarios ADD COLUMN super_admin INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE funcionarios ADD COLUMN cargo TEXT",
  // Bloqueio por tentativas erradas de PIN seguidas (ver MAX_TENTATIVAS_LOGIN
  // em debugPontoLogin) -- zerado a cada login certo.
  "ALTER TABLE funcionarios ADD COLUMN tentativas_login_falhas INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE funcionarios ADD COLUMN bloqueado_login_ate TEXT",
  "ALTER TABLE registros_ponto ADD COLUMN origem TEXT NOT NULL DEFAULT 'batida'",
  "ALTER TABLE registros_ponto ADD COLUMN motivo TEXT",
  "ALTER TABLE registros_ponto ADD COLUMN editado_por TEXT",
  "ALTER TABLE registros_ponto ADD COLUMN editado_em TEXT",
  "ALTER TABLE registros_ponto ADD COLUMN registrado_em_original TEXT",
  // Fase 4 -- inalterabilidade: NSR sequencial + hash encadeado. A partir daqui
  // registros_ponto vira append-only (correção = registro novo de ajuste).
  "ALTER TABLE registros_ponto ADD COLUMN nsr INTEGER",
  "ALTER TABLE registros_ponto ADD COLUMN hash TEXT",
  "ALTER TABLE registros_ponto ADD COLUMN hash_anterior TEXT",
  "ALTER TABLE registros_ponto ADD COLUMN ref_nsr INTEGER",
  "ALTER TABLE registros_ponto ADD COLUMN cnpj TEXT",
  "CREATE TABLE IF NOT EXISTS config_ponto (chave TEXT PRIMARY KEY, valor TEXT)",
];

// Corrige shipment_id gravados como "123456789.0" em vez de "123456789" —
// bug no INSERT que não convertia o número pra string antes de gravar numa
// coluna TEXT, fazendo o SQLite aplicar a conversão REAL->TEXT (que sempre
// inclui ".0"). Isso quebrava a reverificação de status desses pedidos pra
// sempre, porque "123456789.0" não é um shipment_id válido na API do ML.
// ⚠️ out/2026: mesmo bug confirmado também em historico_todos (tabela do
// "ML geral", mais nova) — montarPedidoGenerico (lib/mlAllOrders.js) tinha
// a mesma falta do String(...) que montarPedidoFlex já tinha aqui. As duas
// origens já foram corrigidas no código (não deve voltar a acontecer pra
// pedido novo); esta rota agora limpa as duas tabelas, pra cobrir o que já
// tinha sido gravado errado antes da correção.
async function debugCorrigirShipmentId(req, res) {
  const db = getDb();
  const antesFlex = await db.execute(
    "SELECT id_unico, shipment_id FROM historico_flex WHERE shipment_id LIKE '%.0'"
  );
  await db.execute(
    "UPDATE historico_flex SET shipment_id = SUBSTR(shipment_id, 1, LENGTH(shipment_id) - 2) WHERE shipment_id LIKE '%.0'"
  );
  const antesTodos = await db.execute(
    "SELECT id_unico, shipment_id FROM historico_todos WHERE shipment_id LIKE '%.0'"
  );
  await db.execute(
    "UPDATE historico_todos SET shipment_id = SUBSTR(shipment_id, 1, LENGTH(shipment_id) - 2) WHERE shipment_id LIKE '%.0'"
  );
  res.status(200).json({
    ok: true,
    tipo: 'corrigir-shipment-id',
    corrigidos_historico_flex: antesFlex.rows.length,
    exemplos_historico_flex: antesFlex.rows.slice(0, 10),
    corrigidos_historico_todos: antesTodos.rows.length,
    exemplos_historico_todos: antesTodos.rows.slice(0, 10),
  });
}

async function debugCriarTabelas(req, res) {
  const db = getDb();
  const criadas = [];
  for (const sql of TABELAS_SQL) {
    await db.execute(sql);
    criadas.push(sql.split('\n')[0].trim());
  }
  for (const sql of ALTERS_PONTO) {
    try {
      await db.execute(sql);
      criadas.push(sql);
    } catch (err) {
      if (!/duplicate column/i.test(err.message)) throw err;
    }
  }
  res.status(200).json({ ok: true, tipo: 'criar-tabelas', comandos_executados: criadas.length, detalhe: criadas });
}

// Adiciona as colunas "tipo" (flex/turbo/agora) e "deadline" (prazo real,
// vindo do SLA oficial do ML ou calculado) em bancos que já existiam antes
// delas — CREATE TABLE IF NOT EXISTS não adiciona coluna em tabela já criada.
// Idempotente: se a coluna já existe, o Turso rejeita com "duplicate column
// name" e a gente só ignora (pode rodar de novo sem problema).
async function debugAdicionarColunaTipo(req, res) {
  const db = getDb();
  const adicionadas = [];
  for (const [coluna, sql] of [
    ['tipo', "ALTER TABLE historico_flex ADD COLUMN tipo TEXT DEFAULT 'flex'"],
    ['deadline', 'ALTER TABLE historico_flex ADD COLUMN deadline TEXT'],
    ['bipagem_diaria.order_id_resolvido', 'ALTER TABLE bipagem_diaria ADD COLUMN order_id_resolvido TEXT'],
    ['bipagem_diaria.marketplace_resolvido', 'ALTER TABLE bipagem_diaria ADD COLUMN marketplace_resolvido TEXT'],
    ['bipagem_diaria.resolvido_em', 'ALTER TABLE bipagem_diaria ADD COLUMN resolvido_em TEXT'],
    ['bipagem_diaria.resolver_erro', 'ALTER TABLE bipagem_diaria ADD COLUMN resolver_erro TEXT'],
    ['historico_todos.devolucao_reembolsado', 'ALTER TABLE historico_todos ADD COLUMN devolucao_reembolsado INTEGER'],
    ['historico_todos.reclamado', 'ALTER TABLE historico_todos ADD COLUMN reclamado INTEGER'],
    ['historico_todos.reclamacao_claim_id', 'ALTER TABLE historico_todos ADD COLUMN reclamacao_claim_id TEXT'],
    ['historico_todos.reclamacao_status', 'ALTER TABLE historico_todos ADD COLUMN reclamacao_status TEXT'],
    ['historico_todos.reclamacao_motivo', 'ALTER TABLE historico_todos ADD COLUMN reclamacao_motivo TEXT'],
    ['historico_todos.reclamacao_tipo', 'ALTER TABLE historico_todos ADD COLUMN reclamacao_tipo TEXT'],
    ['historico_todos.shipment_id', 'ALTER TABLE historico_todos ADD COLUMN shipment_id TEXT'],
    ['historico_todos.status_substatus', 'ALTER TABLE historico_todos ADD COLUMN status_substatus TEXT'],
  ]) {
    try {
      await db.execute(sql);
      adicionadas.push(coluna);
    } catch (err) {
      if (!/duplicate column/i.test(err.message)) throw err;
    }
  }
  res.status(200).json({ ok: true, tipo: 'adicionar-coluna-tipo', adicionadas });
}

// -------- Saldo de estoque (ver lib/estoqueSaldo.js) --------

// Estoque: exige login com a página Estoque liberada. O CRON_SECRET também
// passa (uso manual do Ricardo). Até dez/2026 bastava um segredo escrito nas
// páginas, e o repositório é público.
async function exigirEstoque(req, res) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.query.secret === cronSecret) return true;
  const resultado = await obterAdminSessao((req.body && req.body.sessao) || req.query.sessao, getDb(), 'estoque');
  if (resultado.erro) { res.status(resultado.status).json({ ok: false, error: resultado.erro }); return false; }
  return true;
}

async function debugBackup(req, res) {
  const { tabela, depois_de: depoisDe, completo } = req.query;
  res.setHeader('Cache-Control', 'no-store');
  if (!tabela) { res.status(200).json({ ok: true, tabelas: await backup.listarTabelas({ completo: completo === '1' }) }); return; }
  if (tabela === 'contagem_fisica') { res.status(200).json({ ok: true, contagem: await backup.lerContagemFisica() }); return; }
  res.status(200).json({ ok: true, ...(await backup.lerPagina(tabela, depoisDe)) });
}

async function debugImportarContagemFisica(req, res) {
  if (!(await exigirEstoque(req, res))) return;
  const resultado = await importarContagemFisica();
  res.status(200).json({ ok: true, tipo: 'importar-contagem-fisica', ...resultado });
}

async function debugImportarSaldoDaPlanilha(req, res) {
  const resultado = await importarSaldoDaPlanilha();
  res.status(200).json({ ok: true, tipo: 'importar-saldo-da-planilha', ...resultado });
}

async function debugCompletarCatalogoFaltante(req, res) {
  const resultado = await completarCatalogoFaltante();
  res.status(200).json({ ok: true, tipo: 'completar-catalogo-faltante', ...resultado });
}

async function debugCorrigirCorArranhadorAdesivoBege(req, res) {
  const resultado = await corrigirCorArranhadorAdesivoBege();
  res.status(200).json({ ok: true, tipo: 'corrigir-cor-arranhador-adesivo-bege', ...resultado });
}

async function debugEstoqueSaldo(req, res) {
  if (!(await exigirEstoque(req, res))) return;
  const db = getDb();
  const rs = await db.execute('SELECT produto, cor, tamanho, saldo, atualizado_em FROM estoque_saldo ORDER BY produto, tamanho, cor');
  const naoMapeadas = await db.execute('SELECT COUNT(*) AS total FROM estoque_vendas_nao_mapeadas');
  res.status(200).json({
    ok: true,
    tipo: 'estoque-saldo',
    total_produtos: rs.rows.length,
    vendas_nao_mapeadas: naoMapeadas.rows[0].total,
    saldo: rs.rows,
  });
}

// Proxy pro JSONBin (contagem física) e Google Sheets (log de contagem),
// chamados por public/estoque.html e estoque-atualizar.html. Vivem aqui (em
// vez de um api/estoque.js próprio) só pra não estourar o limite de 12
// serverless functions do plano Hobby — mesmo motivo de todo o resto deste
// arquivo. Cada rota exige sessão de admin (obterAdminSessao), igual ao
// resto do painel.
//
// Reaproveita JSONBIN_ESTOQUE_API_KEY/BIN_ID e GOOGLE_SHEETS_WEBAPP_URL —
// já configuradas na Vercel pra lib/estoqueSaldo.js, que documenta serem as
// MESMAS credenciais que estoque.html usava hardcoded (mesmo bin/planilha).
// Não são variáveis novas a criar.
async function debugEstoqueContagemGet(req, res) {
  if (!(await exigirEstoque(req, res))) return;
  const apiKey = process.env.JSONBIN_ESTOQUE_API_KEY;
  const binId = process.env.JSONBIN_ESTOQUE_BIN_ID;
  if (!apiKey || !binId) { res.status(200).json({ ok: true, record: null }); return; }
  try {
    const resp = await fetch(`https://api.jsonbin.io/v3/b/${binId}/latest`, { headers: { 'X-Master-Key': apiKey } });
    // Falha de leitura é erro, nunca "contagem vazia": a tela salvaria por
    // cima e apagaria a contagem inteira.
    if (!resp.ok) { res.status(502).json({ ok: false, error: `JSONBin respondeu ${resp.status}.` }); return; }
    const json = await resp.json();
    res.status(200).json({ ok: true, record: json.record || null });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
}

async function debugEstoqueContagemSet(req, res) {
  if (!(await exigirEstoque(req, res))) return;
  const apiKey = process.env.JSONBIN_ESTOQUE_API_KEY;
  const binId = process.env.JSONBIN_ESTOQUE_BIN_ID;
  if (!apiKey || !binId) { res.status(200).json({ ok: false, error: 'JSONBin não configurado no servidor.' }); return; }
  const record = req.body && req.body.record;
  if (!record || typeof record !== 'object' || Array.isArray(record) || !Object.keys(record).length) {
    res.status(400).json({ ok: false, error: 'Contagem vazia: nada foi gravado.' });
    return;
  }
  try {
    const resp = await fetch(`https://api.jsonbin.io/v3/b/${binId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Master-Key': apiKey },
      body: JSON.stringify(record),
    });
    res.status(200).json({ ok: resp.ok });
  } catch (err) {
    res.status(200).json({ ok: false, error: err.message });
  }
}

async function debugEstoqueSheetsLog(req, res) {
  if (!(await exigirEstoque(req, res))) return;
  const url = process.env.GOOGLE_SHEETS_WEBAPP_URL;
  if (!url) { res.status(200).json({ ok: false, error: 'Google Sheets não configurado no servidor.' }); return; }
  try {
    const resp = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ rows: (req.body && req.body.rows) || [], data: new Date().toISOString() }),
    });
    let json = {};
    try { json = await resp.json(); } catch (e) { /* corpo vazio/inesperado */ }
    res.status(200).json({ ok: !!(resp.ok && json.ok) });
  } catch (err) {
    res.status(200).json({ ok: false, error: err.message });
  }
}

async function debugBalancoMensal(req, res) {
  const resultado = await enviarBalancoAgora();
  res.status(200).json({ ok: true, tipo: 'balanco-mensal', resultado });
}

// -------- Migração única: Redis antigo (compartilhado) -> Turso --------
// Resumível: se demorar demais numa chamada só, chame de novo passando os
// cursores/offsets retornados em "proximo" — continua de onde parou.
//
// IMPORTANTE: usamos HSCAN (não HGETALL) para os hashes, e LRANGE com
// limites (não a lista inteira) — os hashes de histórico são grandes o
// bastante (dezenas de MB) para estourar o limite de 10MB por comando do
// Upstash se buscados de uma vez só.
const LIMITE_TEMPO_MIGRACAO_MS = 8000;
const TAMANHO_LOTE_MIGRACAO = 100;

function paraInteiroBooleanoMigracao(v) {
  if (v === true) return 1;
  if (v === false) return 0;
  return null;
}

function cursorConcluido(cursor) {
  return cursor === '0' || cursor === 0 || cursor === null || cursor === undefined;
}

async function migrarHistoricoFlex(redis, db, cursorInicial) {
  const HISTORICO_FLEX_HASH_KEY = 'entrega_turbo:historico_flex_hash';
  const [proximoCursor, elementos] = await redis.hscan(HISTORICO_FLEX_HASH_KEY, cursorInicial, { count: TAMANHO_LOTE_MIGRACAO });

  const statements = [];
  for (let i = 0; i < elementos.length; i += 2) {
    const pedido = elementos[i + 1];
    if (!pedido || typeof pedido !== 'object') continue;
    const idUnico = `mercado_livre:${pedido.order_id}`;
    const dateCreatedTs = new Date(pedido.date_created).getTime();
    const coletadoInt = paraInteiroBooleanoMigracao(pedido.coletado);
    statements.push({
      sql: `INSERT OR IGNORE INTO historico_flex (
              id_unico, marketplace, conta, order_id, date_created, date_created_ts,
              total_amount, shipment_id, coletado, categoria, coletado_em, entregue_em,
              horas_ate_coleta, horas_ate_entrega, itens
            ) VALUES (?, 'mercado_livre', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        idUnico, pedido.conta || null, String(pedido.order_id), pedido.date_created, dateCreatedTs,
        pedido.total_amount, pedido.shipment_id || null, coletadoInt, pedido.categoria || null,
        pedido.coletado_em || null, pedido.entregue_em || null,
        typeof pedido.horas_ate_coleta === 'number' ? pedido.horas_ate_coleta : null,
        typeof pedido.horas_ate_entrega === 'number' ? pedido.horas_ate_entrega : null,
        JSON.stringify(pedido.itens || []),
      ],
    });
  }

  if (statements.length > 0) await db.batch(statements, 'write');
  return { processados: elementos.length / 2, proximo_cursor: proximoCursor, concluido: cursorConcluido(proximoCursor) };
}

async function migrarHistoricoTodos(redis, db, cursorInicial) {
  const HISTORICO_TODOS_HASH_KEY = 'entrega_turbo:historico_todos_hash';
  const [proximoCursor, elementos] = await redis.hscan(HISTORICO_TODOS_HASH_KEY, cursorInicial, { count: TAMANHO_LOTE_MIGRACAO });

  const statements = [];
  for (let i = 0; i < elementos.length; i += 2) {
    const pedido = elementos[i + 1];
    if (!pedido || typeof pedido !== 'object') continue;
    const marketplace = pedido.marketplace || 'mercado_livre';
    const idUnico = `${marketplace}:${pedido.order_id}`;
    const dateCreatedTs = new Date(pedido.date_created).getTime();
    statements.push({
      sql: `INSERT OR IGNORE INTO historico_todos (
              id_unico, marketplace, conta, order_id, date_created, date_created_ts,
              total_amount, forma_entrega, status_envio, status_pedido, cancelado,
              estado, cidade, categoria, coletado, coletado_em, entregue_em,
              horas_ate_coleta, horas_ate_entrega, prazo_entrega, atrasado,
              devolvido, devolucao_claim_id, devolucao_status, devolucao_reason_id, itens
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        idUnico, marketplace, pedido.conta || null, String(pedido.order_id), pedido.date_created, dateCreatedTs,
        pedido.total_amount, pedido.forma_entrega || 'Não identificado', pedido.status_envio || null,
        pedido.status_pedido || null, paraInteiroBooleanoMigracao(pedido.cancelado) || 0,
        pedido.estado || null, pedido.cidade || null, pedido.categoria || null,
        paraInteiroBooleanoMigracao(pedido.coletado),
        pedido.coletado_em || null, pedido.entregue_em || null,
        typeof pedido.horas_ate_coleta === 'number' ? pedido.horas_ate_coleta : null,
        typeof pedido.horas_ate_entrega === 'number' ? pedido.horas_ate_entrega : null,
        pedido.prazo_entrega || null,
        paraInteiroBooleanoMigracao(pedido.atrasado),
        paraInteiroBooleanoMigracao(pedido.devolvido) || 0,
        pedido.devolucao_claim_id || null, pedido.devolucao_status || null, pedido.devolucao_reason_id || null,
        JSON.stringify(pedido.itens || []),
      ],
    });
  }

  if (statements.length > 0) await db.batch(statements, 'write');
  return { processados: elementos.length / 2, proximo_cursor: proximoCursor, concluido: cursorConcluido(proximoCursor) };
}

async function migrarHistoricoTurbo(redis, db, offsetInicial) {
  const HISTORICO_KEY = 'entrega_turbo:historico_pedidos';
  // LRANGE com limites — nunca busca a lista inteira de uma vez, evitando
  // o mesmo estouro de tamanho que os hashes tiveram.
  const lote = await redis.lrange(HISTORICO_KEY, offsetInicial, offsetInicial + TAMANHO_LOTE_MIGRACAO - 1);
  const total = await redis.llen(HISTORICO_KEY);

  const statements = (lote || []).map((pedido) => {
    const idUnico = `${pedido.marketplace}:${pedido.order_id}`;
    const dateCreatedTs = new Date(pedido.date_created).getTime();
    return {
      sql: `INSERT OR IGNORE INTO historico_turbo
              (id_unico, marketplace, conta, order_id, date_created, date_created_ts, total_amount, estado, cidade, itens)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        idUnico, pedido.marketplace, pedido.conta || null, String(pedido.order_id), pedido.date_created,
        dateCreatedTs, pedido.total_amount, pedido.estado || null, pedido.cidade || null,
        JSON.stringify(pedido.itens || []),
      ],
    };
  });

  if (statements.length > 0) await db.batch(statements, 'write');
  return { processados: (lote || []).length, total_disponivel: total };
}

async function debugMigrarRedisTurso(req, res) {
  const redis = getRedis();
  const db = getDb();

  const cursorFlex = req.query.cursor_flex || '0';
  const cursorTodos = req.query.cursor_todos || '0';
  const offsetTurbo = parseInt(req.query.offset_turbo, 10) || 0;

  const inicio = Date.now();
  const resultado = {};

  if (Date.now() - inicio < LIMITE_TEMPO_MIGRACAO_MS) {
    resultado.flex = await migrarHistoricoFlex(redis, db, cursorFlex);
  }
  if (Date.now() - inicio < LIMITE_TEMPO_MIGRACAO_MS) {
    resultado.todos = await migrarHistoricoTodos(redis, db, cursorTodos);
  }
  if (Date.now() - inicio < LIMITE_TEMPO_MIGRACAO_MS) {
    resultado.turbo = await migrarHistoricoTurbo(redis, db, offsetTurbo);
  }

  const proximoOffsetTurbo = offsetTurbo + (resultado.turbo ? resultado.turbo.processados : 0);
  const turboConcluido = resultado.turbo && proximoOffsetTurbo >= resultado.turbo.total_disponivel;

  const done =
    resultado.flex && resultado.flex.concluido &&
    resultado.todos && resultado.todos.concluido &&
    turboConcluido;

  res.status(200).json({
    ok: true,
    tipo: 'migrar-redis-turso',
    done,
    resultado,
    proximo: done ? null : {
      cursor_flex: resultado.flex && !resultado.flex.concluido ? resultado.flex.proximo_cursor : '0',
      cursor_todos: resultado.todos && !resultado.todos.concluido ? resultado.todos.proximo_cursor : '0',
      offset_turbo: turboConcluido ? 0 : proximoOffsetTurbo,
    },
  });
}

async function mlFetch(path, accessToken) {
  const resp = await fetch(`https://api.mercadolibre.com${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`Erro ML ${path} (${resp.status}): ${JSON.stringify(data)}`);
  return data;
}

// Teste isolado da API de Product Ads (impressões/cliques) ANTES de montar
// a coleta diária de verdade — a API só funciona se o app OAuth do ML
// tiver o produto "Advertising" liberado e a conta tiver Publicidade
// habilitada (Mercado Livre > Mi perfil > Publicidade); nunca testado
// contra produção até rodar isso aqui uma vez.
async function debugMlAdsTest(req, res) {
  const conta = req.query.conta;
  if (!conta) { res.status(400).json({ error: 'Use ?conta=ricapet ou ?conta=thapets' }); return; }

  const { buscarAdvertiserId, buscarMetricasAnuncios, buscarCampanhas, buscarDetalheAnuncio } = require('../lib/mlAds');

  // Janela de 7 dias inteiros, terminando ontem — evita qualquer problema
  // com "hoje" ainda não estar fechado/consolidado nas métricas do ML.
  const hoje = new Date();
  const ontem = new Date(hoje.getTime() - 24 * 60 * 60 * 1000);
  const seteDiasAtras = new Date(hoje.getTime() - 8 * 24 * 60 * 60 * 1000);
  const fmt = (d) => d.toISOString().slice(0, 10);
  const periodo = { de: fmt(seteDiasAtras), ate: fmt(ontem) };

  // Anúncio real, pego da TABELA_AUXILIAR (Código do anúncio da SKU
  // "Alimentador_Automatico"), só pra testar o endpoint de item único —
  // pode ser sobrescrito via ?item_id= se quiser testar outro.
  const itemIdTeste = req.query.item_id || 'MLB5993419290';

  const resultado = { ok: true, tipo: 'ml-ads-test', conta, periodo, item_id_teste: itemIdTeste };

  try {
    resultado.advertiser_id = await buscarAdvertiserId(conta);
  } catch (err) {
    resultado.advertiser_id_erro = err.message;
  }

  try {
    const campanhas = await buscarCampanhas(conta, periodo.de, periodo.ate);
    resultado.campanhas = { total: (campanhas.paging && campanhas.paging.total) || 0, amostra: (campanhas.results || []).slice(0, 3) };
  } catch (err) {
    resultado.campanhas_erro = err.message;
  }

  try {
    const metricas = await buscarMetricasAnuncios(conta, periodo.de, periodo.ate, { limit: 5 });
    resultado.anuncios_lista = { total_retornado: metricas.length, amostra: metricas.slice(0, 5) };
  } catch (err) {
    resultado.anuncios_lista_erro = err.message;
  }

  try {
    resultado.anuncio_unico = await buscarDetalheAnuncio(conta, itemIdTeste);
  } catch (err) {
    resultado.anuncio_unico_erro = err.message;
  }

  res.status(200).json(resultado);
}

async function debugMlClaims(req, res) {
  const conta = req.query.conta;
  const dias = parseInt(req.query.dias, 10) || 30;
  if (!conta) { res.status(400).json({ error: 'Use ?conta=ricapet ou ?conta=thapets' }); return; }

  const accessToken = await getMLAccessToken(conta);
  const desde = new Date(Date.now() - dias * 24 * 60 * 60 * 1000).toISOString();
  const ate = new Date().toISOString();
  // A API rejeita buscar só por "range" — exige pelo menos mais um filtro
  // junto (o exemplo oficial usa status=opened). Buscando por "opened"
  // pega reclamações/devoluções ainda em andamento nesse período.
  const dados = await mlFetch(
    `/post-purchase/v1/claims/search?status=opened&range=date_created:after:${encodeURIComponent(desde)},before:${encodeURIComponent(ate)}`,
    accessToken
  );
  res.status(200).json({ ok: true, tipo: 'ml-claims', conta, periodo: { desde, ate }, resposta_bruta: dados });
}

// Diagnóstico do "por que devolução nunca aparece?" — resumo agregado em vez
// de despejar a resposta bruta inteira (ver comentário em
// lib/mlClaims.js/resumirClaimsPeriodo). Cobre o mesmo período de 60 dias
// usado de verdade pelo cron (DIAS_JANELA_DEVOLUCOES, api/collect.js) por
// padrão, pra refletir o que o painel realmente coletaria.
async function debugMlClaimsResumo(req, res) {
  const conta = req.query.conta;
  const dias = parseInt(req.query.dias, 10) || 60;
  if (!conta) { res.status(400).json({ error: 'Use ?conta=ricapet ou ?conta=thapets' }); return; }

  const desde = new Date(Date.now() - dias * 24 * 60 * 60 * 1000).toISOString();
  const ate = new Date().toISOString();
  const resumo = await resumirClaimsPeriodo(conta, desde, ate);
  res.status(200).json({ ok: true, tipo: 'ml-claims-resumo', conta, periodo: { desde, ate, dias }, ...resumo });
}

async function debugMlShipment(req, res) {
  const conta = req.query.conta;
  const orderId = req.query.order_id;
  let shipmentId = req.query.shipment_id;
  if (!conta || (!orderId && !shipmentId)) {
    res.status(400).json({ error: 'Use ?conta=ricapet&order_id=... (ou &shipment_id=...)' });
    return;
  }

  const accessToken = await getMLAccessToken(conta);

  let pedido = null;
  if (!shipmentId) {
    pedido = await mlFetch(`/orders/${orderId}`, accessToken);
    shipmentId = pedido.shipping && pedido.shipping.id;
    if (!shipmentId) {
      res.status(200).json({ ok: true, tipo: 'ml-shipment', conta, order_id: orderId, aviso: 'Pedido não tem shipping.id', pedido_bruto: pedido });
      return;
    }
  }

  const shipment = await mlFetch(`/shipments/${shipmentId}`, accessToken);
  let historico = null;
  try {
    historico = await mlFetch(`/shipments/${shipmentId}/history`, accessToken);
  } catch (err) {
    historico = { erro: err.message };
  }

  res.status(200).json({
    ok: true,
    tipo: 'ml-shipment',
    conta,
    order_id: orderId || null,
    shipment_id: shipmentId,
    shipment_status: shipment.status,
    shipment_substatus: shipment.substatus,
    shipment_bruto: shipment,
    historico_bruto: historico,
  });
}

// Diagnóstico: pra TODO pedido que listarMlAguardando (TV, "ML geral")
// considera "ainda aguardando despacho" agora, busca o shipment AO VIVO e
// devolve status/substatus reais — pra confirmar (ou refutar) se
// status_envio IN (pending, handling, ready_to_ship) é mesmo suficiente
// pra decidir "ainda no galpão", ou se existe caso real onde o shipment
// fica em "ready_to_ship" mesmo depois de já despachado de verdade.
// Achado em produção (out/2026, pedido #2000018704052230, logistic_type
// xd_drop_off/Correios): shipment.status continuava "ready_to_ship" com
// substatus "in_packing_list", mas o substatus_history já mostrava
// "dropped_off" → "picked_up" → "in_hub" — ou seja, o pacote já tinha
// saído fisicamente do vendedor, só que o campo top-level `status` nunca
// mudou pra refletir isso (diferente do que a doc "esperaria"). Rodar
// esta rota depois de qualquer rodada de reconferência/backfill grande
// pra ver a distribuição real de substatus antes de decidir o critério
// certo de exclusão.
async function debugMlAguardandoSubstatus(req, res) {
  const { listarMlAguardando } = require('../lib/historicoTodos');
  const horas = parseInt(req.query.horas, 10) || 48;
  const pendentes = (await listarMlAguardando(horas)).filter((p) => p.shipment_id);

  const porSubstatus = {};
  const detalhes = [];
  for (const pedido of pendentes) {
    try {
      const accessToken = await getMLAccessToken(pedido.conta);
      const shipment = await mlFetch(`/shipments/${pedido.shipment_id}`, accessToken);
      const chave = `${shipment.status}/${shipment.substatus || '(sem substatus)'}`;
      porSubstatus[chave] = (porSubstatus[chave] || 0) + 1;
      detalhes.push({
        order_id: pedido.order_id,
        conta: pedido.conta,
        logistic_type: shipment.logistic_type,
        status_gravado: pedido.status_envio,
        status_ao_vivo: shipment.status,
        substatus_ao_vivo: shipment.substatus,
        ultimo_evento_substatus_history: (shipment.substatus_history || []).slice(-1)[0] || null,
      });
    } catch (err) {
      detalhes.push({ order_id: pedido.order_id, conta: pedido.conta, erro: err.message });
    }
  }

  res.status(200).json({
    ok: true,
    tipo: 'ml-aguardando-substatus',
    total_aguardando: pendentes.length,
    distribuicao_status_substatus: porSubstatus,
    detalhes,
  });
}

// Correção pontual: pedido ML "geral" sem `shipment_id` nunca é reconferido
// (reverificarPendentesMlTodos, api/collect.js, filtra `.filter(p =>
// p.shipment_id)`) — confirmado em produção (out/2026, ?tipo=aguardando-
// resumo) que 406 dos 470 pedidos "aguardando" eram exatamente esse caso,
// todos com 7-15 dias e `status_substatus` nunca preenchido (zumbi
// histórico, não fluxo normal — a faixa 3-7d tinha só 2). Diferente de
// rodar api/backfill-todos-api.js pra essa janela inteira (reprocessaria
// milhares de pedidos já corretos só pra achar os poucos quebrados — caro
// demais pro volume da Ricapet), esta rota vai direto nos candidatos
// específicos: busca o PEDIDO primeiro (buscarPedidoPorId, pega
// `shipping.id` que nunca foi gravado) e, se ainda não cancelado, o
// shipment (mesma sequência de reverificarPendentesMlTodos) — grava
// shipment_id novo + status fresco de uma vez, tirando o pedido do estado
// "nunca reconferido" pra sempre. Orçamento de tempo por chamada (8s, igual
// aos scripts de backfill) — rodar de novo com os mesmos parâmetros até
// `restantes_estimados` chegar a 0.
async function debugMlRecuperarSemShipmentId(req, res) {
  const { listarMlAguardando, registrarHistoricoTodos } = require('../lib/historicoTodos');
  const { buscarPedidoPorId, buscarDetalhesShipment, montarPedidoGenerico } = require('../lib/mlAllOrders');

  const contaFiltro = req.query.conta;
  const tempoOrcamentoMs = 8000;
  const inicio = Date.now();

  const candidatos = (await listarMlAguardando(48))
    .filter((p) => !p.shipment_id)
    .filter((p) => !contaFiltro || p.conta === contaFiltro);

  const resultados = [];
  const erros = [];
  let processados = 0;

  for (const pedido of candidatos) {
    if (Date.now() - inicio >= tempoOrcamentoMs) break;
    processados++;
    try {
      const pedidoAtual = await buscarPedidoPorId(pedido.conta, pedido.order_id);
      const shipmentId = pedidoAtual.shipping && pedidoAtual.shipping.id;
      const detalhes = await buscarDetalhesShipment(pedido.conta, shipmentId);
      resultados.push({
        ...montarPedidoGenerico(pedido.conta, pedidoAtual, shipmentId, detalhes),
        cancelado: pedidoAtual.status === 'cancelled',
      });
    } catch (err) {
      erros.push({ order_id: pedido.order_id, conta: pedido.conta, erro: err.message });
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  let gravados = 0;
  if (resultados.length > 0) {
    const r = await registrarHistoricoTodos(resultados);
    gravados = r.gravados;
  }

  res.status(200).json({
    ok: true,
    tipo: 'ml-recuperar-sem-shipment-id',
    total_candidatos: candidatos.length,
    processados_nesta_execucao: processados,
    gravados_nesta_execucao: gravados,
    restantes_estimados: candidatos.length - processados,
    erros,
  });
}

// Diagnóstico: resumo agregado do que listarMlAguardando/listarShopeeAguardando
// devolvem HOJE (exatamente a mesma consulta que alimenta "ML geral"/"Shopee
// geral" na TV) — por conta, por faixa de idade e por status_substatus (ML).
// Zero chamada de API: só lê o que já está no Turso, então é seguro rodar a
// qualquer momento pra comparar contra o painel nativo do marketplace (ver
// 8ª rodada do teto de 15 dias, CLAUDE.md) sem gastar orçamento de CPU/API.
async function debugAguardandoResumo(req, res) {
  const { listarMlAguardando, listarShopeeAguardando } = require('../lib/historicoTodos');
  const horas = parseInt(req.query.horas, 10) || 48;

  const [ml, shopee] = await Promise.all([
    listarMlAguardando(horas),
    listarShopeeAguardando(horas),
  ]);

  const agora = Date.now();
  const faixaIdade = (dataCriacao) => {
    if (!dataCriacao) return '(sem date_created)';
    const horasIdade = (agora - new Date(dataCriacao).getTime()) / (60 * 60 * 1000);
    if (horasIdade < 24) return '0-24h';
    if (horasIdade < 72) return '1-3d';
    if (horasIdade < 168) return '3-7d';
    return '7-15d';
  };

  function resumir(lista, { comSubstatus } = {}) {
    const porConta = {};
    const porFaixaIdade = {};
    const porSubstatus = comSubstatus ? {} : undefined;
    const porFaixaIdadeComShipmentId = comSubstatus ? {} : undefined;
    const porFaixaIdadeSemShipmentId = comSubstatus ? {} : undefined;
    for (const p of lista) {
      const conta = p.conta || '(sem conta)';
      porConta[conta] = (porConta[conta] || 0) + 1;
      const faixa = faixaIdade(p.date_created);
      porFaixaIdade[faixa] = (porFaixaIdade[faixa] || 0) + 1;
      if (comSubstatus) {
        const chave = p.status_substatus || '(sem substatus)';
        porSubstatus[chave] = (porSubstatus[chave] || 0) + 1;
        const alvo = p.shipment_id ? porFaixaIdadeComShipmentId : porFaixaIdadeSemShipmentId;
        alvo[faixa] = (alvo[faixa] || 0) + 1;
      }
    }
    return {
      total: lista.length,
      por_conta: porConta,
      por_faixa_idade: porFaixaIdade,
      por_substatus: porSubstatus,
      por_faixa_idade_com_shipment_id: porFaixaIdadeComShipmentId,
      por_faixa_idade_sem_shipment_id: porFaixaIdadeSemShipmentId,
    };
  }

  res.status(200).json({
    ok: true,
    tipo: 'aguardando-resumo',
    horas_janela_consulta: horas,
    ml: resumir(ml, { comSubstatus: true }),
    shopee: resumir(shopee),
  });
}

// Diagnóstico: devolve o pedido CRU da API do ML (GET /orders/{id}), sem
// nenhum processamento — pra confirmar o valor real de status/status_detail/
// tags num pedido cancelado, antes de confiar cegamente em
// `pedido.status === 'cancelled'` (coletarNovosParaHistoricoTodos,
// api/collect.js — já tinha um TODO admitindo que isso nunca foi validado
// com um pedido real). Achado em produção: pedido marcado "Cancelada. Não
// envie." na própria tela do Mercado Livre (comprador cancelou por falta de
// estoque) continuou aparecendo como "aguardando" no bloco "ML geral" da TV
// — sinal de que o `cancelado` gravado pra esse pedido não bateu com o
// critério usado na coleta.
// Etapa 1 da tela "Lucro por venda" (dez/2026): confirma, com pedidos
// reais, de onde vêm comissão e frete — SÓ LEITURA, não grava nada.
// ML: order_items[].sale_fee (vem no pedido) + /shipments/{id}/costs
// (custo de envio do vendedor). Shopee: get_escrow_detail.order_income.
// Devolve só campos numéricos (nada de nome/endereço de comprador).
// Uso: ?tipo=lucro-amostra&secret=...&conta=ricapet|thapets&qtd=5
async function debugLucroAmostra(req, res) {
  const conta = (req.query.conta || 'ricapet').toLowerCase();
  const qtd = Math.min(Math.max(parseInt(req.query.qtd, 10) || 5, 1), 10);
  const db = getDb();
  const so = (obj) => {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj)) {
      if (/(^|_)id$|user|payer|buyer|collector/i.test(k)) continue; // nada que identifique pessoa
      if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    }
    return out;
  };
  const desde = Date.now() - 10 * 24 * 60 * 60 * 1000;
  const linhas = async (mkt) => (await db.execute({
    sql: `SELECT order_id, shipment_id, total_amount, forma_entrega FROM historico_todos
          WHERE date_created_ts >= ? AND marketplace = ? AND conta = ?
            AND COALESCE(cancelado, 0) = 0
          ORDER BY date_created_ts DESC LIMIT ?`,
    args: [desde, mkt, conta, qtd],
  })).rows;

  const ml = [];
  try {
    const token = await getMLAccessToken(conta);
    for (const r of await linhas('mercado_livre')) {
      const item = { forma_entrega: r.forma_entrega, total_amount: r.total_amount };
      try {
        const pedido = await mlFetch(`/orders/${r.order_id}`, token);
        item.pedido = so(pedido);
        item.itens = (pedido.order_items || []).map((it) => ({ ...so(it), listing_type_id: it.listing_type_id }));
        item.pagamentos = (pedido.payments || []).map(so);
        const shipId = r.shipment_id || (pedido.shipping && pedido.shipping.id);
        if (shipId) {
          try {
            const custos = await mlFetch(`/shipments/${shipId}/costs`, token);
            item.envio_custos = { ...so(custos), senders: (custos.senders || []).map((x) => ({ ...so(x), descontos: (x.discounts || []).map(so) })), receiver: so(custos.receiver) };
          } catch (e) { item.envio_custos = { erro: e.message }; }
        }
      } catch (e) { item.erro = e.message; }
      ml.push(item);
    }
  } catch (e) { ml.push({ erro: e.message }); }

  const shopee = [];
  try {
    for (const r of await linhas('shopee')) {
      const item = { forma_entrega: r.forma_entrega, total_amount: r.total_amount };
      try {
        const d = await shopeeGet(conta, '/api/v2/payment/get_escrow_detail', { order_sn: r.order_id });
        const inc = d.response && d.response.order_income;
        item.order_income = so(inc);
        item.itens = ((inc && inc.items) || []).map(so);
        if (!inc) item.erro = d.error || d.message || 'sem order_income';
      } catch (e) { item.erro = e.message; }
      shopee.push(item);
    }
  } catch (e) { shopee.push({ erro: e.message }); }

  res.status(200).json({ ok: true, tipo: 'lucro-amostra', conta, mercado_livre: ml, shopee });
}

async function debugMlOrderRaw(req, res) {
  const conta = req.query.conta;
  const orderId = req.query.order_id;
  if (!conta || !orderId) { res.status(400).json({ error: 'Use ?conta=ricapet&order_id=...' }); return; }
  const accessToken = await getMLAccessToken(conta);
  const pedido = await mlFetch(`/orders/${orderId}`, accessToken);
  res.status(200).json({
    ok: true,
    tipo: 'ml-order-raw',
    conta,
    order_id: orderId,
    status: pedido.status,
    status_detail: pedido.status_detail,
    tags: pedido.tags,
    cancel_detail: pedido.cancel_detail || null,
    pedido_bruto: pedido,
  });
}

// Testa o endpoint oficial GET /shipments/{id}/sla — a doc do ML só confirma
// esse endpoint pra Envios Agora, mas o path não parece exclusivo. Antes de
// confiar nele pra Flex/Turbo (e trocar nosso cálculo manual de prazo por
// ele), precisamos ver se devolve algo válido pra esses tipos também.
async function debugMlSla(req, res) {
  const conta = req.query.conta;
  const orderId = req.query.order_id;
  let shipmentId = req.query.shipment_id;
  if (!conta || (!orderId && !shipmentId)) {
    res.status(400).json({ error: 'Use ?conta=ricapet&order_id=... (ou &shipment_id=...)' });
    return;
  }

  const accessToken = await getMLAccessToken(conta);

  if (!shipmentId) {
    const pedido = await mlFetch(`/orders/${orderId}`, accessToken);
    shipmentId = pedido.shipping && pedido.shipping.id;
    if (!shipmentId) {
      res.status(200).json({ ok: true, tipo: 'ml-sla', conta, order_id: orderId, aviso: 'Pedido não tem shipping.id' });
      return;
    }
  }

  try {
    const sla = await mlFetch(`/shipments/${shipmentId}/sla`, accessToken);
    res.status(200).json({ ok: true, tipo: 'ml-sla', conta, order_id: orderId || null, shipment_id: shipmentId, sla_bruto: sla });
  } catch (err) {
    res.status(200).json({ ok: false, tipo: 'ml-sla', conta, order_id: orderId || null, shipment_id: shipmentId, erro: err.message });
  }
}

// Mostra o estado do cursor incremental do coletor de "Todos os pedidos"
// da Shopee (api/collect.js: coletarNovosParaHistoricoTodosShopee) — se a
// janela (desde/ate) ficou presa num intervalo antigo (ex: de quando o
// Fixie estava quebrado), o coletor nunca avança pros pedidos recentes até
// terminar de processar aquela janela velha inteira.
// Mostra o conteúdo bruto da tabela historico_turbo_live (rastreamento "ao
// vivo" do Turbo) — prova direta se um pedido específico foi capturado pelo
// nosso sistema, independente do que aparece no painel (que só mostra
// categoria='aguardando').
async function debugTurboLiveStatus(req, res) {
  const db = getDb();
  const orderSn = req.query.order_sn;

  if (orderSn) {
    const rs = await db.execute({
      sql: 'SELECT * FROM historico_turbo_live WHERE order_id = ?',
      args: [orderSn],
    });
    res.status(200).json({ ok: true, tipo: 'turbo-live-status', order_sn: orderSn, encontrado: rs.rows.length > 0, registro: rs.rows[0] || null });
    return;
  }

  const rs = await db.execute('SELECT id_unico, conta, order_id, date_created, categoria, status_pedido, deadline FROM historico_turbo_live ORDER BY date_created_ts DESC LIMIT 50');
  res.status(200).json({ ok: true, tipo: 'turbo-live-status', total: rs.rows.length, registros: rs.rows });
}

// Mesma ideia de debugTurboLiveStatus, mas pro Flex (historico_flex) - qual
// categoria ('aguardando'/'coletado'/'entregue') um shipment_id específico
// está agora, sem precisar ficar chamando /api/marcar-coletado às cegas só
// pra conferir. Aceita uma lista separada por vírgula em vez de só um, pra
// não custar N requisições HTTP numa conferência em lote (leitura simples,
// CPU ~zero - mesmo orçamento de dashboard-data.js).
async function debugFlexStatus(req, res) {
  const db = getDb();
  const idsBrutos = (req.query.shipment_ids || req.query.shipment_id || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (idsBrutos.length === 0) {
    res.status(400).json({ error: 'Use ?shipment_ids=id1,id2,... (ou ?shipment_id=id)' });
    return;
  }
  const placeholders = idsBrutos.map(() => '?').join(',');
  const rs = await db.execute({
    sql: `SELECT order_id, shipment_id, categoria, coletado, coletado_em, entregue_em
          FROM historico_flex WHERE shipment_id IN (${placeholders})`,
    args: idsBrutos,
  });
  const porShipment = {};
  for (const row of rs.rows) porShipment[row.shipment_id] = row;
  const resultado = idsBrutos.map((id) => porShipment[id] || { shipment_id: id, encontrado: false });
  res.status(200).json({ ok: true, tipo: 'flex-status', total: resultado.length, registros: resultado });
}

// Investigação (continuação de omie-pedido-teste): a Omie guarda o
// "Número do pedido Mercado Livre" num campo de texto livre
// (observacoes.obs_venda / informacoes_adicionais.numero_pedido_cliente),
// mas esse valor não bateu com order_id nem shipment_id em NENHUMA tabela
// nossa — nem porque o formato é diferente, porque o pedido nem existe no
// nosso histórico (possível lacuna no coletor "Todos os pedidos" pra
// pedidos "Ponto de Coleta"). Este teste consulta a API do ML DIRETO (sem
// passar pelo nosso banco) tentando os dois endpoints possíveis
// (/orders/{id} e /shipments/{id}), pra descobrir com certeza que tipo de
// ID é esse número e se o pedido existe de verdade do lado do ML. Remover
// depois que a causa for confirmada.
async function debugMlIdTeste(req, res) {
  const conta = (req.query.conta || '').toLowerCase();
  const identificador = (req.query.identificador || '').trim();
  if (!['ricapet', 'thapets'].includes(conta) || !identificador) {
    res.status(400).json({ error: 'Use ?conta=ricapet|thapets&identificador=...' });
    return;
  }

  const accessToken = await getMLAccessToken(conta);
  const resultado = {};

  for (const [chave, path] of [['como_order_id', `/orders/${identificador}`], ['como_shipment_id', `/shipments/${identificador}`]]) {
    try {
      const resp = await fetch(`https://api.mercadolibre.com${path}`, { headers: { Authorization: `Bearer ${accessToken}` } });
      const data = await resp.json();
      resultado[chave] = { http_status: resp.status, encontrado: resp.ok, dados: resp.ok ? data : data };
    } catch (err) {
      resultado[chave] = { erro: err.message };
    }
  }

  res.status(200).json({ ok: true, tipo: 'ml-id-teste', conta, identificador, resultado });
}

// Recebe o relatório de bipagem diário do checkout_bipagem.py (local,
// C:\RobotOmie\enviar_relatorio_bipagem_nuvem.py) e grava/atualiza em
// bipagem_diaria. POST com corpo { linhas: [{ empresa, data, hora, cliente,
// n_id_pedido, n_id_nfe, tipo_envio, bipado_por, bipado_ip,
// marcado_manualmente, bipado_em_ts }, ...] }. id_unico = empresa:n_id_pedido
// (upsert) — o script local reenvia os últimos dias a cada execução de
// propósito (auto-cura se uma execução falhar no meio), então precisa ser
// seguro rodar de novo com os mesmos dados sem duplicar linha.
async function debugRegistrarBipagemDiaria(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Use POST' });
    return;
  }
  const linhas = (req.body && req.body.linhas) || [];
  if (!Array.isArray(linhas) || linhas.length === 0) {
    res.status(400).json({ error: 'Use POST com corpo {"linhas": [...]}' });
    return;
  }

  const db = getDb();
  const agora = new Date().toISOString();
  let gravadas = 0;
  for (const l of linhas) {
    if (!l.empresa || !l.n_id_pedido) continue;
    const idUnico = `${l.empresa}:${l.n_id_pedido}`;
    await db.execute({
      sql: `INSERT INTO bipagem_diaria (
              id_unico, empresa, data, hora, cliente, n_id_pedido, n_id_nfe,
              tipo_envio, bipado_por, bipado_ip, marcado_manualmente, bipado_em_ts, atualizado_em
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id_unico) DO UPDATE SET
              empresa = excluded.empresa,
              data = excluded.data,
              hora = excluded.hora,
              cliente = excluded.cliente,
              n_id_pedido = excluded.n_id_pedido,
              n_id_nfe = excluded.n_id_nfe,
              tipo_envio = excluded.tipo_envio,
              bipado_por = excluded.bipado_por,
              bipado_ip = excluded.bipado_ip,
              marcado_manualmente = excluded.marcado_manualmente,
              bipado_em_ts = excluded.bipado_em_ts,
              atualizado_em = excluded.atualizado_em`,
      args: [
        idUnico, l.empresa, l.data || null, l.hora || null, l.cliente || null,
        String(l.n_id_pedido), l.n_id_nfe ? String(l.n_id_nfe) : null,
        l.tipo_envio || null, l.bipado_por || null, l.bipado_ip || null,
        l.marcado_manualmente ? 1 : 0, typeof l.bipado_em_ts === 'number' ? l.bipado_em_ts : null,
        agora,
      ],
    });
    gravadas++;
  }

  res.status(200).json({ ok: true, tipo: 'registrar-bipagem-diaria', recebidas: linhas.length, gravadas });
}

// Só pra TESTE (CRON_SECRET) -- limpeza pontual da linha de exemplo usada
// pra testar o endpoint acima antes do script local rodar de verdade.
async function debugApagarBipagemDiariaTeste(req, res) {
  const db = getDb();
  const rs = await db.execute({ sql: 'DELETE FROM bipagem_diaria WHERE id_unico = ?', args: ['Ricapet:999999'] });
  res.status(200).json({ ok: true, tipo: 'apagar-bipagem-diaria-teste', apagadas: rs.rowsAffected || 0 });
}

// Investigação pontual: "Bipado × Devolvido por operador" e a % de
// devolução em public/bipagem.html vêm vazias pra todo mundo — o join
// entre bipagem_diaria.n_id_pedido e historico_todos.order_id não está
// encontrando NENHUM pedido (ver "nao_localizados" no retorno de
// responderVisaoBipagem, api/analytics-todos-data.js). Hipótese: n_id_pedido
// vem do checkout_bipagem.py/RobotOmie e pode ser um número interno
// (ex: pedido do Omie), não o order_id real do Mercado Livre/Shopee — este
// endpoint só amostra os dois lados lado a lado pra confirmar visualmente.
// Remover depois que a causa for confirmada e corrigida.
async function debugBipagemCruzamentoTeste(req, res) {
  const db = getDb();
  const limite = Math.min(parseInt(req.query.limite, 10) || 15, 50);

  const rsBipagem = await db.execute({
    sql: `SELECT empresa, data, cliente, n_id_pedido, n_id_nfe, tipo_envio, bipado_por
          FROM bipagem_diaria ORDER BY bipado_em_ts DESC LIMIT ?`,
    args: [limite],
  });

  const idsBipagem = rsBipagem.rows.map((r) => String(r.n_id_pedido || '').trim()).filter(Boolean);

  // Primeiro teste (rodado antes) descartou historico_todos.order_id (bate
  // 0). Hipótese nova: pra Flex, a etiqueta mostra "Envio:XXXXX" (o
  // shipment_id, ver comentário em marcar-coletado.js), não o order_id —
  // então o n_id_pedido bipado pode ser na verdade o shipment_id
  // (historico_flex tem os dois campos separados). Testa os candidatos
  // mais prováveis de uma vez, sem precisar de mais uma rodada.
  async function contarBatidas(tabela, coluna) {
    if (!idsBipagem.length) return { batidas: 0, exemplos: [] };
    const placeholders = idsBipagem.map(() => '?').join(',');
    const rs = await db.execute({
      sql: `SELECT ${coluna} AS id FROM ${tabela} WHERE ${coluna} IN (${placeholders})`,
      args: idsBipagem,
    });
    return { batidas: rs.rows.length, exemplos: rs.rows.slice(0, 5).map((r) => r.id) };
  }

  const candidatos = {
    'historico_todos.order_id': await contarBatidas('historico_todos', 'order_id'),
    'historico_flex.shipment_id': await contarBatidas('historico_flex', 'shipment_id'),
    'historico_flex.order_id': await contarBatidas('historico_flex', 'order_id'),
    'historico_turbo.order_id': await contarBatidas('historico_turbo', 'order_id'),
    'historico_turbo_live.order_id': await contarBatidas('historico_turbo_live', 'order_id'),
  };

  const rsHistorico = await db.execute({
    sql: `SELECT marketplace, order_id, date_created FROM historico_todos ORDER BY date_created_ts DESC LIMIT ?`,
    args: [limite],
  });
  const rsFlex = await db.execute({
    sql: `SELECT order_id, shipment_id, date_created FROM historico_flex ORDER BY date_created_ts DESC LIMIT ?`,
    args: [limite],
  });

  res.status(200).json({
    ok: true,
    tipo: 'bipagem-cruzamento-teste',
    de_quantos_testados: idsBipagem.length,
    batidas_por_candidato: candidatos,
    amostra_bipagem_diaria: rsBipagem.rows,
    amostra_historico_todos: rsHistorico.rows,
    amostra_historico_flex: rsFlex.rows,
  });
}

// Investigação (continuação de bipagem-cruzamento-teste): nem order_id nem
// shipment_id do ML bateram com bipagem_diaria.n_id_pedido. Hipótese nova:
// n_id_pedido pode ser o codigo_pedido INTERNO da Omie (o "Número" visível
// na tela da Omie é um contador sequencial pequeno tipo 104627 — bem menor
// que os ~11 dígitos de n_id_pedido — então deve ser outro campo, o id
// interno da API). Se for isso, ConsultarPedido devolve o pedido completo,
// que deve ter o número do pedido do canal de venda (ML/Shopee) junto.
// Remover depois que a causa for confirmada.
async function debugOmiePedidoTeste(req, res) {
  const conta = (req.query.conta || '').toLowerCase();
  if (!['ricapet', 'thapets'].includes(conta)) { res.status(400).json({ error: 'Use ?conta=ricapet ou ?conta=thapets' }); return; }

  let codigoPedido = req.query.codigo_pedido;
  let origem = 'informado na query (?codigo_pedido=...)';
  if (!codigoPedido) {
    const db = getDb();
    const filtroTipo = req.query.tipo_envio_contem; // ex: "Shopee" pra pegar uma bipagem Shopee em vez da mais recente qualquer
    // ex: ?resolver_erro_contem=MZL -- pra investigar uma linha que já falhou
    // em "Resolver pendentes" com um origem_pedido da Omie desconhecido
    // (ver lib/bipagemResolver.js), sem precisar descobrir o n_id_pedido na mão.
    const filtroErro = req.query.resolver_erro_contem;
    let sql;
    let filtroValor;
    if (filtroErro) {
      sql = `SELECT n_id_pedido, tipo_envio, resolver_erro FROM bipagem_diaria WHERE empresa = ? AND n_id_pedido IS NOT NULL AND resolver_erro LIKE ? ORDER BY bipado_em_ts DESC LIMIT 1`;
      filtroValor = `%${filtroErro}%`;
    } else if (filtroTipo) {
      sql = `SELECT n_id_pedido, tipo_envio, resolver_erro FROM bipagem_diaria WHERE empresa = ? AND n_id_pedido IS NOT NULL AND tipo_envio LIKE ? ORDER BY bipado_em_ts DESC LIMIT 1`;
      filtroValor = `%${filtroTipo}%`;
    } else {
      sql = `SELECT n_id_pedido, tipo_envio, resolver_erro FROM bipagem_diaria WHERE empresa = ? AND n_id_pedido IS NOT NULL ORDER BY bipado_em_ts DESC LIMIT 1`;
    }
    const args = filtroValor ? [conta === 'ricapet' ? 'Ricapet' : 'Thapets', filtroValor] : [conta === 'ricapet' ? 'Ricapet' : 'Thapets'];
    const rs = await db.execute({ sql, args });
    if (!rs.rows.length) { res.status(200).json({ ok: true, aviso: `Nenhum n_id_pedido encontrado em bipagem_diaria pra essa empresa${filtroTipo ? ` com tipo_envio contendo "${filtroTipo}"` : ''}${filtroErro ? ` com resolver_erro contendo "${filtroErro}"` : ''} — passe ?codigo_pedido=... manualmente.` }); return; }
    codigoPedido = rs.rows[0].n_id_pedido;
    origem = `auto (n_id_pedido mais recente de bipagem_diaria${filtroTipo ? `, tipo_envio="${rs.rows[0].tipo_envio}"` : ''}${filtroErro ? `, resolver_erro="${rs.rows[0].resolver_erro}"` : ''})`;
  }

  const { appKey, appSecret } = getOmieConfig(conta);
  const resp = await fetch('https://app.omie.com/api/v1/produtos/pedido/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      call: 'ConsultarPedido',
      app_key: appKey,
      app_secret: appSecret,
      param: [{ codigo_pedido: Number(codigoPedido) }],
    }),
  });
  const data = await resp.json();

  res.status(200).json({
    ok: true,
    tipo: 'omie-pedido-teste',
    conta,
    codigo_pedido_testado: codigoPedido,
    origem_codigo_pedido: origem,
    http_ok: resp.ok,
    resposta_bruta: data,
  });
}

// Lê a linha CRUA de historico_todos por order_id (qualquer marketplace) —
// pra depurar de verdade o que está gravado (categoria/coletado/
// coletado_em), sem passar pelo filtro de listarShopeeAguardando que só
// mostra quem ainda está "pendente" (não ajuda a ver o que JÁ foi corrigido
// nem a diferenciar "nunca chegou a existir" de "existe mas com categoria
// nula"). Aceita lista separada por vírgula.
async function debugHistoricoTodosRow(req, res) {
  const db = getDb();
  const idsBrutos = (req.query.order_ids || req.query.order_id || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (idsBrutos.length === 0) {
    res.status(400).json({ error: 'Use ?order_ids=id1,id2,... (ou ?order_id=id)' });
    return;
  }
  const placeholders = idsBrutos.map(() => '?').join(',');
  const rs = await db.execute({
    sql: `SELECT id_unico, marketplace, order_id, date_created, shipment_id, forma_entrega, status_envio, status_substatus, status_pedido, cancelado, categoria, coletado, coletado_em, prazo_entrega
          FROM historico_todos WHERE order_id IN (${placeholders})`,
    args: idsBrutos,
  });
  const porOrderId = {};
  for (const row of rs.rows) {
    (porOrderId[row.order_id] = porOrderId[row.order_id] || []).push(row);
  }
  const resultado = idsBrutos.map((id) => porOrderId[id] || [{ order_id: id, encontrado: false }]);
  res.status(200).json({ ok: true, tipo: 'historico-todos-row', total: resultado.length, registros: resultado });
}

// Diagnóstico: quem bipou um pedido específico no galpão, cruzando
// bipagem_diaria.order_id_resolvido (ver lib/bipagemResolver.js — n_id_pedido
// da Omie precisa ser resolvido pro order_id real do marketplace antes de
// dar pra cruzar por aqui; pedido ainda não resolvido não aparece neste
// diagnóstico até alguém clicar "Resolver pendentes" em bipagem.html).
// Criado pra investigar um caso real (out/2026): pedido Shopee marcado
// "coletado" no nosso banco desde uma data, mas a própria Shopee mostrando
// "A Enviar" dias depois — precisa saber quem bipou, quando e de onde pra
// confirmar se foi etiqueta errada ou falha de retirada da transportadora.
async function debugBipagemPorOrderId(req, res) {
  const db = getDb();
  const orderId = (req.query.order_id || '').trim();
  if (!orderId) {
    res.status(400).json({ error: 'Use ?order_id=...' });
    return;
  }
  const rs = await db.execute({
    sql: `SELECT id_unico, empresa, data, hora, cliente, n_id_pedido, n_id_nfe, tipo_envio,
                 bipado_por, bipado_ip, marcado_manualmente, bipado_em_ts,
                 order_id_resolvido, marketplace_resolvido, resolvido_em
          FROM bipagem_diaria WHERE order_id_resolvido = ? ORDER BY bipado_em_ts DESC`,
    args: [orderId],
  });
  res.status(200).json({
    ok: true,
    tipo: 'bipagem-por-order-id',
    order_id: orderId,
    total: rs.rows.length,
    registros: rs.rows,
    aviso: rs.rows.length === 0
      ? 'Nenhuma linha encontrada com order_id_resolvido = esse valor — ou o pedido nunca foi bipado, ou ainda não foi resolvido (clique "Resolver pendentes" em bipagem.html e tente de novo).'
      : undefined,
  });
}

// Diagnóstico: todas as linhas de bipagem_diaria de um dia (e empresa, se
// informada) — pra achar manualmente uma linha que debugBipagemPorOrderId
// não encontrou (order_id_resolvido vazio: tradução pendente ou já tentada
// e falhou, ver resolver_erro). Cruza por `cliente` (nome do destinatário,
// que a Omie também guarda) quando não dá pra cruzar por order_id ainda.
//
// ⚠️ Filtra por `bipado_em_ts` (timestamp, convertido pro fuso de São
// Paulo com isoDeDiaHoraLoja/dataFusoLoja — mesmo padrão de
// responderVisaoBipagem em api/analytics-todos-data.js), NUNCA pela coluna
// `data` em si: ela é texto livre mandado pelo checkout_bipagem.py/RobotOmie
// (formato não garantido/validado neste backend) e o próprio código de
// produção já evita usá-la pra filtro de período por esse motivo.
async function debugBipagemDoDia(req, res) {
  const db = getDb();
  const { isoDeDiaHoraLoja } = require('../lib/registrosPonto');
  const ehData = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const data = ehData(req.query.data) ? req.query.data : null;
  const empresa = (req.query.empresa || '').trim();
  if (!data) {
    res.status(400).json({ error: 'Use ?data=AAAA-MM-DD (opcional &empresa=ricapet|thapets)' });
    return;
  }
  const inicioTs = Math.floor(new Date(isoDeDiaHoraLoja(data, '00:00')).getTime() / 1000);
  const fimTs = Math.floor(new Date(isoDeDiaHoraLoja(data, '23:59')).getTime() / 1000) + 59;
  const condicoes = ['bipado_em_ts BETWEEN ? AND ?'];
  const args = [inicioTs, fimTs];
  if (empresa) { condicoes.push('LOWER(empresa) = LOWER(?)'); args.push(empresa); }
  const rs = await db.execute({
    sql: `SELECT id_unico, empresa, data, hora, cliente, n_id_pedido, n_id_nfe, tipo_envio,
                 bipado_por, bipado_ip, marcado_manualmente, bipado_em_ts,
                 order_id_resolvido, marketplace_resolvido, resolvido_em, resolver_erro
          FROM bipagem_diaria WHERE ${condicoes.join(' AND ')} ORDER BY bipado_em_ts ASC`,
    args,
  });
  res.status(200).json({ ok: true, tipo: 'bipagem-do-dia', data, empresa: empresa || null, total: rs.rows.length, registros: rs.rows });
}

// Diagnóstico: roda calcularAtrasoSemana() (lib/atrasoSemanal.js) ao vivo,
// sem passar pelo cache do KV (que só é atualizado por /api/collect no
// throttle de 30min, ver INTERVALO_MINIMO_ATRASO_SEMANA_MS) — pra conferir
// o número contra o banco na hora, sem esperar o próximo ciclo de coleta.
async function debugAtrasoSemana(req, res) {
  const { calcularAtrasoSemana } = require('../lib/atrasoSemanal');
  const resultado = await calcularAtrasoSemana();
  res.status(200).json({ ok: true, tipo: 'atraso-semana', ...resultado });
}

// Correção pontual: reabre em historico_todos um pedido marcado "coletado"
// (categoria/coletado/coletado_em) de volta pro estado "aguardando" —
// caso real (out/2026): pedido Shopee 260930C2Q8M3XH bipado no galpão em
// 30/set (ver debugBipagemPorOrderId/debugBipagemDoDia, usados pra tentar
// achar quem bipou, sem sucesso — linha não encontrada em bipagem_diaria),
// mas a própria Shopee mostrando "A Enviar" dias depois com prazo novo —
// sinal de que a retirada pela transportadora não aconteceu de verdade. O
// dono do projeto pediu pra colocar de volta na fila da TV até o pacote
// ser retirado/investigado fisicamente no galpão.
// POST { order_id, marketplace: "shopee"|"mercado_livre" } — só mexe em
// historico_todos (o bloco "geral" da TV); não existe um caso Flex/Turbo
// equivalente ainda, então esta rota não cobre historico_flex/
// historico_turbo_live de propósito (adicionar se algum dia precisar).
async function debugReabrirPedido(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { order_id, marketplace }' }); return; }
  const db = getDb();
  const orderId = (req.body && req.body.order_id ? String(req.body.order_id) : '').trim();
  const marketplace = (req.body && req.body.marketplace ? String(req.body.marketplace) : '').trim();
  if (!orderId || !['shopee', 'mercado_livre'].includes(marketplace)) {
    res.status(400).json({ error: 'Use POST { order_id, marketplace: "shopee"|"mercado_livre" }' });
    return;
  }
  const antes = await db.execute({
    sql: `SELECT id_unico, marketplace, order_id, categoria, coletado, coletado_em, status_pedido, status_envio
          FROM historico_todos WHERE marketplace = ? AND order_id = ?`,
    args: [marketplace, orderId],
  });
  if (antes.rows.length === 0) {
    res.status(404).json({ error: `Nenhum pedido encontrado em historico_todos com marketplace=${marketplace} e order_id=${orderId}` });
    return;
  }
  await db.execute({
    sql: `UPDATE historico_todos SET categoria = NULL, coletado = 0, coletado_em = NULL
          WHERE marketplace = ? AND order_id = ?`,
    args: [marketplace, orderId],
  });
  const depois = await db.execute({
    sql: `SELECT id_unico, marketplace, order_id, categoria, coletado, coletado_em, status_pedido, status_envio
          FROM historico_todos WHERE marketplace = ? AND order_id = ?`,
    args: [marketplace, orderId],
  });
  res.status(200).json({
    ok: true,
    tipo: 'reabrir-pedido',
    order_id: orderId,
    marketplace,
    antes: antes.rows[0],
    depois: depois.rows[0],
    aviso: 'Reflete na TV só depois que /api/collect rodar de novo (lê do cache gravado por ela) — ou, pra ver na hora, consulte ?tipo=historico-todos-row direto.',
  });
}

// Backfill pontual: pedidos Shopee "geral" já gravados como aguardando
// (ver lib/historicoTodos.js: listarShopeeAguardando) nunca tiveram
// prazo_entrega (ship_by_date) coletado, porque esse campo só passou a ser
// lido em montarPedidoGenericoShopee depois que eles já tinham sido
// descobertos — e a coleta incremental de "Todos os pedidos" não revisita
// janelas de tempo já fechadas, então esses pedidos específicos nunca mais
// seriam re-buscados sozinhos. Roda 1x pra dar o cronômetro de verdade
// (igual o Flex) pra quem já está pendente, sem precisar resetar a janela
// inteira (custaria muito mais chamada de API/CPU à toa).
async function debugBackfillPrazoShopeeTodos(req, res) {
  const { listarShopeeAguardando, registrarHistoricoTodos } = require('../lib/historicoTodos');
  const { buscarDetalhesCompletos, montarPedidoGenericoShopee } = require('../lib/shopeeOrders');

  const pendentes = await listarShopeeAguardando(48);
  const porLoja = {};
  for (const p of pendentes) {
    if (!p.conta) continue;
    (porLoja[p.conta] = porLoja[p.conta] || []).push(String(p.order_id));
  }

  let atualizados = 0;
  const erros = [];
  for (const [loja, orderSnList] of Object.entries(porLoja)) {
    try {
      const detalhes = await buscarDetalhesCompletos(loja, orderSnList);
      const pedidosMontados = detalhes.map((d) => montarPedidoGenericoShopee(loja, d));
      await registrarHistoricoTodos(pedidosMontados);
      atualizados += pedidosMontados.length;
    } catch (err) {
      erros.push({ loja, mensagem: err.message });
    }
  }

  res.status(200).json({ ok: true, tipo: 'backfill-prazo-shopee-todos', pendentes: pendentes.length, atualizados, erros });
}

async function debugShopeeTodosStatus(req, res) {
  const loja = (req.query.loja || '').toLowerCase();
  if (!['ricapet', 'thapets'].includes(loja)) { res.status(400).json({ error: 'Use ?loja=ricapet ou ?loja=thapets' }); return; }

  if (req.query.resetar === '1') {
    await kvDel(`entrega_turbo:todos_shopee_janela_desde:${loja}`);
    await kvDel(`entrega_turbo:todos_shopee_janela_ate:${loja}`);
    await kvDel(`entrega_turbo:todos_shopee_janela_cursor:${loja}`);
  }

  const ultimaCompleta = await kvGet(`entrega_turbo:todos_shopee_ultima_completa_ts:${loja}`);
  const janelaDesde = await kvGet(`entrega_turbo:todos_shopee_janela_desde:${loja}`);
  const janelaAte = await kvGet(`entrega_turbo:todos_shopee_janela_ate:${loja}`);
  const janelaCursor = await kvGet(`entrega_turbo:todos_shopee_janela_cursor:${loja}`);
  const ultimaExecucaoShopee = await kvGet('entrega_turbo:ultima_execucao_shopee_ts');

  res.status(200).json({
    ok: true,
    tipo: 'shopee-todos-status',
    loja,
    ultima_janela_completa: ultimaCompleta,
    janela_em_andamento: {
      desde: janelaDesde ? new Date(Number(janelaDesde) * 1000).toISOString() : null,
      ate: janelaAte ? new Date(Number(janelaAte) * 1000).toISOString() : null,
      cursor: janelaCursor,
    },
    ultima_execucao_shopee_geral: ultimaExecucaoShopee ? new Date(ultimaExecucaoShopee).toISOString() : null,
    resetado: req.query.resetar === '1',
  });
}

// Chama get_order_detail direto pra 1-2 order_sn reais e devolve a resposta
// bruta — usado pra descobrir por que o coletor de "Todos os pedidos" da
// Shopee grava zero registros mesmo sem erro (suspeita: order_list vem
// vazio de get_order_detail, silenciosamente, com response_optional_fields).
async function debugShopeeOrderDetail(req, res) {
  const loja = (req.query.loja || '').toLowerCase();
  const orderSn = req.query.order_sn;
  if (!['ricapet', 'thapets'].includes(loja) || !orderSn) {
    res.status(400).json({ error: 'Use ?loja=ricapet&order_sn=XXXXX' });
    return;
  }

  const data = await shopeeGet(loja, '/api/v2/order/get_order_detail', {
    order_sn_list: orderSn,
    response_optional_fields: 'item_list,total_amount,shipping_carrier,recipient_address',
  });

  res.status(200).json({ ok: true, tipo: 'shopee-order-detail', loja, order_sn: orderSn, resposta_bruta: data });
}

// Mostra os canais de logística reais da loja — diagnóstico útil pra
// conferir nomes/status, mas a identificação do Turbo em si usa
// shipping_carrier no pedido (não precisa mais bater channel_id contra essa
// lista — ver lib/shopeeOrders.js).
async function debugShopeeChannels(req, res) {
  const loja = (req.query.loja || '').toLowerCase();
  if (!['ricapet', 'thapets'].includes(loja)) { res.status(400).json({ error: 'Use ?loja=ricapet ou ?loja=thapets' }); return; }

  const data = await shopeeGet(loja, '/api/v2/logistics/get_channel_list');
  const canais = (data.response && data.response.logistics_channel_list) || [];

  res.status(200).json({
    ok: true,
    tipo: 'shopee-channels',
    loja,
    total_canais: canais.length,
    canais: canais.map((c) => ({
      logistics_channel_id: c.logistics_channel_id,
      logistics_channel_name: c.logistics_channel_name,
      enabled: c.enabled,
    })),
  });
}

// Consulta direto na API da Shopee (sem depender do nosso pipeline/histórico)
// quantos pedidos existem num período — pra confirmar se "zero pedidos no
// histórico" é falta de venda real ou falha silenciosa de coleta.
async function debugShopeeOrdersRecentes(req, res) {
  const loja = (req.query.loja || '').toLowerCase();
  if (!['ricapet', 'thapets'].includes(loja)) { res.status(400).json({ error: 'Use ?loja=ricapet ou ?loja=thapets' }); return; }
  const dias = Math.min(parseInt(req.query.dias, 10) || 7, 15); // API limita a 15 dias por chamada

  const timeTo = Math.floor(Date.now() / 1000);
  const timeFrom = timeTo - dias * 24 * 60 * 60;

  const data = await shopeeGet(loja, '/api/v2/order/get_order_list', {
    time_range_field: 'create_time',
    time_from: timeFrom,
    time_to: timeTo,
    page_size: 100,
  });

  const pedidos = (data.response && data.response.order_list) || [];

  res.status(200).json({
    ok: true,
    tipo: 'shopee-orders-recentes',
    loja,
    periodo_dias: dias,
    total_pedidos: pedidos.length,
    more: (data.response && data.response.more) || false,
    exemplos: pedidos.slice(0, 10).map((p) => ({ order_sn: p.order_sn, order_status: p.order_status })),
  });
}

// Investigação pontual (Projeção Financeira): descobrir se get_escrow_list
// retorna pedidos cujo repasse AINDA NÃO foi liberado (escrow_release_time
// no futuro), ou só um histórico do que já foi liberado. A doc pública não
// deixa isso claro. Janela de 30 dias passados + 30 dias futuros pra pegar
// os dois casos numa chamada só. Remover depois que a decisão for tomada.
async function debugShopeeEscrowTest(req, res) {
  const loja = (req.query.loja || '').toLowerCase();
  if (!['ricapet', 'thapets'].includes(loja)) { res.status(400).json({ error: 'Use ?loja=ricapet ou ?loja=thapets' }); return; }

  const agora = Math.floor(Date.now() / 1000);
  const passado = agora - 30 * 24 * 60 * 60;
  const futuro = agora + 30 * 24 * 60 * 60;

  const data = await shopeeGet(loja, '/api/v2/payment/get_escrow_list', {
    release_time_from: passado,
    release_time_to: futuro,
    page_size: 50,
  });

  const lista = (data.response && data.response.escrow_list) || [];
  const agoraMs = Date.now();

  res.status(200).json({
    ok: true,
    tipo: 'shopee-escrow-test',
    loja,
    janela: { de: new Date(passado * 1000).toISOString(), ate: new Date(futuro * 1000).toISOString() },
    total: lista.length,
    more: (data.response && data.response.more) || false,
    resposta_bruta_amostra: lista.slice(0, 5),
    resumo_datas: lista.map((e) => ({
      order_sn: e.order_sn,
      payout_amount: e.payout_amount,
      escrow_release_time: e.escrow_release_time,
      escrow_release_time_iso: e.escrow_release_time ? new Date(e.escrow_release_time * 1000).toISOString() : null,
      no_futuro: e.escrow_release_time ? (e.escrow_release_time * 1000 > agoraMs) : null,
    })),
  });
}

// Investigação adicional (Projeção Financeira): get_escrow_list só mostra
// repasses JÁ liberados no passado (confirmado pelo teste anterior, ver
// debugShopeeEscrowTest). Aqui testamos get_escrow_detail num pedido AINDA
// NÃO completo (enviado, aguardando confirmação do comprador), pra ver se
// esse endpoint expõe alguma previsão de data de liberação antes do
// repasse acontecer de fato. Remover depois que a decisão for tomada.
async function debugShopeeEscrowDetailTest(req, res) {
  const loja = (req.query.loja || '').toLowerCase();
  if (!['ricapet', 'thapets'].includes(loja)) { res.status(400).json({ error: 'Use ?loja=ricapet ou ?loja=thapets' }); return; }

  let orderSn = req.query.order_sn;
  let origemOrderSn = 'informado na query (?order_sn=...)';

  if (!orderSn) {
    // get_order_list (diferente de get_escrow_list) exige diff MENOR que 15
    // dias entre create_time_from e create_time_to (15 dias exatos já deu
    // order_list_invalid_time na prática) — usa 14 pra sobrar margem.
    // ⚠️ order_status como filtro de get_order_list deu "order_status is
    // invalid" (TO_CONFIRM_RECEIVE não é um valor aceito nesse parâmetro,
    // mesmo aparecendo como valor de retorno em get_order_detail) — busca
    // sem filtro e filtra pelo status real depois, via get_order_detail.
    const timeTo = Math.floor(Date.now() / 1000);
    const timeFrom = timeTo - 14 * 24 * 60 * 60;
    const data = await shopeeGet(loja, '/api/v2/order/get_order_list', {
      time_range_field: 'create_time',
      time_from: timeFrom,
      time_to: timeTo,
      page_size: 50,
    });
    const listaResumo = (data.response && data.response.order_list) || [];
    if (!listaResumo.length) {
      res.status(200).json({
        ok: true,
        tipo: 'shopee-escrow-detail-test',
        loja,
        aviso: 'Nenhum pedido criado nos últimos 14 dias — passe ?order_sn=... manualmente para testar um pedido específico.',
      });
      return;
    }
    const orderSnList = listaResumo.map((p) => p.order_sn);
    const detalhes = await shopeeGet(loja, '/api/v2/order/get_order_detail', {
      order_sn_list: orderSnList.join(','),
    });
    const pedidosDetalhados = (detalhes.response && detalhes.response.order_list) || [];
    const candidato = pedidosDetalhados.find((p) => ['SHIPPED', 'TO_CONFIRM_RECEIVE'].includes(p.order_status));
    if (!candidato) {
      res.status(200).json({
        ok: true,
        tipo: 'shopee-escrow-detail-test',
        loja,
        aviso: 'Nenhum pedido enviado/aguardando confirmação (SHIPPED ou TO_CONFIRM_RECEIVE) entre os pedidos criados nos últimos 14 dias — passe ?order_sn=... manualmente para testar um pedido específico.',
        status_encontrados: pedidosDetalhados.map((p) => p.order_status),
      });
      return;
    }
    orderSn = candidato.order_sn;
    origemOrderSn = `auto (status ${candidato.order_status}, dentre pedidos criados nos últimos 14 dias)`;
  }

  const detalhe = await shopeeGet(loja, '/api/v2/payment/get_escrow_detail', { order_sn: orderSn });

  // get_escrow_detail não tem nenhum campo de data (só valores). Busca
  // também get_order_detail com campos de tempo/logística (edt = estimated
  // delivery time, pickup_done_time, pay_time) pra ver se dá pra estimar a
  // data de liberação a partir da entrega, já que a Shopee não informa a
  // data de repasse diretamente em nenhum pedido ainda em aberto.
  const pedidoComTempos = await shopeeGet(loja, '/api/v2/order/get_order_detail', {
    order_sn_list: orderSn,
    response_optional_fields: 'create_time,pay_time,ship_by_date,pickup_done_time,edt,order_status',
  });

  res.status(200).json({
    ok: true,
    tipo: 'shopee-escrow-detail-test',
    loja,
    order_sn: orderSn,
    origem_order_sn: origemOrderSn,
    pedido_campos_tempo: (pedidoComTempos.response && pedidoComTempos.response.order_list && pedidoComTempos.response.order_list[0]) || pedidoComTempos,
    resposta_bruta: detalhe,
  });
}

// Investigação pontual (Fluxo de Caixa / campo "Saldo"): a doc pública não
// deixa claro o formato de resposta de get_wallet_transaction_list, nem se
// cada item traz um saldo corrente (current_balance) após a transação — só
// dá pra confirmar rodando contra a conta real e olhando a resposta bruta.
// Pede a página mais recente (sort implícito da API costuma ser do mais
// novo pro mais antigo) pra, se existir um campo de saldo corrente, o
// primeiro item já ser o saldo mais atual. Remover depois que a decisão
// for tomada (ver lib/shopeeSaldo.js quando/se for criado).
async function debugShopeeWalletTest(req, res) {
  const loja = (req.query.loja || '').toLowerCase();
  if (!['ricapet', 'thapets'].includes(loja)) { res.status(400).json({ error: 'Use ?loja=ricapet ou ?loja=thapets' }); return; }

  const agora = Math.floor(Date.now() / 1000);
  const passado = agora - 7 * 24 * 60 * 60;

  const data = await shopeeGet(loja, '/api/v2/payment/get_wallet_transaction_list', {
    page_no: 1,
    page_size: 10,
    create_time_from: passado,
    create_time_to: agora,
  });

  res.status(200).json({
    ok: true,
    tipo: 'shopee-wallet-test',
    loja,
    resposta_bruta: data,
  });
}

// Diagnóstico do bug real em produção (set/2026): coluna "Saldo" ficava com
// "-" pra Shopee mesmo com saldo de verdade na conta, e nenhum aviso de erro
// aparecia na tela -- ou seja, buscarSaldoWallet devolvia `null` (lista
// vazia), não uma exceção, então o aviso adicionado em debugFluxoCaixaConfigSet
// (ver PR #160) nunca disparava. Chama a MESMA função usada em produção
// (lib/shopeeProjecao.js) diretamente, sem passar pelo resto da peça Shopee,
// pra confirmar exatamente o que ela devolve. Remover depois que a causa
// raiz for corrigida.
async function debugShopeeSaldoDebug(req, res) {
  const loja = (req.query.loja || '').toLowerCase();
  if (!['ricapet', 'thapets'].includes(loja)) { res.status(400).json({ error: 'Use ?loja=ricapet ou ?loja=thapets' }); return; }

  const { buscarSaldoWallet } = require('../lib/shopeeProjecao');
  try {
    const saldo = await buscarSaldoWallet(loja);
    res.status(200).json({ ok: true, tipo: 'shopee-saldo-debug', loja, saldo });
  } catch (err) {
    res.status(200).json({ ok: false, tipo: 'shopee-saldo-debug', loja, erro: err.message });
  }
}

async function debugShopeeReturns(req, res) {
  const loja = (req.query.loja || '').toLowerCase();
  if (!['ricapet', 'thapets'].includes(loja)) { res.status(400).json({ error: 'Use ?loja=ricapet ou ?loja=thapets' }); return; }

  // ⚠️ Tentativa — a doc pública não confirma os parâmetros obrigatórios
  // desse endpoint. "page_size" sozinho deu "parse data failed", então
  // aqui testamos acrescentando intervalo de data + página, que é o
  // padrão mais comum em APIs de listagem da Shopee (ex: get_order_list).
  // ⚠️ Confirmado pela própria API: no máximo 15 dias entre
  // create_time_from e create_time_to.
  const dias = Math.min(parseInt(req.query.dias, 10) || 15, 15);
  const createTimeFrom = Math.floor((Date.now() - dias * 24 * 60 * 60 * 1000) / 1000);
  const createTimeTo = Math.floor(Date.now() / 1000);

  try {
    const dados = await shopeeGet(loja, '/api/v2/returns/get_return_list', {
      page_no: 1,
      page_size: 20,
      create_time_from: createTimeFrom,
      create_time_to: createTimeTo,
    });
    res.status(200).json({ ok: true, tipo: 'shopee-returns', loja, resposta_bruta: dados });
  } catch (err) {
    throw new Error(`${err.message}${err.cause ? ' | cause: ' + JSON.stringify(err.cause, Object.getOwnPropertyNames(err.cause)) : ''}`);
  }
}

// -------- Ponto (app nativo "Ricapet", ver PortalRicapetApp) --------
// Login por nome + PIN de 4 dígitos (mesma ideia do OPERADORES_EXPEDICAO
// do checkout_bipagem.py, mas com PIN guardado com hash aqui em vez de
// texto puro). Token simples (payload + HMAC) -- é controle interno de
// presença, não o ponto oficial da folha. A sessão de ADMIN do painel
// (obterAdminSessao, lib/pontoAuth.js) expira por inatividade; o token
// "cru" batido aqui (usado pelo próprio app de ponto e por
// debugPontoValidarToken) continua sem expiração própria.

const crypto = require('crypto');
const {
  hashPin, gerarTokenPonto, verificarTokenPonto, funcionarioEhAdmin, obterAdminSessao,
  funcionarioEhSuperAdmin, funcionarioTemAcessoPagina, paginasPermitidas, PAGINAS_PAINEL,
  MAX_TENTATIVAS_LOGIN, BLOQUEIO_LOGIN_SEGUNDOS,
} = require('../lib/pontoAuth');

// Auto-migração das tabelas de ponto -- roda na primeira chamada que precisar
// (dispensa o script com CRON_SECRET). Idempotente e barata depois da 1ª vez.
let _esquemaPontoOk = false;
async function garantirEsquemaPonto(db) {
  if (_esquemaPontoOk) return;
  try {
    await db.execute('SELECT nsr, hash, ref_nsr, cnpj FROM registros_ponto LIMIT 1');
    await db.execute('SELECT 1 FROM abonos_ponto LIMIT 1');
    await db.execute('SELECT 1 FROM config_ponto LIMIT 1');
    await db.execute('SELECT super_admin, cargo, tentativas_login_falhas, bloqueado_login_ate FROM funcionarios LIMIT 1');
    await db.execute('SELECT 1 FROM funcionarios_paginas LIMIT 1');
    _esquemaPontoOk = true;
    return;
  } catch (e) { /* falta coluna/tabela -> migra abaixo */ }

  for (const sql of TABELAS_SQL) {
    if (!/(_ponto|funcionarios)/.test(sql)) continue;
    try { await db.execute(sql); } catch (e) { if (!/already exists/i.test(e.message)) throw e; }
  }
  for (const sql of ALTERS_PONTO) {
    try { await db.execute(sql); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
  }
  const rs = await db.execute('SELECT id, funcionario_id, tipo, registrado_em, origem, nsr FROM registros_ponto ORDER BY registrado_em, id');
  // Só numera do zero se NENHUM registro tem NSR ainda (banco anterior à
  // Fase 4). Se já existe cadeia, renumerar trocaria os NSRs já emitidos
  // (comprovantes/AFD) e zeraria ref_nsr dos ajustes -- edições e exclusões
  // deixariam de valer e batidas excluídas voltariam a aparecer.
  if (rs.rows.length && rs.rows.every((r) => r.nsr == null)) {
    const cfg = await configPonto(db);
    let anterior = '0'.repeat(64);
    let n = 0;
    for (const r of rs.rows) {
      n += 1;
      const origem = ['batida', 'ajuste_inclusao', 'ajuste_alteracao', 'ajuste_exclusao'].includes(r.origem) ? r.origem : 'batida';
      const hash = hashRegistro(anterior, { nsr: n, funcionario_id: r.funcionario_id, tipo: r.tipo, registrado_em: r.registrado_em, origem, ref_nsr: '', cnpj: cfg.cnpj || '' });
      await db.execute({
        sql: 'UPDATE registros_ponto SET nsr = ?, hash = ?, hash_anterior = ?, origem = ?, cnpj = ?, ref_nsr = NULL WHERE id = ?',
        args: [n, hash, anterior, origem, cfg.cnpj || null, r.id],
      });
      anterior = hash;
    }
  }
  _esquemaPontoOk = true;
}

// config_ponto: dados do empregador pro comprovante / AFD.
async function configPonto(db) {
  const rs = await db.execute('SELECT chave, valor FROM config_ponto');
  const c = {};
  rs.rows.forEach((r) => { c[r.chave] = r.valor; });
  return {
    empresa: c.empresa || process.env.PONTO_EMPRESA_NOME || 'Ricapet',
    cnpj: c.cnpj || process.env.PONTO_EMPRESA_CNPJ || '',
    endereco: c.endereco || process.env.PONTO_EMPRESA_ENDERECO || '',
    // batidas por dia (bate-ponto) antes de bloquear; tolerancia em minutos
    // pra nao contar atraso/extra dentro dela (CLT art. 58: ate 10 min/dia).
    limite_batidas_dia: Math.max(parseInt(c.limite_batidas_dia, 10) || 8, 2),
    tolerancia_min: c.tolerancia_min != null ? Math.max(parseInt(c.tolerancia_min, 10) || 0, 0) : 10,
    // Local da empresa para a batida por GPS (editável na tela Empresa do
    // Controle de Ponto). Quem confere a distância é o app de ponto (ele
    // recebe estes valores no login e em ?tipo=ponto-local); null = ainda
    // não configurado, o app segue com o que tiver gravado nele.
    latitude: numeroOuNull(c.latitude),
    longitude: numeroOuNull(c.longitude),
    raio_metros: c.raio_metros != null && c.raio_metros !== '' ? Math.max(parseInt(c.raio_metros, 10) || 0, 0) || null : null,
  };
}

function numeroOuNull(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function localPonto(cfg) {
  return { latitude: cfg.latitude, longitude: cfg.longitude, raio_metros: cfg.raio_metros, endereco: cfg.endereco };
}

// ---- Fase 4: inalterabilidade (NSR + hash encadeado, append-only) ----
function hashRegistro(hashAnterior, r) {
  const conteudo = [r.nsr, r.funcionario_id, r.tipo, r.registrado_em, r.origem || 'batida', r.ref_nsr || '', r.cnpj || ''].join('|');
  return crypto.createHmac('sha256', process.env.PONTO_TOKEN_SECRET || '').update(String(hashAnterior || '') + conteudo).digest('hex');
}

// Ler o último NSR e gravar o próximo precisa acontecer numa transação de
// escrita: sem isso, duas batidas no mesmo segundo (troca de turno) liam o
// mesmo último NSR e as duas saíam com o mesmo número -- aconteceu de verdade
// em produção (NSR 279 e 750 repetidos, ver issue #244). BEGIN IMMEDIATE
// serializa as escritas; se o banco estiver ocupado com outra batida, tenta
// de novo algumas vezes antes de desistir.
const TENTATIVAS_INSERIR_PONTO = 5;
async function inserirRegistroPonto(db, dados) {
  const cfg = await configPonto(db);
  for (let tentativa = 1; ; tentativa += 1) {
    let tx = null;
    try {
      tx = await db.transaction('write');
      const ult = await tx.execute('SELECT nsr, hash FROM registros_ponto WHERE nsr IS NOT NULL ORDER BY nsr DESC LIMIT 1');
      const nsr = (ult.rows[0] ? Number(ult.rows[0].nsr) : 0) + 1;
      const hashAnterior = ult.rows[0] ? ult.rows[0].hash : '0'.repeat(64);
      const linha = {
        nsr,
        funcionario_id: dados.funcionario_id,
        tipo: dados.tipo,
        registrado_em: dados.registrado_em,
        origem: dados.origem || 'batida',
        ref_nsr: dados.ref_nsr || null,
        cnpj: cfg.cnpj || null,
      };
      const hash = hashRegistro(hashAnterior, linha);
      await tx.execute({
        sql: `INSERT INTO registros_ponto
              (id, funcionario_id, tipo, registrado_em, metodo_validacao, latitude, longitude, distancia_metros,
               origem, motivo, editado_por, editado_em, ref_nsr, nsr, hash, hash_anterior, cnpj)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [
          `${dados.funcionario_id}:${dados.registrado_em}:${nsr}`,
          dados.funcionario_id, dados.tipo, dados.registrado_em, dados.metodo_validacao || 'edicao',
          dados.latitude ?? null, dados.longitude ?? null, dados.distancia_metros ?? null,
          linha.origem, dados.motivo || null, dados.autor_id || null, dados.autor_id ? new Date().toISOString() : null,
          linha.ref_nsr, nsr, hash, hashAnterior, linha.cnpj,
        ],
      });
      await tx.commit();
      return { nsr, hash, registrado_em: dados.registrado_em };
    } catch (err) {
      if (tx) { try { await tx.rollback(); } catch (e) { /* já encerrada */ } }
      const ocupado = /BUSY|LOCKED/i.test(`${err.code || ''} ${err.message || ''}`);
      if (!ocupado || tentativa >= TENTATIVAS_INSERIR_PONTO) throw err;
      await new Promise((r) => setTimeout(r, 40 * tentativa + Math.floor(Math.random() * 40)));
    } finally {
      if (tx) tx.close();
    }
  }
}

// Jornada esperada por dia da semana (0=domingo … 6=sábado), em minutos já
// líquidos do intervalo. Devolve null quando o funcionário não tem jornada
// cadastrada -- nesse caso o painel não calcula extras/faltas/saldo dele.
async function jornadaSemana(db, funcionarioId) {
  const rs = await db.execute({
    sql: 'SELECT dia_semana, minutos_previstos, entrada_ref, saida_ref, intervalo_min FROM jornadas_ponto WHERE funcionario_id = ?',
    args: [funcionarioId],
  });
  if (!rs.rows.length) return null;
  const semana = Array.from({ length: 7 }, () => ({ minutos: 0, entrada: null, saida: null, intervalo: 0 }));
  rs.rows.forEach((r) => {
    const d = Number(r.dia_semana);
    if (d >= 0 && d <= 6) semana[d] = {
      minutos: Number(r.minutos_previstos) || 0,
      entrada: r.entrada_ref || null, saida: r.saida_ref || null, intervalo: Number(r.intervalo_min) || 0,
    };
  });
  return semana;
}

async function debugPontoFuncionarios(req, res) {
  const db = getDb();
  const rs = await db.execute('SELECT id, nome FROM funcionarios WHERE ativo = 1 ORDER BY nome');
  res.status(200).json({ ok: true, tipo: 'ponto-funcionarios', funcionarios: rs.rows });
}

// ---- Webhook da Appmax (Loja Ricapet) ----
// Alimenta a linha "Site" do Fluxo de Caixa em tempo real. A Appmax não
// tem endpoint de listar/buscar pedidos por período (só consultar 1 por
// vez, GET /v1/orders/{id}) -- confirmado direto na documentação oficial
// (docs.appmax.com.br) antes de escrever isso, então o padrão "sob
// demanda" usado por Mercado Pago/Shopee/Omie (botão "Atualizar agora")
// não é possível aqui. Em vez disso, cadastramos um 2º webhook em
// Integrações > Webhooks no painel da Appmax (ao lado do que já existe
// pro Yampi, sem mexer nele -- a Appmax aceita múltiplos por loja) e
// guardamos cada evento de pedido assim que chega; lib/appmaxCaixa.js só
// soma o que já está no banco (CPU quase zero, lido direto em
// dashboard-data.js sem precisar de coleta manual).
//
// Escopo: "Webhooks do Painel" (configurado pelo lojista direto na conta,
// sem app/OAuth -- diferente e bem mais simples que "Webhooks da
// Appstore", que exige homologação). A Loja Ricapet é a única cadastrada
// na Appmax hoje -- não há separação Ricapet/Thapets aqui, igual o "Site"
// manual que isso substitui.
let _esquemaAppmaxOk = false;
async function garantirEsquemaAppmax(db) {
  if (_esquemaAppmaxOk) return;
  await db.execute(`CREATE TABLE IF NOT EXISTS appmax_pedidos (
    order_id INTEGER PRIMARY KEY,
    status TEXT,
    total INTEGER,
    merchant_total INTEGER,
    paid_at TEXT,
    refund_at TEXT,
    created_at TEXT,
    ultimo_evento TEXT,
    atualizado_em TEXT
  )`);
  _esquemaAppmaxOk = true;
}

// A Appmax não assina os webhooks (sem HMAC -- confirmado na doc oficial,
// seção Webhooks); a validação é só o secret na própria URL cadastrada no
// painel deles, mesmo padrão de CRON_SECRET já usado no resto do projeto
// (ver TIPOS_PUBLICOS_APPMAX/APPMAX_WEBHOOK_SECRET abaixo). Timeout deles
// é 5s com até 4 tentativas (+30min/+2h/+4h) se não vier 200 -- por isso
// erro NOSSO (ex.: Turso fora do ar) responde 5xx de propósito, pra
// aproveitar esse retry deles em vez de perder o evento silenciosamente;
// só evento fora do nosso interesse (customer/payment/subscription) ou
// sem order_id responde 200 (não é erro, só não interessa).
async function debugAppmaxWebhook(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST' }); return; }
  const secret = process.env.APPMAX_WEBHOOK_SECRET;
  if (!secret || req.query.secret !== secret) { res.status(401).json({ error: 'Não autorizado' }); return; }

  const body = req.body || {};

  // Registra recebimento de QUALQUER evento, mesmo os que a gente ignora
  // de propósito (customer/payment/subscription) -- só pra diagnóstico
  // ("chegou alguma coisa da Appmax ou não?"), mostrado na tela de Fluxo
  // de Caixa. Sem isso não dá pra distinguir "webhook nunca disparou" de
  // "só dispararam eventos que não interessam pro Fluxo de Caixa ainda"
  // -- confusão real que aconteceu tentando validar a configuração.
  await kvSet('entrega_turbo:appmax_ultimo_evento', {
    event: body.event || null,
    event_type: body.event_type || null,
    recebido_em: new Date().toISOString(),
  }).catch(() => {});

  if (body.event_type !== 'order' || !body.data || !body.data.order_id) {
    res.status(200).json({ ok: true, ignorado: true });
    return;
  }

  try {
    const db = getDb();
    await garantirEsquemaAppmax(db);
    const d = body.data;
    await db.execute({
      sql: `INSERT INTO appmax_pedidos (order_id, status, total, merchant_total, paid_at, refund_at, created_at, ultimo_evento, atualizado_em)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(order_id) DO UPDATE SET
              status = excluded.status, total = excluded.total, merchant_total = excluded.merchant_total,
              paid_at = excluded.paid_at, refund_at = excluded.refund_at, ultimo_evento = excluded.ultimo_evento,
              atualizado_em = excluded.atualizado_em`,
      args: [
        d.order_id, d.status || null, d.total || null, d.merchant_total || null,
        d.paid_at || null, d.refund_at || null, d.created_at || null,
        body.event || null, new Date().toISOString(),
      ],
    });
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Erro ao gravar webhook Appmax:', err.message);
    res.status(500).json({ error: 'Erro ao processar' });
  }
}

// ---- Log de segurança do painel administrativo ----
// Registra login (sucesso/falha), logout e sessão expirada -- pedido do
// dono do projeto pra saber quem acessou o quê e quando. Tabela própria
// (não mistura com registros_ponto, que é o controle de presença) --
// auto-migra na 1ª chamada, mesmo padrão preguiçoso/idempotente de
// garantirEsquemaPonto, só que num flag/tabela separados pra não
// complicar aquela função já bem carregada.
let _esquemaLogAcessosOk = false;
async function garantirEsquemaLogAcessos(db) {
  if (_esquemaLogAcessosOk) return;
  await db.execute(`CREATE TABLE IF NOT EXISTS log_acessos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    funcionario_id INTEGER,
    nome TEXT,
    evento TEXT,
    pagina TEXT,
    ip TEXT,
    user_agent TEXT,
    criado_em TEXT
  )`);
  await db.execute('CREATE INDEX IF NOT EXISTS idx_log_acessos_criado_em ON log_acessos(criado_em)');
  _esquemaLogAcessosOk = true;
}

// Vercel roda atrás de proxy -- o IP real do visitante vem no primeiro
// valor de x-forwarded-for (o próprio proxy pode acrescentar outros IPs
// depois, separados por vírgula). req.socket.remoteAddress sozinho
// devolveria o IP interno do proxy, não o do usuário.
function ipDaRequisicao(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) return String(forwarded).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || null;
}

async function registrarLogAcesso(db, req, { funcionarioId, nome, evento, pagina }) {
  try {
    await garantirEsquemaLogAcessos(db);
    await db.execute({
      sql: 'INSERT INTO log_acessos (funcionario_id, nome, evento, pagina, ip, user_agent, criado_em) VALUES (?,?,?,?,?,?,?)',
      args: [
        funcionarioId || null, nome || null, evento, pagina || null,
        ipDaRequisicao(req), req.headers['user-agent'] || null, new Date().toISOString(),
      ],
    });
  } catch (e) {
    // Nunca deixa uma falha de log derrubar login/logout de verdade --
    // só perde aquela linha do histórico, o de menor mal possível aqui.
    console.error('Erro ao registrar log_acessos:', e.message);
  }
}

async function debugPontoLogin(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { funcionario_id | nome, pin }' }); return; }
  const { funcionario_id, nome, pin } = req.body || {};
  if ((!funcionario_id && !nome) || !pin) { res.status(400).json({ error: 'Use POST { funcionario_id | nome, pin }' }); return; }

  const db = getDb();
  await garantirEsquemaPonto(db); // garante a coluna super_admin/tabela funcionarios_paginas antes do SELECT abaixo
  const rs = funcionario_id
    ? await db.execute({ sql: 'SELECT id, nome, pin_hash, admin, super_admin, tentativas_login_falhas, bloqueado_login_ate FROM funcionarios WHERE id = ? AND ativo = 1', args: [funcionario_id] })
    : await db.execute({ sql: 'SELECT id, nome, pin_hash, admin, super_admin, tentativas_login_falhas, bloqueado_login_ate FROM funcionarios WHERE lower(nome) = lower(?) AND ativo = 1', args: [String(nome).trim()] });
  const funcionario = rs.rows[0];

  // Bloqueio por tentativas erradas seguidas (ver MAX_TENTATIVAS_LOGIN em
  // lib/pontoAuth.js) -- confere ANTES do PIN, senão uma tentativa CERTA
  // durante o bloqueio passaria direto.
  if (funcionario && funcionario.bloqueado_login_ate) {
    const bloqueadoAte = new Date(funcionario.bloqueado_login_ate).getTime();
    if (bloqueadoAte > Date.now()) {
      const restamMin = Math.ceil((bloqueadoAte - Date.now()) / 60000);
      await registrarLogAcesso(db, req, { funcionarioId: funcionario.id, nome: funcionario.nome, evento: 'login_bloqueado' });
      res.status(429).json({
        ok: false,
        error: `Muitas tentativas erradas. Espera ~${restamMin} min antes de tentar de novo, ou peça ajuda a um administrador.`,
      });
      return;
    }
  }

  if (!funcionario || funcionario.pin_hash !== hashPin(pin)) {
    // Nome errado (funcionário não encontrado) não tem tentativas pra
    // incrementar/bloquear -- só PIN errado de um funcionário real conta,
    // senão testar nomes ao acaso já seria um jeito de bloquear a conta de
    // qualquer um só de aparecer no autocomplete.
    if (funcionario) {
      const tentativas = (funcionario.tentativas_login_falhas || 0) + 1;
      const bloquear = tentativas >= MAX_TENTATIVAS_LOGIN;
      await db.execute({
        sql: 'UPDATE funcionarios SET tentativas_login_falhas = ?, bloqueado_login_ate = ? WHERE id = ?',
        args: [
          bloquear ? 0 : tentativas,
          bloquear ? new Date(Date.now() + BLOQUEIO_LOGIN_SEGUNDOS * 1000).toISOString() : null,
          funcionario.id,
        ],
      });
      if (bloquear) {
        await registrarLogAcesso(db, req, { funcionarioId: funcionario.id, nome: funcionario.nome, evento: 'login_bloqueado' });
        res.status(429).json({
          ok: false,
          error: `Muitas tentativas erradas. Espera ~${Math.ceil(BLOQUEIO_LOGIN_SEGUNDOS / 60)} min antes de tentar de novo, ou peça ajuda a um administrador.`,
        });
        return;
      }
    }
    await registrarLogAcesso(db, req, {
      funcionarioId: funcionario ? funcionario.id : null,
      nome: funcionario ? funcionario.nome : (nome || `#${funcionario_id}`),
      evento: 'login_falha',
    });
    res.status(401).json({ ok: false, error: 'Nome ou PIN incorreto, tenta de novo.' });
    return;
  }

  if (funcionario.tentativas_login_falhas || funcionario.bloqueado_login_ate) {
    await db.execute({ sql: 'UPDATE funcionarios SET tentativas_login_falhas = 0, bloqueado_login_ate = NULL WHERE id = ?', args: [funcionario.id] });
  }
  const superAdmin = funcionario.super_admin === 1;
  await registrarLogAcesso(db, req, { funcionarioId: funcionario.id, nome: funcionario.nome, evento: 'login_sucesso' });
  res.status(200).json({
    ok: true, tipo: 'ponto-login',
    token: gerarTokenPonto(funcionario), nome: funcionario.nome, admin: funcionario.admin === 1,
    super_admin: superAdmin, paginas: await paginasPermitidas(db, funcionario.id, superAdmin),
    local_ponto: localPonto(await configPonto(db)),
  });
}

// Local da empresa para o app de ponto conferir a distância da batida por GPS
// (latitude, longitude, raio_metros), lido da tela Empresa do Controle de Ponto.
async function debugPontoLocal(req, res) {
  const db = getDb();
  await garantirEsquemaPonto(db);
  res.status(200).json({ ok: true, tipo: 'ponto-local', ...localPonto(await configPonto(db)) });
}

// Valida um token de login do portal (usado pelo checkout_bipagem.py pra
// criar a sessão da expedição sem pedir senha de novo).
async function debugPontoValidarToken(req, res) {
  const token = (req.body && req.body.token) || req.query.token;
  const identificado = verificarTokenPonto(token);
  if (!identificado) { res.status(401).json({ ok: false, error: 'Token inválido ou expirado.' }); return; }

  // admin/super_admin/paginas: puramente aditivo -- checkout_bipagem.py
  // (RobotOmie, fora deste repo) usava só ok/id/nome até aqui; continua
  // funcionando igual se ignorar os campos novos. Adicionado pra permitir
  // checar a permissão "bipagem" (mesma da tela Acessos) antes de abrir a
  // Expedição vinda do Portal, sem duplicar a lógica de permissão lá.
  const db = getDb();
  await garantirEsquemaPonto(db);
  const rs = await db.execute({ sql: 'SELECT admin, super_admin FROM funcionarios WHERE id = ? AND ativo = 1', args: [identificado.id] });
  const funcionario = rs.rows[0];
  const superAdmin = !!(funcionario && funcionario.super_admin === 1);
  const admin = !!(funcionario && funcionario.admin === 1);
  res.status(200).json({
    ok: true, tipo: 'ponto-validar-token', id: identificado.id, nome: identificado.nome,
    admin, super_admin: superAdmin, paginas: admin ? await paginasPermitidas(db, identificado.id, superAdmin) : [],
  });
}

// Auditoria do Portal Ricapet (PortalRicapet, PWA -- porta de entrada pra
// Expedição/Estoque/Ponto): login certo/errado já fica registrado sozinho
// em debugPontoLogin (mesmo endpoint que o Portal usa) -- esta rota cobre
// só o que falta, reportado pelo PRÓPRIO cliente já autenticado (ele sabe
// o momento exato de abrir cada sistema / a sessão expirar por
// inatividade / sair), sempre validando o token de novo aqui -- o cliente
// diz O QUE aconteceu, nunca QUEM (isso vem do token). Reaproveita a
// MESMA tabela log_acessos/registrarLogAcesso do painel administrativo
// (evento prefixado "portal_" pra distinguir na mesma tela de histórico),
// em vez de duplicar schema.
const EVENTOS_PORTAL_CLIENTE = new Set([
  'portal_acesso_expedicao', 'portal_acesso_estoque', 'portal_acesso_ponto',
  'portal_sessao_expirada', 'portal_logout',
]);

async function debugPortalLogAcesso(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, evento }' }); return; }
  const { token, evento } = req.body || {};
  if (!EVENTOS_PORTAL_CLIENTE.has(evento)) { res.status(400).json({ error: `evento precisa ser um de: ${[...EVENTOS_PORTAL_CLIENTE].join(', ')}` }); return; }
  const funcionario = verificarTokenPonto(token);
  if (!funcionario) { res.status(401).json({ ok: false, error: 'Sessão expirada, faça login de novo.' }); return; }
  await registrarLogAcesso(getDb(), req, { funcionarioId: funcionario.id, nome: funcionario.nome, evento });
  res.status(200).json({ ok: true, tipo: 'portal-log-acesso' });
}

// Troca o token "cru" do Portal (PortalRicapet, ?pt=... -- mesmo já usado
// pra abrir a Expedição direto, ver checkout_bipagem.py) por uma sessão
// de admin de verdade, sem pedir PIN de novo -- usado por assets/auth.js
// quando o link do Estoque chega com ?pt=. Só funciona pra quem já tem a
// flag admin (mesma exigência de qualquer login no painel); quem não tem
// cai no login normal, igual já acontecia antes desta rota existir.
async function debugPortalTrocarToken(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, pagina? }' }); return; }
  const { token, pagina } = req.body || {};
  const identificado = verificarTokenPonto(token || '');
  if (!identificado) { res.status(401).json({ ok: false, error: 'Sessão do Portal expirada, abra o Portal de novo.' }); return; }

  const db = getDb();
  await garantirEsquemaPonto(db);
  const rs = await db.execute({ sql: 'SELECT id, nome, admin, super_admin FROM funcionarios WHERE id = ? AND ativo = 1', args: [identificado.id] });
  const funcionario = rs.rows[0];
  if (!funcionario || funcionario.admin !== 1) {
    res.status(403).json({ ok: false, error: 'Seu usuário não tem acesso ao painel administrativo.' });
    return;
  }
  const superAdmin = funcionario.super_admin === 1;
  // `pagina` (ex.: "estoque") é a página específica que o Portal está
  // tentando abrir -- sem essa checagem, qualquer admin (mesmo sem a
  // página liberada na tela Acessos) conseguia abrir a página vinda do
  // Portal, porque só a flag admin geral era conferida aqui. As chamadas
  // de dado em si (estoque-contagem-get/set) já bloqueavam certo -- mas a
  // página abria vazia em vez de mandar pro login, dando a impressão
  // errada de acesso liberado.
  if (pagina && !(await funcionarioTemAcessoPagina(db, funcionario.id, pagina, superAdmin))) {
    res.status(403).json({ ok: false, error: 'Você não tem acesso a esta área. Peça liberação ao Ricardo.' });
    return;
  }
  res.status(200).json({
    ok: true, tipo: 'portal-trocar-token',
    token: gerarTokenPonto(funcionario), nome: funcionario.nome, admin: true,
    super_admin: superAdmin, paginas: await paginasPermitidas(db, funcionario.id, superAdmin),
  });
}

// Chamado por assets/auth.js a cada ~1min ENQUANTO detecta atividade real
// do usuário na página (mousemove/clique/tecla/scroll) -- renova a
// validade do token (novo `emissao`) sem pedir PIN de novo. Sem atividade,
// o front para de chamar isso e o token natural mente vira inválido depois
// de DURACAO_INATIVIDADE_MS (obterAdminSessao recusa em qualquer rota).
// Passa pelo mesmo obterAdminSessao de qualquer outra rota de admin -- só
// HMAC (gerarTokenPonto), nenhuma consulta a banco extra além da que
// obterAdminSessao já faz pra checar a flag admin.
async function debugPontoRenovarSessao(req, res) {
  const resultado = await obterAdminSessao((req.body && req.body.sessao) || req.query.sessao, getDb());
  if (resultado.erro) { res.status(resultado.status).json({ ok: false, error: resultado.erro }); return; }
  res.status(200).json({ ok: true, token: gerarTokenPonto(resultado.funcionario) });
}

// Registra logout/sessão-expirada -- chamado por assets/auth.js em dois
// momentos onde não há mais um token VÁLIDO pra passar por
// obterAdminSessao (logout: o usuário já pediu pra sair; sessão expirada:
// é exatamente o token não valer mais) -- por isso essa rota usa só o
// gate fraco pré-compartilhado (TIPOS_PUBLICOS_PONTO), igual ponto-login,
// e recebe funcionario_id/nome já decodificados no cliente a partir do
// próprio token (sem validar assinatura -- não precisa: é só um registro
// de auditoria, não uma ação que concede acesso a nada).
async function debugLogEventoSessao(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { evento, funcionario_id, nome, pagina }' }); return; }
  const { evento, funcionario_id, nome, pagina } = req.body || {};
  if (!['logout', 'sessao_expirada'].includes(evento)) {
    res.status(400).json({ error: "evento precisa ser 'logout' ou 'sessao_expirada'" });
    return;
  }
  await registrarLogAcesso(getDb(), req, { funcionarioId: funcionario_id || null, nome, evento, pagina });
  res.status(200).json({ ok: true });
}

async function debugPontoBater(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, metodo_validacao, ... }' }); return; }
  const { token, metodo_validacao, latitude, longitude, distancia_metros } = req.body || {};
  const funcionario = verificarTokenPonto(token);
  if (!funcionario) { res.status(401).json({ ok: false, error: 'Sessão expirada, faça login de novo.' }); return; }
  if (!['rede', 'gps', 'rede+gps'].includes(metodo_validacao)) {
    res.status(400).json({ error: "metodo_validacao precisa ser 'rede', 'gps' ou 'rede+gps'" });
    return;
  }

  const db = getDb();
  await garantirEsquemaPonto(db);
  const recentes = await db.execute({
    sql: `SELECT nsr, tipo, registrado_em, metodo_validacao, origem, ref_nsr
          FROM registros_ponto WHERE funcionario_id = ? ORDER BY nsr DESC LIMIT 60`,
    args: [funcionario.id],
  });
  const marcacoes = resolverMarcacoes(recentes.rows);
  const cfg = await configPonto(db);

  // limite de batidas por dia (fuso da loja)
  const hojeLoja = dataFusoLoja(new Date());
  const batidasHoje = marcacoes.filter((m) => dataFusoLoja(m.registrado_em) === hojeLoja).length;
  if (batidasHoje >= cfg.limite_batidas_dia) {
    res.status(429).json({
      ok: false,
      error: `Você já bateu ${batidasHoje} vezes hoje (limite ${cfg.limite_batidas_dia}). Se precisar ajustar, fale com o administrador.`,
    });
    return;
  }

  const ultima = marcacoes[marcacoes.length - 1];
  const proximoTipo = ultima && ultima.tipo === 'entrada' ? 'saida' : 'entrada';
  const agora = new Date().toISOString();

  const { nsr, hash } = await inserirRegistroPonto(db, {
    funcionario_id: funcionario.id, tipo: proximoTipo, registrado_em: agora, metodo_validacao,
    latitude, longitude, distancia_metros, origem: 'batida',
  });

  const dadosFunc = await db.execute({ sql: 'SELECT cpf FROM funcionarios WHERE id = ?', args: [funcionario.id] });

  res.status(200).json({
    ok: true, tipo: 'ponto-bater', registro: proximoTipo, registrado_em: agora, nome: funcionario.nome,
    comprovante: {
      nsr, registrado_em: agora, tipo: proximoTipo,
      empresa: cfg.empresa, cnpj: cfg.cnpj,
      funcionario: funcionario.nome, cpf: dadosFunc.rows[0]?.cpf || null,
      codigo: hash.slice(0, 24),
    },
  });
}

// Histórico do próprio funcionário logado -- chamado pelo app (portal
// Ricapet) com o PONTO_PUBLIC_SECRET. Só devolve as batidas de quem é dono
// do token, nunca as de outra pessoa.
async function debugPontoHistorico(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token }' }); return; }
  const { token } = req.body || {};
  const funcionario = verificarTokenPonto(token);
  if (!funcionario) { res.status(401).json({ ok: false, error: 'Sessão expirada, faça login de novo.' }); return; }

  const limite = Math.min(Math.max(parseInt(req.query.limite, 10) || 600, 1), 2000);
  const db = getDb();
  await garantirEsquemaPonto(db);
  const rs = await db.execute({
    sql: `SELECT nsr, registrado_em, tipo, metodo_validacao, origem, ref_nsr
          FROM registros_ponto WHERE funcionario_id = ?
          ORDER BY nsr DESC LIMIT ${limite}`,
    args: [funcionario.id],
  });
  const sol = await db.execute({
    sql: `SELECT id, data_referente, motivo, status, criada_em, resolvida_em, resposta_admin
          FROM solicitacoes_ponto WHERE funcionario_id = ? ORDER BY criada_em DESC LIMIT 90`,
    args: [funcionario.id],
  });
  const abo = await db.execute({
    sql: 'SELECT data, tipo, observacao FROM abonos_ponto WHERE funcionario_id = ? ORDER BY data DESC LIMIT 200',
    args: [funcionario.id],
  });
  const cfg = await configPonto(db);
  res.status(200).json({
    ok: true, tipo: 'ponto-historico', nome: funcionario.nome,
    hoje: dataFusoLoja(new Date()),
    jornada: await jornadaSemana(db, funcionario.id),
    marcacoes: resolverMarcacoes(rs.rows),
    solicitacoes: sol.rows,
    abonos: abo.rows,
    config: { tolerancia_min: cfg.tolerancia_min, limite_batidas_dia: cfg.limite_batidas_dia },
    empresa: { empresa: cfg.empresa, cnpj: cfg.cnpj },
  });
}

// -------- Correções do próprio funcionário --------
// Regra: sem autorização só no MESMO DIA (fuso da loja) e sempre com motivo.
// Dias anteriores -> só via solicitação (debugPontoSolicitarCorrecao), que um
// admin resolve no painel.
async function debugPontoEditarProprio(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, acao, ... }' }); return; }
  const { token, acao, ref_nsr, tipo, hora, motivo } = req.body || {};
  const funcionario = verificarTokenPonto(token);
  if (!funcionario) { res.status(401).json({ ok: false, error: 'Sessão expirada, faça login de novo.' }); return; }
  if (!motivo || !String(motivo).trim()) { res.status(400).json({ error: 'Informe o motivo da alteração.' }); return; }
  const motivoLimpo = String(motivo).trim().slice(0, 500);

  const db = getDb();
  await garantirEsquemaPonto(db);
  const hoje = dataFusoLoja(new Date());

  // marcação vigente referenciada por ref_nsr (tem que ser do funcionário e de hoje)
  async function marcacaoDeHoje(nsrAlvo) {
    const rs = await db.execute({
      sql: `SELECT nsr, tipo, registrado_em, metodo_validacao, origem, ref_nsr
            FROM registros_ponto WHERE funcionario_id = ? ORDER BY nsr`,
      args: [funcionario.id],
    });
    const m = resolverMarcacoes(rs.rows).find((x) => x.nsr === Number(nsrAlvo));
    if (!m) { res.status(404).json({ error: 'Batida não encontrada.' }); return null; }
    if (dataFusoLoja(m.registrado_em) !== hoje) {
      res.status(403).json({ error: 'Sem autorização, só dá pra mexer nas batidas de hoje. Pra outro dia, peça a correção.' });
      return null;
    }
    return m;
  }

  try {
    if (acao === 'adicionar') {
      if (!['entrada', 'saida'].includes(tipo)) { res.status(400).json({ error: "tipo precisa ser 'entrada' ou 'saida'" }); return; }
      const iso = isoDeDiaHoraLoja(hoje, hora);
      const r = await inserirRegistroPonto(db, {
        funcionario_id: funcionario.id, tipo, registrado_em: iso,
        origem: 'ajuste_inclusao', motivo: motivoLimpo, autor_id: funcionario.id,
      });
      res.status(200).json({ ok: true, tipo: 'ponto-editar-proprio', acao, nsr: r.nsr });
      return;
    }

    if (acao === 'editar') {
      const m = await marcacaoDeHoje(ref_nsr);
      if (!m) return;
      const iso = isoDeDiaHoraLoja(hoje, hora);
      const r = await inserirRegistroPonto(db, {
        funcionario_id: funcionario.id, tipo: ['entrada', 'saida'].includes(tipo) ? tipo : m.tipo,
        registrado_em: iso, origem: 'ajuste_alteracao', ref_nsr: m.nsr,
        motivo: motivoLimpo, autor_id: funcionario.id,
      });
      res.status(200).json({ ok: true, tipo: 'ponto-editar-proprio', acao, nsr: r.nsr });
      return;
    }

    if (acao === 'remover') {
      const m = await marcacaoDeHoje(ref_nsr);
      if (!m) return;
      const r = await inserirRegistroPonto(db, {
        funcionario_id: funcionario.id, tipo: m.tipo, registrado_em: m.registrado_em,
        origem: 'ajuste_exclusao', ref_nsr: m.nsr, motivo: motivoLimpo, autor_id: funcionario.id,
      });
      res.status(200).json({ ok: true, tipo: 'ponto-editar-proprio', acao, nsr: r.nsr });
      return;
    }

    res.status(400).json({ error: "acao precisa ser 'adicionar', 'editar' ou 'remover'" });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

// Pede pro admin liberar a correção de um dia anterior. Só motivo.
async function debugPontoSolicitarCorrecao(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, data, motivo }' }); return; }
  const { token, data, motivo } = req.body || {};
  const funcionario = verificarTokenPonto(token);
  if (!funcionario) { res.status(401).json({ ok: false, error: 'Sessão expirada, faça login de novo.' }); return; }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(data || ''))) { res.status(400).json({ error: 'Data inválida (use AAAA-MM-DD).' }); return; }
  if (!motivo || !String(motivo).trim()) { res.status(400).json({ error: 'Informe o motivo do pedido.' }); return; }

  const db = getDb();
  await garantirEsquemaPonto(db);
  const jaTem = await db.execute({
    sql: "SELECT id FROM solicitacoes_ponto WHERE funcionario_id = ? AND data_referente = ? AND status = 'pendente'",
    args: [funcionario.id, data],
  });
  if (jaTem.rows[0]) { res.status(409).json({ ok: false, error: 'Você já tem um pedido pendente pra esse dia.' }); return; }

  await db.execute({
    sql: `INSERT INTO solicitacoes_ponto (id, funcionario_id, data_referente, motivo, status, criada_em)
          VALUES (?, ?, ?, ?, 'pendente', ?)`,
    args: [`${funcionario.id}:${data}:${Date.now()}`, funcionario.id, data, String(motivo).trim().slice(0, 500), new Date().toISOString()],
  });
  res.status(200).json({ ok: true, tipo: 'ponto-solicitar-correcao', data });
}

// Só pra gestão (CRON_SECRET) -- marca quem são os admins do painel de ponto.
async function debugPontoDefinirAdmins(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { nomes: ["Fulano", ...] }' }); return; }
  const nomes = (req.body && req.body.nomes) || [];
  if (!Array.isArray(nomes) || !nomes.length) { res.status(400).json({ error: 'Use POST { nomes: [...] }' }); return; }
  const db = getDb();
  await db.execute('UPDATE funcionarios SET admin = 0');
  for (const nome of nomes) {
    await db.execute({ sql: 'UPDATE funcionarios SET admin = 1 WHERE lower(nome) = lower(?)', args: [String(nome).trim()] });
  }
  const rs = await db.execute('SELECT nome FROM funcionarios WHERE admin = 1 ORDER BY nome');
  res.status(200).json({ ok: true, tipo: 'ponto-definir-admins', admins: rs.rows.map((r) => r.nome) });
}

// Só pra gestão (CRON_SECRET) -- bootstrap do super_admin (só o Ricardo,
// por decisão do dono do projeto). Roda 1x na mão via curl/Postman com o
// CRON_SECRET -- de propósito NÃO existe rota nenhuma pra promover alguém
// a super_admin a partir da própria tela de Acessos (ver comentário em
// lib/pontoAuth.js). Reaplicar sempre substitui a lista inteira (não soma).
async function debugPontoDefinirSuperAdmin(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { nomes: ["Ricardo"] }' }); return; }
  const nomes = (req.body && req.body.nomes) || [];
  if (!Array.isArray(nomes) || !nomes.length) { res.status(400).json({ error: 'Use POST { nomes: [...] }' }); return; }
  const db = getDb();
  await garantirEsquemaPonto(db); // garante a coluna super_admin antes do UPDATE abaixo
  await db.execute('UPDATE funcionarios SET super_admin = 0');
  for (const nome of nomes) {
    await db.execute({ sql: 'UPDATE funcionarios SET super_admin = 1, admin = 1 WHERE lower(nome) = lower(?)', args: [String(nome).trim()] });
  }
  const rs = await db.execute('SELECT nome FROM funcionarios WHERE super_admin = 1 ORDER BY nome');
  res.status(200).json({ ok: true, tipo: 'ponto-definir-super-admin', super_admins: rs.rows.map((r) => r.nome) });
}

// Só pra gestão (CRON_SECRET) -- conserta o "pede a senha duas vezes" no
// Portal Ricapet pra quem já é admin no painel mas nunca teve nenhuma
// página liberada em /acessos.html: desde que debugPortalTrocarToken passou
// a exigir a MESMA permissão de página da tela Acessos (commit "Portal:
// Expedicao e Estoque passam a exigir a mesma permissao da tela Acessos"),
// qualquer admin sem 'bipagem'/'estoque' liberados falha a troca de token
// vinda do Portal (?pt=) e cai de volta no /login.html pedindo o PIN de
// novo -- mesmo já tendo acabado de digitar o PIN dentro do próprio Portal
// segundos antes. super_admin (só o Ricardo) nunca sofre isso, porque
// ignora esse controle por completo -- daí a impressão de "só o meu perfil
// foi ajustado".
// Concede só 'bipagem' e 'estoque' (as duas páginas que também controlam o
// Portal, ver debugPortalTrocarToken) pra todo admin ativo que ainda não
// tem a página -- ADITIVO (INSERT OR IGNORE: não mexe em quem já tem essas
// páginas nem remove nenhuma outra já liberada). Rodar 1x via CRON_SECRET,
// mesmo padrão de ponto-definir-super-admin; um admin cadastrado DEPOIS
// continua caindo no default-deny normal (só ganha página quando o Ricardo
// liberar manualmente em Acessos) -- este endpoint só destrava quem já
// ficou preso no buraco aberto por aquele commit.
async function debugAcessosConcederPortalPadrao(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST (sem corpo)' }); return; }
  const db = getDb();
  await garantirEsquemaPonto(db);
  const funcs = await db.execute('SELECT id, nome, super_admin FROM funcionarios WHERE admin = 1 AND ativo = 1');
  const agora = new Date().toISOString();
  const ajustados = [];
  for (const f of funcs.rows) {
    if (f.super_admin === 1) continue; // já ignora o controle por página, nada a fazer
    for (const pagina of ['bipagem', 'estoque']) {
      await db.execute({
        sql: 'INSERT OR IGNORE INTO funcionarios_paginas (funcionario_id, pagina, concedida_em, concedida_por) VALUES (?, ?, ?, ?)',
        args: [f.id, pagina, agora, 'ajuste-automatico-portal'],
      });
    }
    ajustados.push(f.nome);
  }
  res.status(200).json({ ok: true, tipo: 'acessos-conceder-portal-padrao', paginas_concedidas: ['bipagem', 'estoque'], funcionarios_ajustados: ajustados });
}

// Só pra gestão (CRON_SECRET) -- conserta a combinação "página liberada,
// admin desmarcado" quando ela já foi salva no banco por engano em
// /acessos.html. Achado com dado real de produção: 4 funcionários (Natan
// incluso) tinham Bipagem/Estoque marcados e Admin desmarcado -- como
// obterAdminSessao/debugPortalTrocarToken exigem admin=1 ANTES de olhar
// pra página, essas páginas nunca funcionavam, mesmo aparecendo marcadas
// na tela (a UI deixava salvar essa combinação sem nenhum aviso). A tela
// e debugAcessosDefinir já foram corrigidos pra nunca mais criar essa
// combinação de novo (marcar qualquer página força admin=true) -- este
// endpoint só limpa quem já ficou preso nela antes da correção. Idempotente:
// rodar de novo não faz nada em quem já está correto.
async function debugAcessosSincronizarAdminPaginas(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST (sem corpo)' }); return; }
  const db = getDb();
  await garantirEsquemaPonto(db);
  const rs = await db.execute(`
    SELECT DISTINCT f.id, f.nome FROM funcionarios f
    JOIN funcionarios_paginas fp ON fp.funcionario_id = f.id
    WHERE f.ativo = 1 AND f.admin = 0
  `);
  for (const f of rs.rows) {
    await db.execute({ sql: 'UPDATE funcionarios SET admin = 1 WHERE id = ?', args: [f.id] });
  }
  res.status(200).json({ ok: true, tipo: 'acessos-sincronizar-admin-paginas', funcionarios_ajustados: rs.rows.map((r) => r.nome) });
}

// ===== Painel de administração do ponto =====
// Chamado pelo site do admin (outro domínio) com o PONTO_PUBLIC_SECRET na porta
// + um token de login (ponto-login) de alguém com admin = 1, que é o gate real.
// `pagina` default 'ponto' cobre quase todos os chamadores deste arquivo;
// os poucos que não são do Ponto (Fluxo de Caixa, Estoque) passam a sua.
async function exigirAdmin(req, res, db, pagina = 'ponto') {
  // Roda ANTES do obterAdminSessao de propósito: a checagem de super_admin
  // e de página (funcionarios_paginas) já consulta colunas/tabela que só
  // existem depois desta migração -- se rodasse depois, o 1º request após
  // um deploy que adicione uma coluna/tabela nova quebraria com 500 em vez
  // de se auto-migrar (ver funcionarioEhSuperAdmin em lib/pontoAuth.js pro
  // fallback seguro que cobre outras rotas, tipo dashboard-data.js, que
  // não passam por este arquivo e por isso não chamam isto aqui).
  await garantirEsquemaPonto(db);
  const resultado = await obterAdminSessao((req.body && req.body.token) || req.query.token, db, pagina);
  if (resultado.erro) { res.status(resultado.status).json({ ok: false, error: resultado.erro }); return null; }
  return resultado.funcionario;
}

// Gate da tela Acessos (public/acessos.html) -- exige sessão de admin
// válida (sessao/token de login) E a flag super_admin, sem checar nenhuma
// página específica (quem é super_admin tem tudo liberado por definição).
async function exigirSuperAdmin(req, res, db) {
  await garantirEsquemaPonto(db); // ver comentário equivalente em exigirAdmin
  const token = (req.body && req.body.sessao) || req.query.sessao;
  const resultado = await obterAdminSessao(token, db);
  if (resultado.erro) { res.status(resultado.status).json({ ok: false, error: resultado.erro }); return null; }
  if (!resultado.superAdmin) {
    res.status(403).json({ ok: false, error: 'Só o Ricardo tem acesso a esta tela.' });
    return null;
  }
  return resultado.funcionario;
}

// Tela Acessos: lista todo funcionário ativo com sua flag admin/super_admin
// e quais páginas tem liberadas -- é o "quem tem acesso a quê" que o dono
// do projeto pediu pra poder auditar/conceder num só lugar.
async function debugAcessosListar(req, res) {
  const db = getDb();
  const chamador = await exigirSuperAdmin(req, res, db);
  if (!chamador) return;
  const funcs = await db.execute('SELECT id, nome, admin, super_admin, cargo FROM funcionarios WHERE ativo = 1 ORDER BY nome');
  const paginasRs = await db.execute('SELECT funcionario_id, pagina FROM funcionarios_paginas');
  const paginasPorFuncionario = new Map();
  paginasRs.rows.forEach((r) => {
    if (!paginasPorFuncionario.has(r.funcionario_id)) paginasPorFuncionario.set(r.funcionario_id, []);
    paginasPorFuncionario.get(r.funcionario_id).push(r.pagina);
  });
  const usuarios = funcs.rows.map((f) => ({
    id: f.id,
    nome: f.nome,
    admin: f.admin === 1,
    super_admin: f.super_admin === 1,
    cargo: f.cargo || '',
    paginas: f.super_admin === 1 ? [...PAGINAS_PAINEL] : (paginasPorFuncionario.get(f.id) || []),
  }));
  res.status(200).json({ ok: true, tipo: 'acessos-listar', paginas_disponiveis: PAGINAS_PAINEL, usuarios });
}

// Tela Acessos: define admin (true/false) e a lista exata de páginas
// liberadas pra um funcionário -- substitui por completo (não soma) as
// páginas anteriores dele. Nunca mexe em super_admin (ver comentário em
// debugPontoDefinirSuperAdmin) nem permite que o próprio super_admin tire
// o próprio admin por engano.
async function debugAcessosDefinir(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { sessao, funcionario_id, admin, paginas: [...], cargo? }' }); return; }
  const db = getDb();
  const chamador = await exigirSuperAdmin(req, res, db);
  if (!chamador) return;

  const { funcionario_id, admin, paginas, cargo } = req.body || {};
  if (!funcionario_id) { res.status(400).json({ error: 'Informe funcionario_id.' }); return; }
  const paginasValidas = (Array.isArray(paginas) ? paginas : []).filter((p) => PAGINAS_PAINEL.includes(p));
  // Página liberada sem admin=1 nunca funciona de verdade -- obterAdminSessao
  // e debugPortalTrocarToken conferem admin ANTES de olhar pra página, então
  // é sempre 403 mesmo com a página marcada. Aconteceu de verdade em
  // produção: 4 funcionários (Natan incluso) ficaram com Bipagem/Estoque
  // marcados e Admin desmarcado -- a tela deixava salvar essa combinação
  // sem nenhum aviso. Salvar qualquer página força admin=true, nunca o
  // contrário da UI (que agora também já marca Admin sozinha ao marcar uma
  // página, ver acessos.html) -- isso aqui é só o reforço do lado do
  // servidor, pra essa combinação quebrada não voltar a existir mesmo que
  // a chamada venha de outro lugar.
  const adminFinal = paginasValidas.length > 0 ? true : admin;

  const alvo = await db.execute({ sql: 'SELECT id, super_admin FROM funcionarios WHERE id = ? AND ativo = 1', args: [funcionario_id] });
  if (!alvo.rows[0]) { res.status(404).json({ error: 'Funcionário não encontrado.' }); return; }
  if (alvo.rows[0].super_admin === 1 && adminFinal === false) {
    res.status(400).json({ error: 'Não dá pra remover o admin de um super_admin por aqui.' });
    return;
  }

  if (adminFinal !== undefined) {
    await db.execute({ sql: 'UPDATE funcionarios SET admin = ? WHERE id = ?', args: [adminFinal ? 1 : 0, funcionario_id] });
  }
  if (cargo !== undefined) {
    await db.execute({ sql: 'UPDATE funcionarios SET cargo = ? WHERE id = ?', args: [String(cargo).trim() || null, funcionario_id] });
  }
  await db.execute({ sql: 'DELETE FROM funcionarios_paginas WHERE funcionario_id = ?', args: [funcionario_id] });
  const agora = new Date().toISOString();
  for (const pagina of paginasValidas) {
    await db.execute({
      sql: 'INSERT INTO funcionarios_paginas (funcionario_id, pagina, concedida_em, concedida_por) VALUES (?, ?, ?, ?)',
      args: [funcionario_id, pagina, agora, chamador.nome],
    });
  }
  res.status(200).json({ ok: true, tipo: 'acessos-definir', funcionario_id, paginas: paginasValidas });
}

// Tela Acessos, aba "Histórico de acessos": últimas entradas do log de
// segurança (login/logout/sessão expirada) -- só super_admin, mesmo
// padrão de debugAcessosListar. Limite fixo (300) evita que a tabela
// cresça sem controle vire uma consulta pesada -- é histórico recente
// pra auditoria, não um relatório completo.
const LIMITE_HISTORICO_ACESSOS = 300;
async function debugAcessosHistorico(req, res) {
  const db = getDb();
  const chamador = await exigirSuperAdmin(req, res, db);
  if (!chamador) return;
  await garantirEsquemaLogAcessos(db);
  const rs = await db.execute({
    sql: 'SELECT funcionario_id, nome, evento, pagina, ip, user_agent, criado_em FROM log_acessos ORDER BY id DESC LIMIT ?',
    args: [LIMITE_HISTORICO_ACESSOS],
  });
  res.status(200).json({ ok: true, tipo: 'acessos-historico', registros: rs.rows });
}

// Admin: define razão social / CNPJ / endereço + ajustes (limite de batidas
// por dia, tolerância em minutos).
async function debugPontoAdminEmpresa(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, empresa, cnpj, endereco, limite_batidas_dia, tolerancia_min }' }); return; }
  const db = getDb();
  const admin = await exigirAdmin(req, res, db);
  if (!admin) return;
  const { empresa, cnpj, endereco, limite_batidas_dia, tolerancia_min, latitude, longitude, raio_metros } = req.body || {};
  const lat = numeroOuNull(latitude), lng = numeroOuNull(longitude), raio = numeroOuNull(raio_metros);
  if (latitude != null && latitude !== '' && (lat === null || lat < -90 || lat > 90)) { res.status(400).json({ error: 'Latitude inválida (use o número do Google Maps, ex.: -23.6123).' }); return; }
  if (longitude != null && longitude !== '' && (lng === null || lng < -180 || lng > 180)) { res.status(400).json({ error: 'Longitude inválida (use o número do Google Maps, ex.: -46.6123).' }); return; }
  if (raio_metros != null && raio_metros !== '' && (raio === null || raio < 10 || raio > 50000)) { res.status(400).json({ error: 'Distância máxima precisa ser entre 10 e 50000 metros.' }); return; }
  const pares = [
    ['empresa', empresa], ['cnpj', cnpj], ['endereco', endereco],
    ['limite_batidas_dia', limite_batidas_dia], ['tolerancia_min', tolerancia_min],
    ['latitude', lat], ['longitude', lng], ['raio_metros', raio != null ? Math.round(raio) : null],
  ];
  for (const [k, v] of pares) {
    if (v == null || v === '') continue;
    await db.execute({
      sql: 'INSERT INTO config_ponto (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor',
      args: [k, String(v).trim()],
    });
  }
  res.status(200).json({ ok: true, tipo: 'ponto-admin-empresa', config: await configPonto(db) });
}

async function debugPontoAdminVisao(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, de, ate }' }); return; }
  const db = getDb();
  const admin = await exigirAdmin(req, res, db);
  if (!admin) return;

  const { de, ate } = req.body || {};
  const validaDia = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
  const inicioISO = validaDia(de) ? isoDeDiaHoraLoja(de, '00:00') : new Date(Date.now() - 30 * 864e5).toISOString();
  const fimISO = validaDia(ate) ? isoDeDiaHoraLoja(ate, '23:59') : new Date().toISOString();

  // pega uma janela um pouco maior que o período pra não perder ajustes
  // feitos fora dele que corrigem marcações de dentro.
  const janelaISO = new Date(new Date(inicioISO).getTime() - 90 * 864e5).toISOString();

  // Ricardo e Nivaldo continuam batendo ponto normalmente (debugPontoFuncionarios/
  // debugPontoLogin não mexem nisso) — só não aparecem nas telas de visão do
  // admin (Solicitações, Por funcionário, Visão geral, Jornadas), a pedido do dono.
  const NOMES_OCULTOS_VISAO_ADMIN = ['ricardo', 'nivaldo'];
  const primeiroNome = (nome) => String(nome || '').trim().split(/\s+/)[0].toLowerCase();
  const funcsBrutos = await db.execute('SELECT id, nome, admin, cpf, cargo FROM funcionarios WHERE ativo = 1 ORDER BY nome');
  const funcs = { rows: funcsBrutos.rows.filter((f) => !NOMES_OCULTOS_VISAO_ADMIN.includes(primeiroNome(f.nome))) };
  const regs = await db.execute({
    sql: `SELECT id, funcionario_id, tipo, registrado_em, metodo_validacao, latitude, longitude,
                 distancia_metros, origem, motivo, editado_por, editado_em, nsr, hash, ref_nsr
          FROM registros_ponto WHERE registrado_em >= ? ORDER BY nsr`,
    args: [janelaISO],
  });
  const sols = await db.execute(
    `SELECT id, funcionario_id, data_referente, motivo, status, criada_em, resolvida_em, resolvida_por, resposta_admin
     FROM solicitacoes_ponto ORDER BY criada_em DESC LIMIT 300`
  );

  const jorn = await db.execute(
    'SELECT funcionario_id, dia_semana, minutos_previstos, entrada_ref, saida_ref, intervalo_min FROM jornadas_ponto'
  );
  const abon = await db.execute('SELECT funcionario_id, data, tipo, observacao FROM abonos_ponto');

  // nomes resolvidos a partir de TODOS os funcionários (Ricardo/Nivaldo
  // incluídos) -- quem editou uma batida ou aprovou uma solicitação
  // continua identificado pelo nome mesmo que a pessoa em si esteja
  // oculta da visão do admin (ver NOMES_OCULTOS_VISAO_ADMIN acima).
  const nomePorId = new Map(funcsBrutos.rows.map((f) => [f.id, f.nome]));

  const porFunc = new Map(funcs.rows.map((f) => [f.id, {
    id: f.id, nome: f.nome, admin: f.admin === 1, cpf: f.cpf || null, cargo: f.cargo || null,
    registros: [], marcacoes: [], solicitacoes: [], jornada: null, abonos: [],
  }]));
  const rawPorFunc = new Map();
  regs.rows.forEach((r) => {
    if (!rawPorFunc.has(r.funcionario_id)) rawPorFunc.set(r.funcionario_id, []);
    rawPorFunc.get(r.funcionario_id).push(r);
    const f = porFunc.get(r.funcionario_id);
    if (f && r.registrado_em >= inicioISO && r.registrado_em <= fimISO) f.registros.push(r);
  });
  for (const [fid, linhas] of rawPorFunc) {
    const f = porFunc.get(fid);
    if (f) {
      f.marcacoes = resolverMarcacoes(linhas).filter((m) => m.registrado_em >= inicioISO && m.registrado_em <= fimISO);
      f.marcacoes.forEach((m) => { m.editado_por_nome = m.editado_por ? (nomePorId.get(m.editado_por) || null) : null; });
    }
  }
  sols.rows.forEach((s) => {
    s.resolvida_por_nome = s.resolvida_por ? (nomePorId.get(s.resolvida_por) || null) : null;
    const f = porFunc.get(s.funcionario_id);
    if (f) f.solicitacoes.push(s);
  });
  abon.rows.forEach((a) => { const f = porFunc.get(a.funcionario_id); if (f) f.abonos.push({ data: a.data, tipo: a.tipo, observacao: a.observacao }); });
  jorn.rows.forEach((j) => {
    const f = porFunc.get(j.funcionario_id);
    if (!f) return;
    if (!f.jornada) f.jornada = Array.from({ length: 7 }, () => ({ minutos: 0, entrada: null, saida: null, intervalo: 0 }));
    const d = Number(j.dia_semana);
    if (d >= 0 && d <= 6) f.jornada[d] = {
      minutos: Number(j.minutos_previstos) || 0, entrada: j.entrada_ref || null,
      saida: j.saida_ref || null, intervalo: Number(j.intervalo_min) || 0,
    };
  });

  res.status(200).json({
    ok: true, tipo: 'ponto-admin-visao',
    hoje: dataFusoLoja(new Date()),
    periodo: { de: validaDia(de) ? de : dataFusoLoja(inicioISO), ate: validaDia(ate) ? ate : dataFusoLoja(fimISO) },
    funcionarios: [...porFunc.values()],
    pendentes: sols.rows.filter((s) => s.status === 'pendente' && porFunc.has(s.funcionario_id)).length,
    empresa: await configPonto(db),
  });
}

// Admin define/atualiza a jornada de um funcionário. dias = array de
// { dia_semana (0-6), entrada "HH:MM", saida "HH:MM", intervalo_min }.
// Dia ausente do array vira folga (minutos 0).
async function debugPontoAdminJornada(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, funcionario_id, dias }' }); return; }
  const db = getDb();
  const admin = await exigirAdmin(req, res, db);
  if (!admin) return;

  const { funcionario_id, dias } = req.body || {};
  if (!funcionario_id || !Array.isArray(dias)) { res.status(400).json({ error: 'Use POST { funcionario_id, dias: [...] }' }); return; }

  const minutosEntre = (ent, sai, inter) => {
    const p = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };
    let bruto = p(sai) - p(ent);
    if (bruto < 0) bruto += 1440;
    return Math.max(bruto - (Number(inter) || 0), 0);
  };

  await db.execute({ sql: 'DELETE FROM jornadas_ponto WHERE funcionario_id = ?', args: [funcionario_id] });
  for (const d of dias) {
    const ds = Number(d.dia_semana);
    if (!(ds >= 0 && ds <= 6) || !/^\d{1,2}:\d{2}$/.test(d.entrada || '') || !/^\d{1,2}:\d{2}$/.test(d.saida || '')) continue;
    const inter = Number(d.intervalo_min) || 0;
    await db.execute({
      sql: `INSERT INTO jornadas_ponto (funcionario_id, dia_semana, minutos_previstos, entrada_ref, saida_ref, intervalo_min)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: [funcionario_id, ds, minutosEntre(d.entrada, d.saida, inter), d.entrada, d.saida, inter],
    });
  }
  res.status(200).json({ ok: true, tipo: 'ponto-admin-jornada', funcionario_id, jornada: await jornadaSemana(db, funcionario_id) });
}

// Só pra gestão (CRON_SECRET) -- bulk das jornadas (usado pelo script de setup).
async function debugPontoConfigJornadas(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { jornadas: { <funcionario_id>: [dias...] } }' }); return; }
  const jornadas = (req.body && req.body.jornadas) || {};
  const db = getDb();
  const minutosEntre = (ent, sai, inter) => {
    const p = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };
    let bruto = p(sai) - p(ent);
    if (bruto < 0) bruto += 1440;
    return Math.max(bruto - (Number(inter) || 0), 0);
  };
  const feitos = [];
  for (const [fid, dias] of Object.entries(jornadas)) {
    await db.execute({ sql: 'DELETE FROM jornadas_ponto WHERE funcionario_id = ?', args: [fid] });
    for (const d of dias || []) {
      const inter = Number(d.intervalo_min) || 0;
      await db.execute({
        sql: `INSERT INTO jornadas_ponto (funcionario_id, dia_semana, minutos_previstos, entrada_ref, saida_ref, intervalo_min)
              VALUES (?, ?, ?, ?, ?, ?)`,
        args: [fid, Number(d.dia_semana), minutosEntre(d.entrada, d.saida, inter), d.entrada, d.saida, inter],
      });
    }
    feitos.push(fid);
  }
  res.status(200).json({ ok: true, tipo: 'ponto-config-jornadas', funcionarios: feitos });
}

// Só pra TESTE (CRON_SECRET) -- injeta batidas de exemplo. dias = array de
// { data "AAAA-MM-DD", marcacoes: ["HH:MM", ...] } -- cada horário vira uma
// batida 'batida' alternando entrada/saída, na cadeia normal.
async function debugPontoConfigSimular(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { funcionario_id, dias }' }); return; }
  const { funcionario_id, dias } = req.body || {};
  if (!funcionario_id || !Array.isArray(dias)) { res.status(400).json({ error: 'Use POST { funcionario_id, dias: [{data, marcacoes:[...]}] }' }); return; }
  const db = getDb();
  let n = 0;
  for (const d of dias) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d.data || ''))) continue;
    const horas = (d.marcacoes || []).slice().sort();
    for (let i = 0; i < horas.length; i++) {
      const iso = isoDeDiaHoraLoja(d.data, horas[i]);
      await inserirRegistroPonto(db, {
        funcionario_id, tipo: i % 2 === 0 ? 'entrada' : 'saida', registrado_em: iso,
        metodo_validacao: 'simulado', origem: 'batida',
      });
      n += 1;
    }
  }
  res.status(200).json({ ok: true, tipo: 'ponto-config-simular', batidas_inseridas: n });
}

async function debugPontoAdminEditar(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, funcionario_id, acao, ... }' }); return; }
  const db = getDb();
  const admin = await exigirAdmin(req, res, db);
  if (!admin) return;

  const { funcionario_id, acao, ref_nsr, tipo, dia, hora, motivo } = req.body || {};
  if (!motivo || !String(motivo).trim()) { res.status(400).json({ error: 'Informe o motivo da alteração.' }); return; }
  const motivoLimpo = String(motivo).trim().slice(0, 500);

  try {
    if (acao === 'adicionar') {
      if (!funcionario_id || !['entrada', 'saida'].includes(tipo)) { res.status(400).json({ error: 'Informe funcionário, tipo e hora.' }); return; }
      const iso = isoDeDiaHoraLoja(dia, hora);
      const r = await inserirRegistroPonto(db, {
        funcionario_id, tipo, registrado_em: iso, origem: 'ajuste_inclusao',
        motivo: motivoLimpo, autor_id: admin.id,
      });
      res.status(200).json({ ok: true, tipo: 'ponto-admin-editar', acao, nsr: r.nsr });
      return;
    }

    // acha a marcação vigente pelo NSR
    const rs = await db.execute({
      sql: `SELECT nsr, funcionario_id, tipo, registrado_em, origem, ref_nsr
            FROM registros_ponto WHERE funcionario_id = ? ORDER BY nsr`,
      args: [funcionario_id],
    });
    const m = resolverMarcacoes(rs.rows).find((x) => x.nsr === Number(ref_nsr));
    if (!m) { res.status(404).json({ error: 'Batida não encontrada.' }); return; }

    if (acao === 'remover') {
      const r = await inserirRegistroPonto(db, {
        funcionario_id, tipo: m.tipo, registrado_em: m.registrado_em,
        origem: 'ajuste_exclusao', ref_nsr: m.nsr, motivo: motivoLimpo, autor_id: admin.id,
      });
      res.status(200).json({ ok: true, tipo: 'ponto-admin-editar', acao, nsr: r.nsr });
      return;
    }
    if (acao === 'editar') {
      const diaBase = /^\d{4}-\d{2}-\d{2}$/.test(String(dia || '')) ? dia : dataFusoLoja(m.registrado_em);
      const iso = isoDeDiaHoraLoja(diaBase, hora);
      const r = await inserirRegistroPonto(db, {
        funcionario_id, tipo: ['entrada', 'saida'].includes(tipo) ? tipo : m.tipo,
        registrado_em: iso, origem: 'ajuste_alteracao', ref_nsr: m.nsr,
        motivo: motivoLimpo, autor_id: admin.id,
      });
      res.status(200).json({ ok: true, tipo: 'ponto-admin-editar', acao, nsr: r.nsr });
      return;
    }
    res.status(400).json({ error: "acao precisa ser 'adicionar', 'editar' ou 'remover'" });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

// Verifica a cadeia de hash de todos os registros (só admin). Separa três
// situações que antes saíam todas como "hash inconsistente":
// - alterados: o conteúdo da linha não bate com o próprio hash (mexeram na
//   batida por fora do sistema) -- o único caso que é adulteração de fato;
// - elos: o hash_anterior não aponta pra nenhuma linha com o NSR anterior,
//   ou falta um número na sequência (linha apagada por fora do sistema);
// - repetidos: o mesmo NSR gravado em duas batidas simultâneas (bug de
//   concorrência corrigido em inserirRegistroPonto, ver issue #244). As
//   batidas em si estão corretas; só a numeração não é única.
async function debugPontoAdminIntegridade(req, res) {
  const db = getDb();
  const admin = await exigirAdmin(req, res, db);
  if (!admin) return;

  const rs = await db.execute('SELECT nsr, funcionario_id, tipo, registrado_em, origem, ref_nsr, cnpj, hash, hash_anterior FROM registros_ponto WHERE nsr IS NOT NULL ORDER BY nsr');
  const zeros = '0'.repeat(64);
  const hashesPorNsr = new Map();
  rs.rows.forEach((r) => {
    const n = Number(r.nsr);
    if (!hashesPorNsr.has(n)) hashesPorNsr.set(n, new Set());
    hashesPorNsr.get(n).add(r.hash);
  });

  const alterados = [];
  const elos = [];
  for (const r of rs.rows) {
    const n = Number(r.nsr);
    if (r.hash !== hashRegistro(r.hash_anterior, r)) {
      alterados.push({ nsr: n, registrado_em: r.registrado_em });
      continue;
    }
    const anteriores = hashesPorNsr.get(n - 1);
    const encadeado = n === 1 ? r.hash_anterior === zeros : !!(anteriores && anteriores.has(r.hash_anterior));
    if (!encadeado) elos.push({ nsr: n, registrado_em: r.registrado_em });
  }
  const repetidos = [...hashesPorNsr.entries()]
    .filter(([, hashes]) => hashes.size > 1)
    .map(([nsr, hashes]) => ({ nsr, vezes: hashes.size }));
  const ultimoNsr = rs.rows.length ? Number(rs.rows[rs.rows.length - 1].nsr) : 0;
  const faltando = [];
  for (let n = 1; n <= ultimoNsr && faltando.length < 50; n += 1) {
    if (!hashesPorNsr.has(n)) faltando.push(n);
  }

  res.status(200).json({
    ok: true, tipo: 'ponto-admin-integridade',
    total: rs.rows.length, ultimo_nsr: ultimoNsr,
    integro: alterados.length === 0 && elos.length === 0 && faltando.length === 0,
    alterados, elos, faltando, repetidos,
    // compatibilidade com a tela antiga
    quebras: [...alterados, ...elos],
  });
}

// Bootstrap (CRON_SECRET): atribui NSR + cadeia de hash aos registros que já
// existiam antes da Fase 4. Roda uma vez. Se qualquer registro já tem NSR,
// recusa e não mexe em nada (renumerar apagaria o vínculo dos ajustes,
// ref_nsr, e mudaria NSRs já impressos em comprovantes/AFD).
async function debugPontoReindexarCadeia(req, res) {
  const db = getDb();
  const cfg = await configPonto(db);
  const jaTem = await db.execute('SELECT COUNT(*) AS n FROM registros_ponto WHERE nsr IS NOT NULL');
  if (Number(jaTem.rows[0].n) > 0) {
    res.status(409).json({ ok: false, tipo: 'ponto-reindexar-cadeia', registros_reindexados: 0, error: 'A cadeia de NSR já existe; renumerar destruiria os ajustes. Nada foi alterado.' });
    return;
  }
  const rs = await db.execute("SELECT id, funcionario_id, tipo, registrado_em, origem FROM registros_ponto ORDER BY registrado_em, id");
  let anterior = '0'.repeat(64);
  let n = 0;
  for (const r of rs.rows) {
    n += 1;
    const origem = (r.origem && ['batida', 'ajuste_inclusao', 'ajuste_alteracao', 'ajuste_exclusao'].includes(r.origem)) ? r.origem : 'batida';
    const linha = { nsr: n, funcionario_id: r.funcionario_id, tipo: r.tipo, registrado_em: r.registrado_em, origem, ref_nsr: '', cnpj: cfg.cnpj || '' };
    const hash = hashRegistro(anterior, linha);
    await db.execute({
      sql: "UPDATE registros_ponto SET nsr = ?, hash = ?, hash_anterior = ?, origem = ?, cnpj = ?, ref_nsr = NULL WHERE id = ?",
      args: [n, hash, anterior, origem, cfg.cnpj || null, r.id],
    });
    anterior = hash;
  }
  res.status(200).json({ ok: true, tipo: 'ponto-reindexar-cadeia', registros_reindexados: n });
}

// Config do empregador pro comprovante/AFD (CRON_SECRET).
async function debugPontoConfigEmpresa(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { empresa, cnpj, endereco }' }); return; }
  const { empresa, cnpj, endereco } = req.body || {};
  const db = getDb();
  for (const [chave, valor] of [['empresa', empresa], ['cnpj', cnpj], ['endereco', endereco]]) {
    if (valor == null) continue;
    await db.execute({
      sql: 'INSERT INTO config_ponto (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor',
      args: [chave, String(valor)],
    });
  }
  res.status(200).json({ ok: true, tipo: 'ponto-config-empresa', config: await configPonto(db) });
}

// Abono / atestado de um dia (só admin). Um dia abonado não gera falta.
const TIPOS_ABONO = ['atestado', 'ferias', 'folga', 'falta_abonada', 'feriado', 'licenca', 'outro'];
async function debugPontoAdminAbono(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, funcionario_id, data, tipo, observacao } ou { ..., remover:true }' }); return; }
  const db = getDb();
  const admin = await exigirAdmin(req, res, db);
  if (!admin) return;

  const { funcionario_id, data, tipo, observacao, remover } = req.body || {};
  if (!funcionario_id || !/^\d{4}-\d{2}-\d{2}$/.test(String(data || ''))) {
    res.status(400).json({ error: 'Informe funcionario_id e data (AAAA-MM-DD).' }); return;
  }
  if (remover) {
    await db.execute({ sql: 'DELETE FROM abonos_ponto WHERE funcionario_id = ? AND data = ?', args: [funcionario_id, data] });
    res.status(200).json({ ok: true, tipo: 'ponto-admin-abono', acao: 'remover' });
    return;
  }
  if (!TIPOS_ABONO.includes(tipo)) { res.status(400).json({ error: 'tipo inválido. Use: ' + TIPOS_ABONO.join(', ') }); return; }
  await db.execute({
    sql: `INSERT INTO abonos_ponto (funcionario_id, data, tipo, observacao, criado_por, criado_em)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(funcionario_id, data) DO UPDATE SET tipo = excluded.tipo, observacao = excluded.observacao,
            criado_por = excluded.criado_por, criado_em = excluded.criado_em`,
    args: [funcionario_id, data, tipo, String(observacao || '').slice(0, 500), admin.id, new Date().toISOString()],
  });
  res.status(200).json({ ok: true, tipo: 'ponto-admin-abono', acao: 'salvar' });
}

// Feriado da empresa: abona o dia inteiro (tipo 'feriado') pra TODOS os
// funcionários ativos de uma vez, em vez do admin abrir um por um. Não
// sobrescreve um abono que a pessoa já tenha nesse dia (ex.: férias) --
// só preenche quem ainda estava sem nada, senão viraria "falta" à toa.
async function debugPontoAdminFeriado(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, data, observacao }' }); return; }
  const db = getDb();
  const admin = await exigirAdmin(req, res, db);
  if (!admin) return;

  const { data, observacao } = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(data || ''))) {
    res.status(400).json({ error: 'Informe data (AAAA-MM-DD).' }); return;
  }
  const funcs = await db.execute('SELECT id FROM funcionarios WHERE ativo = 1');
  const agora = new Date().toISOString();
  let aplicados = 0;
  for (const f of funcs.rows) {
    const r = await db.execute({
      sql: `INSERT INTO abonos_ponto (funcionario_id, data, tipo, observacao, criado_por, criado_em)
            VALUES (?, ?, 'feriado', ?, ?, ?)
            ON CONFLICT(funcionario_id, data) DO NOTHING`,
      args: [f.id, data, String(observacao || '').slice(0, 500), admin.id, agora],
    });
    if (r.rowsAffected) aplicados++;
  }
  res.status(200).json({ ok: true, tipo: 'ponto-admin-feriado', acao: 'salvar', total: funcs.rows.length, aplicados });
}

async function debugPontoAdminResolver(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, solicitacao_id, decisao }' }); return; }
  const db = getDb();
  const admin = await exigirAdmin(req, res, db);
  if (!admin) return;

  const { solicitacao_id, decisao, resposta } = req.body || {};
  if (!['aprovar', 'recusar'].includes(decisao)) { res.status(400).json({ error: "decisao precisa ser 'aprovar' ou 'recusar'" }); return; }
  const status = decisao === 'aprovar' ? 'aprovada' : 'recusada';
  const r = await db.execute({
    sql: `UPDATE solicitacoes_ponto SET status = ?, resolvida_em = ?, resolvida_por = ?, resposta_admin = ?
          WHERE id = ? AND status = 'pendente'`,
    args: [status, new Date().toISOString(), admin.id, String(resposta || '').slice(0, 500), solicitacao_id],
  });
  if (!r.rowsAffected) { res.status(409).json({ ok: false, error: 'Pedido não encontrado ou já resolvido.' }); return; }
  res.status(200).json({ ok: true, tipo: 'ponto-admin-resolver', status });
}

// Só pra gestão (protegido pelo CRON_SECRET, não pelo secret público) --
// lista os registros de presença dos últimos N dias.
async function debugPontoRelatorio(req, res) {
  const dias = Math.min(parseInt(req.query.dias, 10) || 30, 90);
  const desde = new Date(Date.now() - dias * 24 * 60 * 60 * 1000).toISOString();
  const db = getDb();
  const rs = await db.execute({
    sql: `SELECT r.registrado_em, r.tipo, r.metodo_validacao, r.distancia_metros, f.nome
          FROM registros_ponto r JOIN funcionarios f ON f.id = r.funcionario_id
          WHERE r.registrado_em >= ? ORDER BY r.registrado_em DESC`,
    args: [desde],
  });
  res.status(200).json({ ok: true, tipo: 'ponto-relatorio', periodo_dias: dias, total: rs.rows.length, registros: rs.rows });
}

// Só pra gestão -- cadastra/atualiza um funcionário (nome + PIN + CPF opcional).
async function debugPontoCadastrarFuncionario(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { id, nome, pin, cpf? }' }); return; }
  const { id, nome, pin, cpf } = req.body || {};
  if (!id || !nome || !pin) { res.status(400).json({ error: 'Use POST { id, nome, pin }' }); return; }

  const db = getDb();
  await db.execute({
    sql: `INSERT INTO funcionarios (id, nome, pin_hash, ativo, criado_em) VALUES (?, ?, ?, 1, ?)
          ON CONFLICT(id) DO UPDATE SET nome = excluded.nome, pin_hash = excluded.pin_hash, ativo = 1`,
    args: [id, nome, hashPin(pin), new Date().toISOString()],
  });
  if (cpf != null) {
    await db.execute({ sql: 'UPDATE funcionarios SET cpf = ? WHERE id = ?', args: [String(cpf).replace(/\D/g, '') || null, id] });
  }
  res.status(200).json({ ok: true, tipo: 'ponto-cadastrar-funcionario', id, nome });
}

// Admin: define o CPF de um funcionário (pro comprovante/AFD).
async function debugPontoAdminCpf(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, funcionario_id, cpf }' }); return; }
  const db = getDb();
  const admin = await exigirAdmin(req, res, db);
  if (!admin) return;
  const { funcionario_id, cpf } = req.body || {};
  if (!funcionario_id) { res.status(400).json({ error: 'Informe funcionario_id.' }); return; }
  await db.execute({ sql: 'UPDATE funcionarios SET cpf = ? WHERE id = ?', args: [String(cpf || '').replace(/\D/g, '') || null, funcionario_id] });
  res.status(200).json({ ok: true, tipo: 'ponto-admin-cpf' });
}

// Fechamento Mensal (public/fechamento.html) -- ver lib/fechamento.js e
// CLAUDE.md, seção "Fechamento Mensal". Recebe o JSON montado pelo
// scripts/fechamento/enviar_fechamento.py (computador do Ricardo, protegido
// pelo CRON_SECRET) e grava pronto no Turso; a tela só lê. Fica aqui (e
// não num api/fechamento.js) porque o projeto já está no limite de 12
// Serverless Functions do plano Hobby.
async function debugFechamentoEnviar(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Use POST { fechamento: {...} }' }); return; }
  const corpo = req.body || {};
  const { fechamento, erro } = normalizarFechamento(corpo.fechamento || corpo);
  if (erro) { res.status(400).json({ ok: false, error: erro }); return; }
  const indice = await gravarFechamento(fechamento);
  res.status(200).json({
    ok: true, tipo: 'fechamento-enviar', mes: fechamento.mes, meses_disponiveis: indice.length,
    lancamentos: fechamento.lancamentos.length,
    conferencias_com_erro: fechamento.conferencias.filter((c) => c.status === 'erro').length,
  });
}

async function debugFechamentoDados(req, res) {
  const db = getDb();
  const admin = await exigirAdmin(req, res, db, 'fechamento');
  if (!admin) return;
  const dados = await lerFechamentos(req.query.mes);
  res.status(200).json({ ok: true, tipo: 'fechamento-dados', ...dados });
}

// Transparência Financeira (public/transparencia.html): resumo compacto
// do Fechamento Mensal de todos os meses (com cache, ver lib/transparencia.js)
// + pedidos mensais do BI + premissas dos simuladores. Só leitura.
async function debugTransparenciaDados(req, res) {
  const db = getDb();
  const admin = await exigirAdmin(req, res, db, 'transparencia');
  if (!admin) return;
  const base = await lerBaseFechamento(db);
  const desde = base.meses.length ? base.meses[0].mes : '2022-01';
  const [pedidos, premissas] = await Promise.all([lerPedidosMensais(db, desde), lerPremissasTransparencia()]);
  res.status(200).json({ ok: true, tipo: 'transparencia-dados', meses: base.meses, base_gerada_em: base.gerado_em || null, de_cache: base.de_cache, pedidos, premissas });
}

// Premissas dos simuladores/galpão/classificação de custos. Grava só o
// objeto de premissas (lista de permissão em normalizarPremissas) — nunca
// toca no histórico do fechamento.
async function debugTransparenciaPremissasSet(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, premissas }' }); return; }
  const db = getDb();
  const admin = await exigirAdmin(req, res, db, 'transparencia');
  if (!admin) return;
  const premissas = await gravarPremissasTransparencia((req.body && req.body.premissas) || {}, admin.nome);
  res.status(200).json({ ok: true, tipo: 'transparencia-premissas-set', premissas });
}

// Painel de Fornecedores (public/fornecedores.html, lib/fornecedores.js):
// sessão de admin + página `fornecedores`. Nenhuma API externa: a busca é
// feita no Claude/Gemini e o resultado colado na tela (fornecedores-importar).
async function debugFornecedores(req, res) {
  const db = getDb();
  const admin = await exigirAdmin(req, res, db, 'fornecedores');
  if (!admin) return;
  const tipo = req.query.tipo;
  const corpo = req.body || {};
  if (tipo !== 'fornecedores-dados' && req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Use POST.' }); return; }
  try {
    if (tipo === 'fornecedores-salvar') {
      const id = await fornecedores.salvarFornecedor(corpo.fornecedor, admin.nome, db);
      res.status(200).json({ ok: true, id, ...(await fornecedores.lerPainel(db)) });
      return;
    }
    if (tipo === 'fornecedores-importar') {
      const r = await fornecedores.importarSugestoes(corpo.insumo, corpo.texto, admin.nome, db);
      res.status(200).json({ ok: true, importacao: r, ...(await fornecedores.lerPainel(db)) });
      return;
    }
    if (tipo === 'fornecedores-termos-set') {
      await fornecedores.gravarTermos(corpo.termos, admin.nome);
      res.status(200).json({ ok: true, ...(await fornecedores.lerPainel(db)) });
      return;
    }
    res.status(200).json({ ok: true, ...(await fornecedores.lerPainel(db)) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
}

// Compras do Omie (public/compras.html, lib/comprasOmie.js): sessão + página
// `compras` (default-deny; o Ricardo libera em Acessos). compras-dados e compras-mes só leem a tabela compra_omie;
// compras-buscar busca no Omie uma parte (até 8s) de uma conta por chamada,
// só quando ele clica (nunca na coleta automática).
async function debugCompras(req, res) {
  const db = getDb();
  const admin = await exigirAdmin(req, res, db, 'compras');
  if (!admin) return;
  const tipo = req.query.tipo;
  const corpo = req.body || {};
  try {
    if (tipo === 'compras-mes') {
      res.status(200).json({ ok: true, mes: req.query.mes, lancamentos: await comprasOmie.comprasDoMes(req.query.mes) });
      return;
    }
    if (tipo === 'compras-fornecedor') {
      res.status(200).json({ ok: true, ...(await comprasOmie.comprasDoFornecedor(req.query.q)) });
      return;
    }
    if (tipo !== 'compras-dados' && req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Use POST.' }); return; }
    if (tipo === 'compras-buscar') {
      const r = await comprasOmie.sincronizarCompras(String(corpo.conta || ''), { tempoMaxMs: 8000, recomecar: !!corpo.recomecar });
      res.status(200).json({ ok: true, ...r });
      return;
    }
    if (tipo === 'compras-config-set') {
      const config = await comprasOmie.gravarConfigCompras(corpo);
      res.status(200).json({ ok: true, config });
      return;
    }
    res.status(200).json({ ok: true, ...(await comprasOmie.resumoCompras()) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
}

// Pagamentos do Omie (public/pagamentos.html, lib/pagamentosOmie.js): sessão +
// página `pagamentos` (default-deny). pagamentos-dados só lê a tabela
// pagamento_omie; pagamentos-buscar busca no Omie uma parte (até 8s) de 1 mês
// de 1 conta por chamada, só quando alguém clica (nunca na coleta automática).
async function debugPagamentos(req, res) {
  const db = getDb();
  const admin = await exigirAdmin(req, res, db, 'pagamentos');
  if (!admin) return;
  const tipo = req.query.tipo;
  const corpo = req.body || {};
  try {
    if (tipo === 'pagamentos-buscar') {
      if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Use POST.' }); return; }
      const r = await pagamentosOmie.sincronizarPagamentosMes(String(corpo.conta || ''), String(corpo.mes || ''), { tempoMaxMs: 8000, recomecar: !!corpo.recomecar });
      res.status(200).json({ ok: true, ...r });
      return;
    }
    res.status(200).json({ ok: true, ...(await pagamentosOmie.pagamentosDoPeriodo(String(req.query.de || ''), String(req.query.ate || ''))) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
}

// Metas da tela Metas (public/metas.html) e da aba do Lucro por venda
// (public/lucro.html): basta ter uma das duas páginas liberadas. Grava só o
// objeto de metas (lista de permissão em lib/lucroMetas.js).
async function debugLucroMetasSet(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, metas }' }); return; }
  const db = getDb();
  await garantirEsquemaPonto(db);
  const token = (req.body && req.body.token) || req.query.token;
  let r = await obterAdminSessao(token, db, 'lucro');
  if (r.erro && r.status === 403) r = await obterAdminSessao(token, db, 'metas');
  if (r.erro) { res.status(r.status).json({ ok: false, error: r.erro }); return; }
  const admin = r.funcionario;
  const metas = await gravarMetasLucro((req.body && req.body.metas) || {}, admin.nome);
  res.status(200).json({ ok: true, tipo: 'lucro-metas-set', metas });
}

// Configuração dos Relatórios (% de custo fixo, imposto e lucro ideal por
// conta + metas). Vale para Indicadores Financeiros, Vendas e Lucratividade:
// basta ter uma das páginas liberadas.
async function sessaoRelatorios(db, token) {
  let r = await obterAdminSessao(token, db, 'indicadores');
  if (r.erro && r.status === 403) r = await obterAdminSessao(token, db, 'vendas');
  if (r.erro && r.status === 403) r = await obterAdminSessao(token, db, 'lucratividade');
  return r;
}

async function debugRelatoriosConfigSet(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, config }' }); return; }
  const db = getDb();
  await garantirEsquemaPonto(db);
  const r = await sessaoRelatorios(db, req.body && req.body.token);
  if (r.erro) { res.status(r.status).json({ ok: false, error: r.erro }); return; }
  const config = await gravarConfigRelatorios((req.body && req.body.config) || {}, r.funcionario.nome);
  res.status(200).json({ ok: true, tipo: 'relatorios-config-set', config });
}

// Ajuste de um anúncio ("Editar Lucratividade" do Seconds). ajuste vazio = apaga.
async function debugRelatoriosAnuncioSet(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, chave, ajuste }' }); return; }
  const db = getDb();
  await garantirEsquemaPonto(db);
  const r = await sessaoRelatorios(db, req.body && req.body.token);
  if (r.erro) { res.status(r.status).json({ ok: false, error: r.erro }); return; }
  try {
    const ajuste = await gravarAjusteAnuncio(req.body.chave, req.body.ajuste, r.funcionario.nome);
    res.status(200).json({ ok: true, tipo: 'relatorios-anuncio-set', chave: req.body.chave, ajuste });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
}

// Botões dentro dos avisos dos Relatórios (dez/2026, pedido do Ricardo:
// "o botão fica na própria mensagem para resolver").
// Saldo de Estoque > "Ver a conta" (public/estoque-saldo.html): contagem
// física − baixas + estornos desde a contagem. Só leitura (lib/estoqueCalculo.js).
async function debugMeuEstoqueFullSet(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Use POST.' }); return; }
  const funcionario = await exigirAdmin(req, res, getDb(), 'estoque');
  if (!funcionario) return;
  try {
    res.status(200).json({ ok: true, ...(await gravarRelatorioFull(req.body)) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
}

async function debugMeuEstoque(req, res) {
  const db = getDb();
  const funcionario = await exigirAdmin(req, res, db, 'estoque');
  if (!funcionario) return;
  const { mes, dia } = req.query;
  const [dados, ajustes] = await Promise.all([montarMeuEstoque({ mes, dia }), listarAjustes({ limite: 30 }, db)]);
  res.status(200).json({ ok: true, ...dados, ajustes, motivos_ajuste: MOTIVOS_AJUSTE });
}

// Ajuste manual do estoque da empresa (Meu Estoque, Ricardo 23/12/2026):
// aumenta ou diminui o saldo de produto/cor/tamanho; motivo opcional.
async function debugMeuEstoqueAjuste(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Use POST.' }); return; }
  const db = getDb();
  const funcionario = await exigirAdmin(req, res, db, 'estoque');
  if (!funcionario) return;
  try {
    res.status(200).json({ ok: true, ajustes: await ajustarEstoque(req.body, funcionario.nome, db) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
}

async function debugEstoqueCalculo(req, res) {
  const db = getDb();
  const funcionario = await exigirAdmin(req, res, db, 'estoque');
  if (!funcionario) return;
  try {
    const calculo = await montarCalculoEstoque();
    const ajustes = calculo.desde ? await listarAjustes({ desde: calculo.desde, limite: 5000 }, db) : [];
    res.status(200).json({ ok: true, tipo: 'estoque-calculo', ...calculo, ajustes, motivos_ajuste: MOTIVOS_AJUSTE });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
}

async function debugRelatoriosCustoSkuSet(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, custos: { sku: valor } }' }); return; }
  const db = getDb();
  await garantirEsquemaPonto(db);
  const r = await sessaoRelatorios(db, req.body && req.body.token);
  if (r.erro) { res.status(r.status).json({ ok: false, error: r.erro }); return; }
  try {
    const custos = await gravarCustosSku(req.body.custos, r.funcionario.nome);
    res.status(200).json({ ok: true, tipo: 'relatorios-custo-sku-set', custos_sku: custos });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
}

// "Buscar agora" das vendas sem comissão/frete: chama o marketplace só para as
// vendas pedidas (no máximo 40 por clique, teto de 8s), sem esperar a coleta.
async function debugRelatoriosBuscarCustos(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, ids }' }); return; }
  const db = getDb();
  await garantirEsquemaPonto(db);
  const r = await sessaoRelatorios(db, req.body && req.body.token);
  if (r.erro) { res.status(r.status).json({ ok: false, error: r.erro }); return; }
  const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
  const resumo = await preencherCustosDe(ids, { tempoMaxMs: 8000, db });
  res.status(200).json({ ok: true, tipo: 'relatorios-buscar-custos', resumo, limite: MAX_SOB_DEMANDA });
}

// "Buscar agora" da busca de anúncios: avança uma parte (teto de 8s) e tenta
// de novo a combinação que parou em erro hoje.
async function debugRelatoriosBuscarAnuncios(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token }' }); return; }
  const db = getDb();
  await garantirEsquemaPonto(db);
  const r = await sessaoRelatorios(db, req.body && req.body.token);
  if (r.erro) { res.status(r.status).json({ ok: false, error: r.erro }); return; }
  const resumo = await sincronizarAnuncios({ tempoMaxMs: 8000, db, tentarDeNovo: !!req.body.tentar_de_novo });
  res.status(200).json({ ok: true, tipo: 'relatorios-buscar-anuncios', resumo });
}

// Fluxo de Caixa: pedaços de dado mantidos manualmente (não vêm de nenhuma
// API) — o saldo bancário atual de cada empresa (ponto de partida do saldo
// acumulado projetado), a previsão diária de vendas do site próprio
// (nenhuma integração com o site existe neste projeto ainda) e um total
// avulso de contas a pagar não cadastradas no Omie.
async function debugFluxoCaixaConfigGet(req, res) {
  const db = getDb();
  const admin = await exigirAdmin(req, res, db, 'projecao-financeira');
  if (!admin) return;
  const saldoManual = (await kvGet('entrega_turbo:fluxo_caixa_saldo_manual')) || { ricapet: 0, thapets: 0, mpRicapet: 0, mpThapets: 0, site: 0, atualizado_em: null };
  const siteManual = (await kvGet('entrega_turbo:fluxo_caixa_site_manual')) || { por_dia: {} };
  const avulsoManual = (await kvGet('entrega_turbo:fluxo_caixa_avulso_manual')) || { por_dia: {} };
  const omieAjuste = (await kvGet('entrega_turbo:fluxo_caixa_omie_ajuste')) || { por_dia: {} };
  res.status(200).json({ ok: true, tipo: 'fluxo-caixa-config', saldoManual, siteManual, avulsoManual, omieAjuste });
}

const EMPRESA_PARA_CONTA = { Ricapet: 'ricapet', Thapets: 'thapets' };
const LIMITE_PADRAO_RESOLVER_BIPAGEM = 20;
const LIMITE_MAXIMO_RESOLVER_BIPAGEM = 50; // cada linha custa 1-2 chamadas externas (Omie + ML) — mantém a execução curta

// Traduz bipagem_diaria.n_id_pedido (código interno da Omie) pro order_id
// real do canal de venda, pra permitir cruzar bipagem com devolução (ver
// lib/bipagemResolver.js pra cadeia completa e CLAUDE.md pro histórico da
// investigação). Sob demanda (botão "Resolver pendentes" em bipagem.html),
// nunca automático — custo de API por linha é alto demais pra rodar sozinho.
async function debugBipagemResolverPendentes(req, res) {
  const db = getDb();
  const admin = await exigirAdmin(req, res, db, 'bipagem');
  if (!admin) return;

  const limite = Math.min(parseInt(req.query.limite, 10) || LIMITE_PADRAO_RESOLVER_BIPAGEM, LIMITE_MAXIMO_RESOLVER_BIPAGEM);

  // resolver_erro IS NULL (dentro de resolverBipagensPendentes) exclui linhas
  // que já falharam antes — senão o mesmo lote que falha por inteiro seria
  // reprocessado a cada clique pra sempre.
  const { processados, resolvidos, erros, resumoErros } = await resolverBipagensPendentes(db, { limite });

  const rsRestantes = await db.execute(
    `SELECT COUNT(*) AS total FROM bipagem_diaria WHERE order_id_resolvido IS NULL AND resolver_erro IS NULL AND n_id_pedido IS NOT NULL`
  );

  res.status(200).json({
    ok: true,
    tipo: 'bipagem-resolver-pendentes',
    processados,
    resolvidos,
    erros: erros.slice(0, 10),
    total_erros: erros.length,
    resumo_erros: resumoErros,
    restantes: Number(rsRestantes.rows[0].total) || 0,
  });
}

async function debugFluxoCaixaConfigSet(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, saldoRicapet?, saldoThapets?, saldoMpRicapet?, saldoMpThapets?, saldoSite?, siteData?, siteValor?, avulsoData?, avulsoValor?, omieAjusteData?, omieAjusteConta?, omieAjusteValor? }' }); return; }
  const db = getDb();
  const admin = await exigirAdmin(req, res, db, 'projecao-financeira');
  if (!admin) return;

  const { saldoRicapet, saldoThapets, saldoMpRicapet, saldoMpThapets, saldoSite, siteData, siteValor, avulsoData, avulsoValor, omieAjusteData, omieAjusteConta, omieAjusteValor } = req.body || {};

  // Saldo Mercado Pago/Site continuam manuais (mercado_pago_account/balance
  // devolve 403 ForbiddenApiError pra este app -- ver ?tipo=mp-balance-test
  // -- e a Appmax não expõe nenhum endpoint de saldo/carteira). Só Shopee
  // tem versão automática (lib/shopeeProjecao.js), por isso não tem campo
  // aqui pra ela.
  if (saldoRicapet !== undefined || saldoThapets !== undefined || saldoMpRicapet !== undefined || saldoMpThapets !== undefined || saldoSite !== undefined) {
    const atual = (await kvGet('entrega_turbo:fluxo_caixa_saldo_manual')) || { ricapet: 0, thapets: 0, mpRicapet: 0, mpThapets: 0, site: 0 };
    if (saldoRicapet !== undefined) atual.ricapet = Number(saldoRicapet) || 0;
    if (saldoThapets !== undefined) atual.thapets = Number(saldoThapets) || 0;
    if (saldoMpRicapet !== undefined) atual.mpRicapet = Number(saldoMpRicapet) || 0;
    if (saldoMpThapets !== undefined) atual.mpThapets = Number(saldoMpThapets) || 0;
    if (saldoSite !== undefined) atual.site = Number(saldoSite) || 0;
    atual.atualizado_em = new Date().toISOString();
    atual.atualizado_por = admin.nome;
    await kvSet('entrega_turbo:fluxo_caixa_saldo_manual', atual);
  }

  if (siteData !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(siteData))) { res.status(400).json({ error: 'siteData precisa ser AAAA-MM-DD.' }); return; }
    const atual = (await kvGet('entrega_turbo:fluxo_caixa_site_manual')) || { por_dia: {} };
    const valor = Number(siteValor) || 0;
    if (valor > 0) atual.por_dia[siteData] = valor;
    else delete atual.por_dia[siteData];
    await kvSet('entrega_turbo:fluxo_caixa_site_manual', atual);
  }

  if (avulsoData !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(avulsoData))) { res.status(400).json({ error: 'avulsoData precisa ser AAAA-MM-DD.' }); return; }
    const atual = (await kvGet('entrega_turbo:fluxo_caixa_avulso_manual')) || { por_dia: {} };
    const valor = Number(avulsoValor) || 0;
    if (valor > 0) atual.por_dia[avulsoData] = valor;
    else delete atual.por_dia[avulsoData];
    await kvSet('entrega_turbo:fluxo_caixa_avulso_manual', atual);
  }

  // Ajuste manual do valor "Contas a pagar (Omie)" de um dia (a tela só
  // oferece o dia de hoje): o título pode já ter sido pago e a Omie ainda
  // não ter baixado. omieAjusteValor = número (0 vale: "já paguei tudo")
  // grava o ajuste; null/'' apaga e volta a valer o valor da Omie. Ajustes
  // com mais de 30 dias são descartados na mesma gravação (nunca aparecem
  // mais na tela, que só mostra de hoje em diante).
  if (omieAjusteData !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(omieAjusteData))) { res.status(400).json({ error: 'omieAjusteData precisa ser AAAA-MM-DD.' }); return; }
    if (omieAjusteConta !== 'ricapet' && omieAjusteConta !== 'thapets') { res.status(400).json({ error: 'omieAjusteConta precisa ser ricapet ou thapets.' }); return; }
    const limpar = omieAjusteValor === null || omieAjusteValor === '' || omieAjusteValor === undefined;
    const valor = Number(omieAjusteValor);
    if (!limpar && (!Number.isFinite(valor) || valor < 0)) { res.status(400).json({ error: 'omieAjusteValor precisa ser um número maior ou igual a zero.' }); return; }
    const atual = (await kvGet('entrega_turbo:fluxo_caixa_omie_ajuste')) || { por_dia: {} };
    const dia = atual.por_dia[omieAjusteData] || {};
    if (limpar) delete dia[omieAjusteConta];
    else dia[omieAjusteConta] = Math.round(valor * 100) / 100;
    if (Object.keys(dia).length) atual.por_dia[omieAjusteData] = dia;
    else delete atual.por_dia[omieAjusteData];
    const corte = new Date(new Date(omieAjusteData + 'T12:00:00Z').getTime() - 30 * 86400000).toISOString().slice(0, 10);
    Object.keys(atual.por_dia).forEach((d) => { if (d < corte) delete atual.por_dia[d]; });
    await kvSet('entrega_turbo:fluxo_caixa_omie_ajuste', atual);
  }

  res.status(200).json({ ok: true, tipo: 'fluxo-caixa-config-set' });
}

// AFD -- Arquivo Fonte de Dados (Portaria MTP 671/2021), best-effort.
// ⚠️ O layout exato deve ser conferido com o contador / software do DP antes
// de usar oficialmente -- este arquivo serve pra conferência e importação
// assistida, não como AFD assinado de REP-P certificado.
async function debugPontoAdminAFD(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST { token, de, ate }' }); return; }
  const db = getDb();
  const admin = await exigirAdmin(req, res, db);
  if (!admin) return;

  const { de, ate } = req.body || {};
  const validaDia = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
  const inicioISO = validaDia(de) ? isoDeDiaHoraLoja(de, '00:00') : new Date(Date.now() - 30 * 864e5).toISOString();
  const fimISO = validaDia(ate) ? isoDeDiaHoraLoja(ate, '23:59') : new Date().toISOString();
  const cfg = await configPonto(db);

  const funcs = await db.execute('SELECT id, nome, cpf FROM funcionarios');
  const cpfPorId = new Map(funcs.rows.map((f) => [f.id, (f.cpf || '').replace(/\D/g, '')]));

  const rs = await db.execute({
    sql: `SELECT nsr, funcionario_id, tipo, registrado_em, origem, ref_nsr, hash
          FROM registros_ponto WHERE nsr IS NOT NULL AND registrado_em >= ? AND registrado_em <= ? ORDER BY nsr`,
    args: [inicioISO, fimISO],
  });

  const isoLoja = (s) => {
    const d = new Date(s);
    const p = (n) => String(n).padStart(2, '0');
    const t = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(d);
    return t.replace(' ', 'T') + '-03:00';
  };
  const pad = (v, n) => String(v == null ? '' : v).padEnd(n).slice(0, n);
  const padN = (v, n) => String(v == null ? '' : v).replace(/\D/g, '').padStart(n, '0').slice(-n);

  const linhas = [];
  const cnpj14 = padN(cfg.cnpj, 14);
  // tipo 1 -- cabeçalho
  linhas.push(`${padN('', 9)}1${'1'}${cnpj14}${padN('', 12)}${pad(cfg.empresa, 150)}${isoLoja(inicioISO)}${isoLoja(fimISO)}${isoLoja(new Date().toISOString())}`);
  // tipo 3 -- marcações (batida + ajustes)
  let qtd3 = 0;
  for (const r of rs.rows) {
    const flag = r.origem === 'batida' ? 'P' : r.origem === 'ajuste_exclusao' ? 'X' : 'A';
    linhas.push(`${padN(r.nsr, 9)}3${isoLoja(r.registrado_em)}${padN(cpfPorId.get(r.funcionario_id), 12)}${flag}${r.hash || ''}`);
    qtd3 += 1;
  }
  // tipo 9 -- trailer
  linhas.push(`${padN('', 9)}9${padN(0, 9)}${padN(0, 9)}${padN(qtd3, 9)}${padN(0, 9)}${padN(0, 9)}9`);

  const afd = linhas.join('\r\n') + '\r\n';
  res.status(200).json({
    ok: true, tipo: 'ponto-admin-afd',
    nome_arquivo: `AFD_${(cfg.cnpj || 'empresa').replace(/\D/g, '')}_${validaDia(de) ? de : dataFusoLoja(inicioISO)}_${validaDia(ate) ? ate : dataFusoLoja(fimISO)}.txt`,
    registros: qtd3, afd,
    aviso: 'Layout best-effort da Portaria 671/2021 (P=batida, A=ajuste, X=exclusão). Confira com o contador/DP antes de uso oficial.',
  });
}

// Rotas chamadas direto do app nativo (Ricapet) sem exigir o CRON_SECRET --
// usam o PONTO_PUBLIC_SECRET, próprio e mais fraco (fica escrito na página,
// então não protege sozinho: rota sensível confere PIN ou sessão).
const TIPOS_PUBLICOS_PONTO = new Set([
  'ponto-funcionarios', 'ponto-login', 'ponto-bater', 'ponto-historico', 'ponto-local',
  'ponto-editar-proprio', 'ponto-solicitar-correcao', 'ponto-validar-token',
  'ponto-admin-visao', 'ponto-admin-editar', 'ponto-admin-resolver', 'ponto-admin-jornada',
  'ponto-admin-integridade', 'ponto-admin-cpf', 'ponto-admin-afd', 'ponto-admin-abono',
  'ponto-admin-feriado', 'ponto-admin-empresa', 'log-evento-sessao', 'portal-log-acesso', 'portal-trocar-token',
]);

// Rotas das telas de estoque: login com a página Estoque (ver exigirEstoque).
// As outras de estoque (importar-saldo-da-planilha, completar-catalogo-faltante,
// corrigir-cor-arranhador-adesivo-bege) nenhuma tela usa: só com CRON_SECRET.
const ROTAS_ESTOQUE_LOGIN = {
  'importar-contagem-fisica': debugImportarContagemFisica,
  'estoque-saldo': debugEstoqueSaldo,
  'estoque-contagem-get': debugEstoqueContagemGet,
  'estoque-contagem-set': debugEstoqueContagemSet,
  'estoque-sheets-log': debugEstoqueSheetsLog,
};

// Rota chamada pela Appmax (servidor deles, não navegador) -- secret
// próprio (APPMAX_WEBHOOK_SECRET), isolado dos outros pra poder trocar
// sem afetar Ponto/Estoque se um dia vazar. Ver debugAppmaxWebhook.
const TIPOS_PUBLICOS_APPMAX = new Set(['appmax-webhook']);

// Rotas protegidas só pela sessão de admin do login único (exigirAdmin),
// sem nenhum secret de app — mesmo padrão usado em
// api/collect.js?acao=projecao-financeira-manual. Não precisam de CORS
// (mesma origem: só a própria tela logada chama essas rotas).
const TIPOS_SESSAO_ADMIN = new Set([
  'fluxo-caixa-config-get', 'fluxo-caixa-config-set', 'acessos-listar', 'acessos-definir',
  'bipagem-resolver-pendentes', 'ponto-renovar-sessao', 'acessos-historico', 'fechamento-dados',
  'transparencia-dados', 'transparencia-premissas-set', 'lucro-metas-set', 'relatorios-config-set', 'relatorios-anuncio-set', 'relatorios-custo-sku-set', 'relatorios-buscar-custos', 'relatorios-buscar-anuncios',
  'estoque-calculo', 'meu-estoque', 'meu-estoque-full-set', 'meu-estoque-ajuste',
  'fornecedores-dados', 'fornecedores-salvar', 'fornecedores-importar', 'fornecedores-termos-set',
  'compras-dados', 'compras-mes', 'compras-fornecedor', 'compras-buscar', 'compras-config-set',
  'pagamentos-dados', 'pagamentos-buscar',
]);

module.exports = async (req, res) => {
  if (TIPOS_SESSAO_ADMIN.has(req.query.tipo)) {
    try {
      if (req.query.tipo === 'fluxo-caixa-config-get') return await debugFluxoCaixaConfigGet(req, res);
      if (req.query.tipo === 'fluxo-caixa-config-set') return await debugFluxoCaixaConfigSet(req, res);
      if (req.query.tipo === 'acessos-listar') return await debugAcessosListar(req, res);
      if (req.query.tipo === 'acessos-definir') return await debugAcessosDefinir(req, res);
      if (req.query.tipo === 'acessos-historico') return await debugAcessosHistorico(req, res);
      if (req.query.tipo === 'bipagem-resolver-pendentes') return await debugBipagemResolverPendentes(req, res);
      if (req.query.tipo === 'ponto-renovar-sessao') return await debugPontoRenovarSessao(req, res);
      if (req.query.tipo === 'fechamento-dados') return await debugFechamentoDados(req, res);
      if (req.query.tipo === 'transparencia-dados') return await debugTransparenciaDados(req, res);
      if (req.query.tipo === 'transparencia-premissas-set') return await debugTransparenciaPremissasSet(req, res);
      if (req.query.tipo === 'lucro-metas-set') return await debugLucroMetasSet(req, res);
      if (req.query.tipo === 'relatorios-config-set') return await debugRelatoriosConfigSet(req, res);
      if (req.query.tipo === 'relatorios-anuncio-set') return await debugRelatoriosAnuncioSet(req, res);
      if (req.query.tipo === 'relatorios-custo-sku-set') return await debugRelatoriosCustoSkuSet(req, res);
      if (req.query.tipo === 'meu-estoque-full-set') return await debugMeuEstoqueFullSet(req, res);
      if (req.query.tipo === 'meu-estoque-ajuste') return await debugMeuEstoqueAjuste(req, res);
      if (req.query.tipo === 'meu-estoque') return await debugMeuEstoque(req, res);
      if (req.query.tipo === 'estoque-calculo') return await debugEstoqueCalculo(req, res);
      if (req.query.tipo === 'relatorios-buscar-custos') return await debugRelatoriosBuscarCustos(req, res);
      if (req.query.tipo === 'relatorios-buscar-anuncios') return await debugRelatoriosBuscarAnuncios(req, res);
      if (req.query.tipo.startsWith('fornecedores-')) return await debugFornecedores(req, res);
      if (req.query.tipo.startsWith('compras-')) return await debugCompras(req, res);
      if (req.query.tipo.startsWith('pagamentos-')) return await debugPagamentos(req, res);
    } catch (err) {
      res.status(500).json({ error: err.message });
      return;
    }
  }

  if (Object.hasOwn(ROTAS_ESTOQUE_LOGIN, req.query.tipo)) {
    try {
      return await ROTAS_ESTOQUE_LOGIN[req.query.tipo](req, res);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
      return;
    }
  }

  const cronSecret = process.env.CRON_SECRET;
  const isRotaPublicaPonto = TIPOS_PUBLICOS_PONTO.has(req.query.tipo);
  const isRotaPublicaAppmax = TIPOS_PUBLICOS_APPMAX.has(req.query.tipo);
  if (isRotaPublicaPonto) {
    // ponto-login/ponto-bater são POST com Content-Type: application/json,
    // o que faz o navegador mandar um preflight OPTIONS antes -- precisa
    // responder Allow-Methods/Allow-Headers, não só Allow-Origin (que
    // bastava pras rotas GET simples do Estoque).
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  }
  const pontoPublicSecret = process.env.PONTO_PUBLIC_SECRET;
  const appmaxWebhookSecret = process.env.APPMAX_WEBHOOK_SECRET;
  const secretAutorizado =
    (cronSecret && req.query.secret === cronSecret) ||
    (isRotaPublicaPonto && pontoPublicSecret && req.query.secret === pontoPublicSecret) ||
    (isRotaPublicaAppmax && appmaxWebhookSecret && req.query.secret === appmaxWebhookSecret);
  if (!secretAutorizado) {
    res.status(401).json({ error: 'Não autorizado' });
    return;
  }

  try {
    if (req.query.tipo === 'ml-oauth-url') {
      const conta = req.query.conta;
      const redirectUri = req.query.redirect_uri;
      if (!conta || !redirectUri) {
        res.status(400).json({ error: 'Use ?conta=ricapet|thapets&redirect_uri=<uma URI já cadastrada no app>' });
        return;
      }
      const { getContaConfig } = require('../lib/mlAuth');
      const { clientId } = getContaConfig(conta);
      const authUrl = `https://auth.mercadolivre.com.br/authorization?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}`;
      res.status(200).json({ ok: true, tipo: 'ml-oauth-url', conta, redirect_uri: redirectUri, url_para_abrir: authUrl });
      return;
    }
    if (req.query.tipo === 'ml-oauth-exchange') {
      const conta = req.query.conta;
      const code = req.query.code;
      const redirectUri = req.query.redirect_uri;
      if (!conta || !code || !redirectUri) {
        res.status(400).json({ error: 'Use ?conta=ricapet|thapets&code=<code recebido>&redirect_uri=<mesma URI usada no ml-oauth-url>' });
        return;
      }
      const { getContaConfig, trocarCodigoPorTokens, salvarToken } = require('../lib/mlAuth');
      const { clientId, clientSecret } = getContaConfig(conta);
      const tokenData = await trocarCodigoPorTokens(clientId, clientSecret, code, redirectUri);
      await salvarToken(conta, {
        access_token: tokenData.access_token,
        refresh_token: tokenData.refresh_token,
        user_id: tokenData.user_id,
        expires_at: Date.now() + tokenData.expires_in * 1000,
      });
      res.status(200).json({ ok: true, tipo: 'ml-oauth-exchange', conta, escopo_concedido: tokenData.scope, user_id: tokenData.user_id });
      return;
    }
    if (req.query.tipo === 'mp-oauth-url') {
      const conta = req.query.conta;
      const redirectUri = req.query.redirect_uri;
      if (!conta || !redirectUri) {
        res.status(400).json({ error: 'Use ?conta=ricapet|thapets&redirect_uri=<a mesma URI cadastrada no app MP>' });
        return;
      }
      const { getContaConfig } = require('../lib/mpAuth');
      const { clientId } = getContaConfig(conta);
      const authUrl = `https://auth.mercadolivre.com.br/authorization?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}`;
      res.status(200).json({ ok: true, tipo: 'mp-oauth-url', conta, redirect_uri: redirectUri, url_para_abrir: authUrl });
      return;
    }
    if (req.query.tipo === 'mp-oauth-exchange') {
      const conta = req.query.conta;
      const code = req.query.code;
      const redirectUri = req.query.redirect_uri;
      if (!conta || !code || !redirectUri) {
        res.status(400).json({ error: 'Use ?conta=ricapet|thapets&code=<code recebido>&redirect_uri=<mesma URI usada no mp-oauth-url>' });
        return;
      }
      const { getContaConfig, trocarCodigoPorTokens, salvarToken } = require('../lib/mpAuth');
      const { clientId, clientSecret } = getContaConfig(conta);
      const tokenData = await trocarCodigoPorTokens(clientId, clientSecret, code, redirectUri);
      await salvarToken(conta, {
        access_token: tokenData.access_token,
        refresh_token: tokenData.refresh_token,
        user_id: tokenData.user_id,
        expires_at: Date.now() + tokenData.expires_in * 1000,
      });
      res.status(200).json({ ok: true, tipo: 'mp-oauth-exchange', conta, escopo_concedido: tokenData.scope, user_id: tokenData.user_id });
      return;
    }
    if (req.query.tipo === 'mp-payments-test') {
      const conta = req.query.conta;
      if (!conta) { res.status(400).json({ error: 'Use ?conta=ricapet ou ?conta=thapets' }); return; }
      const { getMPAccessToken } = require('../lib/mpAuth');
      const accessToken = await getMPAccessToken(conta);

      const agora = new Date();
      const passado = new Date(agora.getTime() - 30 * 24 * 60 * 60 * 1000);
      const futuro = new Date(agora.getTime() + 45 * 24 * 60 * 60 * 1000);
      const fmt = (d) => d.toISOString().slice(0, 19) + '.000-00:00';

      const baseParams = {
        range: 'money_release_date',
        begin_date: fmt(passado),
        end_date: fmt(futuro),
        sort: 'money_release_date',
        criteria: req.query.criteria === 'desc' ? 'desc' : 'asc',
        limit: '50',
        offset: req.query.offset || '0',
      };
      if (req.query.status) baseParams.status = req.query.status;
      const params = new URLSearchParams(baseParams);
      const resp = await fetch(`https://api.mercadopago.com/v1/payments/search?${params.toString()}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const data = await resp.json();
      if (!resp.ok) {
        res.status(resp.status).json({ ok: false, tipo: 'mp-payments-test', conta, status_mp: resp.status, resposta: data });
        return;
      }

      // Consulta separada só com status=approved, pra comparar o total geral
      // (sem filtro) com o total só de aprovados — ajuda a diagnosticar se a
      // paginação está sendo consumida por pagamentos não-aprovados.
      let totalAprovados = null;
      if (!req.query.status) {
        const paramsAprovados = new URLSearchParams({ ...baseParams, status: 'approved', limit: '1' });
        const respAprovados = await fetch(`https://api.mercadopago.com/v1/payments/search?${paramsAprovados.toString()}`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const dataAprovados = await respAprovados.json();
        if (respAprovados.ok) totalAprovados = dataAprovados.paging ? dataAprovados.paging.total : null;
      }

      const pagamentos = data.results || [];
      const agoraMs = Date.now();
      res.status(200).json({
        ok: true,
        tipo: 'mp-payments-test',
        conta,
        total_geral_sem_filtro_status: data.paging ? data.paging.total : pagamentos.length,
        total_apenas_aprovados: totalAprovados,
        amostra: pagamentos.slice(0, 15).map((p) => ({
          id: p.id,
          status: p.status,
          transaction_amount: p.transaction_amount,
          money_release_date: p.money_release_date,
          date_approved: p.date_approved,
          transaction_details: p.transaction_details,
          fee_details: p.fee_details,
          no_futuro: p.money_release_date ? (new Date(p.money_release_date).getTime() > agoraMs) : null,
        })),
      });
      return;
    }
    if (req.query.tipo === 'mp-balance-test') {
      // Investigação pontual (Fluxo de Caixa / campo "Saldo"): a doc pública
      // do Mercado Pago não confirma o formato de resposta de
      // /users/:user_id/mercadopago_account/balance -- só dá pra confirmar
      // rodando contra a conta real. `users/me` primeiro pra descobrir o
      // user_id (não fica salvo em lugar acessível daqui sem reexportar
      // funções internas de lib/mpAuth.js). Remover depois que a decisão
      // for tomada (ver lib/mpSaldo.js quando/se for criado).
      const conta = req.query.conta;
      if (!conta) { res.status(400).json({ error: 'Use ?conta=ricapet ou ?conta=thapets' }); return; }
      const { getMPAccessToken } = require('../lib/mpAuth');
      const accessToken = await getMPAccessToken(conta);

      const respMe = await fetch('https://api.mercadopago.com/users/me', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const dataMe = await respMe.json();
      if (!respMe.ok) {
        res.status(respMe.status).json({ ok: false, tipo: 'mp-balance-test', conta, etapa: 'users/me', status_mp: respMe.status, resposta: dataMe });
        return;
      }

      const userId = dataMe.id;
      const respSaldo = await fetch(`https://api.mercadopago.com/users/${userId}/mercadopago_account/balance`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const dataSaldo = await respSaldo.json();

      res.status(200).json({
        ok: respSaldo.ok,
        tipo: 'mp-balance-test',
        conta,
        user_id: userId,
        status_mp: respSaldo.status,
        resposta: dataSaldo,
      });
      return;
    }
    if (req.query.tipo === 'omie-contas-pagar-test') {
      // Primeiro teste da API de Contas a Pagar do Omie — endpoint
      // exploratório, seguindo o mesmo padrão empírico usado pro Mercado
      // Pago/Shopee (ver CLAUDE.md, seção "Saídas (Omie)"): confirmar o
      // formato real da resposta com dado de produção antes de escrever
      // lib/omieContasPagar.js definitivo. Os nomes exatos dos campos de
      // filtro (filtrar_por_data_de/ate) são os documentados pela Omie,
      // mas ainda não testados neste projeto.
      const conta = req.query.conta;
      if (!conta || !['ricapet', 'thapets'].includes(conta)) {
        res.status(400).json({ error: 'Use ?conta=ricapet ou ?conta=thapets' });
        return;
      }
      const prefix = `OMIE_${conta.toUpperCase()}`;
      const appKey = process.env[`${prefix}_APP_KEY`];
      const appSecret = process.env[`${prefix}_APP_SECRET`];
      if (!appKey || !appSecret) {
        res.status(400).json({ error: `Faltam variáveis de ambiente ${prefix}_APP_KEY / ${prefix}_APP_SECRET.` });
        return;
      }

      const fmtDataOmie = (d) => {
        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        return `${dd}/${mm}/${d.getFullYear()}`;
      };
      const hoje = new Date();
      const futuro = new Date(hoje.getTime() + 45 * 24 * 60 * 60 * 1000);

      // ?de=DD/MM/AAAA&ate=DD/MM/AAAA opcionais — janela default deu 0
      // registros, então dá pra testar um intervalo bem mais largo (ex.:
      // ?de=01/01/2024&ate=31/12/2026) pra descobrir se é falta de conta a
      // pagar cadastrada no período ou o filtro de data errado.
      const param = {
        pagina: Number(req.query.pagina) || 1,
        registros_por_pagina: 20,
        apenas_importado_api: 'N',
      };
      if (req.query.de || req.query.ate) {
        param.filtrar_por_data_de = req.query.de || fmtDataOmie(hoje);
        param.filtrar_por_data_ate = req.query.ate || fmtDataOmie(futuro);
      } else {
        param.filtrar_por_data_de = fmtDataOmie(hoje);
        param.filtrar_por_data_ate = fmtDataOmie(futuro);
      }

      const body = {
        call: 'ListarContasPagar',
        app_key: appKey,
        app_secret: appSecret,
        param: [param],
      };
      const resp = await fetch('https://app.omie.com/api/v1/financas/contapagar/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await resp.json();
      res.status(resp.status).json({
        ok: resp.ok,
        tipo: 'omie-contas-pagar-test',
        conta,
        status_http: resp.status,
        resposta: data,
      });
      return;
    }
    if (req.query.tipo === 'logmanager-test') {
      // modo=vendedor: testa a chave de vendedor (LOGMANAGER_SELLER_TOKEN,
      // Integrações → Canal "api" do LogManager). Essa API consulta UM envio
      // por vez (limite 10/min), então aqui só confere até 5 pedidos Flex
      // recentes pelo shipment_id do ML. Só leitura; devolve status/datas,
      // nunca nome, endereço ou documento de quem recebeu.
      if (req.query.modo === 'vendedor') {
        const tokenVend = (process.env.LOGMANAGER_SELLER_TOKEN || '').trim();
        if (!tokenVend) { res.status(400).json({ error: 'Falta a variável LOGMANAGER_SELLER_TOKEN na Vercel.' }); return; }
        const baseV = (process.env.LOGMANAGER_URL || 'https://app.logmanager.com.br').replace(/\/$/, '');
        const qtd = Math.min(Math.max(parseInt(req.query.qtd, 10) || 5, 1), 5);
        const desdeV = Date.now() - 3 * 86400000;
        const rsV = await getDb().execute({
          sql: "SELECT order_id, shipment_id, categoria, conta FROM historico_flex WHERE date_created_ts >= ? AND shipment_id IS NOT NULL AND (categoria IS NULL OR categoria != 'cancelado') ORDER BY date_created_ts DESC LIMIT ?",
          args: [desdeV, qtd],
        });
        const CAMPOS_SEGUROS = ['ref_logmanager_id', 'idVenda', 'idEnvio', 'status', 'substatus', 'processedAt', 'date_created', 'date_shipped', 'date_delivered', 'created_at', 'updated_at'];
        const resultados = [];
        for (const row of rsV.rows) {
          const id = String(row.shipment_id);
          const r = await fetch(`${baseV}/api/integrations/erp/shipment/${encodeURIComponent(id)}`, {
            headers: { Authorization: `Bearer ${tokenVend}`, Accept: 'application/json' },
          });
          const txt = await r.text();
          let data; try { data = JSON.parse(txt); } catch (_) { data = null; }
          const corpo = data && typeof data === 'object' ? (data.data && typeof data.data === 'object' ? data.data : data) : null;
          const resumo = {};
          if (corpo && !Array.isArray(corpo)) for (const c of CAMPOS_SEGUROS) if (corpo[c] !== undefined) resumo[c] = corpo[c];
          resultados.push({
            shipment_id: id, conta: row.conta, categoria_painel: row.categoria,
            status_http: r.status,
            campos_disponiveis: corpo && !Array.isArray(corpo) ? Object.keys(corpo) : null,
            resumo,
            mensagem: !r.ok ? (data && (data.message || data.error)) || txt.slice(0, 200) : undefined,
          });
        }
        res.status(200).json({
          tipo: 'logmanager-test', modo: 'vendedor',
          consultados: resultados.length,
          encontrados: resultados.filter(x => x.status_http === 200).length,
          resultados,
        });
        return;
      }
      // Teste SÓ LEITURA da API do LogManager (plataforma da Wakanda, que
      // coleta os pedidos Flex). Confere se o token de vendedor
      // (LOGMANAGER_TOKEN, menu Perfil do LogManager) lista as entregas e
      // quantas batem com historico_flex pelo número do envio do ML
      // (external_shipment_id = shipment_id). Não devolve nome, endereço
      // nem telefone de comprador — só contagens e ids.
      const token = process.env.LOGMANAGER_TOKEN;
      if (!token) { res.status(400).json({ error: 'Falta a variável LOGMANAGER_TOKEN na Vercel.' }); return; }
      const dias = Math.min(Math.max(parseInt(req.query.dias, 10) || 3, 1), 7);
      const diaSP = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(ms));
      const agora = Date.now();
      const startdate = diaSP(agora - (dias - 1) * 86400000);
      const enddate = diaSP(agora);
      const base = (process.env.LOGMANAGER_URL || 'https://app.logmanager.com.br').replace(/\/$/, '');
      const entregas = [];
      let total = null; let primeiraFalha = null;
      for (let page = 0; page < 10; page++) {
        const qs = new URLSearchParams({ page: String(page), per_page: '100', startdate, enddate });
        const r = await fetch(`${base}/api/v1/all_shipments?${qs}`, { headers: { token, Accept: 'application/json' } });
        const txt = await r.text();
        let data; try { data = JSON.parse(txt); } catch (_) { data = null; }
        if (!r.ok || !data) { primeiraFalha = { status_http: r.status, pagina: page, resposta: (data || txt.slice(0, 300)) }; break; }
        const lista = Array.isArray(data.data) ? data.data : [];
        total = data.total != null ? data.total : total;
        entregas.push(...lista);
        if (lista.length < 100) break;
      }
      const contar = (campo) => entregas.reduce((m, e) => { const k = e[campo] == null ? '(vazio)' : String(e[campo]); m[k] = (m[k] || 0) + 1; return m; }, {});
      const idsLm = new Set(entregas.map(e => e.external_shipment_id).filter(v => v != null).map(String));
      const db = getDb();
      const deTs = Date.parse(`${startdate}T00:00:00-03:00`) - 86400000;
      const rs = await db.execute({
        sql: 'SELECT order_id, shipment_id, categoria, conta FROM historico_flex WHERE date_created_ts >= ? AND date_created_ts < ?',
        args: [deTs, agora + 3600000],
      });
      const flex = rs.rows.filter(r => r.shipment_id && r.categoria !== 'cancelado');
      const idsFlex = new Set(flex.map(r => String(r.shipment_id)));
      const soFlex = flex.filter(r => !idsLm.has(String(r.shipment_id)));
      res.status(primeiraFalha && !entregas.length ? 502 : 200).json({
        ok: !primeiraFalha || entregas.length > 0,
        tipo: 'logmanager-test',
        periodo: { startdate, enddate },
        falha: primeiraFalha,
        logmanager: {
          total_informado: total,
          recebidas: entregas.length,
          por_status: contar('status'),
          por_canal: contar('channel'),
          campos_disponiveis: entregas[0] ? Object.keys(entregas[0]) : [],
          exemplo: entregas.slice(0, 3).map(e => ({
            shipment_id: e.shipment_id, external_shipment_id: e.external_shipment_id,
            external_order_id: e.external_order_id, status: e.status, substatus: e.substatus,
            date_created: e.date_created, date_shipped: e.date_shipped, date_delivered: e.date_delivered,
          })),
        },
        cruzamento_flex: {
          flex_no_periodo: flex.length,
          batem: flex.length - soFlex.length,
          so_no_painel: soFlex.length,
          so_no_logmanager: [...idsLm].filter(id => !idsFlex.has(id)).length,
          exemplo_so_no_painel: soFlex.slice(0, 10).map(r => ({ order_id: r.order_id, shipment_id: r.shipment_id, categoria: r.categoria, conta: r.conta })),
        },
      });
      return;
    }
    if (req.query.tipo === 'omie-cliente-test') {
      // Teste da API de Clientes/Fornecedores do Omie — usada por
      // lib/omieContasPagar.js (resolverNomeFornecedor) pra traduzir
      // codigo_cliente_fornecedor (vindo de Contas a Pagar) num nome
      // exibível. ?codigo= é obrigatório: pegue um codigo_cliente_fornecedor
      // real de uma resposta de omie-contas-pagar-test pra testar aqui.
      const conta = req.query.conta;
      if (!conta || !['ricapet', 'thapets'].includes(conta)) {
        res.status(400).json({ error: 'Use ?conta=ricapet ou ?conta=thapets' });
        return;
      }
      const codigo = req.query.codigo;
      if (!codigo) {
        res.status(400).json({ error: 'Use &codigo=<codigo_cliente_fornecedor>, pegue um valor real na resposta de omie-contas-pagar-test' });
        return;
      }
      const prefix = `OMIE_${conta.toUpperCase()}`;
      const appKey = process.env[`${prefix}_APP_KEY`];
      const appSecret = process.env[`${prefix}_APP_SECRET`];
      if (!appKey || !appSecret) {
        res.status(400).json({ error: `Faltam variáveis de ambiente ${prefix}_APP_KEY / ${prefix}_APP_SECRET.` });
        return;
      }
      const resp = await fetch('https://app.omie.com/api/v1/geral/clientes/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          call: 'ConsultarCliente',
          app_key: appKey,
          app_secret: appSecret,
          param: [{ codigo_cliente_omie: Number(codigo) }],
        }),
      });
      const data = await resp.json();
      res.status(resp.status).json({
        ok: resp.ok,
        tipo: 'omie-cliente-test',
        conta,
        codigo,
        status_http: resp.status,
        resposta: data,
      });
      return;
    }
    if (req.query.tipo === 'omie-contas-pagar-dia') {
      // Debug: acha TODO título (qualquer status, inclusive PAGO) cujo
      // data_vencimento bate com ?dia= (ou caia até ?janela= dias antes/
      // depois dele) — já com o nome do fornecedor resolvido, pra comparar
      // direto com o que a Omie mostra como "Vence hoje" na Movimentação
      // da Conta Corrente e achar títulos que somem da Projeção Financeira
      // sem motivo óbvio. ?dia=AAAA-MM-DD opcional, default hoje (fuso de
      // São Paulo). ?janela=N opcional (dias antes/depois, default 0 = só
      // o dia exato) — use se o título não aparecer nem com ?janela=0,
      // pra checar se a data_vencimento real está uns dias fora do que a
      // Omie mostra como "vence hoje".
      const conta = req.query.conta;
      if (!conta || !['ricapet', 'thapets'].includes(conta)) {
        res.status(400).json({ error: 'Use ?conta=ricapet ou ?conta=thapets' });
        return;
      }
      const dia = /^\d{4}-\d{2}-\d{2}$/.test(req.query.dia || '') ? req.query.dia : dataFusoLoja(new Date());
      const janela = req.query.janela;
      try {
        const resultado = await listarTitulosPorDia(conta, dia, janela);
        res.status(200).json({ ok: true, tipo: 'omie-contas-pagar-dia', conta, ...resultado });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
      return;
    }
    if (req.query.tipo === 'omie-extrato-test') {
      // Endpoint exploratório pra descobrir o schema real da API de
      // Movimentação/Extrato de Conta Corrente do Omie — precisamos dela
      // pra achar as transferências entre contas (ex. "Transf. ITAÚ
      // CORRENTE >> CARTÃO DE CRÉDITO - ITAÚ" na Ricapet, "Transf. BRADESCO
      // C/C >> American Express" na Thapets) que hoje NÃO aparecem em
      // Contas a Pagar: ListarContasPagar (lib/omieContasPagar.js) só cobre
      // títulos formais, transferência é lançamento de extrato/movimento
      // financeiro, API bem diferente. Mesmo padrão empírico já usado pra
      // Contas a Pagar (ver omie-contas-pagar-test acima): a documentação
      // pública do Omie não é confiável o bastante sozinha (já mordeu este
      // projeto antes com filtrar_por_data_de) — confirmar contra uma
      // resposta real antes de escrever lib/omieExtrato.js definitivo.
      // `?parte=` escolhe o que testar:
      //   contas     -> ListarContasCorrentes (geral/contacorrente/), pra
      //                 descobrir o nCodCC de cada conta bancária
      //                 cadastrada (precisa dele pra testar `extrato`
      //                 abaixo).
      //   movimentos -> ListarMovimentos (financas/mf/) — candidato A:
      //                 lançamentos/baixas de contas a pagar+receber+conta
      //                 corrente juntos, num único call.
      //   extrato    -> ListarExtrato (financas/extrato/) — candidato B:
      //                 extrato bancário + saldo de UMA conta corrente,
      //                 mais parecido com a tela "Movimentação da Conta
      //                 Corrente" que o dono do projeto está olhando
      //                 (precisa de &conta_corrente=<nCodCC>, pegue um
      //                 valor real na resposta de ?parte=contas).
      // Nenhum desses nomes de campo foi confirmado contra a documentação
      // oficial (inacessível pra pesquisa nesta sessão) — só triangulado
      // por busca. Devolve a resposta CRUA da Omie pra inspecionar; se um
      // nome de call/campo estiver errado, a própria Omie devolve o erro
      // (faultstring) e isso já é dado útil.
      const conta = req.query.conta;
      if (!conta || !['ricapet', 'thapets'].includes(conta)) {
        res.status(400).json({ error: 'Use ?conta=ricapet ou ?conta=thapets' });
        return;
      }
      let appKey, appSecret;
      try {
        ({ appKey, appSecret } = getOmieConfig(conta));
      } catch (err) {
        res.status(400).json({ error: err.message });
        return;
      }

      const parte = req.query.parte || 'contas';
      const fmtDataOmie = (d) => {
        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        return `${dd}/${mm}/${d.getFullYear()}`;
      };

      let url, body;
      if (parte === 'contas') {
        url = 'https://app.omie.com/api/v1/geral/contacorrente/';
        body = {
          call: 'ListarContasCorrentes',
          app_key: appKey,
          app_secret: appSecret,
          param: [{ pagina: Number(req.query.pagina) || 1, registros_por_pagina: 50, apenas_importado_api: 'N' }],
        };
      } else if (parte === 'movimentos') {
        url = 'https://app.omie.com/api/v1/financas/mf/';
        body = {
          call: 'ListarMovimentos',
          app_key: appKey,
          app_secret: appSecret,
          param: [{ nPagina: Number(req.query.pagina) || 1, nRegPorPagina: 20 }],
        };
      } else if (parte === 'extrato') {
        const nCodCC = req.query.conta_corrente;
        if (!nCodCC) {
          res.status(400).json({ error: 'Use &conta_corrente=<nCodCC>, pegue um valor real na resposta de ?parte=contas' });
          return;
        }
        const hoje = new Date();
        const passado = new Date(hoje.getTime() - 60 * 24 * 60 * 60 * 1000);
        url = 'https://app.omie.com/api/v1/financas/extrato/';
        body = {
          call: 'ListarExtrato',
          app_key: appKey,
          app_secret: appSecret,
          param: [{
            nCodCC: Number(nCodCC),
            dPeriodoInicial: req.query.de || fmtDataOmie(passado),
            dPeriodoFinal: req.query.ate || fmtDataOmie(hoje),
          }],
        };
      } else {
        res.status(400).json({ error: 'Use &parte=contas | movimentos | extrato' });
        return;
      }

      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await resp.json();
      res.status(resp.status).json({
        ok: resp.ok,
        tipo: 'omie-extrato-test',
        conta,
        parte,
        status_http: resp.status,
        requisicao: body.param[0],
        resposta: data,
      });
      return;
    }
    if (req.query.tipo === 'ml-client-ids') {
      res.status(200).json({
        ok: true, tipo: 'ml-client-ids',
        ricapet: process.env.ML_RICAPET_CLIENT_ID || null,
        thapets: process.env.ML_THAPETS_CLIENT_ID || null,
      });
      return;
    }
    if (req.query.tipo === 'ml-ads-test') return await debugMlAdsTest(req, res);
    if (req.query.tipo === 'ml-ads-varios-itens') {
      const conta = req.query.conta;
      if (!conta) { res.status(400).json({ error: 'Use ?conta=ricapet ou ?conta=thapets' }); return; }
      const { getMLAccessToken } = require('../lib/mlAuth');
      const { chamadaBruta } = require('../lib/mlAds');
      const accessToken = await getMLAccessToken(conta);

      // Anúncios reais dos produtos mais vendidos (Arranhador Adesivo),
      // pegos direto da TABELA_AUXILIAR — mais chance de estarem
      // anunciados de verdade do que um item aleatório.
      const itensPadrao = [
        'MLB5266670312', 'MLB4113207571', 'MLB4112797061', 'MLB5473940642',
        'MLB3959143795', 'MLB3960024607', 'MLB5267523998', 'MLB5266582944',
        'MLB3959131641', 'MLB3960028631', 'MLB3959960521', 'MLB5266714014',
      ];
      const itens = req.query.item_ids ? req.query.item_ids.split(',') : itensPadrao;

      const resultados = {};
      for (const itemId of itens) {
        const r = await chamadaBruta(`/advertising/product_ads/items/${itemId}`, accessToken, { 'Api-Version': '2' });
        resultados[itemId] = { status: r.status, corpo: r.status === 200 ? JSON.parse(r.body) : r.body };
      }

      res.status(200).json({ ok: true, tipo: 'ml-ads-varios-itens', conta, total_testados: itens.length, resultados });
      return;
    }
    if (req.query.tipo === 'ml-ads-raw') {
      const conta = req.query.conta;
      if (!conta) { res.status(400).json({ error: 'Use ?conta=ricapet ou ?conta=thapets' }); return; }
      const { getMLAccessToken } = require('../lib/mlAuth');
      const { buscarAdvertiserId, chamadaBruta } = require('../lib/mlAds');
      const accessToken = await getMLAccessToken(conta);
      const advertiserId = await buscarAdvertiserId(conta);

      const hoje = new Date();
      const ontem = new Date(hoje.getTime() - 24 * 60 * 60 * 1000);
      const seteDiasAtras = new Date(hoje.getTime() - 8 * 24 * 60 * 60 * 1000);
      const fmt = (d) => d.toISOString().slice(0, 10);
      const de = fmt(seteDiasAtras), ate = fmt(ontem);

      const tentativas = {
        campanhas_sem_query: await chamadaBruta(
          `/advertising/advertisers/${advertiserId}/product_ads/campaigns`, accessToken, { 'Api-Version': '2' }),
        campanhas_com_datas_sem_metrics: await chamadaBruta(
          `/advertising/advertisers/${advertiserId}/product_ads/campaigns?date_from=${de}&date_to=${ate}`, accessToken, { 'Api-Version': '2' }),
        campanhas_header_minusculo: await chamadaBruta(
          `/advertising/advertisers/${advertiserId}/product_ads/campaigns?date_from=${de}&date_to=${ate}&metrics=clicks,prints`, accessToken, { 'api-version': '2' }),
        campanhas_sem_header_versao: await chamadaBruta(
          `/advertising/advertisers/${advertiserId}/product_ads/campaigns?date_from=${de}&date_to=${ate}&metrics=clicks,prints`, accessToken, {}),
        items_sem_query: await chamadaBruta(
          `/advertising/advertisers/${advertiserId}/product_ads/items`, accessToken, { 'Api-Version': '2' }),
      };

      res.status(200).json({ ok: true, tipo: 'ml-ads-raw', conta, advertiser_id: advertiserId, periodo: { de, ate }, tentativas });
      return;
    }
    if (req.query.tipo === 'ml-claims') return await debugMlClaims(req, res);
    if (req.query.tipo === 'ml-claims-resumo') return await debugMlClaimsResumo(req, res);
    if (req.query.tipo === 'ml-shipment') return await debugMlShipment(req, res);
    if (req.query.tipo === 'ml-aguardando-substatus') return await debugMlAguardandoSubstatus(req, res);
    if (req.query.tipo === 'aguardando-resumo') return await debugAguardandoResumo(req, res);
    if (req.query.tipo === 'ml-recuperar-sem-shipment-id') return await debugMlRecuperarSemShipmentId(req, res);
    if (req.query.tipo === 'ml-order-raw') return await debugMlOrderRaw(req, res);
    if (req.query.tipo === 'lucro-amostra') return await debugLucroAmostra(req, res);
    if (req.query.tipo === 'flex-status') return await debugFlexStatus(req, res);
    if (req.query.tipo === 'ml-id-teste') return await debugMlIdTeste(req, res);
    if (req.query.tipo === 'historico-todos-row') return await debugHistoricoTodosRow(req, res);
    if (req.query.tipo === 'bipagem-por-order-id') return await debugBipagemPorOrderId(req, res);
    if (req.query.tipo === 'bipagem-do-dia') return await debugBipagemDoDia(req, res);
    if (req.query.tipo === 'atraso-semana') return await debugAtrasoSemana(req, res);
    if (req.query.tipo === 'reabrir-pedido') return await debugReabrirPedido(req, res);
    if (req.query.tipo === 'registrar-bipagem-diaria') return await debugRegistrarBipagemDiaria(req, res);
    if (req.query.tipo === 'apagar-bipagem-diaria-teste') return await debugApagarBipagemDiariaTeste(req, res);
    if (req.query.tipo === 'bipagem-cruzamento-teste') return await debugBipagemCruzamentoTeste(req, res);
    if (req.query.tipo === 'omie-pedido-teste') return await debugOmiePedidoTeste(req, res);
    if (req.query.tipo === 'backfill-prazo-shopee-todos') return await debugBackfillPrazoShopeeTodos(req, res);
    if (req.query.tipo === 'ml-sla') return await debugMlSla(req, res);
    if (req.query.tipo === 'shopee-returns') return await debugShopeeReturns(req, res);
    if (req.query.tipo === 'shopee-channels') return await debugShopeeChannels(req, res);
    if (req.query.tipo === 'shopee-orders-recentes') return await debugShopeeOrdersRecentes(req, res);
    if (req.query.tipo === 'shopee-escrow-test') return await debugShopeeEscrowTest(req, res);
    if (req.query.tipo === 'shopee-escrow-detail-test') return await debugShopeeEscrowDetailTest(req, res);
    if (req.query.tipo === 'shopee-wallet-test') return await debugShopeeWalletTest(req, res);
    if (req.query.tipo === 'shopee-saldo-debug') return await debugShopeeSaldoDebug(req, res);
    if (req.query.tipo === 'shopee-todos-status') return await debugShopeeTodosStatus(req, res);
    if (req.query.tipo === 'turbo-live-status') return await debugTurboLiveStatus(req, res);
    if (req.query.tipo === 'shopee-order-detail') return await debugShopeeOrderDetail(req, res);
    if (req.query.tipo === 'criar-tabelas') return await debugCriarTabelas(req, res);
    if (req.query.tipo === 'migrar-redis-turso') return await debugMigrarRedisTurso(req, res);
    if (req.query.tipo === 'corrigir-shipment-id') return await debugCorrigirShipmentId(req, res);
    if (req.query.tipo === 'adicionar-coluna-tipo') return await debugAdicionarColunaTipo(req, res);
    if (req.query.tipo === 'backup') return await debugBackup(req, res);
    if (req.query.tipo === 'importar-saldo-da-planilha') return await debugImportarSaldoDaPlanilha(req, res);
    if (req.query.tipo === 'completar-catalogo-faltante') return await debugCompletarCatalogoFaltante(req, res);
    if (req.query.tipo === 'corrigir-cor-arranhador-adesivo-bege') return await debugCorrigirCorArranhadorAdesivoBege(req, res);
    if (req.query.tipo === 'balanco-mensal') return await debugBalancoMensal(req, res);
    if (req.query.tipo === 'ponto-funcionarios') return await debugPontoFuncionarios(req, res);
    if (req.query.tipo === 'appmax-webhook') return await debugAppmaxWebhook(req, res);
    if (req.query.tipo === 'ponto-login') return await debugPontoLogin(req, res);
    if (req.query.tipo === 'ponto-validar-token') return await debugPontoValidarToken(req, res);
    if (req.query.tipo === 'log-evento-sessao') return await debugLogEventoSessao(req, res);
    if (req.query.tipo === 'portal-log-acesso') return await debugPortalLogAcesso(req, res);
    if (req.query.tipo === 'portal-trocar-token') return await debugPortalTrocarToken(req, res);
    if (req.query.tipo === 'ponto-bater') return await debugPontoBater(req, res);
    if (req.query.tipo === 'ponto-local') return await debugPontoLocal(req, res);
    if (req.query.tipo === 'ponto-historico') return await debugPontoHistorico(req, res);
    if (req.query.tipo === 'ponto-editar-proprio') return await debugPontoEditarProprio(req, res);
    if (req.query.tipo === 'ponto-solicitar-correcao') return await debugPontoSolicitarCorrecao(req, res);
    if (req.query.tipo === 'ponto-definir-admins') return await debugPontoDefinirAdmins(req, res);
    if (req.query.tipo === 'ponto-definir-super-admin') return await debugPontoDefinirSuperAdmin(req, res);
    if (req.query.tipo === 'acessos-conceder-portal-padrao') return await debugAcessosConcederPortalPadrao(req, res);
    if (req.query.tipo === 'acessos-sincronizar-admin-paginas') return await debugAcessosSincronizarAdminPaginas(req, res);
    if (req.query.tipo === 'ponto-admin-visao') return await debugPontoAdminVisao(req, res);
    if (req.query.tipo === 'ponto-admin-editar') return await debugPontoAdminEditar(req, res);
    if (req.query.tipo === 'ponto-admin-resolver') return await debugPontoAdminResolver(req, res);
    if (req.query.tipo === 'ponto-admin-abono') return await debugPontoAdminAbono(req, res);
    if (req.query.tipo === 'ponto-admin-feriado') return await debugPontoAdminFeriado(req, res);
    if (req.query.tipo === 'ponto-admin-empresa') return await debugPontoAdminEmpresa(req, res);
    if (req.query.tipo === 'ponto-admin-jornada') return await debugPontoAdminJornada(req, res);
    if (req.query.tipo === 'ponto-admin-integridade') return await debugPontoAdminIntegridade(req, res);
    if (req.query.tipo === 'ponto-admin-cpf') return await debugPontoAdminCpf(req, res);
    if (req.query.tipo === 'ponto-admin-afd') return await debugPontoAdminAFD(req, res);
    if (req.query.tipo === 'ponto-config-jornadas') return await debugPontoConfigJornadas(req, res);
    if (req.query.tipo === 'ponto-config-simular') return await debugPontoConfigSimular(req, res);
    if (req.query.tipo === 'ponto-config-empresa') return await debugPontoConfigEmpresa(req, res);
    if (req.query.tipo === 'ponto-reindexar-cadeia') return await debugPontoReindexarCadeia(req, res);
    if (req.query.tipo === 'ponto-relatorio') return await debugPontoRelatorio(req, res);
    if (req.query.tipo === 'ponto-cadastrar-funcionario') return await debugPontoCadastrarFuncionario(req, res);
    if (req.query.tipo === 'fechamento-enviar') return await debugFechamentoEnviar(req, res);
    res.status(400).json({ error: 'Use ?tipo=ml-claims, ?tipo=ml-claims-resumo, ?tipo=ml-shipment, ?tipo=ml-sla, ?tipo=shopee-returns, ?tipo=shopee-channels, ?tipo=criar-tabelas, ?tipo=migrar-redis-turso, ?tipo=corrigir-shipment-id ou ?tipo=adicionar-coluna-tipo' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
