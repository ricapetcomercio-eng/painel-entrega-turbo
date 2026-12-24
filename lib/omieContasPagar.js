// lib/omieContasPagar.js
// Projeção Financeira (Saídas): soma, por dia de vencimento, os títulos em
// aberto (status_titulo diferente de "PAGO") na API de Contas a Pagar do
// Omie — confirmado por teste manual (endpoint de debug
// api/debug.js?tipo=omie-contas-pagar-test) que:
//   - filtrar_por_data_de/ate NÃO filtra por data_vencimento — filtra por
//     algo como data de alteração do registro (dAlt). Confirmado
//     empiricamente: um título "A VENCER" com dAlt=15/09 e
//     data_vencimento=30/09 sumia de uma janela filtrar_por_data_de=16/09
//     (começando 1 dia depois do dAlt), mas aparecia numa janela mais larga
//     que começasse antes do dAlt — mesmo a data de vencimento estando
//     dentro das duas janelas. Ou seja, não dá pra confiar nesse filtro pra
//     recortar "títulos vencendo nos próximos N dias".
//   - Por isso a estratégia aqui é: pedir uma janela BEM ampla pro lado da
//     Omie (JANELA_PASSADO_DIAS pra trás, cobre qualquer dAlt histórico) e
//     filtrar de verdade por data_vencimento no nosso próprio código.
//   - status_titulo vem como "PAGO", "A VENCER" (visto) e provavelmente
//     "VENCIDO" (não visto na amostra, mas documentado pela Omie) — os dois
//     últimos ainda representam dinheiro que vai sair da conta, então ambos
//     contam; só "PAGO" é excluído.
//   - Omie trata Ricapet e Thapets como contas/apps separados (OMIE_<CONTA>_
//     APP_KEY/_APP_SECRET), mesmo padrão do Mercado Pago/Shopee neste repo.
//
// Chamado sob demanda (botão "Atualizar agora" em projecao-financeira.html),
// nunca no cron automático — mesmo motivo do Mercado Pago/Shopee (ver
// CLAUDE.md): dado não precisa estar sempre fresco.

const { dataFusoLoja } = require('./registrosPonto');
const { coletarTransferenciasEspecificas } = require('./omieExtrato');
const { kvGet, kvSet } = require('./kv');

const CONTAS = ['ricapet', 'thapets'];
const HORIZONTE_DIAS = 45;
const JANELA_PASSADO_DIAS = 1000; // ~2,7 anos — cobre todo o histórico observado nas duas contas (desde ~jan/2024)
const REGISTROS_POR_PAGINA = 100;
// Trava de segurança: no máximo 6.000 títulos por conta/execução. Medido em
// produção: a Ricapet tem ~4.150 títulos no histórico total (~2 anos), a
// Thapets ~1.400 — como não dá pra confiar no filtro de data da Omie (ver
// nota acima), precisamos paginar por boa parte do histórico e filtrar por
// data_vencimento no nosso lado. 6.000 cobre com folga o volume atual.
const MAX_PAGINAS = 60;
// Status de título que NÃO é dinheiro saindo da conta. "PAGO" já sai do
// caixa; "CANCELADO" (título cancelado no Omie, que continua listado em
// ListarContasPagar) nunca vai ser pago — antes só "PAGO" era excluído,
// então um título cancelado e ainda dentro do horizonte entrava na soma
// de "Contas a pagar" e deixava o saldo projetado mais baixo que o real.
const STATUS_FORA_DO_CAIXA = new Set(['PAGO', 'CANCELADO']);
// Trava de segurança equivalente pra resolução de nome de fornecedor (ver
// resolverNomesFornecedores): 1 chamada extra por FORNECEDOR ÚNICO (não por
// título) na janela de HORIZONTE_DIAS — bem menos que MAX_PAGINAS porque o
// número de fornecedores distintos ativos numa empresa é muito menor que o
// número de títulos.
const MAX_FORNECEDORES_RESOLVIDOS = 150;
// Cache persistente (Turso, via lib/kv.js) de nomes de fornecedor já
// resolvidos, por conta Omie — evita repetir ConsultarCliente pra todo
// fornecedor a cada clique em "Atualizar agora". Formato:
// { "<codigo>": { nome, em: <ms> } }. 1 leitura no início e no máximo 1
// escrita no fim de cada coleta (nunca 1 chamada de kv por fornecedor).
// TTL por entrada pra pegar fornecedor renomeado no Omie; falha de
// resolução NUNCA é gravada (tenta de novo na próxima coleta).
const CHAVE_CACHE_NOMES_FORNECEDORES = 'entrega_turbo:omie_fornecedores_nomes';
const TTL_NOME_FORNECEDOR_MS = 30 * 24 * 60 * 60 * 1000;

