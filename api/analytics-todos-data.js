// api/analytics-todos-data.js
// Lê o histórico geral (todos os pedidos, qualquer forma de entrega) e
// filtra por período, forma de entrega E estado ANTES de devolver ao
// navegador. Query params:
//   ?de=YYYY-MM-DD&ate=YYYY-MM-DD&forma_entrega=Mercado%20Envios%20Flex&estado=São%20Paulo
// forma_entrega/estado omitidos ou "todas"/"todos" = sem filtro.
//
// Migrado do Redis (ZSET+HASH) para Turso — a consulta por período agora é
// um SELECT direto com WHERE, sem precisar do padrão de score/paginação
// manual que o Redis exigia.
//
// ?visao=produtos devolve, em vez do histórico cru, a agregação mensal por
// produto (aba "Desempenho") — dividindo o mesmo arquivo/rota em vez de
// criar um endpoint novo, pra não estourar o limite de 12 Serverless
// Functions do plano Hobby da Vercel (mesmo motivo documentado em
// api/pendencias-ml.js).
//
// ?visao=bipagem devolve o dashboard de bipagem (public/bipagem.html) — lê
// bipagem_diaria (alimentada 1x/dia pelo checkout_bipagem.py local) e cruza
// com registros_ponto pra calcular produtividade (bipagens/hora trabalhada).
// Diferente das outras visões deste arquivo, exige sessão de admin
// (?sessao=...) porque expõe desempenho por funcionário — dado sensível,
// não do mesmo jeito que volume de vendas por SKU.

const { buscarPorPeriodo } = require('../lib/historicoTodos');
const { listarPorPeriodo: listarFlexPorPeriodo } = require('../lib/historicoFlex');
const { buscarProdutoPorSku } = require('../lib/tabelaProdutos');
const { getDb } = require('../lib/db');
const { obterAdminSessao } = require('../lib/pontoAuth');
const { dataFusoLoja, isoDeDiaHoraLoja, resolverMarcacoes } = require('../lib/registrosPonto');
const { kvGet, kvSet } = require('../lib/kv');
const { garantirTabelasBi, reagregarDias, hojeSaoPaulo, somarDias, pedidoCancelado } = require('../lib/biVendas');
const { IMPOSTO_PCT, garantirTabelaLucro, somarCustosDoFechamento } = require('../lib/lucroVenda');
const { lerMetasLucro } = require('../lib/lucroMetas');
const { lerConfigRelatorios, lerCustosSku, CONTAS: CONTAS_RELATORIOS } = require('../lib/relatoriosConfig');
const RelatoriosCalc = require('../public/assets/relatorios-calc.js');
const { CHAVE: CHAVE_CUSTOS_OMIE, custosOmieDoMes } = require('../lib/lucroOmie');
const { listarAnuncios, lerEstadoSync, garantirTabelaAnuncios } = require('../lib/anuncios');

const MES_LABELS_BASE = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

// Datas de "dia" e "mês" sempre no fuso de São Paulo, nunca no relógio do
// servidor (a Vercel roda em UTC: sem isso, pedido feito depois das 21h em
// Brasília caía no dia/mês seguinte -- issue #228). Mesmo offset fixo já
// usado em isoDeDiaHoraLoja (lib/registrosPonto.js); o Brasil não tem mais
// horário de verão desde 2019.
const OFFSET_LOJA = '-03:00';

function chaveMes(dataISO) {
  return dataFusoLoja(dataISO).slice(0, 7);
}

// Soma `delta` meses a uma chave "YYYY-MM".
function somarMeses(chaveMesStr, delta) {
  const [ano, mes] = chaveMesStr.split('-').map(Number);
  const total = ano * 12 + (mes - 1) + delta;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
}

function rotuloMes(chave) {
  const [ano, mes] = chave.split('-');
  return `${MES_LABELS_BASE[Number(mes) - 1]}/${ano}`;
}

// Gera a lista contígua de meses entre o primeiro e o último encontrado nos
// dados, preenchendo buracos — pra evolução mensal não pular meses sem venda.
function periodosContiguos(chaves) {
  if (!chaves.length) return [];
  const [anoIni, mesIni] = chaves[0].split('-').map(Number);
  const [anoFim, mesFim] = chaves[chaves.length - 1].split('-').map(Number);
  const resultado = [];
  let ano = anoIni;
  let mes = mesIni;
  while (ano < anoFim || (ano === anoFim && mes <= mesFim)) {
    resultado.push(`${ano}-${String(mes).padStart(2, '0')}`);
    mes++;
    if (mes > 12) { mes = 1; ano++; }
  }
  return resultado;
}

// Converte "YYYY-MM" em timestamp de início (dia 1, 00:00) ou fim (último
// dia, 23:59:59) do mês — usado pelo filtro de período (mês De/Até) da aba
// Desempenho.
function inicioDoMes(chaveMesStr) {
  return new Date(`${chaveMesStr}-01T00:00:00${OFFSET_LOJA}`).getTime();
}
function fimDoMes(chaveMesStr) {
  return inicioDoMes(somarMeses(chaveMesStr, 1)) - 1;
}

async function responderVisaoProdutos(req, res) {
  const meses = parseInt(req.query.meses, 10) || null;
  const mesDe = req.query.mes_de || null; // "YYYY-MM"
  const mesAte = req.query.mes_ate || null;

  let desdeTs = 0;
  let ateTs = Date.now();
  if (mesDe || mesAte) {
    if (mesDe) desdeTs = inicioDoMes(mesDe);
    if (mesAte) ateTs = fimDoMes(mesAte);
  } else if (meses) {
    desdeTs = inicioDoMes(somarMeses(chaveMes(new Date()), -(meses - 1)));
  }

  let pedidos = await buscarPorPeriodo(desdeTs, ateTs);

  // Filtros de marketplace/conta — mesmo espírito do forma_entrega/estado
  // já usado no modo padrão desta rota (filtra a lista já buscada, em vez
  // de mudar a query no banco).
  const marketplaceFiltro = req.query.marketplace;
  const contaFiltro = req.query.conta;
  if (marketplaceFiltro && marketplaceFiltro !== 'todos') {
    pedidos = pedidos.filter((p) => p.marketplace === marketplaceFiltro);
  }
  if (contaFiltro && contaFiltro !== 'todos') {
    pedidos = pedidos.filter((p) => p.conta === contaFiltro);
  }

  const produtos = {}; // nome -> { totalVendas, totalUnidades, porMes: {mes:{vendas,unidades}}, variacoes: {chave:{cor,tamanho,vendas,unidades}} }
  const mesesEncontrados = new Set();
  let itensSemPreco = 0;
  let itensSemMapeamento = 0;
  let itensTotal = 0;

  for (const pedido of pedidos) {
    if (!pedido.date_created || !Array.isArray(pedido.itens) || pedido.itens.length === 0) continue;
    const mes = chaveMes(pedido.date_created);
    mesesEncontrados.add(mes);

    for (const item of pedido.itens) {
      itensTotal++;
      const quantidade = Number(item.quantidade) || 0;
      const info = buscarProdutoPorSku(item.sku);
      if (info.produto === 'Não mapeado') itensSemMapeamento++;

      const temPreco = typeof item.valor_unitario === 'number';
      if (!temPreco) itensSemPreco++;
      const vendas = temPreco ? item.valor_unitario * quantidade : 0;

      if (!produtos[info.produto]) {
        produtos[info.produto] = { totalVendas: 0, totalUnidades: 0, porMes: {}, variacoes: {} };
      }
      const p = produtos[info.produto];
      p.totalVendas += vendas;
      p.totalUnidades += quantidade;
      if (!p.porMes[mes]) p.porMes[mes] = { vendas: 0, unidades: 0 };
      p.porMes[mes].vendas += vendas;
      p.porMes[mes].unidades += quantidade;

      const chaveVar = `${info.cor}|${info.tamanho}`;
      if (!p.variacoes[chaveVar]) p.variacoes[chaveVar] = { cor: info.cor, tamanho: info.tamanho, vendas: 0, unidades: 0 };
      p.variacoes[chaveVar].vendas += vendas;
      p.variacoes[chaveVar].unidades += quantidade;
    }
  }

  const periodos = periodosContiguos([...mesesEncontrados].sort());
  const mesLabels = {};
  periodos.forEach((m) => { mesLabels[m] = rotuloMes(m); });

  const produtosSaida = Object.entries(produtos)
    .map(([nome, p]) => ({
      nome,
      total_vendas: Math.round(p.totalVendas * 100) / 100,
      total_unidades: p.totalUnidades,
      por_mes: p.porMes,
      variacoes: Object.values(p.variacoes),
    }))
    .sort((a, b) => b.total_vendas - a.total_vendas);

  res.status(200).json({
    periodos,
    mes_labels: mesLabels,
    produtos: produtosSaida,
    meta: {
      total_pedidos: pedidos.length,
      itens_total: itensTotal,
      itens_sem_preco: itensSemPreco,
      itens_sem_mapeamento: itensSemMapeamento,
      cobertura_preco_pct: itensTotal ? Math.round(((itensTotal - itensSemPreco) / itensTotal) * 1000) / 10 : 0,
    },
  });
}

function calcularIntervaloPadrao() {
  const agora = new Date();
  return { de: new Date(inicioDoMes(chaveMes(agora))), ate: agora };
}

function parseData(valor, horaPadrao) {
  if (!valor) return null;
  // Se já vier com hora embutida (ex: "2026-07-16T11:58:00.000Z"), é uma
  // janela rolante (como "últimas 24 horas") — usa exatamente como veio,
  // sem arredondar para início/fim do dia.
  if (valor.includes('T')) return new Date(valor);
  // Caso contrário, é só uma data (YYYY-MM-DD) — comportamento original,
  // dia inteiro (00:00:00 até 23:59:59).
  return new Date(valor + horaPadrao + OFFSET_LOJA);
}

function parseIntervalo(query) {
  if (!query.de && !query.ate) return calcularIntervaloPadrao();
  const de = parseData(query.de, 'T00:00:00') || new Date(0);
  const ate = parseData(query.ate, 'T23:59:59') || new Date();
  return { de, ate };
}

// Dashboard de bipagem (public/bipagem.html). Um SELECT por período (índice
// em `data`... na prática filtramos por bipado_em_ts, que já vem em epoch
// pronto pra isso, ver comentário no schema) + agregação em JS — mesmo
// espírito "CPU quase zero" de api/dashboard-data.js, nada de loop de rede.
// "  Vitória  Lima" -> "vitoria lima": sem acento, minúsculo, espaços únicos.
function normalizarNomePessoa(nome) {
  return String(nome || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

async function responderVisaoBipagem(req, res) {
  const db = getDb();
  const resultadoSessao = await obterAdminSessao(req.query.sessao, db, 'bipagem');
  if (resultadoSessao.erro) { res.status(resultadoSessao.status).json({ error: resultadoSessao.erro }); return; }

  // ?data= (compat, 1 dia só) ou ?de=&ate= (período) -- "Ver histórico
  // completo" no frontend manda de=2020-01-01, bem antes de existir
  // qualquer registro, pra trazer tudo que já foi bipado.
  const ehData = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const hoje = dataFusoLoja(new Date());
  const dataUnica = ehData(req.query.data) ? req.query.data : null;
  const de = ehData(req.query.de) ? req.query.de : (dataUnica || hoje);
  const ate = ehData(req.query.ate) ? req.query.ate : (dataUnica || hoje);

  const inicioIso = isoDeDiaHoraLoja(de, '00:00');
  const fimIso = isoDeDiaHoraLoja(ate, '23:59');
  const inicioTs = Math.floor(new Date(inicioIso).getTime() / 1000);
  const fimTs = Math.floor(new Date(fimIso).getTime() / 1000) + 59;

  const rsPeriodo = await db.execute({
    sql: `SELECT empresa, data, hora, cliente, n_id_pedido, order_id_resolvido, marketplace_resolvido, tipo_envio, bipado_por, marcado_manualmente, bipado_em_ts
          FROM bipagem_diaria WHERE bipado_em_ts BETWEEN ? AND ? ORDER BY bipado_em_ts`,
    args: [inicioTs, fimTs],
  });

  const pedidos = rsPeriodo.rows;

  // Total de pedidos do período (qualquer marketplace/empresa, todo pedido
  // que efetivamente precisa ser despachado -- exclui só cancelado), pra
  // comparar contra o total já bipado (gráfico "Cobertura da expedição" em
  // bipagem-v2.html). date_created_ts em historico_todos é epoch em
  // MILISSEGUNDOS (ver lib/historicoTodos.js), diferente de bipado_em_ts
  // em bipagem_diaria (SEGUNDOS, usado no SELECT acima) -- por isso usa
  // inicioIso/fimIso direto em vez de inicioTs/fimTs.
  // Exclui também Full/fulfillment (ML e Shopee): esses pedidos saem do
  // centro de distribuição do próprio marketplace, nunca passam pelo galpão
  // e por isso nunca são bipados -- contá-los no denominador derrubava a
  // "Cobertura" sem ser falha da expedição. Mesmo critério de
  // listarMlAguardando (lib/historicoTodos.js).
  const rsTotalPedidos = await db.execute({
    sql: `SELECT COUNT(*) AS total FROM historico_todos
          WHERE date_created_ts BETWEEN ? AND ? AND (cancelado IS NULL OR cancelado = 0)
            AND (forma_entrega IS NULL OR LOWER(forma_entrega) NOT LIKE '%full%')`,
    args: [new Date(inicioIso).getTime(), new Date(fimIso).getTime()],
  });
  const totalPedidosPeriodo = Number(rsTotalPedidos.rows[0].total) || 0;

  // Cruza com historico_todos pra saber quais desses pedidos bipados
  // acabaram devolvidos OU reclamados (campos `devolvido`/`reclamado`,
  // atualizados por um processo separado em api/collect.js quando a
  // devolução/reclamação é detectada no ML/Shopee — pode acontecer bem
  // depois da bipagem, por isso a busca aqui NÃO filtra por data, só pelo
  // order_id). Junção por order_id_resolvido = order_id — n_id_pedido
  // (código interno da Omie) NUNCA bate com order_id de nenhum marketplace,
  // confirmado empiricamente (ver CLAUDE.md e lib/bipagemResolver.js pra
  // cadeia completa de tradução via Omie/ML). order_id_resolvido só existe
  // depois que alguém clica "Resolver pendentes" em bipagem.html — até lá,
  // esses pedidos ficam de fora do cruzamento (contam em `nao_localizados`,
  // não é bug). Reclamação (claim de mediação/disputa que NUNCA virou
  // devolução física, ver lib/mlClaims.js) é exclusiva de devolução no mesmo
  // pedido — marcarDevolucao (lib/historicoTodos.js) zera os campos de
  // reclamação assim que o claim "gradua" pra devolução de verdade.
  const idsPedidosUnicos = [...new Set(pedidos.map((p) => String(p.order_id_resolvido || '').trim()).filter(Boolean))];
  const devolucaoPorPedido = new Map(); // order_id -> { devolvido, status, motivo }
  const reclamacaoPorPedido = new Map(); // order_id -> { reclamado, status, motivo, tipo }
  const TAMANHO_LOTE = 300;
  for (let i = 0; i < idsPedidosUnicos.length; i += TAMANHO_LOTE) {
    const lote = idsPedidosUnicos.slice(i, i + TAMANHO_LOTE);
    const placeholders = lote.map(() => '?').join(',');
    const rsCruzamento = await db.execute({
      sql: `SELECT order_id, devolvido, devolucao_status, devolucao_reason_id,
                   reclamado, reclamacao_status, reclamacao_motivo, reclamacao_tipo
            FROM historico_todos WHERE order_id IN (${placeholders})`,
      args: lote,
    });
    rsCruzamento.rows.forEach((r) => {
      devolucaoPorPedido.set(String(r.order_id), {
        devolvido: r.devolvido === 1,
        status: r.devolucao_status || null,
        motivo: r.devolucao_reason_id || null,
      });
      reclamacaoPorPedido.set(String(r.order_id), {
        reclamado: r.reclamado === 1,
        status: r.reclamacao_status || null,
        motivo: r.reclamacao_motivo || null,
        tipo: r.reclamacao_tipo || null,
      });
    });
  }

  // Tendência diária vem do mesmo resultado acima (agrupado por dia), sem
  // precisar de uma segunda consulta -- o período já é o que o usuário
  // escolheu, não uma janela "últimos N dias" separada como antes.
  const porDia = new Map();
  pedidos.forEach((r) => {
    if (r.bipado_em_ts == null) return;
    const chave = dataFusoLoja(new Date(r.bipado_em_ts * 1000));
    porDia.set(chave, (porDia.get(chave) || 0) + 1);
  });

  const porOperadorMapa = new Map();
  const porEmpresa = {};
  const porTipo = {};
  const porHora = Array.from({ length: 24 }, () => 0);
  let manuais = 0;
  let localizadosTotal = 0;
  let devolvidosTotal = 0;
  const devolucoesDetalhadas = [];
  const reclamacoesDetalhadas = [];

  pedidos.forEach((p) => {
    const nome = p.bipado_por || '(não identificado)';
    if (!porOperadorMapa.has(nome)) {
      porOperadorMapa.set(nome, { nome, total: 0, ricapet: 0, thapets: 0, flex: 0, turbo: 0, outros: 0, manual: 0, localizados: 0, devolvidos: 0 });
    }
    const op = porOperadorMapa.get(nome);
    op.total++;
    if (p.empresa === 'Ricapet') op.ricapet++;
    else if (p.empresa === 'Thapets') op.thapets++;

    const tipo = String(p.tipo_envio || '').toLowerCase();
    if (tipo === 'flex') op.flex++;
    else if (tipo === 'turbo') op.turbo++;
    else op.outros++;

    if (p.marcado_manualmente) { op.manual++; manuais++; }

    const idResolvido = String(p.order_id_resolvido || '').trim();
    const devolucao = devolucaoPorPedido.get(idResolvido);
    if (devolucao !== undefined) {
      op.localizados++;
      localizadosTotal++;
      if (devolucao.devolvido) {
        op.devolvidos++;
        devolvidosTotal++;
        devolucoesDetalhadas.push({
          data: p.data, hora: p.hora, empresa: p.empresa, cliente: p.cliente,
          n_id_pedido: p.n_id_pedido, order_id: p.order_id_resolvido, tipo_envio: p.tipo_envio,
          bipado_por: p.bipado_por || '(não identificado)', marcado_manualmente: !!p.marcado_manualmente,
          devolucao_status: devolucao.status, devolucao_motivo: devolucao.motivo,
        });
      }
    }

    const reclamacao = reclamacaoPorPedido.get(idResolvido);
    if (reclamacao !== undefined && reclamacao.reclamado) {
      reclamacoesDetalhadas.push({
        data: p.data, hora: p.hora, empresa: p.empresa, cliente: p.cliente,
        n_id_pedido: p.n_id_pedido, order_id: p.order_id_resolvido, tipo_envio: p.tipo_envio,
        bipado_por: p.bipado_por || '(não identificado)', marcado_manualmente: !!p.marcado_manualmente,
        reclamacao_status: reclamacao.status, reclamacao_motivo: reclamacao.motivo, reclamacao_tipo: reclamacao.tipo,
      });
    }

    porEmpresa[p.empresa] = (porEmpresa[p.empresa] || 0) + 1;
    porTipo[p.tipo_envio || 'Outros'] = (porTipo[p.tipo_envio || 'Outros'] || 0) + 1;
    if (p.hora) {
      const h = parseInt(String(p.hora).split(':')[0], 10);
      if (h >= 0 && h < 24) porHora[h]++;
    }
  });

  // Cruza com o Ponto: pra cada operador identificado (bipado_por casa com
  // funcionarios.nome, ignorando acento, maiúscula e espaço repetido -- antes
  // "Vitoria" na bipagem e "Vitória" no Ponto, ou um espaço a mais, faziam o
  // operador ficar sem ritmo sem nenhum aviso; issue #231), soma o tempo
  // trabalhado no período e calcula bipagens/hora trabalhada. Quem continua
  // sem casar sai com funcionario_id null (a tela avisa).
  const nomesOperadores = [...porOperadorMapa.keys()].filter((n) => n !== '(não identificado)');
  const funcionariosPorNome = new Map();
  if (nomesOperadores.length) {
    const rsFunc = await db.execute('SELECT id, nome FROM funcionarios WHERE ativo = 1');
    rsFunc.rows.forEach((f) => funcionariosPorNome.set(normalizarNomePessoa(f.nome), f));
  }

  const operadores = [];
  for (const op of porOperadorMapa.values()) {
    const func = funcionariosPorNome.get(normalizarNomePessoa(op.nome));
    let minutosTrabalhados = null;
    let turnoEmAndamento = false;
    if (func) {
      const rsReg = await db.execute({
        sql: `SELECT tipo, registrado_em, origem, ref_nsr, nsr, motivo, editado_por, editado_em, metodo_validacao
              FROM registros_ponto
              WHERE funcionario_id = ? AND registrado_em >= ? AND registrado_em <= ?`,
        args: [func.id, inicioIso, fimIso],
      });
      const marcacoes = resolverMarcacoes(rsReg.rows);
      let ms = 0;
      let aberto = null;
      marcacoes.forEach((m) => {
        if (m.tipo === 'entrada') aberto = new Date(m.registrado_em);
        else if (aberto) { ms += new Date(m.registrado_em) - aberto; aberto = null; }
      });
      // Turno ainda em andamento (entrada de HOJE sem saída): conta até agora.
      // Sem isso, olhando "hoje" durante o expediente, quem só bateu a
      // entrada ficava sem ritmo e quem voltou do almoço tinha o ritmo
      // inflado (todas as bipagens do dia ÷ só as horas da manhã). Entrada
      // aberta de dia anterior (esqueceu de bater a saída) continua ignorada.
      if (aberto && dataFusoLoja(aberto) === hoje) {
        const agora = new Date();
        if (agora > aberto) ms += agora - aberto;
        turnoEmAndamento = true;
      }
      minutosTrabalhados = Math.round(ms / 60000);
    }
    operadores.push({
      ...op,
      funcionario_id: func ? func.id : null,
      minutos_trabalhados: minutosTrabalhados,
      turno_em_andamento: turnoEmAndamento,
      bipagens_por_hora: minutosTrabalhados > 0 ? Number((op.total / (minutosTrabalhados / 60)).toFixed(2)) : null,
      taxa_devolucao: op.localizados > 0 ? Number(((op.devolvidos / op.localizados) * 100).toFixed(1)) : null,
    });
  }
  operadores.sort((a, b) => b.total - a.total);

  // Pedidos enviados ao frontend levam junto o resultado do cruzamento com
  // historico_todos (localizado/devolvido/status/motivo) que já foi
  // calculado acima -- é o que permite ao filtro por nome/pedido/data/tipo/
  // plataforma (bipagem.html) recalcular TODO o painel (KPIs, gráficos,
  // tabelas) no cliente sem precisar de uma chamada nova ao servidor a cada
  // filtro (mesmo espírito "CPU quase zero" do resto do arquivo).
  const pedidosParaFrontend = pedidos.map((p) => {
    const idResolvido = String(p.order_id_resolvido || '').trim();
    const devolucao = devolucaoPorPedido.get(idResolvido);
    const reclamacao = reclamacaoPorPedido.get(idResolvido);
    return {
      empresa: p.empresa, data: p.data, hora: p.hora, cliente: p.cliente,
      n_id_pedido: p.n_id_pedido, order_id_resolvido: p.order_id_resolvido,
      marketplace_resolvido: p.marketplace_resolvido, tipo_envio: p.tipo_envio,
      bipado_por: p.bipado_por, marcado_manualmente: !!p.marcado_manualmente,
      bipado_em_ts: p.bipado_em_ts,
      localizado: devolucao !== undefined,
      devolvido: !!(devolucao && devolucao.devolvido),
      devolucao_status: devolucao ? devolucao.status : null,
      devolucao_motivo: devolucao ? devolucao.motivo : null,
      reclamado: !!(reclamacao && reclamacao.reclamado),
      reclamacao_status: reclamacao ? reclamacao.status : null,
      reclamacao_motivo: reclamacao ? reclamacao.motivo : null,
      reclamacao_tipo: reclamacao ? reclamacao.tipo : null,
    };
  });

  res.status(200).json({
    ok: true,
    tipo: 'bipagem-dashboard',
    de,
    ate,
    total: pedidos.length,
    total_pedidos_periodo: totalPedidosPeriodo,
    manuais,
    localizados_total: localizadosTotal,
    devolvidos_total: devolvidosTotal,
    nao_localizados: pedidos.length - localizadosTotal,
    nao_resolvidos: pedidos.filter((p) => p.n_id_pedido && !p.order_id_resolvido).length,
    por_empresa: porEmpresa,
    por_tipo: porTipo,
    por_hora: porHora,
    operadores,
    pedidos: pedidosParaFrontend,
    devolucoes: devolucoesDetalhadas.sort((a, b) => (b.data + b.hora).localeCompare(a.data + a.hora)),
    reclamacoes: reclamacoesDetalhadas.sort((a, b) => (b.data + b.hora).localeCompare(a.data + a.hora)),
    tendencia: [...porDia.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([data, total]) => ({ data, total })),
  });
}


// ---------------------------------------------------------------------------
// BI Estratégico (public/bi.html) — lê SÓ as tabelas pré-agregadas de
// lib/biVendas.js (nunca historico_todos direto). Sessão de admin com a
// página 'bi' liberada (super_admin sempre passa).
//   GET ?visao=bi&sessao=&de=&ate=&cmp_de=&cmp_ate=&marketplace=&conta=
//   POST ?visao=bi&acao=reprocessar&sessao=&de=&ate=  (só super_admin) —
//     reagrega um intervalo de dias a partir de historico_todos; processa no
//     máximo DIAS_POR_CHAMADA_REPROC dias por chamada e devolve `proximo_de`
//     para a tela continuar em loop (cabe no tempo de função da Vercel).
// Toda a matemática da metodologia (Curva ABC, participação, comparativos)
// é feita no navegador sobre estes totais — aqui só soma.
// ---------------------------------------------------------------------------
const DIAS_POR_CHAMADA_REPROC = 31;
const ehDia = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

async function responderVisaoBi(req, res) {
  const db = getDb();
  // A tela Produtos vendidos tem permissão própria (Ricardo, 28/12/2026:
  // acesso para ele e o Nivaldo); quem tem o BI também vê.
  let sessao = await obterAdminSessao(req.query.sessao, db, req.query.acao === 'serie' ? 'produtos-vendidos' : 'bi');
  if (sessao.erro && sessao.status === 403 && req.query.acao === 'serie') sessao = await obterAdminSessao(req.query.sessao, db, 'bi');
  if (sessao.erro) { res.status(sessao.status).json({ error: sessao.erro }); return; }
  await garantirTabelasBi(db);

  if (req.query.acao === 'reprocessar') {
    if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST.' }); return; }
    if (!sessao.superAdmin) { res.status(403).json({ error: 'Só o Ricardo pode reprocessar o histórico.' }); return; }
    const de = req.query.de; const ateFinal = req.query.ate;
    if (!ehDia(de) || !ehDia(ateFinal) || de > ateFinal) { res.status(400).json({ error: 'Informe de e ate no formato AAAA-MM-DD (de <= ate).' }); return; }
    const ateLote = [somarDias(de, DIAS_POR_CHAMADA_REPROC - 1), ateFinal].sort()[0];
    const r = await reagregarDias(de, ateLote, db);
    const proximo = ateLote < ateFinal ? somarDias(ateLote, 1) : null;
    if (!proximo) await kvSet('entrega_turbo:bi_ultimo_reprocessamento', { de: req.query.inicio || de, ate: ateFinal, em: new Date().toISOString(), por: sessao.funcionario && sessao.funcionario.nome });
    res.status(200).json({ ok: true, ...r, proximo_de: proximo });
    return;
  }

  // Tela "Produtos vendidos" (public/produtos-vendidos.html, Ricardo,
  // 28/12/2026): unidades e valor por dia ou por mês, por produto. Só lê
  // bi_vendas_dia (pré-agregado, filtro por dia, que é chave da tabela).
  // Valor = faturamento válido (bruto − cancelado − devolvido com reembolso),
  // mesma regra do BI; unidades idem.
  if (req.query.acao === 'serie') {
    const hojeS = hojeSaoPaulo();
    const ateS = ehDia(req.query.ate) ? req.query.ate : hojeS;
    const deS = ehDia(req.query.de) ? req.query.de : ateS.slice(0, 8) + '01';
    if (deS > ateS || somarDias(deS, 731) < ateS) { res.status(400).json({ error: 'Escolha um período de até 2 anos.' }); return; }
    const porMes = req.query.agrupar === 'mes';
    const fs = []; const fa = [];
    if (req.query.marketplace && req.query.marketplace !== 'todos') { fs.push('marketplace = ?'); fa.push(req.query.marketplace); }
    if (req.query.conta && req.query.conta !== 'todos') { fs.push('conta = ?'); fa.push(req.query.conta); }
    const rs = await db.execute({
      sql: `SELECT ${porMes ? 'substr(dia, 1, 7)' : 'dia'} AS k, sku, MAX(titulo) AS titulo,
                   SUM(unidades - unid_cancel - unid_devol) AS un, SUM(fat_bruto - fat_cancel - fat_devol) AS fat
            FROM bi_vendas_dia WHERE dia >= ? AND dia <= ?${fs.length ? ' AND ' + fs.join(' AND ') : ''}
            GROUP BY k, sku`,
      args: [deS, ateS, ...fa],
    });
    // Junta por produto (SKU → produto pela tabela atual) e por produto ×
    // cor × tamanho, para o detalhe.
    const serie = new Map(); const itens = new Map();
    for (const r of rs.rows) {
      const un = Number(r.un) || 0; const fat = Number(r.fat) || 0;
      if (!un && !fat) continue;
      const info = buscarProdutoPorSku(r.sku);
      const mapeado = info.produto && info.produto !== 'Não mapeado';
      const produto = mapeado ? info.produto : (r.titulo || r.sku || 'Sem SKU');
      const chS = `${r.k}|${produto}`;
      const a = serie.get(chS) || { k: r.k, produto, un: 0, fat: 0 }; a.un += un; a.fat += fat; serie.set(chS, a);
      const variacao = mapeado ? [info.cor, info.tamanho].filter((x) => x && x !== '-').join(' · ') : '';
      const chI = `${produto}|${variacao}`;
      const b = itens.get(chI) || { produto, variacao, skus: [], un: 0, fat: 0 };
      if (r.sku && !b.skus.includes(r.sku)) b.skus.push(r.sku);
      b.un += un; b.fat += fat; itens.set(chI, b);
    }
    const r2 = (v) => Math.round(v * 100) / 100;
    const cob = await db.execute('SELECT MIN(dia) AS primeiro_dia, MAX(dia) AS ultimo_dia FROM bi_pedidos_dia');
    const agreg = await kvGet('entrega_turbo:bi_ultima_agregacao');
    res.status(200).json({
      ok: true, periodo: { de: deS, ate: ateS }, agrupar: porMes ? 'mes' : 'dia',
      serie: [...serie.values()].map((x) => ({ ...x, fat: r2(x.fat) })),
      itens: [...itens.values()].map((x) => ({ ...x, fat: r2(x.fat) })),
      cobertura: { primeiro_dia: cob.rows[0] ? cob.rows[0].primeiro_dia : null, ultimo_dia: cob.rows[0] ? cob.rows[0].ultimo_dia : null },
      agregacao_bi: (agreg && agreg.em) || null,
      pode_reprocessar: !!sessao.superAdmin,
    });
    return;
  }

  const hoje = hojeSaoPaulo();
  const ate = ehDia(req.query.ate) ? req.query.ate : hoje;
  const de = ehDia(req.query.de) ? req.query.de : somarDias(ate, -364);
  const cmpDe = ehDia(req.query.cmp_de) ? req.query.cmp_de : null;
  const cmpAte = ehDia(req.query.cmp_ate) ? req.query.cmp_ate : null;
  if (de > ate || (cmpDe && cmpAte && cmpDe > cmpAte)) { res.status(400).json({ error: 'Período inválido.' }); return; }

  const filtros = []; const argsFiltro = [];
  const mk = req.query.marketplace; const conta = req.query.conta;
  if (mk && mk !== 'todos') { filtros.push('marketplace = ?'); argsFiltro.push(mk); }
  if (conta && conta !== 'todos') { filtros.push('conta = ?'); argsFiltro.push(conta); }
  const extra = filtros.length ? ' AND ' + filtros.join(' AND ') : '';

  // Período atual e de comparação numa leitura só (CASE separa os dois).
  const temCmp = !!(cmpDe && cmpAte);
  const faixa = temCmp ? '((dia >= ? AND dia <= ?) OR (dia >= ? AND dia <= ?))' : '(dia >= ? AND dia <= ?)';
  const argsFaixa = temCmp ? [de, ate, cmpDe, cmpAte] : [de, ate];
  const somas = `SUM(unidades) AS unidades, SUM(fat_bruto) AS fat_bruto, SUM(unid_cancel) AS unid_cancel, SUM(fat_cancel) AS fat_cancel,
                 SUM(unid_devol) AS unid_devol, SUM(fat_devol) AS fat_devol, SUM(itens_sem_preco) AS itens_sem_preco, MAX(titulo) AS titulo`;
  const rsSku = await db.execute({
    sql: `SELECT CASE WHEN dia >= ? AND dia <= ? THEN 'a' ELSE 'c' END AS per, marketplace, conta, sku, ${somas}
          FROM bi_vendas_dia WHERE ${faixa}${extra} GROUP BY per, marketplace, conta, sku`,
    args: [de, ate, ...argsFaixa, ...argsFiltro],
  });
  const linhas = rsSku.rows.map((r) => {
    const info = buscarProdutoPorSku(r.sku);
    return {
      per: r.per, marketplace: r.marketplace, conta: r.conta, sku: r.sku || '', titulo: r.titulo || null,
      produto: info.produto, cor: info.cor, tamanho: info.tamanho, custo: info.custo,
      unidades: Number(r.unidades) || 0, fat_bruto: Number(r.fat_bruto) || 0,
      unid_cancel: Number(r.unid_cancel) || 0, fat_cancel: Number(r.fat_cancel) || 0,
      unid_devol: Number(r.unid_devol) || 0, fat_devol: Number(r.fat_devol) || 0,
      itens_sem_preco: Number(r.itens_sem_preco) || 0,
    };
  });

  const rsPed = await db.execute({
    sql: `SELECT CASE WHEN dia >= ? AND dia <= ? THEN 'a' ELSE 'c' END AS per, marketplace, conta,
                 SUM(pedidos) AS pedidos, SUM(valor_pedidos) AS valor_pedidos, SUM(ped_cancel) AS ped_cancel, SUM(valor_cancel) AS valor_cancel,
                 SUM(ped_devol) AS ped_devol, SUM(valor_devol) AS valor_devol, SUM(ped_sem_itens) AS ped_sem_itens
          FROM bi_pedidos_dia WHERE ${faixa}${extra} GROUP BY per, marketplace, conta`,
    args: [de, ate, ...argsFaixa, ...argsFiltro],
  });

  // Evolução mensal: do início do período de comparação (ou do atual) até o fim.
  const inicioSerie = [de, cmpDe || de].sort()[0];
  const rsMes = await db.execute({
    sql: `SELECT substr(dia, 1, 7) AS mes, marketplace, conta, SUM(unidades) AS unidades, SUM(fat_bruto) AS fat_bruto,
                 SUM(fat_cancel) AS fat_cancel, SUM(fat_devol) AS fat_devol
          FROM bi_vendas_dia WHERE dia >= ? AND dia <= ?${extra} GROUP BY mes, marketplace, conta ORDER BY mes`,
    args: [inicioSerie, ate, ...argsFiltro],
  });

  // Cobertura do histórico por canal/conta (sem filtro de período).
  const rsCob = await db.execute('SELECT marketplace, conta, MIN(dia) AS primeiro_dia, MAX(dia) AS ultimo_dia, COUNT(*) AS dias FROM bi_pedidos_dia GROUP BY marketplace, conta');

  const [ml, shopee, agreg, reproc] = await Promise.all([
    kvGet('entrega_turbo:ultima_coleta_ml_todos'), kvGet('entrega_turbo:ultima_coleta_shopee_todos'),
    kvGet('entrega_turbo:bi_ultima_agregacao'), kvGet('entrega_turbo:bi_ultimo_reprocessamento'),
  ]);

  const num = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v]));
  res.status(200).json({
    ok: true,
    periodo: { de, ate }, comparacao: temCmp ? { de: cmpDe, ate: cmpAte } : null,
    filtros: { marketplace: mk || 'todos', conta: conta || 'todos' },
    linhas,
    pedidos: rsPed.rows.map((r) => num({ ...r })),
    mensal: rsMes.rows.map((r) => num({ ...r })),
    cobertura: rsCob.rows.map((r) => num({ ...r })),
    atualizacao: {
      mercado_livre: (ml && ml.atualizado_em) || null,
      shopee: (shopee && shopee.atualizado_em) || null,
      agregacao_bi: (agreg && agreg.em) || null,
      reprocessamento: reproc || null,
    },
    pode_reprocessar: !!sessao.superAdmin,
  });
}