function getOmieConfig(conta) {
  if (!CONTAS.includes(conta)) {
    throw new Error(`Conta Omie inválida: ${conta}. Use 'ricapet' ou 'thapets'.`);
  }
  const prefix = `OMIE_${conta.toUpperCase()}`;
  const appKey = process.env[`${prefix}_APP_KEY`];
  const appSecret = process.env[`${prefix}_APP_SECRET`];
  if (!appKey || !appSecret) {
    throw new Error(`Faltam variáveis de ambiente ${prefix}_APP_KEY / ${prefix}_APP_SECRET.`);
  }
  return { appKey, appSecret };
}

function fmtDataOmie(d) {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}/${d.getFullYear()}`;
}

// Omie devolve datas como "DD/MM/AAAA" — converte pra "AAAA-MM-DD", mesmo
// formato de chave usado em por_dia no Mercado Pago/Shopee. `t.data_vencimento`
// em si já é uma data de calendário (sem hora/fuso) — não precisa de
// dataFusoLoja aqui. Quem precisa é o "hoje" do SERVIDOR usado como corte
// (ver hojeChave em coletarContasPagar): esse sim carrega hora real e tem
// que ser convertido pro fuso de São Paulo antes de virar chave AAAA-MM-DD.
function dataOmieParaChave(dataOmie) {
  const [dd, mm, aaaa] = dataOmie.split('/');
  return `${aaaa}-${mm}-${dd}`;
}

// Dia da semana de uma chave 'AAAA-MM-DD' (0=domingo...6=sábado), sem
// depender de fuso — meio-dia UTC nunca cruza a virada do dia em nenhum
// fuso real, então dá pra tratar a chave como data de calendário pura.
function diaDaSemana(diaChave) {
  return new Date(`${diaChave}T12:00:00Z`).getUTCDay();
}

function ehFimDeSemanaChave(diaChave) {
  const dow = diaDaSemana(diaChave);
  return dow === 0 || dow === 6;
}

function proximoDiaChave(diaChave) {
  const d = new Date(`${diaChave}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// Um título com vencimento no passado só "dobra" pro dia de hoje se o
// atraso for causado só pelo fim de semana (sem expediente bancário pra
// pagar) — ou seja, `diaVencimento` cai num sábado/domingo E não existe
// nenhum dia útil entre ele e `diaHoje`. Decisão explícita do dono do
// projeto: atraso de verdade (vencido num dia útil e ainda não pago) NÃO
// aparece mais na tela — só o atraso "artificial" do fim de semana.
function atrasoEhSoDeFimDeSemana(diaVencimento, diaHoje) {
  if (!ehFimDeSemanaChave(diaVencimento)) return false;
  let cursor = proximoDiaChave(diaVencimento);
  while (cursor < diaHoje) {
    if (!ehFimDeSemanaChave(cursor)) return false;
    cursor = proximoDiaChave(cursor);
  }
  return true;
}

// Resolve nome (razão social/nome fantasia) de um fornecedor via API de
// Clientes/Fornecedores do Omie — a Contas a Pagar só devolve o código
// (codigo_cliente_fornecedor), não o nome. Testável isoladamente em
// /api/debug?tipo=omie-cliente-test&conta=ricapet&codigo=... antes de
// confiar cegamente no formato da resposta (mesmo padrão empírico do resto
// deste arquivo). Devolve null (não lança) em qualquer falha — um
// fornecedor sem nome resolvido não pode derrubar a coleta inteira, a tela
// já tem fallback pra mostrar "Fornecedor #<código>" nesse caso.
async function resolverNomeFornecedor(appKey, appSecret, codigo) {
  try {
    const resp = await fetch('https://app.omie.com/api/v1/geral/clientes/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        call: 'ConsultarCliente',
        app_key: appKey,
        app_secret: appSecret,
        param: [{ codigo_cliente_omie: codigo }],
      }),
    });
    const data = await resp.json();
    if (!resp.ok || data.faultstring) return null;
    return data.nome_fantasia || data.razao_social || null;
  } catch (e) {
    return null;
  }
}

// Resolve, no máximo uma vez por fornecedor ÚNICO (não por título), os
// nomes de todos os codigo_cliente_fornecedor presentes em `porDiaMap` —
// preenche `titulo.fornecedor_nome` in-place. Só chama a API do Omie pra
// código que não está no cache persistente (ou cuja entrada passou do
// TTL) — ver CHAVE_CACHE_NOMES_FORNECEDORES. Falha ao ler/gravar o cache
// é engolida: cai pro comportamento sem cache (resolve tudo pela API).
// Sequencial (não Promise.all) de propósito, pro mesmo motivo de
// MAX_PAGINAS/paginação acima: evitar estourar a cota de chamadas/segundo
// da API do Omie de uma vez só.
async function resolverNomesFornecedores(conta, appKey, appSecret, porDiaMap) {
  const codigosUnicos = new Set();
  porDiaMap.forEach((dia) => dia.titulos.forEach((t) => {
    if (t.codigo_cliente_fornecedor) codigosUnicos.add(t.codigo_cliente_fornecedor);
  }));

  const chaveCache = `${CHAVE_CACHE_NOMES_FORNECEDORES}:${conta}`;
  const agoraMs = Date.now();
  let cache = {};
  try {
    const lido = await kvGet(chaveCache);
    if (lido && typeof lido === 'object' && !Array.isArray(lido)) cache = lido;
  } catch (e) {
    cache = {};
  }

  const nomesPorCodigo = new Map();
  const pendentes = [];
  for (const codigo of codigosUnicos) {
    const entrada = cache[String(codigo)];
    if (entrada && entrada.nome && agoraMs - (entrada.em || 0) < TTL_NOME_FORNECEDOR_MS) {
      nomesPorCodigo.set(codigo, entrada.nome);
    } else {
      pendentes.push(codigo);
    }
  }

  let truncadoFornecedores = false;
  let cacheMudou = false;
  for (let i = 0; i < pendentes.length; i++) {
    if (i >= MAX_FORNECEDORES_RESOLVIDOS) { truncadoFornecedores = true; break; }
    const nome = await resolverNomeFornecedor(appKey, appSecret, pendentes[i]);
    if (nome) {
      nomesPorCodigo.set(pendentes[i], nome);
      cache[String(pendentes[i])] = { nome, em: agoraMs };
      cacheMudou = true;
    }
  }

  if (cacheMudou) {
    // Aproveita a única escrita pra descartar entradas vencidas (evita o
    // objeto crescer pra sempre com fornecedor que não aparece mais).
    for (const codigo of Object.keys(cache)) {
      if (!cache[codigo] || agoraMs - (cache[codigo].em || 0) >= TTL_NOME_FORNECEDOR_MS) delete cache[codigo];
    }
    try {
      await kvSet(chaveCache, cache);
    } catch (e) {
      // segue sem persistir — nomes desta coleta já foram aplicados abaixo.
    }
  }

  porDiaMap.forEach((dia) => dia.titulos.forEach((t) => {
    t.fornecedor_nome = t.codigo_cliente_fornecedor ? (nomesPorCodigo.get(t.codigo_cliente_fornecedor) || null) : null;
  }));

  return truncadoFornecedores;
}

/**
 * Busca e agrega, por dia de vencimento, os títulos em aberto (não pagos)
 * entre agora e HORIZONTE_DIAS à frente.
 * @param {'ricapet'|'thapets'} conta
 */