// ?visao=status — tela "Status dos Pedidos" (public/status-pedidos.html, dez/2026):
// substitui o envio de etiquetas no grupo do WhatsApp. Mostra todo pedido ML +
// Shopee que CHEGOU no período (data da venda, fuso de SP) e em que etapa está:
// chegou → bipado/saiu → entregue (cancelado à parte). Só LÊ historico_todos
// pela coluna com índice (date_created_ts), no máximo 31 dias por chamada —
// nenhuma chamada de API de marketplace (Restrições de design nº 1 e 2).
const MAX_DIAS_STATUS = 31;
function nomeProdutoStatus(item) {
  const info = buscarProdutoPorSku(item.sku);
  // SKU fora da TABELA_AUXILIAR: mostra o título do anúncio em vez de "Não mapeado".
  if (info.produto && info.produto !== 'Não mapeado') return info.produto;
  return item.titulo || item.title || null;
}
function etapaDoPedido(p) {
  const st = String(p.status_pedido || '').toLowerCase();
  if (p.cancelado || p.categoria === 'cancelado' || st === 'cancelled') return 'cancelado';
  // Shopee geral não grava categoria: COMPLETED = entregue (mesma regra de
  // categoriaPedidoShopee em lib/shopeeOrders.js).
  if (p.categoria === 'entregue' || p.entregue_em || st === 'completed') return 'entregue';
  if (p.categoria === 'coletado' || p.coletado || p.coletado_em) return 'bipado';
  return 'chegou';
}
// Quem bipou (pedido do Ricardo, dez/2026): só o que já existe em
// bipagem_diaria — o relatório que o checkout_bipagem.py (RobotOmie) envia,
// ligado ao pedido do marketplace por order_id_resolvido (preenchido pelo
// botão "Resolver pendentes" da Expedição). Pedido sem relatório ainda ou não
// resolvido fica sem nome. Filtra por bipado_em_ts (com índice; a coluna `data`
// vem do robô como DD/MM/AAAA e não serve para intervalo, 24/12/2026),
// do 1º dia do período até alguns dias depois (bipagem costuma vir depois da
// venda), nunca além de hoje — sem varrer a tabela (Restrição de design nº 2).
const DIAS_DEPOIS_BIPAGEM_STATUS = 5;
async function buscarQuemBipou(db, de, ate, hoje) {
  const mapa = new Map();
  const fim = [somarDias(ate, DIAS_DEPOIS_BIPAGEM_STATUS), hoje].sort()[0];
  try {
    const rs = await db.execute({
      sql: `SELECT order_id_resolvido, bipado_por, bipado_em_ts FROM bipagem_diaria
            WHERE bipado_em_ts BETWEEN ? AND ? AND order_id_resolvido IS NOT NULL AND bipado_por IS NOT NULL`,
      args: [
        Math.floor(Date.parse(`${de}T00:00:00${OFFSET_LOJA}`) / 1000),
        Math.floor(Date.parse(`${somarDias(fim < de ? de : fim, 1)}T00:00:00${OFFSET_LOJA}`) / 1000) - 1,
      ],
    });
    rs.rows.forEach((r) => {
      const id = String(r.order_id_resolvido);
      const atual = mapa.get(id);
      // Pedido bipado mais de uma vez: vale a primeira bipagem.
      if (!atual || Number(r.bipado_em_ts || 0) < atual.ts) mapa.set(id, { nome: r.bipado_por, ts: Number(r.bipado_em_ts || 0) });
    });
  } catch (e) {
    console.error('[status-pedidos] quem bipou indisponível:', e.message);
  }
  return new Map([...mapa].map(([id, v]) => [id, v.nome]));
}
// Junta os pedidos de historico_flex aos de historico_todos (tela Status dos
// Pedidos). Pedido que está nas duas: usa a coleta/entrega/cancelamento do
// Flex quando o geral ainda não tem (o Flex é reconferido com mais
// frequência e a bipagem sempre marca nele). Pedido que só está no Flex
// (o geral ainda não coletou ou perdeu): entra como pedido do ML.
const ROTULO_TIPO_FLEX = { flex: 'Mercado Envios Flex', turbo: 'Mercado Envios Flex (Turbo)', agora: 'Mercado Envios Flex (Agora)' };
function juntarFlex(linhasTodos, linhasFlex) {
  const porPedido = new Map();
  for (const p of linhasTodos) if (p.marketplace === 'mercado_livre') porPedido.set(String(p.order_id), p);
  const extras = [];
  for (const f of linhasFlex) {
    const t = porPedido.get(String(f.order_id));
    if (t) {
      if (f.categoria && f.categoria !== 'aguardando' && (!t.categoria || t.categoria === 'aguardando')) t.categoria = f.categoria;
      if (f.coletado && !t.coletado) t.coletado = true;
      if (f.coletado_em && !t.coletado_em) t.coletado_em = f.coletado_em;
      if (f.entregue_em && !t.entregue_em) t.entregue_em = f.entregue_em;
      continue;
    }
    extras.push({ ...f, marketplace: 'mercado_livre', forma_entrega: ROTULO_TIPO_FLEX[f.tipo] || ROTULO_TIPO_FLEX.flex, prazo_entrega: f.deadline || null });
  }
  return linhasTodos.concat(extras);
}