async function coletarContasPagar(conta) {
  const { appKey, appSecret } = getOmieConfig(conta);

  const agora = new Date();
  const passado = new Date(agora.getTime() - JANELA_PASSADO_DIAS * 24 * 60 * 60 * 1000);
  const futuro = new Date(agora.getTime() + HORIZONTE_DIAS * 24 * 60 * 60 * 1000);
  // Chaves AAAA-MM-DD comparáveis como string (ordem lexicográfica = ordem
  // cronológica) pro filtro real de data_vencimento, já que o filtro da
  // própria Omie não é confiável pra isso (ver nota no topo do arquivo).
  // dataFusoLoja (não fmtDataOmie/getDate) É OBRIGATÓRIO aqui: o servidor
  // (Vercel) roda em UTC, então perto da virada do dia em Brasília (21h-
  // 23h59 já é madrugada em UTC) um `new Date().getDate()` cru devolve o
  // dia SEGUINTE ao calendário real do Brasil — hojeChave ficava 1 dia à
  // frente e títulos vencendo hoje de verdade eram descartados
  // (diaStr < hojeChave). Bug real reportado em produção: valores de
  // 21/09 sumidos da Projeção Financeira.
  const hojeChave = dataFusoLoja(agora);
  const futuroChave = dataFusoLoja(futuro);

  const porDiaMap = new Map(); // 'AAAA-MM-DD' -> { total, qtd, titulos }
  let totalAPagar = 0;
  let totalTitulos = 0;
  let truncado = false;

  for (let pagina = 1; pagina <= MAX_PAGINAS; pagina++) {
    const resp = await fetch('https://app.omie.com/api/v1/financas/contapagar/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        call: 'ListarContasPagar',
        app_key: appKey,
        app_secret: appSecret,
        param: [{
          pagina,
          registros_por_pagina: REGISTROS_POR_PAGINA,
          apenas_importado_api: 'N',
          filtrar_por_data_de: fmtDataOmie(passado),
          filtrar_por_data_ate: fmtDataOmie(futuro),
        }],
      }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(`Erro Omie (${conta}): ${JSON.stringify(data)}`);
    }

    const titulos = data.conta_pagar_cadastro || [];
    for (const t of titulos) {
      if (STATUS_FORA_DO_CAIXA.has(String(t.status_titulo || '').toUpperCase())) continue;
      if (!t.data_vencimento) continue;
      let diaStr = dataOmieParaChave(t.data_vencimento);
      if (diaStr > futuroChave) continue; // fora do horizonte futuro, ignora
      // Título com vencimento no passado: só "dobra" pra hoje se o atraso
      // for causado SÓ pelo fim de semana (venceu sábado/domingo, sem
      // expediente bancário pra pagar) — decisão explícita do dono do
      // projeto. Atraso de verdade (venceu num dia útil e ainda não foi
      // pago) volta a ficar de fora da tela — dinheiro que devia ter saído
      // num dia útil e não saiu é tratado fora desta ferramenta, não
      // empurrado pro "hoje" indefinidamente.
      let venceuFimDeSemana = false;
      let diaVencimentoOriginal = null;
      if (diaStr < hojeChave) {
        if (!atrasoEhSoDeFimDeSemana(diaStr, hojeChave)) continue;
        venceuFimDeSemana = true;
        diaVencimentoOriginal = diaStr;
        diaStr = hojeChave;
      }
      const atual = porDiaMap.get(diaStr) || { total: 0, qtd: 0, titulos: [] };
      atual.total += t.valor_documento || 0;
      atual.qtd += 1;
      // Guarda o título individual (não só o total) pra tela poder detalhar
      // "quais contas compõem esse valor" ao clicar no dia. A API de Contas
      // a Pagar não devolve nome de fornecedor, só o código
      // (codigo_cliente_fornecedor) — fornecedor_nome é preenchido depois,
      // in-place, por resolverNomesFornecedores() (1 chamada extra por
      // fornecedor ÚNICO, não por título).
      atual.titulos.push({
        valor: Math.round((t.valor_documento || 0) * 100) / 100,
        numero_documento: t.numero_documento || null,
        observacao: t.observacao || null,
        status: t.status_titulo || null,
        codigo_lancamento: t.codigo_lancamento_omie || null,
        codigo_cliente_fornecedor: t.codigo_cliente_fornecedor || null,
        venceu_fim_de_semana: venceuFimDeSemana,
        data_vencimento_original: diaVencimentoOriginal,
      });
      porDiaMap.set(diaStr, atual);
      totalAPagar += t.valor_documento || 0;
      totalTitulos += 1;
    }

    const totalPaginas = data.total_de_paginas || 0;
    if (pagina >= totalPaginas || titulos.length === 0) break;
    if (pagina === MAX_PAGINAS) truncado = true;
  }

  const truncadoFornecedores = await resolverNomesFornecedores(conta, appKey, appSecret, porDiaMap);

  // Duas transferências específicas entre contas (ex.: "Transf. ITAÚ
  // CORRENTE >> CARTÃO DE CRÉDITO - ITAÚ") pedidas pelo dono do projeto —
  // ver lib/omieExtrato.js. Precisa rodar DEPOIS de resolverNomesFornecedores
  // (que sobrescreve fornecedor_nome de TODO título sem
  // codigo_cliente_fornecedor pra null) — senão o rótulo da transferência
  // seria apagado. Falha engolida (não derruba a coleta inteira de Contas
  // a Pagar) — a API de Extrato é terreno novo/menos testado que
  // ListarContasPagar.
  try {
    const transferencias = await coletarTransferenciasEspecificas(conta);
    for (const tr of transferencias) {
      const atual = porDiaMap.get(tr.data) || { total: 0, qtd: 0, titulos: [] };
      // Mesma saída contada duas vezes (confirmado pelo dono do projeto):
      // quando a fatura do cartão também existe como título em Contas a
      // Pagar, a transferência que paga essa fatura aparecia de novo aqui.
      // Pula a transferência se já há um título (não-transferência) no
      // MESMO dia com o MESMO valor — critério estrito de propósito, nunca
      // descarta transferência sem um título equivalente já somado.
      const jaContada = atual.titulos.some((t) => !t.transferencia && Math.abs((t.valor || 0) - tr.valor) < 0.01);
      if (jaContada) continue;
      atual.total += tr.valor;
      atual.qtd += 1;
      atual.titulos.push({
        valor: Math.round(tr.valor * 100) / 100,
        numero_documento: null,
        observacao: tr.descricao,
        status: tr.situacao,
        codigo_lancamento: tr.codigo_lancamento,
        codigo_cliente_fornecedor: null,
        fornecedor_nome: tr.rotulo,
        venceu_fim_de_semana: false,
        data_vencimento_original: null,
        transferencia: true,
      });
      porDiaMap.set(tr.data, atual);
      totalAPagar += tr.valor;
      totalTitulos += 1;
    }
  } catch (err) {
    // segue sem as transferências nesta coleta — Contas a Pagar continua
    // funcionando normalmente com os títulos já buscados acima.
  }

  const porDia = Array.from(porDiaMap.entries())
    .map(([data, v]) => ({ data, total: Math.round(v.total * 100) / 100, qtd: v.qtd, titulos: v.titulos }))
    .sort((a, b) => (a.data < b.data ? -1 : 1));

  return {
    atualizado_em: new Date().toISOString(),
    horizonte_dias: HORIZONTE_DIAS,
    total_a_pagar: Math.round(totalAPagar * 100) / 100,
    total_titulos: totalTitulos,
    por_dia: porDia,
    truncado,
    truncado_fornecedores: truncadoFornecedores,
    erro: null,
  };
}