async function responderVisaoStatus(req, res) {
  const db = getDb();
  const sessao = await obterAdminSessao(req.query.sessao, db, 'status-pedidos');
  if (sessao.erro) { res.status(sessao.status).json({ error: sessao.erro }); return; }
  const hoje = hojeSaoPaulo();
  const de = ehDia(req.query.de) ? req.query.de : hoje;
  const ate = ehDia(req.query.ate) ? req.query.ate : de;
  if (de > ate) { res.status(400).json({ error: 'Período inválido.' }); return; }
  if (somarDias(de, MAX_DIAS_STATUS - 1) < ate) { res.status(400).json({ error: `Escolha no máximo ${MAX_DIAS_STATUS} dias.` }); return; }
  const deMs = Date.parse(`${de}T00:00:00${OFFSET_LOJA}`);
  const ateMs = Date.parse(`${somarDias(ate, 1)}T00:00:00${OFFSET_LOJA}`) - 1;
  const linhas = juntarFlex(await buscarPorPeriodo(deMs, ateMs), await listarFlexPorPeriodo(deMs, ateMs));
  const bipadoPor = await buscarQuemBipou(db, de, ate, hoje);
  const pedidos = linhas.map((p) => ({
    marketplace: p.marketplace,
    conta: p.conta,
    order_id: p.order_id,
    date_created: p.date_created,
    forma_entrega: p.forma_entrega || null,
    etapa: etapaDoPedido(p),
    coletado_em: p.coletado_em || null,
    bipado_por: bipadoPor.get(String(p.order_id)) || null,
    entregue_em: p.entregue_em || null,
    prazo_entrega: p.prazo_entrega || null,
    devolvido: !!p.devolvido,
    total_amount: p.total_amount,
    itens: (p.itens || []).map((i) => ({ sku: i.sku, quantidade: i.quantidade || i.quantity || 1, produto: nomeProdutoStatus(i) })),
  })).sort((a, b) => (Date.parse(b.date_created) || 0) - (Date.parse(a.date_created) || 0));
  const [ml, shopee] = await Promise.all([kvGet('entrega_turbo:ultima_coleta_ml_todos'), kvGet('entrega_turbo:ultima_coleta_shopee_todos')]);
  res.status(200).json({
    ok: true, periodo: { de, ate }, pedidos,
    atualizacao: { mercado_livre: (ml && ml.atualizado_em) || null, shopee: (shopee && shopee.atualizado_em) || null },
  });
}

// ?visao=lucro — tela "Lucro por venda" (public/lucro.html, dez/2026). Regras
// no topo de lib/lucroVenda.js. Só lê: historico_todos + lucro_pedido do
// período (índice de data), o Fechamento do mês (kv) e o faturamento do mês
// já agregado no BI (bi_vendas_dia). O cálculo do lucro é feito na tela.
const MAX_DIAS_LUCRO = 31;

// Custo fixo e CMV extra do mês, e o faturamento ML+Shopee do MESMO mês (base
// do rateio). Mês sem fechamento usa o último mês fechado (estimado).
async function faturamentoDoMes(db, mes) {
  const [ano, m] = mes.split('-').map(Number);
  const diasNoMes = new Date(Date.UTC(ano, m, 0)).getUTCDate();
  const rs = await db.execute({
    sql: `SELECT SUM(fat_bruto - fat_cancel - fat_devol) AS fat, COUNT(DISTINCT dia) AS dias
          FROM bi_vendas_dia WHERE dia >= ? AND dia <= ?`,
    args: [`${mes}-01`, `${mes}-${String(diasNoMes).padStart(2, '0')}`],
  });
  const linha = rs.rows[0] || {};
  return {
    faturamento: linha.fat != null ? Math.round(Number(linha.fat) * 100) / 100 : null,
    dias_com_faturamento: Number(linha.dias) || 0,
    dias_no_mes: diasNoMes,
  };
}