/**
 * Debug: varre a MESMA paginação/janela de coletarContasPagar, mas sem
 * filtrar por status (inclui PAGO) nem agregar — devolve todo título cujo
 * data_vencimento bate com `diaAlvo` ('AAAA-MM-DD'), ou caia dentro de
 * `diasJanela` dias antes/depois dele (default 0 = só o dia exato — útil
 * pra testar se um título "sumido" na verdade tem data_vencimento
 * ligeiramente diferente do que a Omie mostra como "vence hoje" na
 * Movimentação da Conta Corrente). Resolve o nome do fornecedor de cada
 * achado (poucos títulos por dia, então sem a trava de segurança usada em
 * resolverNomesFornecedores). Usado só por
 * /api/debug?tipo=omie-contas-pagar-dia pra achar títulos que somem da
 * Projeção Financeira sem explicação óbvia (ex.: um título fica de fora do
 * total mas não aparece aqui de jeito nenhum = nunca chegou nesta
 * paginação, problema de janela/volume; aparece aqui mas com status_titulo
 * inesperado = problema no filtro de status; só aparece com `diasJanela`
 * > 0 = data_vencimento diferente do que a Omie mostra como "vence hoje").
 * @param {'ricapet'|'thapets'} conta
 * @param {string} diaAlvo 'AAAA-MM-DD'
 * @param {number} [diasJanela] dias antes/depois de diaAlvo a incluir (default 0)
 */