// Fonte dos custos do mês (Ricardo, 18/12/2026): o Omie (contas pagas no mês,
// buscadas 1x/dia, lib/lucroOmie.js) vale sempre que tiver o mês; sem Omie,
// usa o último Fechamento Mensal até o mês (marcado "estimado" se for outro).
async function taxasDoMes(db, mes, indiceFechamento, cache, omieSalvo) {
  if (cache.has(mes)) return cache.get(mes);
  const hojeMes = hojeSaoPaulo().slice(0, 7);
  const omie = custosOmieDoMes(omieSalvo, mes);
  let out;
  if (omie) {
    const custos = somarCustosDoFechamento({ lancamentos: omie.lancamentos });
    out = { mes, mes_base: mes, fonte: 'omie', estimado: false, mes_em_andamento: mes === hojeMes,
      omie_em: omie.em, omie_contas: omie.contas, omie_faltando: omie.faltando, omie_erros: omie.erros, omie_truncado: omie.truncado,
      custo_fixo: custos.custo_fixo, cmv_extra: custos.cmv_extra, nao_classificados: custos.nao_classificados,
      tem_lancamentos: omie.lancamentos.length > 0, ...(await faturamentoDoMes(db, mes)) };
    // Mês em andamento: compara custo pago até hoje com o faturamento até hoje.
    if (out.mes_em_andamento) out.dias_no_mes = Number(hojeSaoPaulo().slice(8, 10));
  } else {
    const fechados = indiceFechamento.map((x) => x.mes).filter((m) => m <= mes).sort();
    const base = fechados.length ? fechados[fechados.length - 1] : null;
    out = { mes, mes_base: base, fonte: base ? 'fechamento' : null, estimado: base !== mes, custo_fixo: null, cmv_extra: null, faturamento: null, dias_com_faturamento: 0, dias_no_mes: 0, nao_classificados: [] };
    if (base) {
      const fech = await kvGet(`entrega_turbo:fechamento:${base}`);
      const custos = somarCustosDoFechamento(fech);
      out = { ...out, custo_fixo: custos.custo_fixo, cmv_extra: custos.cmv_extra, nao_classificados: custos.nao_classificados,
        tem_lancamentos: !!(fech && Array.isArray(fech.lancamentos) && fech.lancamentos.length), ...(await faturamentoDoMes(db, base)) };
    }
  }
  cache.set(mes, out);
  return out;
}

// Vendas ML + Shopee do período com comissão/frete reais (lucro_pedido) e
// custo do SKU. Usada pelo Lucro por venda e pelos Relatórios.
// porAprovacao (Relatórios, igual ao Seconds): a data da venda é a da
// aprovação do pagamento (lucro_pedido.aprovado_ts); sem ela, a do pedido.
// Lê pedidos criados até MARGEM_APROVACAO_DIAS antes do período (filtro pela
// coluna com índice) e filtra pela data de aprovação aqui.
const MARGEM_APROVACAO_DIAS = 5;
// Custo do produto: TABELA_AUXILIAR primeiro; sem custo lá, o digitado no
// painel (botão "Informar custos" dos Relatórios).
// Custo manual de venda/anúncio sem SKU no marketplace: gravado pelo código do
// anúncio ("anuncio:MLB123") ou, em venda antiga sem código, pelo título ("titulo:...").
// Mesma regra de relatorios-ui.js (chaveCustoSemSku).
function chavesCustoSemSku(itemId, titulo) {
  const out = [];
  if (itemId != null && String(itemId).trim()) out.push('anuncio:' + String(itemId).trim());
  if (titulo && String(titulo).trim()) out.push('titulo:' + String(titulo).trim().slice(0, 150));
  return out;
}
// SKU escrito diferente no anúncio e na planilha (maiúscula/minúscula, acento,
// espaço): só vale se existir UM SKU equivalente com custo — `Coletor65x53_Azul`
// e `_azul` são SKUs diferentes quando os dois existem (Ricardo, dez/2026).
const normSku = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, '').toLowerCase();
function indicePorSkuNormal(mapa, temCusto) {
  const idx = new Map();
  Object.entries(mapa || {}).forEach(([k, v]) => {
    if (!temCusto(v)) return;
    const n = normSku(k);
    idx.set(n, idx.has(n) ? null : v);
  });
  return idx;
}
const idxTabela = indicePorSkuNormal(require('../lib/tabelaProdutos.json'), (v) => v && typeof v.custo === 'number');
let idxManuais = { origem: null, idx: null };
function custoPorSkuParecido(sku, manuais, soManual) {
  const n = normSku(sku);
  if (!n) return null;
  if (manuais) {
    if (idxManuais.origem !== manuais) idxManuais = { origem: manuais, idx: indicePorSkuNormal(manuais, (v) => v && typeof v.custo === 'number') };
    const m = idxManuais.idx.get(n);
    if (m) return m.custo;
  }
  if (soManual) return null;
  const t = idxTabela.get(n);
  return t ? t.custo : null;
}
// Custo informado no painel (planilha enviada / "Informar custos").
// Ricardo, 22/12/2026: quando o SKU tem custo nos dois lugares, VALE O DO
// PAINEL (a TABELA_AUXILIAR do repo pode estar desatualizada).
function custoManualDoSku(sku, manuais, itemId, titulo) {
  if (!manuais) return null;
  const s = String(sku || '').trim();
  if (s) {
    if (manuais[s]) return manuais[s].custo;
    return custoPorSkuParecido(s, manuais, true);
  }
  const a = chavesCustoSemSku(itemId, titulo).map((k) => manuais[k]).find(Boolean);
  return a ? a.custo : null;
}
// Ordem: painel (exato, depois parecido) > TABELA_AUXILIAR exata > TABELA
// parecida. Sem SKU: só as chaves anuncio:/titulo: do painel.
function custoDoSku(prod, sku, manuais, itemId, titulo) {
  const m = custoManualDoSku(sku, manuais, itemId, titulo);
  if (m != null) return m;
  if (prod && typeof prod.custo === 'number') return prod.custo;
  if (sku && String(sku).trim()) return custoPorSkuParecido(sku, null);
  return null;
}
// Venda gravada sem SKU (o pedido do marketplace veio sem SKU, mas o anúncio
// tem SKU hoje — Ricardo, 22/12/2026: "estes anúncios já têm SKU"): completa
// pelo anúncio da mesma conta (tabela `anuncio`, busca diária). Ordem:
// variação gravada no pedido; anúncio com um SKU só; nome da variação
// contido no título da venda (só se sobrar exatamente um). Sem certeza, fica
// sem SKU.
const normTexto = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
async function lerSkusDosAnuncios(db) {
  const mapa = new Map();
  try {
    const rs = await db.execute("SELECT marketplace, conta, item_id, variacao_id, variacao, sku FROM anuncio WHERE sku IS NOT NULL AND sku <> ''");
    rs.rows.forEach((r) => {
      const k = `${r.marketplace}|${String(r.conta || '').toLowerCase()}|${r.item_id}`;
      if (!mapa.has(k)) mapa.set(k, []);
      mapa.get(k).push({ variacao_id: r.variacao_id ? String(r.variacao_id) : null, variacao: r.variacao || '', sku: String(r.sku).trim() });
    });
  } catch (_) { /* tabela ainda não criada: segue sem completar */ }
  return mapa;
}
function skuPeloAnuncio(mapa, marketplace, conta, item) {
  if (!item || !item.item_id) return null;
  const lista = mapa.get(`${marketplace}|${String(conta || '').toLowerCase()}|${item.item_id}`);
  if (!lista || !lista.length) return null;
  if (item.variacao_id) {
    const v = lista.find((a) => a.variacao_id === String(item.variacao_id));
    if (v) return v.sku;
  }
  const skus = [...new Set(lista.map((a) => a.sku))];
  if (skus.length === 1) return skus[0];
  const titulo = normTexto(item.titulo);
  const batem = lista.filter((a) => {
    const partes = a.variacao.split('/').map((x) => normTexto(x).trim()).filter(Boolean);
    return partes.length && partes.every((x) => titulo.includes(x));
  });
  const skusBatem = [...new Set(batem.map((a) => a.sku))];
  return skusBatem.length === 1 ? skusBatem[0] : null;
}
async function montarVendasPeriodo(db, deMs, ateMs, { porAprovacao = false } = {}) {
  const deBusca = porAprovacao ? deMs - MARGEM_APROVACAO_DIAS * 24 * 60 * 60 * 1000 : deMs;
  const [pedidos, rsCustos, custosManuais, skusAnuncio] = await Promise.all([
    buscarPorPeriodo(deBusca, ateMs),
    db.execute({
      sql: 'SELECT id_unico, comissao, frete, recebido, erro, aprovado_ts, (detalhe IS NOT NULL) AS tem_detalhe FROM lucro_pedido WHERE date_created_ts >= ? AND date_created_ts <= ?',
      args: [deBusca, ateMs],
    }),
    lerCustosSku(),
    lerSkusDosAnuncios(db),
  ]);
  const custos = new Map(rsCustos.rows.map((r) => [r.id_unico, r]));

  return pedidos.map((p) => {
    const itens = (p.itens || []).map((i0) => {
      const skuAnuncio = (i0.sku && String(i0.sku).trim()) ? null : skuPeloAnuncio(skusAnuncio, p.marketplace, p.conta, i0);
      const i = skuAnuncio ? { ...i0, sku: skuAnuncio } : i0;
      const qtd = Number(i.quantidade || i.quantity) || 1;
      const prod = buscarProdutoPorSku(i.sku);
      return {
        item_id: i.item_id || null,
        titulo: i.titulo || null,
        sku: i.sku || null,
        produto: prod.produto !== 'Não mapeado' ? [prod.produto, prod.cor !== '-' ? prod.cor : null, prod.tamanho !== '-' ? prod.tamanho : null].filter(Boolean).join(' · ') : (i.titulo || i.sku || '—'),
        qtd,
        preco: typeof i.valor_unitario === 'number' ? i.valor_unitario : null,
        custo: custoDoSku(prod, i.sku, custosManuais, i.item_id, i.titulo),
        custo_manual: custoManualDoSku(i.sku, custosManuais, i.item_id, i.titulo) != null,
        sku_pelo_anuncio: !!skuAnuncio,
      };
    });
    const idUnico = `${p.marketplace}:${p.order_id}`;
    const c = custos.get(idUnico);
    let situacao = 'ok';
    if (pedidoCancelado(p)) situacao = 'cancelado';
    // Devolução só sai das vendas quando houve reembolso (Ricardo, 22/12/2026).
    else if ((Number(p.devolvido) === 1 || p.devolvido === true) && p.devolucao_reembolsado === true) situacao = 'devolvido';
    else if (!c || c.erro || c.comissao == null) situacao = 'pendente';
    const aprovado = c && c.aprovado_ts ? new Date(Number(c.aprovado_ts)).toISOString() : null;
    return {
      id: idUnico,
      marketplace: p.marketplace,
      conta: p.conta,
      order_id: p.order_id,
      data: porAprovacao && aprovado ? aprovado : p.date_created,
      data_pedido: p.date_created,
      data_aprovacao: aprovado,
      tem_detalhe: !!(c && Number(c.tem_detalhe)),
      forma_entrega: p.forma_entrega || null,
      status_pedido: p.status_pedido || null,
      estado: p.estado || null,
      cidade: p.cidade || null,
      total: typeof p.total_amount === 'number' ? p.total_amount : null,
      itens,
      comissao: c && !c.erro ? c.comissao : null,
      frete: c && !c.erro ? c.frete : null,
      situacao,
    };
  }).filter((v) => {
    if (!porAprovacao) return true;
    const t = Date.parse(v.data);
    return t >= deMs && t <= ateMs;
  }).sort((a, b) => (Date.parse(b.data) || 0) - (Date.parse(a.data) || 0));
}

async function responderVisaoLucro(req, res) {
  const db = getDb();
  // Lucro por venda e Metas (public/metas.html) usam os mesmos dados.
  let sessao = await obterAdminSessao(req.query.sessao, db, 'lucro');
  if (sessao.erro && sessao.status === 403) sessao = await obterAdminSessao(req.query.sessao, db, 'metas');
  if (sessao.erro) { res.status(sessao.status).json({ error: sessao.erro }); return; }
  const hoje = hojeSaoPaulo();
  const de = ehDia(req.query.de) ? req.query.de : `${hoje.slice(0, 7)}-01`;
  const ate = ehDia(req.query.ate) ? req.query.ate : hoje;
  if (de > ate) { res.status(400).json({ error: 'Período inválido.' }); return; }
  if (somarDias(de, MAX_DIAS_LUCRO - 1) < ate) { res.status(400).json({ error: `Escolha no máximo ${MAX_DIAS_LUCRO} dias.` }); return; }
  const deMs = Date.parse(`${de}T00:00:00${OFFSET_LOJA}`);
  const ateMs = Date.parse(`${somarDias(ate, 1)}T00:00:00${OFFSET_LOJA}`) - 1;

  await Promise.all([garantirTabelasBi(db), garantirTabelaLucro(db)]);
  const [vendas, indice, omieSalvo, metas] = await Promise.all([
    montarVendasPeriodo(db, deMs, ateMs),
    kvGet('entrega_turbo:fechamento_indice'),
    kvGet(CHAVE_CUSTOS_OMIE),
    lerMetasLucro(),
  ]);

  const meses = [];
  for (let m = de.slice(0, 7); m <= ate.slice(0, 7); m = somarMeses(m, 1)) meses.push(m);
  const cache = new Map();
  const taxas = {};
  for (const m of meses) taxas[m] = await taxasDoMes(db, m, Array.isArray(indice) ? indice : [], cache, omieSalvo);

  const coleta = await kvGet('entrega_turbo:ultima_coleta_lucro');
  res.status(200).json({ ok: true, periodo: { de, ate }, imposto_pct: IMPOSTO_PCT, taxas, vendas, metas, ultima_coleta_custos: coleta || null });
}

// Relatórios (public/indicadores.html e public/vendas.html, dez/2026): mesmas
// vendas do Lucro por venda, com a regra de % por conta do Seconds (ver
// lib/relatoriosConfig.js). Cálculo no navegador (assets/relatorios-calc.js);
// aqui só o bloco de metas (?acao=metas) soma no servidor, para não mandar
// 2 meses de vendas para a tela.
const PAGINAS_RELATORIOS = ['indicadores', 'vendas'];
async function responderVisaoRelatorios(req, res) {
  const db = getDb();
  const pagina = PAGINAS_RELATORIOS.includes(req.query.pagina) ? req.query.pagina : 'indicadores';
  const sessao = await obterAdminSessao(req.query.sessao, db, pagina);
  if (sessao.erro) { res.status(sessao.status).json({ error: sessao.erro }); return; }
  await Promise.all([garantirTabelasBi(db), garantirTabelaLucro(db)]);
  const hoje = hojeSaoPaulo();
  const inicioMs = (dia) => Date.parse(`${dia}T00:00:00${OFFSET_LOJA}`);
  const fimMs = (dia) => Date.parse(`${somarDias(dia, 1)}T00:00:00${OFFSET_LOJA}`) - 1;

  // Janela de detalhe da comissão/frete de 1 venda (lê 1 linha).
  if (req.query.acao === 'detalhe') {
    const id = String(req.query.id || '');
    if (!/^(mercado_livre|shopee):[A-Za-z0-9_-]{1,40}$/.test(id)) { res.status(400).json({ error: 'Venda inválida.' }); return; }
    const rs = await db.execute({ sql: 'SELECT comissao, frete, recebido, aprovado_ts, detalhe FROM lucro_pedido WHERE id_unico = ?', args: [id] });
    const r = rs.rows[0];
    let detalhe = null;
    try { detalhe = r && r.detalhe ? JSON.parse(r.detalhe) : null; } catch (_) { detalhe = null; }
    res.status(200).json({ ok: true, id, comissao: r ? r.comissao : null, frete: r ? r.frete : null, recebido: r ? r.recebido : null, detalhe });
    return;
  }

  if (req.query.acao === 'metas') {
    const config = await lerConfigRelatorios();
    const mesAtual = hoje.slice(0, 7);
    const mesAnterior = somarMeses(mesAtual, -1);
    const ontem = somarDias(hoje, -1);
    const anoAtual = hoje.slice(0, 4);
    const vendas = (await montarVendasPeriodo(db, inicioMs(`${mesAnterior}-01`), fimMs(hoje), { porAprovacao: true }))
      .filter((v) => v.situacao !== 'cancelado' && v.situacao !== 'devolvido')
      .map((v) => ({ ...RelatoriosCalc.calcularVenda(v, config), dia: dataFusoLoja(new Date(v.data)) }));
    const diaDe = (v) => v.dia; // calculado 1x por venda (era até 4x)
    const somaPor = (filtro) => {
      const out = {};
      CONTAS_RELATORIOS.forEach((c) => { out[c] = { faturamento: 0, lucro_liquido: 0 }; });
      vendas.filter(filtro).forEach((v) => { if (out[v.chave_conta]) { out[v.chave_conta].faturamento += v.venda; out[v.chave_conta].lucro_liquido += v.lucro; } });
      return out;
    };
    // Anual: só faturamento (tabela agregada do BI); lucro por venda de um
    // ano inteiro seria caro demais de ler a cada abertura da tela.
    const rsAno = await db.execute({
      sql: `SELECT substr(dia, 1, 4) AS ano, marketplace, conta, SUM(fat_bruto - fat_cancel - fat_devol) AS fat
            FROM bi_vendas_dia WHERE dia >= ? AND dia <= ? GROUP BY ano, marketplace, conta`,
      args: [`${Number(anoAtual) - 1}-01-01`, hoje],
    });
    const anual = { atual: {}, anterior: {} };
    rsAno.rows.forEach((r) => {
      const chave = (r.marketplace === 'shopee' ? 'shopee_' : 'ml_') + String(r.conta).toLowerCase();
      anual[r.ano === anoAtual ? 'atual' : 'anterior'][chave] = { faturamento: Number(r.fat) || 0, lucro_liquido: null };
    });
    res.status(200).json({
      ok: true, hoje, config,
      diario: { atual: somaPor((v) => diaDe(v) === hoje), anterior: somaPor((v) => diaDe(v) === ontem), rotulos: [ontem, hoje] },
      mensal: { atual: somaPor((v) => diaDe(v).slice(0, 7) === mesAtual), anterior: somaPor((v) => diaDe(v).slice(0, 7) === mesAnterior), rotulos: [mesAnterior, mesAtual] },
      anual: { ...anual, rotulos: [String(Number(anoAtual) - 1), anoAtual] },
    });
    return;
  }

  const de = ehDia(req.query.de) ? req.query.de : `${hoje.slice(0, 7)}-01`;
  const ate = ehDia(req.query.ate) ? req.query.ate : hoje;
  if (de > ate) { res.status(400).json({ error: 'Período inválido.' }); return; }
  if (somarDias(de, MAX_DIAS_LUCRO - 1) < ate) { res.status(400).json({ error: `Escolha no máximo ${MAX_DIAS_LUCRO} dias.` }); return; }
  await garantirTabelaAnuncios(db);
  const [vendas, config, coleta, rsImg] = await Promise.all([
    montarVendasPeriodo(db, inicioMs(de), fimMs(ate), { porAprovacao: true }),
    lerConfigRelatorios(),
    kvGet('entrega_turbo:ultima_coleta_lucro'),
    // Foto do anúncio (vem da busca diária dos anúncios, tabela `anuncio`).
    db.execute('SELECT marketplace, conta, item_id, sku, imagem FROM anuncio'),
  ]);
  // Venda antiga sem código do anúncio: completa pelo SKU quando o SKU está
  // em um anúncio só daquela conta (se estiver em mais de um, fica sem).
  const anuncioDoSku = new Map();
  rsImg.rows.forEach((r) => {
    if (!r.sku) return;
    const k = `${r.marketplace}|${r.conta}|${r.sku}`;
    anuncioDoSku.set(k, anuncioDoSku.has(k) && anuncioDoSku.get(k) !== r.item_id ? null : r.item_id);
  });
  vendas.forEach((v) => {
    const base = `${v.marketplace}|${String(v.conta || '').toLowerCase()}|`;
    v.itens.forEach((i) => { if (!i.item_id && i.sku && anuncioDoSku.get(base + i.sku)) { i.item_id = anuncioDoSku.get(base + i.sku); i.item_id_pelo_sku = true; } });
  });
  const fotos = new Map();
  rsImg.rows.filter((r) => r.imagem).forEach((r) => {
    const base = `${r.marketplace}|${r.conta}|`;
    if (!fotos.has(base + 'i:' + r.item_id)) fotos.set(base + 'i:' + r.item_id, r.imagem);
    if (r.sku && !fotos.has(base + 's:' + r.sku)) fotos.set(base + 's:' + r.sku, r.imagem);
  });
  if (fotos.size) {
    vendas.forEach((v) => {
      const base = `${v.marketplace}|${String(v.conta || '').toLowerCase()}|`;
      v.itens.forEach((i) => { i.imagem = (i.item_id && fotos.get(base + 'i:' + i.item_id)) || (i.sku && fotos.get(base + 's:' + i.sku)) || null; });
    });
  }
  res.status(200).json({ ok: true, periodo: { de, ate }, config, vendas, ultima_coleta_custos: coleta || null });
}