async function listarTitulosPorDia(conta, diaAlvo, diasJanela) {
  const { appKey, appSecret } = getOmieConfig(conta);
  const raio = Number(diasJanela) > 0 ? Math.min(Number(diasJanela), 30) : 0;
  const diaAlvoMs = new Date(`${diaAlvo}T12:00:00-03:00`).getTime();
  const diaMinChave = raio ? dataFusoLoja(new Date(diaAlvoMs - raio * 24 * 60 * 60 * 1000)) : diaAlvo;
  const diaMaxChave = raio ? dataFusoLoja(new Date(diaAlvoMs + raio * 24 * 60 * 60 * 1000)) : diaAlvo;

  const agora = new Date();
  const passado = new Date(agora.getTime() - JANELA_PASSADO_DIAS * 24 * 60 * 60 * 1000);
  const futuro = new Date(agora.getTime() + HORIZONTE_DIAS * 24 * 60 * 60 * 1000);

  const encontrados = [];
  let paginasVarridas = 0;
  let truncado = false;

  for (let pagina = 1; pagina <= MAX_PAGINAS; pagina++) {
    const resp = await fetch('https://app.omie.com/api/v1/financas/contapagar/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        call: 'ListarContasPagar',
        app_key: appKey,
        app_secret: appSecret,
        param: [{
          pagina,
          registros_por_pagina: REGISTROS_POR_PAGINA,
          apenas_importado_api: 'N',
          filtrar_por_data_de: fmtDataOmie(passado),
          filtrar_por_data_ate: fmtDataOmie(futuro),
        }],
      }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(`Erro Omie (${conta}): ${JSON.stringify(data)}`);
    }
    paginasVarridas = pagina;

    const titulos = data.conta_pagar_cadastro || [];
    for (const t of titulos) {
      if (!t.data_vencimento) continue;
      const diaTitulo = dataOmieParaChave(t.data_vencimento);
      if (diaTitulo < diaMinChave || diaTitulo > diaMaxChave) continue;
      encontrados.push({
        codigo_lancamento_omie: t.codigo_lancamento_omie || null,
        codigo_cliente_fornecedor: t.codigo_cliente_fornecedor || null,
        valor_documento: t.valor_documento != null ? t.valor_documento : null,
        status_titulo: t.status_titulo || null,
        numero_documento: t.numero_documento || null,
        data_vencimento: t.data_vencimento || null,
        data_vencimento_chave: diaTitulo,
        observacao: t.observacao || null,
        // Todo campo numérico de valor/saldo/pagamento que a Omie devolver
        // pro título — pra descobrir, com dado real, onde fica o saldo em
        // aberto de um título pago parcialmente (ListarContasPagar não
        // documenta isso de forma clara).
        campos_valor: Object.fromEntries(Object.entries(t).filter(([k, v]) => typeof v === 'number' && /valor|saldo|pag|aberto/i.test(k))),
      });
    }

    const totalPaginas = data.total_de_paginas || 0;
    if (pagina >= totalPaginas || titulos.length === 0) break;
    if (pagina === MAX_PAGINAS) truncado = true;
  }

  // Resolve nome do fornecedor pra cada achado (mesma API usada em
  // resolverNomeFornecedor) -- só pros poucos títulos de 1 dia, então dá
  // pra resolver todos sem trava de segurança. Facilita MUITO comparar
  // visualmente com o nome que aparece na Movimentação da Conta Corrente
  // do Omie, em vez de precisar decodificar codigo_cliente_fornecedor.
  const nomesPorCodigo = new Map();
  for (const item of encontrados) {
    const codigo = item.codigo_cliente_fornecedor;
    if (!codigo || nomesPorCodigo.has(codigo)) continue;
    nomesPorCodigo.set(codigo, await resolverNomeFornecedor(appKey, appSecret, codigo));
  }
  encontrados.forEach((item) => {
    item.fornecedor_nome = item.codigo_cliente_fornecedor ? (nomesPorCodigo.get(item.codigo_cliente_fornecedor) || null) : null;
  });

  encontrados.sort((a, b) => (a.data_vencimento_chave < b.data_vencimento_chave ? -1 : 1));
  return { dia: diaAlvo, janela_dias: raio, de: diaMinChave, ate: diaMaxChave, paginas_varridas: paginasVarridas, truncado, encontrados };
}

module.exports = { coletarContasPagar, listarTitulosPorDia, getOmieConfig, resolverNomeFornecedor, CONTAS, HORIZONTE_DIAS };