// Relatórios > Lucratividade: anúncios ativos (tabela `anuncio`, preenchida 1x
// por dia pela coleta) + unidades vendidas nos últimos 30 dias por SKU
// (bi_vendas_dia) + taxa média real de comissão/frete da Shopee (a API da
// Shopee não informa por anúncio). Cálculo do lucro no navegador.
async function responderVisaoLucratividade(req, res) {
  const db = getDb();
  const sessao = await obterAdminSessao(req.query.sessao, db, 'lucratividade');
  if (sessao.erro) { res.status(sessao.status).json({ error: sessao.erro }); return; }
  await Promise.all([garantirTabelasBi(db), garantirTabelaLucro(db), garantirTabelaAnuncios(db)]);
  const hoje = hojeSaoPaulo();
  const de30 = somarDias(hoje, -29);
  const desdeMs = Date.parse(`${de30}T00:00:00${OFFSET_LOJA}`);
  const [anuncios, config, sync, rsVend, rsShopee] = await Promise.all([
    listarAnuncios(db),
    lerConfigRelatorios(),
    lerEstadoSync(),
    db.execute({
      sql: `SELECT marketplace, conta, sku, SUM(unidades - unid_cancel - unid_devol) AS unid
            FROM bi_vendas_dia WHERE dia >= ? AND dia <= ? GROUP BY marketplace, conta, sku`,
      args: [de30, hoje],
    }),
    db.execute({
      sql: `SELECT l.conta AS conta, SUM(l.comissao) AS comissao, SUM(l.frete) AS frete, SUM(h.total_amount) AS venda, COUNT(*) AS pedidos
            FROM lucro_pedido l JOIN historico_todos h ON h.id_unico = l.id_unico
            WHERE l.date_created_ts >= ? AND l.marketplace = 'shopee' AND l.erro IS NULL AND l.comissao IS NOT NULL
              AND COALESCE(h.cancelado, 0) = 0 AND h.total_amount > 0
            GROUP BY l.conta`,
      args: [desdeMs],
    }),
  ]);
  const vendidos30 = {};
  rsVend.rows.forEach((r) => { vendidos30[`${r.marketplace}|${String(r.conta).toLowerCase()}|${r.sku}`] = Number(r.unid) || 0; });
  const taxasShopee = {};
  rsShopee.rows.forEach((r) => {
    const venda = Number(r.venda) || 0;
    if (venda > 0) taxasShopee[String(r.conta).toLowerCase()] = { comissao_pct: (Number(r.comissao) || 0) / venda * 100, frete_pct: (Number(r.frete) || 0) / venda * 100, pedidos: Number(r.pedidos) || 0 };
  });
  const comCusto = anuncios.map((a) => {
    const prod = a.sku ? buscarProdutoPorSku(a.sku) : null;
    return { ...a, custo: custoDoSku(prod, a.sku, config.custos_sku, a.item_id, a.titulo), custo_manual: custoManualDoSku(a.sku, config.custos_sku, a.item_id, a.titulo) != null, vendidos_30d: a.sku ? (vendidos30[`${a.marketplace}|${a.conta}|${a.sku}`] || 0) : 0 };
  });
  res.status(200).json({ ok: true, hoje, periodo_vendidos: { de: de30, ate: hoje }, config, sync, taxas_shopee: taxasShopee, anuncios: comCusto });
}

// Registro de cada chamada (dez/2026): telas desta rota travaram por falta de
// memória/tempo e o log da Vercel não mostra a query. Só parâmetros de tela
// (nunca a sessão). Ver "Telas que não carregam" no CLAUDE.md.
function registrarChamada(req, inicio, fase) {
  const q = req.query || {};
  const p = ['visao', 'pagina', 'acao', 'de', 'ate'].filter((k) => q[k]).map((k) => `${k}=${String(q[k]).slice(0, 20)}`).join(' ');
  const mb = Math.round(process.memoryUsage().rss / 1048576);
  console.log(`[analytics] ${fase} ${p || 'visao=todos'} ${fase === 'fim' ? `${Date.now() - inicio}ms ` : ''}rss=${mb}MB`);
}

module.exports = async (req, res) => {
  const inicio = Date.now();
  registrarChamada(req, inicio, 'inicio');
  res.once && res.once('finish', () => registrarChamada(req, inicio, 'fim'));
  try {
    if (req.query && req.query.visao === 'bi') {
      await responderVisaoBi(req, res);
      return;
    }
    if (req.query && req.query.visao === 'lucro') {
      await responderVisaoLucro(req, res);
      return;
    }
    if (req.query && req.query.visao === 'lucratividade') {
      await responderVisaoLucratividade(req, res);
      return;
    }
    if (req.query && req.query.visao === 'relatorios') {
      await responderVisaoRelatorios(req, res);
      return;
    }
    if (req.query && req.query.visao === 'status') {
      await responderVisaoStatus(req, res);
      return;
    }
    if (req.query && req.query.visao === 'bipagem') {
      await responderVisaoBipagem(req, res);
      return;
    }
    if (req.query && req.query.visao === 'produtos') {
      await responderVisaoProdutos(req, res);
      return;
    }

    const { de, ate } = parseIntervalo(req.query || {});
    const formaEntregaFiltro = req.query.forma_entrega;
    const estadoFiltro = req.query.estado;

    let pedidos = await buscarPorPeriodo(de.getTime(), ate.getTime());

    // Calcula as formas de entrega e estados disponíveis ANTES dos filtros
    // específicos, para popular os controles da tela com valores reais.
    const formasDisponiveis = [...new Set(pedidos.map((p) => p.forma_entrega || 'Não identificado'))].sort();
    const estadosDisponiveis = [...new Set(pedidos.map((p) => p.estado || 'Não identificado'))].sort();

    if (formaEntregaFiltro && formaEntregaFiltro !== 'todas') {
      pedidos = pedidos.filter((p) => p.forma_entrega === formaEntregaFiltro);
    }
    if (estadoFiltro && estadoFiltro !== 'todos') {
      pedidos = pedidos.filter((p) => p.estado === estadoFiltro);
    }

    // Enriquece cada item com produto/custo (mesmo lookup em memória já
    // usado em responderVisaoProdutos, sem I/O nenhum) -- usado pelo
    // "Exportar relatório" da aba "Todos os pedidos" (public/index.html)
    // pra montar o CSV 100% no navegador, sem precisar de uma rota nova só
    // pra isso. Campo adicional, não quebra nenhum consumidor existente
    // desta rota (tabela/gráficos só leem os campos que já usavam).
    pedidos = pedidos.map((p) => ({
      ...p,
      itens: (p.itens || []).map((item) => {
        const info = buscarProdutoPorSku(item.sku);
        return { ...item, produto: info.produto, custo: info.custo };
      }),
    }));

    res.status(200).json({
      periodo: { de: de.toISOString(), ate: ate.toISOString() },
      total: pedidos.length,
      pedidos,
      formas_entrega_disponiveis: formasDisponiveis,
      estados_disponiveis: estadosDisponiveis,
    });
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
};
