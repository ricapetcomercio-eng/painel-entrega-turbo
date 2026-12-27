// api/collect.js
// Rota de coleta: pode ser chamada pelo Vercel Cron OU por um scheduler
// externo gratuito (recomendado: cron-job.org, 1x/min no plano free) via
// GET /api/collect?secret=SEU_CRON_SECRET
//
// Faz o trabalho pesado (chama ML e Shopee, processa) e grava o resultado
// pronto no Turso. O painel (dashboard-data.js) só lê esse resultado.
//
// HISTÓRICO DE BUGS JÁ CORRIGIDOS (pra não repetir):
//   1) Reprocessar a janela de 48h inteira a cada execução estourava o
//      tempo e descartava pedidos silenciosamente.
//   2) A correção incremental (só pedidos novos) não guardava o PROGRESSO
//      entre execuções — sempre recomeçava do zero e nunca avançava se a
//      janela inicial fosse maior que o orçamento de tempo de uma execução.
//   3) Processar um pedido de cada vez (com pausa) era seguro contra rate
//      limit, mas devagar demais pro volume real — pedidos novos chegavam
//      mais rápido do que conseguíamos processar. Agora processa em LOTES
//      PARALELOS (várias chamadas ao mesmo tempo, com pausa entre lotes).
//   4) O histórico geral ("Todos os pedidos") só cobria Mercado Livre —
//      Shopee ficava de fora porque lib/historicoTodos.js gravava tudo com
//      marketplace fixo em "mercado_livre". Generalizado, e agora a Shopee
//      também alimenta esse histórico com seu próprio coletor incremental
//      (usando cursor, já que a paginação da Shopee não é por offset).
//   5) Migrado de Redis (Upstash) para Turso (SQLite) — o Redis era
//      compartilhado com outros dois projetos (concorrentes-ml,
//      painelvendas-seven) e estourava a cota de 500k requisições/mês.

const { getDb } = require('../lib/db');
const { kvGet, kvSet, kvDel } = require('../lib/kv');
const { SELLER_IDS } = require('../lib/mlOrders');
const { coletarPedidosTurbo, reverificarPedidoTurbo } = require('../lib/shopeeOrders');
const { buscarPedidosPeriodo: buscarPedidosPeriodoShopee, buscarDetalhesCompletos: buscarDetalhesCompletosShopee, montarPedidoGenericoShopee } = require('../lib/shopeeOrders');
const { LOJAS: LOJAS_SHOPEE } = require('../lib/shopeeAuth');
const { buscarPedidosPeriodo, verificarFlex, montarPedidoFlex, reverificarStatusPedido, buscarSlaShipment, tirarDiagnosticoFlex } = require('../lib/mlFlexOrders');
const { registrarHistoricoFlex, listarRecentes, listarColetadosSemEntrega } = require('../lib/historicoFlex');
const { registrarHistoricoTurboLive, listarRecentesTurbo } = require('../lib/historicoTurboLive');
const { buscarDetalhesShipment, buscarPedidoPorId, montarPedidoGenerico } = require('../lib/mlAllOrders');
const { buscarClaimsClassificadosPeriodo } = require('../lib/mlClaims');
const { buscarDevolucoesPorPedido: buscarDevolucoesShopeePorPedido } = require('../lib/shopeeReturns');
const { listarBipadosSemEntrega, registrarHistoricoTodos, marcarDevolucao, marcarReclamacao, listarShopeeAguardando, listarShopeePendentesParaReverificar, listarMlAguardando, listarColetadosHojeTodos, listarMlSaidosSemBipagem, STATUS_SUBSTATUS_JA_DESPACHADO } = require('../lib/historicoTodos');
const { enviarBalancoMensalSeNecessario } = require('../lib/estoqueSaldo');
const { coletarProjecaoFinanceira } = require('../lib/mpProjecao');
const { coletarProjecaoFinanceiraShopee } = require('../lib/shopeeProjecao');
const { coletarContasPagar } = require('../lib/omieContasPagar');
const { obterAdminSessao } = require('../lib/pontoAuth');
const { calcularAtrasoSemana } = require('../lib/atrasoSemanal');
const { corrigirPrazosFlex } = require('../lib/prazoFlexHistorico');
const { reagregarDias, hojeSaoPaulo, somarDias } = require('../lib/biVendas');
const { resolverBipagensPendentes, garantirIndiceBipagemTs } = require('../lib/bipagemResolver');
const { preencherCustosPedidos } = require('../lib/lucroVenda');
const { sincronizarAnuncios } = require('../lib/anuncios');
const { sincronizarFull } = require('../lib/fullApi');
const { atualizarCustosOmie } = require('../lib/lucroOmie');

// Janela de DESCOBERTA de pedidos Turbo novos (não confundir com a
// reverificação, que cobre qualquer "aguardando" sem limite de idade).
// Era 7 dias — motivo original era evitar depender de coincidência de
// horário entre execuções (48h já tinha deixado escapar pedidos reais por
// só ~2h de diferença), mas buscarPedidosRecentes (lib/shopeeOrders.js) só
// pegava a 1ª página (50) de TODOS os pedidos da loja (não só Turbo, a API
// não filtra isso no servidor) sem checar `more` — em volume alto, um
// pedido Turbo recém-criado nunca chegava a ter os detalhes buscados,
// então nunca era descoberto (caso real: 26091551UTERRN, só apareceu na TV
// já atrasado). Agora pagina de verdade, então não precisa mais de 7 dias
// pra compensar — 48h já cobre qualquer intervalo de indisponibilidade que
// já vimos de verdade (o pior até agora foi ~10h) com folga confortável, e
// fica bem mais barato (normalmente cabe numa página só).
const HORAS_RETROATIVAS = 48;
const HORAS_JANELA_FLEX = 48; // "coleta só amanhã" — precisa de folga
const HORAS_JANELA_SHOPEE_TODOS = 48; // mesma folga usada no restante do backfill

// Também é, na prática, o ritmo do Flex (ver comentário "roda toda vez"
// mais abaixo - ele não tem throttle próprio, corre atrás desse gate
// externo). Medido em produção (ver CLAUDE.md, seção de CPU): ~2s por
// execução e é de longe o bloco que mais roda, então é o maior peso no
// orçamento de CPU do Hobby. Alargado de 2 pra 5 min de propósito - custa
// a TV ficar até 5 min defasada (era ~2 min) em troca de bem menos CPU.
const INTERVALO_MINIMO_MS = 5 * 60 * 1000; // 5 minutos
// A Shopee (produção) exige proxy com IP fixo (Fixie), que tem cota
// limitada de requisições/mês. Rodando no mesmo ritmo do ML (a cada
// ~2min) estourava a cota rapidamente. O Mercado Livre não usa esse
// proxy, então continua no ritmo normal — só a Shopee roda mais devagar,
// controlada por este intervalo próprio.
const INTERVALO_MINIMO_SHOPEE_MS = 15 * 60 * 1000; // 15 minutos
// Devoluções mudam devagar (não é "pedido novo chegando"), então não
// precisa rodar a cada execução — a cada 30min já é mais que suficiente
// e economiza chamadas à API do ML.
const INTERVALO_MINIMO_DEVOLUCOES_MS = 30 * 60 * 1000; // 30 minutos
const DIAS_JANELA_DEVOLUCOES = 60; // cobre pedidos com prazo de reclamação em aberto
// "Todos os pedidos" do ML é dado de BI/dashboard, não precisa do ritmo
// rápido do Flex (que alimenta a TV da expedição em tempo real). Rodando
// mais devagar, sobra mais orçamento de chamadas pro ML antes de bater
// em rate limit (429).
// Alargado de 5 pra 10 min em dez/2026, depois da conta estourar o limite de
// CPU do Hobby (o "próximo candidato" já previsto no CLAUDE.md). Custo: o
// bloco "ML geral" da TV fica até 10 min defasado.
const INTERVALO_MINIMO_TODOS_ML_MS = 10 * 60 * 1000; // 10 minutos
// "Total de atraso da semana" (TV) é uma agregação só sobre dado já
// gravado no Turso (sem chamada de API de marketplace) — bem mais barato
// que os outros blocos, mas não precisa de mais frequência que isso (é um
// número que muda devagar, só reflete pedido já coletado/entregue).
const INTERVALO_MINIMO_ATRASO_SEMANA_MS = 30 * 60 * 1000; // 30 minutos
// BI Estratégico (public/bi.html): reagrega os últimos DIAS_JANELA_BI dias
// de historico_todos nas tabelas pré-agregadas (lib/biVendas.js). Só lê o
// Turso (zero chamada de API de marketplace). 35 dias cobrem cancelamento e
// devolução que acontecem semanas depois da venda; histórico mais antigo é
// montado uma vez pelo botão "Reprocessar histórico" da própria tela.
// ~20 mil linhas lidas e agregadas por rodada. Era a cada 1h; virou a cada
// 6h em dez/2026 (BI é análise, não tempo real) pra economizar CPU depois
// que a conta estourou o limite do Hobby — ~2 rodadas/dia (6h-18h).
const INTERVALO_MINIMO_BI_MS = 6 * 60 * 60 * 1000; // 6 horas
const DIAS_JANELA_BI = 35;
// Conferência de entrega (dez/2026, pedido do Ricardo, aprovado com custo de
// API: 1x por hora). As reconferências acima só olham pedido AGUARDANDO; depois
// de bipado/coletado ninguém perguntava de novo ao marketplace, então
// "Entregue" (tela Status dos Pedidos) ficava sempre vazio. Ver conferirEntregas.
const INTERVALO_MINIMO_ENTREGAS_MS = 60 * 60 * 1000; // 1 hora
const DIAS_JANELA_ENTREGAS = 7;
const TEMPO_MAXIMO_ENTREGAS_FLEX_MS = 3000;
const TEMPO_MAXIMO_ENTREGAS_ML_MS = 4000;
// Shopee e "quem bipou" também com teto: a 1ª rodada em produção levou ~45s
// sem teto na Shopee (todas as lojas, todos os lotes de 50).
const TEMPO_MAXIMO_ENTREGAS_SHOPEE_POR_LOJA_MS = 2500;
const TEMPO_MAXIMO_RESOLVER_BIPAGEM_MS = 5000;
// Lucro por venda (dez/2026, aprovado pelo Ricardo): comissão e frete reais de
// cada pedido novo (ML: 2 chamadas; Shopee: 1 no escrow). A cada 15 min, com
// teto de 4s por marketplace. Ver lib/lucroVenda.js.
const INTERVALO_MINIMO_LUCRO_MS = 15 * 60 * 1000;
const TEMPO_MAXIMO_LUCRO_MS = 4000;
// Custos do mês no Omie para o Lucro por venda (Ricardo, 18/12/2026: 1x por
// dia). A cada 10 min o coletor confere se alguma das 4 combinações (mês atual
// e anterior × Ricapet/Thapets) ainda não foi buscada hoje e busca UMA.
const INTERVALO_MINIMO_LUCRO_OMIE_MS = 10 * 60 * 1000;
const TEMPO_MAXIMO_LUCRO_OMIE_MS = 8000;
// Anúncios ativos ML + Shopee para Relatórios > Lucratividade (Ricardo,
// 20/12/2026: "igual ao Seconds", preço de hoje). 1 passada por dia por
// marketplace × conta, em partes: a cada 10 min avança uma combinação, teto 8s.
// Depois que as 4 terminam no dia, não chama API nenhuma. Ver lib/anuncios.js.
const INTERVALO_MINIMO_ANUNCIOS_MS = 10 * 60 * 1000;
const TEMPO_MAXIMO_ANUNCIOS_MS = 8000;

// Estoque no Full pela API (Ricardo, 22/12/2026, "uma vez por dia"): mesma
// ideia dos anúncios. Terminou no dia, só lê o kv. Ver lib/fullApi.js.
const INTERVALO_MINIMO_FULL_MS = 10 * 60 * 1000;
const TEMPO_MAXIMO_FULL_MS = 8000;

// Processamento em lotes paralelos — bem mais rápido que um por um, ainda
// gentil com a API do ML (pausa entre lotes, poucas chamadas simultâneas).
const CONCORRENCIA = 4;
const PAUSA_ENTRE_LOTES_MS = 200;

// ⚠️ `i += lote.length` avança o offset do checkpoint incremental mesmo
// quando um item falha (Promise.allSettled rejeitado) — ou seja, uma falha
// TRANSITÓRIA de API (rate limit, timeout, blip de rede) num pedido
// específico faz esse pedido ser pulado pra sempre pela descoberta
// incremental (coletarNovosFlex/coletarNovosParaHistoricoTodos), nunca mais
// tentado de novo, já que a janela só anda pra frente. Até out/2026 essas
// falhas eram descartadas silenciosamente (nem apareciam em `erros`) — bug
// real confirmado em produção: pedido Flex #2000018758478948 (logistic_type
// self_service, status real ready_to_ship/printed — genuinamente aguardando
// coleta) nunca chegou a ser gravado em historico_flex, mesmo
// `listarRecentes` já tendo a proteção de sempre mostrar pedido ainda
// 'aguardando' independente da idade (ver lib/historicoFlex.js) — a
// proteção não ajuda se o pedido nunca foi inserido em primeiro lugar.
// `falhas` agora devolve o item + motivo pra quem chama poder registrar em
// `erros` (visibilidade mínima; não resolve sozinho o pedido pulado — isso
// precisa de um backfill manual, ver api/backfill-flex-api.js).
async function processarEmLotes(itens, tempoOrcamentoMs, processarItem) {
  const inicio = Date.now();
  const resultados = [];
  const falhas = [];
  let i = 0;
  while (i < itens.length && Date.now() - inicio < tempoOrcamentoMs) {
    const lote = itens.slice(i, i + CONCORRENCIA);
    const respostas = await Promise.allSettled(lote.map(processarItem));
    respostas.forEach((r, idx) => {
      if (r.status === 'fulfilled' && r.value) resultados.push(r.value);
      else if (r.status === 'rejected') falhas.push({ item: lote[idx], motivo: (r.reason && r.reason.message) || String(r.reason) });
    });
    i += lote.length;
    if (i < itens.length && Date.now() - inicio < tempoOrcamentoMs) {
      await new Promise((r) => setTimeout(r, PAUSA_ENTRE_LOTES_MS));
    }
  }
  return { resultados, processados: i, falhas };
}

// -------- Histórico Turbo/Shopee (tabela historico_turbo) --------
// A dedup que o Redis fazia com SET+LIST agora é automática: a PRIMARY KEY
// (id_unico) da tabela rejeita duplicatas via INSERT OR IGNORE.
async function registrarNoHistoricoTurbo(pedidos, extrator) {
  if (!pedidos || pedidos.length === 0) return;
  const db = getDb();
  for (const pedido of pedidos) {
    const dados = extrator(pedido);
    const idUnico = `${dados.marketplace}:${dados.order_id}`;
    const dateCreatedTs = new Date(dados.date_created).getTime();
    await db.execute({
      sql: `INSERT OR IGNORE INTO historico_turbo
              (id_unico, marketplace, conta, order_id, date_created, date_created_ts, total_amount, estado, cidade, itens)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        idUnico, dados.marketplace, dados.conta || null, String(dados.order_id), dados.date_created,
        dateCreatedTs, dados.total_amount, dados.estado || null, dados.cidade || null,
        JSON.stringify(dados.itens || []),
      ],
    });
  }
}

// -------- Histórico geral ("Todos os pedidos") — Mercado Livre, incremental, em lotes --------
const TEMPO_MAXIMO_TODOS_MS = 4000;

async function coletarNovosParaHistoricoTodos(conta, erros) {
  const chaveUltimaCompleta = `entrega_turbo:todos_ultima_completa_ts:${conta}`;
  const chaveJanelaDesde = `entrega_turbo:todos_janela_desde:${conta}`;
  const chaveJanelaAte = `entrega_turbo:todos_janela_ate:${conta}`;
  const chaveJanelaOffset = `entrega_turbo:todos_janela_offset:${conta}`;

  try {
    let desde = await kvGet(chaveJanelaDesde);
    let ate = await kvGet(chaveJanelaAte);
    let offset = (await kvGet(chaveJanelaOffset)) || 0;

    if (!desde || !ate) {
      const ultimaCompleta = await kvGet(chaveUltimaCompleta);
      desde = ultimaCompleta || new Date(Date.now() - HORAS_JANELA_FLEX * 60 * 60 * 1000).toISOString();
      ate = new Date().toISOString();
      offset = 0;
      await kvSet(chaveJanelaDesde, desde);
      await kvSet(chaveJanelaAte, ate);
      await kvSet(chaveJanelaOffset, 0);
    }

    const inicioExecucao = Date.now();
    let total = null;
    const pedidosParaGravar = [];

    while (Date.now() - inicioExecucao < TEMPO_MAXIMO_TODOS_MS) {
      const pagina = await buscarPedidosPeriodo(conta, desde, ate, offset, 50);
      if (total === null) total = pagina.total;
      if (pagina.results.length === 0) break;

      const tempoRestante = TEMPO_MAXIMO_TODOS_MS - (Date.now() - inicioExecucao);
      const { resultados, processados, falhas } = await processarEmLotes(pagina.results, tempoRestante, async (pedido) => {
        const shipmentId = pedido.shipping && pedido.shipping.id;
        const detalhes = await buscarDetalhesShipment(conta, shipmentId);
        // Prazo oficial do ML (/shipments/{id}/sla) já na entrada, igual ao
        // Flex (Ricardo, 24/12/2026: "cada pedido faz a conferência de quando
        // é para entregar"). Antes o ML geral só ganhava esse prazo quando a
        // reconferência de 10 min passava por ele. Só para pedido ainda no
        // galpão e fora de Flex/Full (que têm prazo próprio ou não aparecem).
        // 1 chamada a mais por pedido novo, dentro do mesmo teto de 4s.
        if (pedido.status !== 'cancelled' && shipmentId
          && (detalhes.status === 'ready_to_ship' || detalhes.status === 'handling' || detalhes.status === 'pending')
          && detalhes.logisticType !== 'self_service' && detalhes.logisticType !== 'fulfillment') {
          const sla = await buscarSlaShipment(conta, shipmentId);
          if (sla && sla.deadline) {
            detalhes.prazo_despacho = detalhes.status === 'pending' ? maisTarde(sla.deadline, detalhes.prazo_despacho) : sla.deadline;
          }
        }
        const pedidoMontado = montarPedidoGenerico(conta, pedido, shipmentId, detalhes);
        // ⚠️ TODO: validar contra um pedido cancelado real do ML se o valor
        // exato é "cancelled" (documentado assim na API de Orders) — a API
        // do ML também tem "invalid" para pedidos com erro de pagamento,
        // que hoje NÃO conta como cancelado (só "cancelled" conta).
        return {
          ...pedidoMontado,
          status_pedido: pedido.status || null,
          cancelado: pedido.status === 'cancelled',
        };
      });
      pedidosParaGravar.push(...resultados);
      offset += processados;
      for (const f of falhas) {
        erros.push({ fonte: `historico_todos_novos:${conta}:${f.item.id}`, mensagem: f.motivo });
      }

      if (processados < pagina.results.length) break; // orçamento acabou no meio da página
      if (total !== null && offset >= total) break;
    }

    await registrarHistoricoTodos(pedidosParaGravar);

    if (total === null || offset >= total) {
      await kvSet(chaveUltimaCompleta, ate);
      await kvDel(chaveJanelaDesde);
      await kvDel(chaveJanelaAte);
      await kvDel(chaveJanelaOffset);
    } else {
      await kvSet(chaveJanelaOffset, offset);
    }
  } catch (err) {
    erros.push({ fonte: `historico_todos:${conta}`, mensagem: err.message });
  }
}

// Mesmo espírito do reverificarPendentesFlex/reverificarPendentesShopeeTodos
// acima, agora pro ML "geral" (historico_todos, marketplace mercado_livre) —
// sem isso, um pedido só era buscado UMA VEZ (quando a coleta incremental de
// "Todos os pedidos" passava por ele) e nunca mais revisitado, porque aquela
// coleta só anda pra frente no tempo (desde/ate sempre avançam). Bug real
// encontrado em produção: pedido ML já ENTREGUE continuava aparecendo como
// "aguardando despacho" no bloco "ML geral" da TV, com contagem de 28+ dias
// (o deadline sintético de listarMlAguardando/montarCards) — o status
// gravado na 1ª (e única) coleta nunca foi atualizado.
// Só re-busca pedido que já tem `shipment_id` gravado (coluna nova em
// historico_todos, ver `?tipo=adicionar-coluna-tipo`) — pedido salvo ANTES
// dela existir fica de fora até um `api/backfill-todos-api.js` tocar nele de
// novo (que já grava shipment_id, via montarPedidoGenerico).
// ⚠️ Reconfere o PEDIDO (buscarPedidoPorId) ANTES do shipment, não só o
// shipment — achado real em produção: um pedido pode ser cancelado DEPOIS
// de já coletado (ex.: mediação de disputa que só termina em cancelamento
// no dia seguinte), e isso só aparece no status do PEDIDO
// (`pedido.status === 'cancelled'`, confirmado via `?tipo=ml-order-raw`) —
// o shipment desse mesmo pedido pode nem mudar de status. Sem essa 2ª
// checagem, o pedido cancelado continuava "aguardando" pra sempre, mesmo
// com a reverificação de shipment já funcionando certo pros outros casos
// (entregue/coletado). Custa até 2 chamadas de API por pedido agora (pedido
// + shipment, quando ainda não cancelado) — mesmo orçamento de tempo (4s),
// só processa menos pedidos por ciclo se a fila for grande.
const TEMPO_MAXIMO_ML_TODOS_RECHECK_MS = 4000;
const FMT_DIA_SP_RECHECK = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' });
const diaSp = (iso) => { const t = iso ? Date.parse(iso) : NaN; return Number.isNaN(t) ? null : FMT_DIA_SP_RECHECK.format(new Date(t)); };

// Conferência 1x por dia (só leitura do Turso, nenhuma chamada ao ML):
// pedidos ML geral que saíram da lista sem bipagem nem cancelamento.
async function conferirMlSaidosSemBipagem() {
  // Chave _v2: roda de novo no mesmo dia em que ganhou o cruzamento com a
  // bipagem (24/12/2026).
  const chave = 'entrega_turbo:ml_geral_conferencia_dia_v2';
  const hoje = FMT_DIA_SP_RECHECK.format(new Date());
  if ((await kvGet(chave)) === hoje) return;
  await kvSet(chave, hoje);
  const linhas = await listarMlSaidosSemBipagem();
  const porMotivo = {};
  for (const l of linhas) {
    const m = `${l.status_envio || '-'}/${l.status_substatus || '-'}`;
    porMotivo[m] = (porMotivo[m] || 0) + 1;
  }
  // Cruza com o relatório de bipagem do galpão (bipagem_diaria, mesmo
  // período, filtro por data com índice): esses pedidos foram bipados e a
  // marcação não chegou ao painel, ou nem foram bipados? Ricardo, 24/12/2026.
  let cruzamento = 'bipagem=indisponivel';
  try {
    await garantirIndiceBipagemTs(getDb());
    const desdeTs = Math.floor((Date.now() - 16 * 24 * 60 * 60 * 1000) / 1000);
    const rsBip = await getDb().execute({
      sql: `SELECT order_id_resolvido, tipo_envio FROM bipagem_diaria WHERE bipado_em_ts >= ?`,
      args: [desdeTs],
    });
    const bipados = new Map();
    let naoResolvidas = 0;
    for (const r of rsBip.rows) {
      if (r.order_id_resolvido) bipados.set(String(r.order_id_resolvido), r.tipo_envio || '-');
      else naoResolvidas += 1;
    }
    const achados = linhas.filter((l) => bipados.has(String(l.order_id)));
    const porTipo = {};
    for (const l of achados) { const t = bipados.get(String(l.order_id)); porTipo[t] = (porTipo[t] || 0) + 1; }
    cruzamento = `no_relatorio_bipagem=${achados.length} bipagens_periodo=${rsBip.rows.length} bipagens_sem_resolver=${naoResolvidas} tipo_envio_dos_achados=${JSON.stringify(porTipo)} achados=${achados.slice(0, 15).map((l) => l.order_id).join(',')}`;
  } catch (err) {
    cruzamento = `bipagem=erro:${err.message}`;
  }
  console.log(`[ml-geral-bipagem] saidos_sem_bipagem=${linhas.length} ${cruzamento}`);
  console.log(`[ml-geral-conferencia] saidos_sem_bipagem=${linhas.length} por_motivo=${JSON.stringify(porMotivo)} pedidos=` +
    linhas.slice(0, 60).map((l) => `${l.order_id}:${l.conta}:${l.status_envio || '-'}/${l.status_substatus || '-'}:criado=${String(l.date_created || '').slice(0, 10)}`).join(','));
}

// A mais tarde de duas datas ISO (qualquer uma pode faltar).
function maisTarde(a, b) {
  const ta = a ? Date.parse(a) : NaN;
  const tb = b ? Date.parse(b) : NaN;
  if (Number.isNaN(ta)) return Number.isNaN(tb) ? (a || b || null) : b;
  if (Number.isNaN(tb)) return a;
  return tb > ta ? b : a;
}

async function reverificarPendentesMlTodos(erros) {
  try {
    const todosPendentes = (await listarMlAguardando(HORAS_JANELA_SHOPEE_TODOS)).filter((p) => p.shipment_id);
    // O orçamento de 4s só cobre ~30 pedidos por rodada. Antes a lista ia
    // sempre do mais antigo, então os mesmos ~30 eram reconferidos e os mais
    // novos nunca (ficavam sem a data de envio do ML, 24/12/2026). Agora:
    // primeiro quem ainda não tem prazo_despacho, depois o resto em rodízio
    // (posição guardada em kv). Mesmo orçamento, nenhuma chamada a mais.
    const semData = todosPendentes.filter((p) => !p.prazo_despacho);
    const comData = todosPendentes.filter((p) => p.prazo_despacho);
    const chaveRodizio = 'entrega_turbo:ml_todos_recheck_rodizio';
    let inicioRodizio = Number(await kvGet(chaveRodizio)) || 0;
    if (inicioRodizio >= comData.length) inicioRodizio = 0;
    const pendentes = semData.concat(comData.slice(inicioRodizio), comData.slice(0, inicioRodizio));

    // Prazo oficial do ML (/shipments/{id}/sla), o mesmo do Flex: é a data
    // que a tela do vendedor mostra ("Leve o pacote à agência segunda-feira").
    // estimated_handling_limit sozinho dava hoje para pedido que o ML manda
    // levar depois do feriado (Ricardo, 24/12/2026). 1 chamada a mais por
    // pedido ainda no galpão, dentro do mesmo teto de 4s.
    const slaStats = { consultados: 0, com_sla: 0, mudou_dia: 0, exemplos: [], pendentes: [] };
    const { resultados, processados } = await processarEmLotes(pendentes, TEMPO_MAXIMO_ML_TODOS_RECHECK_MS, async (pedido) => {
      try {
        // Reconfere o PEDIDO em si primeiro (não só o shipment) — um pedido
        // pode ser cancelado DEPOIS de já coletado (ex.: mediação de disputa
        // que termina em cancelamento só no dia seguinte), e só o status do
        // pedido reflete isso; o shipment de um pedido cancelado às vezes
        // nem chega a mudar de status. Caso real confirmado em produção via
        // ?tipo=ml-order-raw.
        const pedidoAtual = await buscarPedidoPorId(pedido.conta, pedido.order_id);
        if (pedidoAtual.status === 'cancelled') {
          return { ...pedido, status_pedido: pedidoAtual.status, cancelado: true };
        }

        const detalhes = await buscarDetalhesShipment(pedido.conta, pedido.shipment_id);
        const dataVenda = new Date(pedido.date_created).getTime();
        const horasAteEntrega = detalhes.entregue_em
          ? (new Date(detalhes.entregue_em).getTime() - dataVenda) / (60 * 60 * 1000)
          : null;
        let prazoDespacho = detalhes.prazo_despacho || pedido.prazo_despacho || null;
        const statusAgora = detalhes.status || pedido.status_envio;
        // 'pending' entrou em 27/12/2026: pedido com etiqueta adiada pelo ML
        // ("Para enviar amanhã") fica pendente e nunca buscava o prazo
        // oficial; a TV mostrava "hoje 16h" (print do Ricardo). Para ele vale
        // a data mais tarde entre o prazo oficial e a que veio no envio.
        if (statusAgora === 'ready_to_ship' || statusAgora === 'handling' || statusAgora === 'pending') {
          slaStats.consultados += 1;
          const sla = await buscarSlaShipment(pedido.conta, pedido.shipment_id);
          const diaAntes = diaSp(prazoDespacho);
          if (sla && sla.deadline) {
            slaStats.com_sla += 1;
            if (diaAntes !== diaSp(sla.deadline)) slaStats.mudou_dia += 1;
            if (slaStats.exemplos.length < 3) {
              slaStats.exemplos.push(`${pedido.order_id}:${detalhes.substatus || '-'}:limite=${diaAntes || '-'}:sla=${diaSp(sla.deadline)}`);
            }
            prazoDespacho = statusAgora === 'pending' ? maisTarde(sla.deadline, detalhes.prazo_despacho) : sla.deadline;
          }
          if (statusAgora === 'pending' && slaStats.pendentes.length < 5) {
            slaStats.pendentes.push(`${pedido.order_id}:${detalhes.substatus || '-'}:antes=${diaAntes || '-'}:sla=${sla && sla.deadline ? sla.deadline : '-'}:${detalhes.prazo_diag || '-'}:fica=${prazoDespacho || '-'}`);
          }
        }
        let atrasado = null;
        const prazoAtual = detalhes.prazo_entrega || pedido.prazo_entrega;
        if (prazoAtual) {
          const prazoMs = new Date(prazoAtual).getTime();
          atrasado = detalhes.entregue_em
            ? new Date(detalhes.entregue_em).getTime() > prazoMs
            : (detalhes.status !== 'cancelled' ? Date.now() > prazoMs : null);
        }
        return {
          ...pedido,
          status_pedido: pedidoAtual.status,
          // detalhes.status vem null quando buscarDetalhesShipment falha
          // (shipment_id inválido/corrompido, rate limit, etc. — o erro é
          // engolido lá dentro e devolve tudo null). Sem o fallback pro
          // valor antigo, uma falha de reconferência APAGAVA um
          // status_envio que já estava correto (ex.: "handling") de volta
          // pra null — e null cai fora de listarMlAguardando (não bate em
          // nenhum dos status aceitos), então o pedido some da TV e nunca
          // mais é reconferido (a mesma consulta decide quem reconferir).
          // Bug real confirmado em produção (out/2026): causa raiz de fato
          // era o shipment_id salvo com ".0" no final (ver montarPedidoGenerico
          // em lib/mlAllOrders.js), mas mesmo corrigindo isso, qualquer OUTRA
          // falha transitória de API faria a mesma coisa sem esse fallback —
          // os demais campos abaixo (estado/cidade/coletado_em/entregue_em)
          // já tinham essa proteção, só status_envio não tinha.
          status_envio: detalhes.status || pedido.status_envio,
          status_substatus: detalhes.substatus || pedido.status_substatus,
          estado: detalhes.estado || pedido.estado,
          cidade: detalhes.cidade || pedido.cidade,
          coletado_em: detalhes.coletado_em || pedido.coletado_em || null,
          entregue_em: detalhes.entregue_em || pedido.entregue_em || null,
          horas_ate_entrega: horasAteEntrega,
          prazo_entrega: prazoAtual || null,
          prazo_despacho: prazoDespacho,
          atrasado,
        };
      } catch (err) {
        erros.push({ fonte: `ml_todos_recheck:${pedido.order_id}`, mensagem: err.message });
        return null;
      }
    });

    if (resultados.length > 0) {
      await registrarHistoricoTodos(resultados);
    }
    // Quem saiu da lista nesta rodada e por quê (Ricardo, 24/12/2026: o ML
    // geral caiu sem nenhum despacho no dia). Só log, sem chamada nova.
    const saidas = resultados.filter((r) => r.cancelado
      || !['pending', 'handling', 'ready_to_ship'].includes(r.status_envio)
      || STATUS_SUBSTATUS_JA_DESPACHADO.includes(r.status_substatus));
    if (saidas.length > 0) {
      console.log(`[ml-geral-saiu] qtd=${saidas.length} ` + saidas.slice(0, 40)
        .map((r) => `${r.order_id}:${r.conta}:${r.cancelado ? 'cancelado' : `${r.status_envio || '-'}/${r.status_substatus || '-'}`}`).join(','));
    }
    if (comData.length > 0) {
      const andouNoRodizio = Math.max(0, processados - semData.length);
      await kvSet(chaveRodizio, (inicioRodizio + andouNoRodizio) % comData.length);
    }
    if (slaStats.pendentes.length) console.log(`[ml-geral-pendente] ${slaStats.pendentes.join(' | ')}`);
    console.log(`[ml-geral-recheck] pendentes=${todosPendentes.length} sem_data=${semData.length} reconferidos=${processados} com_data_agora=${resultados.filter((r) => r.prazo_despacho).length} sla_consultados=${slaStats.consultados} sla_com_data=${slaStats.com_sla} sla_mudou_dia=${slaStats.mudou_dia} exemplos=${slaStats.exemplos.join(',')}`);
  } catch (err) {
    erros.push({ fonte: 'ml_todos_recheck_geral', mensagem: err.message });
  }
}

// -------- Histórico geral ("Todos os pedidos") — Shopee, incremental, em lotes --------
// Mesmo espírito do coletor acima (Mercado Livre), mas adaptado à paginação
// da Shopee, que usa CURSOR opaco em vez de offset numérico.
const TEMPO_MAXIMO_TODOS_SHOPEE_MS = 4000;

async function coletarNovosParaHistoricoTodosShopee(loja, erros) {
  const chaveUltimaCompleta = `entrega_turbo:todos_shopee_ultima_completa_ts:${loja}`;
  const chaveJanelaDesde = `entrega_turbo:todos_shopee_janela_desde:${loja}`;
  const chaveJanelaAte = `entrega_turbo:todos_shopee_janela_ate:${loja}`;
  const chaveJanelaCursor = `entrega_turbo:todos_shopee_janela_cursor:${loja}`;

  try {
    let desde = await kvGet(chaveJanelaDesde);
    let ate = await kvGet(chaveJanelaAte);
    let cursor = await kvGet(chaveJanelaCursor);

    if (!desde || !ate) {
      const ultimaCompleta = await kvGet(chaveUltimaCompleta);
      const desdeMs = ultimaCompleta
        ? new Date(ultimaCompleta).getTime()
        : Date.now() - HORAS_JANELA_SHOPEE_TODOS * 60 * 60 * 1000;
      desde = Math.floor(desdeMs / 1000); // Shopee usa epoch em segundos
      ate = Math.floor(Date.now() / 1000);
      cursor = null;
      await kvSet(chaveJanelaDesde, desde);
      await kvSet(chaveJanelaAte, ate);
      await kvDel(chaveJanelaCursor);
    } else {
      desde = Number(desde);
      ate = Number(ate);
    }

    const inicioExecucao = Date.now();
    const pedidosParaGravar = [];
    let terminouJanela = false;

    while (Date.now() - inicioExecucao < TEMPO_MAXIMO_TODOS_SHOPEE_MS) {
      const pagina = await buscarPedidosPeriodoShopee(loja, desde, ate, cursor, 50);
      if (pagina.results.length === 0) { terminouJanela = true; break; }

      const orderSnList = pagina.results.map((p) => p.order_sn);
      const detalhes = await buscarDetalhesCompletosShopee(loja, orderSnList);
      for (const pedido of detalhes) {
        pedidosParaGravar.push(montarPedidoGenericoShopee(loja, pedido));
      }

      cursor = pagina.nextCursor;
      if (!pagina.more || !cursor) { terminouJanela = true; break; }
      await kvSet(chaveJanelaCursor, cursor);
    }

    await registrarHistoricoTodos(pedidosParaGravar);

    if (terminouJanela) {
      await kvSet(chaveUltimaCompleta, new Date(ate * 1000).toISOString());
      await kvDel(chaveJanelaDesde);
      await kvDel(chaveJanelaAte);
      await kvDel(chaveJanelaCursor);
    }
  } catch (err) {
    erros.push({ fonte: `historico_todos_shopee:${loja}`, mensagem: err.message });
  }
}

// -------- Flex — incremental (novos) + reverificação (pendentes), em lotes --------
const TEMPO_MAXIMO_FLEX_NOVOS_MS = 4000;
const TEMPO_MAXIMO_FLEX_RECHECK_MS = 4000;

async function coletarNovosFlex(conta, erros) {
  const chaveUltimaCompleta = `entrega_turbo:flex_ultima_completa_ts:${conta}`;
  const chaveJanelaDesde = `entrega_turbo:flex_janela_desde:${conta}`;
  const chaveJanelaAte = `entrega_turbo:flex_janela_ate:${conta}`;
  const chaveJanelaOffset = `entrega_turbo:flex_janela_offset:${conta}`;

  try {
    let desde = await kvGet(chaveJanelaDesde);
    let ate = await kvGet(chaveJanelaAte);
    let offset = (await kvGet(chaveJanelaOffset)) || 0;

    if (!desde || !ate) {
      const ultimaCompleta = await kvGet(chaveUltimaCompleta);
      desde = ultimaCompleta || new Date(Date.now() - HORAS_JANELA_FLEX * 60 * 60 * 1000).toISOString();
      ate = new Date().toISOString();
      offset = 0;
      await kvSet(chaveJanelaDesde, desde);
      await kvSet(chaveJanelaAte, ate);
      await kvSet(chaveJanelaOffset, 0);
    }

    const inicioExecucao = Date.now();
    let total = null;
    const pedidosParaGravar = [];

    while (Date.now() - inicioExecucao < TEMPO_MAXIMO_FLEX_NOVOS_MS) {
      const pagina = await buscarPedidosPeriodo(conta, desde, ate, offset, 50);
      if (total === null) total = pagina.total;
      if (pagina.results.length === 0) break;

      const tempoRestante = TEMPO_MAXIMO_FLEX_NOVOS_MS - (Date.now() - inicioExecucao);
      const { resultados, processados, falhas } = await processarEmLotes(pagina.results, tempoRestante, async (pedido) => {
        const shipmentId = pedido.shipping && pedido.shipping.id;
        const info = await verificarFlex(conta, shipmentId);
        return info ? montarPedidoFlex(conta, pedido, shipmentId, info) : null;
      });
      pedidosParaGravar.push(...resultados);
      offset += processados;
      // `verificarFlex` deixa erro subir de propósito (ver comentário no
      // próprio arquivo) — sem registrar aqui, uma falha transitória de API
      // nesse pedido específico desaparecia sem deixar rastro nenhum (bug
      // real confirmado em produção, out/2026: pedido #2000018758478948,
      // Flex de verdade e genuinamente aguardando coleta, nunca chegou a
      // ser gravado em historico_flex). Visibilidade só — não re-tenta
      // sozinho; recuperar um pedido já pulado precisa de
      // api/backfill-flex-api.js cobrindo a janela em que ele foi criado.
      for (const f of falhas) {
        erros.push({ fonte: `flex_novos:${conta}:${f.item.id}`, mensagem: f.motivo });
      }

      if (processados < pagina.results.length) break;
      if (total !== null && offset >= total) break;
    }

    await registrarHistoricoFlex(pedidosParaGravar);

    if (total === null || offset >= total) {
      await kvSet(chaveUltimaCompleta, ate);
      await kvDel(chaveJanelaDesde);
      await kvDel(chaveJanelaAte);
      await kvDel(chaveJanelaOffset);
    } else {
      await kvSet(chaveJanelaOffset, offset);
    }
  } catch (err) {
    erros.push({ fonte: `flex_novos:${conta}`, mensagem: err.message });
  }
}

async function reverificarPendentesFlex(erros) {
  try {
    const recentes = await listarRecentes(HORAS_JANELA_FLEX);
    const pendentes = recentes.filter((p) => (p.categoria || 'aguardando') === 'aguardando' && p.shipment_id);

    const { resultados } = await processarEmLotes(pendentes, TEMPO_MAXIMO_FLEX_RECHECK_MS, async (pedido) => {
      try {
        return await reverificarStatusPedido(pedido);
      } catch (err) {
        erros.push({ fonte: `flex_recheck:${pedido.order_id}`, mensagem: err.message });
        return null;
      }
    });

    if (resultados.length > 0) {
      await registrarHistoricoFlex(resultados);
    }
    console.log(`[flex-prazo-diag] pendentes=${pendentes.length} reconferidos=${resultados.length} exemplos=${tirarDiagnosticoFlex().join(' | ')}`);
  } catch (err) {
    erros.push({ fonte: 'flex_recheck_geral', mensagem: err.message });
  }
}

// Mesmo espírito do reverificarPendentesFlex, pro Turbo da Shopee — sem
// isso, um pedido Turbo preso (nunca coletado) desaparecia do painel depois
// de sair da janela de busca recente, mesmo continuando parado de verdade.
const TEMPO_MAXIMO_TURBO_RECHECK_MS = 3000;

async function reverificarPendentesTurbo(erros) {
  try {
    const recentes = await listarRecentesTurbo(HORAS_JANELA_FLEX);
    const pendentes = recentes.filter((p) => p.categoria === 'aguardando');

    const { resultados } = await processarEmLotes(pendentes, TEMPO_MAXIMO_TURBO_RECHECK_MS, async (pedido) => {
      try {
        return await reverificarPedidoTurbo(pedido.conta, pedido.order_id);
      } catch (err) {
        erros.push({ fonte: `turbo_recheck:${pedido.order_id}`, mensagem: err.message });
        return null;
      }
    });

    if (resultados.length > 0) {
      await registrarHistoricoTurboLive(resultados);
    }
  } catch (err) {
    erros.push({ fonte: 'turbo_recheck_geral', mensagem: err.message });
  }
}

// Mesmo espírito do reverificarPendentesFlex/Turbo, pro Shopee "geral" —
// sem isso, um pedido só era buscado UMA VEZ (quando a coleta incremental
// de "Todos os pedidos" passava por ele) e nunca mais revisitado, porque
// essa coleta só anda pra frente no tempo. Na prática isso deixava
// pedidos cancelados DEPOIS de descobertos (ex: UNPAID que a Shopee
// cancela sozinha por falta de pagamento — caso real: 260913UU6E4QD1)
// presos como "aguardando" pra sempre, e pedidos sem ship_by_date ainda
// (só existe depois que o pagamento é confirmado) nunca ganhavam o
// cronômetro. Busca em lote (até 50 por chamada, limite da API da
// Shopee) em vez de um pedido por vez — bem mais barato que o
// reverificarPendentesFlex/Turbo de cima.
const TAMANHO_LOTE_SHOPEE_TODOS_RECHECK = 50;

async function reverificarPendentesShopeeTodos(erros) {
  try {
    // Usa a versão AMPLA (inclui UNPAID/INVOICE_PENDING) — o painel só
    // mostra pedido pago (listarShopeeAguardando), mas alguém precisa
    // continuar consultando os não pagos, senão eles nunca mais são
    // revisitados e ficam invisíveis pra sempre, mesmo depois de pagos.
    const pendentes = await listarShopeePendentesParaReverificar(HORAS_JANELA_SHOPEE_TODOS);
    const porLoja = {};
    for (const p of pendentes) {
      if (!p.conta) continue;
      (porLoja[p.conta] = porLoja[p.conta] || []).push(String(p.order_id));
    }

    for (const [loja, orderSnList] of Object.entries(porLoja)) {
      for (let i = 0; i < orderSnList.length; i += TAMANHO_LOTE_SHOPEE_TODOS_RECHECK) {
        const lote = orderSnList.slice(i, i + TAMANHO_LOTE_SHOPEE_TODOS_RECHECK);
        try {
          const detalhes = await buscarDetalhesCompletosShopee(loja, lote);
          const pedidosMontados = detalhes.map((d) => montarPedidoGenericoShopee(loja, d));
          await registrarHistoricoTodos(pedidosMontados);
        } catch (err) {
          erros.push({ fonte: `shopee_todos_recheck:${loja}`, mensagem: err.message });
        }
      }
    }
  } catch (err) {
    erros.push({ fonte: 'shopee_todos_recheck_geral', mensagem: err.message });
  }
}

// Começa depois do último pedido conferido na rodada anterior e dá a volta:
// pedido que demora a ser entregue não trava os outros (cada rodada tem teto
// de tempo e não chega ao fim de uma lista grande).
async function emRodizio(chave, lista) {
  const cursor = (await kvGet(chave)) || 0;
  const i = lista.findIndex((p) => new Date(p.date_created).getTime() > cursor);
  return i <= 0 ? lista : lista.slice(i).concat(lista.slice(0, i));
}

async function conferirEntregas(erros) {
  const resumo = { flex: 0, ml: 0, shopee: 0, entregues: 0 };
  // Flex (historico_flex): reverificarStatusPedido já devolve categoria
  // 'entregue'. Só grava quando ENTREGOU (ou cancelou): o pedido bipado no
  // galpão pode ainda constar como não coletado no ML, e gravar o resultado
  // nesse caso voltaria a bipagem para "aguardando".
  try {
    const lista = await emRodizio('entrega_turbo:conferencia_entregas_cursor_flex', await listarColetadosSemEntrega(DIAS_JANELA_ENTREGAS));
    const { resultados, processados } = await processarEmLotes(lista, TEMPO_MAXIMO_ENTREGAS_FLEX_MS, async (pedido) => {
      try { return await reverificarStatusPedido(pedido); } catch (err) {
        erros.push({ fonte: `entregas_flex:${pedido.order_id}`, mensagem: err.message }); return null;
      }
    });
    resumo.flex = processados;
    const prontos = resultados.filter((p) => p.categoria === 'entregue' || p.categoria === 'cancelado');
    if (prontos.length) await registrarHistoricoFlex(prontos);
    resumo.entregues += prontos.filter((p) => p.categoria === 'entregue').length;
    if (processados) await kvSet('entrega_turbo:conferencia_entregas_cursor_flex', new Date(lista[processados - 1].date_created).getTime());
  } catch (err) {
    erros.push({ fonte: 'entregas_flex_geral', mensagem: err.message });
  }

  let candidatos = [];
  try { candidatos = await listarBipadosSemEntrega(DIAS_JANELA_ENTREGAS); } catch (err) {
    erros.push({ fonte: 'entregas_lista', mensagem: err.message });
  }

  // Mercado Livre (geral): 1 chamada por pedido (shipment). Só grava quando
  // o shipment já foi entregue.
  try {
    const ml = await emRodizio('entrega_turbo:conferencia_entregas_cursor_ml',
      candidatos.filter((p) => p.marketplace === 'mercado_livre' && p.shipment_id));
    const { resultados, processados } = await processarEmLotes(ml, TEMPO_MAXIMO_ENTREGAS_ML_MS, async (pedido) => {
      try {
        const d = await buscarDetalhesShipment(pedido.conta, pedido.shipment_id);
        if (d.status !== 'delivered' || !d.entregue_em) return null;
        const horas = (new Date(d.entregue_em).getTime() - new Date(pedido.date_created).getTime()) / (60 * 60 * 1000);
        const prazoMs = pedido.prazo_entrega ? new Date(pedido.prazo_entrega).getTime() : null;
        return {
          ...pedido,
          status_envio: d.status,
          status_substatus: d.substatus || pedido.status_substatus,
          categoria: 'entregue',
          coletado: true,
          coletado_em: pedido.coletado_em || d.coletado_em || null,
          entregue_em: d.entregue_em,
          horas_ate_entrega: horas,
          atrasado: prazoMs ? new Date(d.entregue_em).getTime() > prazoMs : pedido.atrasado,
        };
      } catch (err) {
        erros.push({ fonte: `entregas_ml:${pedido.order_id}`, mensagem: err.message }); return null;
      }
    });
    resumo.ml = processados;
    if (resultados.length) await registrarHistoricoTodos(resultados);
    resumo.entregues += resultados.length;
    if (processados) await kvSet('entrega_turbo:conferencia_entregas_cursor_ml', new Date(ml[processados - 1].date_created).getTime());
  } catch (err) {
    erros.push({ fonte: 'entregas_ml_geral', mensagem: err.message });
  }

  // Shopee: 1 chamada a cada 50 pedidos (mesmo caminho da reconferência de
  // "Todos os pedidos"). Grava só quem mudou de status; categoria/coleta
  // marcadas pela bipagem são preservadas por registrarHistoricoTodos.
  // Entregue = status COMPLETED (ver etapaDoPedido em analytics-todos-data.js).
  try {
    const porLoja = {};
    candidatos.filter((p) => p.marketplace === 'shopee' && p.conta)
      .forEach((p) => { (porLoja[p.conta] = porLoja[p.conta] || []).push(p); });
    for (const [loja, todos] of Object.entries(porLoja)) {
      const inicioLoja = Date.now();
      const chaveCursor = `entrega_turbo:conferencia_entregas_cursor_shopee_${loja}`;
      const pedidos = await emRodizio(chaveCursor, todos);
      const statusAntes = new Map(pedidos.map((p) => [String(p.order_id), p.status_pedido]));
      for (let i = 0; i < pedidos.length; i += TAMANHO_LOTE_SHOPEE_TODOS_RECHECK) {
        // Teto de tempo: o que sobrar fica para a próxima rodada (rodízio).
        if (Date.now() - inicioLoja >= TEMPO_MAXIMO_ENTREGAS_SHOPEE_POR_LOJA_MS) break;
        const fatia = pedidos.slice(i, i + TAMANHO_LOTE_SHOPEE_TODOS_RECHECK);
        const lote = fatia.map((p) => String(p.order_id));
        try {
          const detalhes = await buscarDetalhesCompletosShopee(loja, lote);
          const mudaram = detalhes.map((d) => montarPedidoGenericoShopee(loja, d))
            .filter((p) => p.status_pedido && p.status_pedido !== statusAntes.get(String(p.order_id)));
          if (mudaram.length) await registrarHistoricoTodos(mudaram);
          resumo.shopee += lote.length;
          resumo.entregues += mudaram.filter((p) => p.status_pedido === 'COMPLETED').length;
          await kvSet(chaveCursor, new Date(fatia[fatia.length - 1].date_created).getTime());
        } catch (err) {
          erros.push({ fonte: `entregas_shopee:${loja}`, mensagem: err.message });
        }
      }
    }
  } catch (err) {
    erros.push({ fonte: 'entregas_shopee_geral', mensagem: err.message });
  }
  return resumo;
}

// Busca os claims do período UMA vez e já sai classificado em devolução
// (produto físico voltando) e reclamação (mediação/disputa que nunca virou
// devolução) — ver lib/mlClaims.js. Uma única rodada de chamadas cobre os
// dois grupos, sem custo extra de API/CPU em relação à versão antiga que só
// tratava devolução.
async function enriquecerDevolucoes(conta, erros) {
  try {
    const desde = new Date(Date.now() - DIAS_JANELA_DEVOLUCOES * 24 * 60 * 60 * 1000).toISOString();
    const ate = new Date().toISOString();
    const { devolucoes, reclamacoes } = await buscarClaimsClassificadosPeriodo(conta, desde, ate);

    let atualizados = 0;
    for (const [orderId, info] of Object.entries(devolucoes)) {
      const idUnico = `mercado_livre:${orderId}`;
      const marcou = await marcarDevolucao(idUnico, {
        claimId: info.claim_id,
        status: info.status,
        reasonId: info.reason_id,
        reembolsado: info.reembolsado,
      });
      if (marcou) atualizados++;
    }
    for (const [orderId, info] of Object.entries(reclamacoes)) {
      const idUnico = `mercado_livre:${orderId}`;
      const marcou = await marcarReclamacao(idUnico, {
        claimId: info.claim_id,
        status: info.status,
        motivo: info.reason_id,
        tipo: info.tipo,
      });
      if (marcou) atualizados++;
    }
    return atualizados;
  } catch (err) {
    erros.push({ fonte: `devolucoes:${conta}`, mensagem: err.message });
    return 0;
  }
}

async function enriquecerDevolucoesShopee(loja, erros) {
  try {
    const ateEpoch = Math.floor(Date.now() / 1000);
    const desdeEpoch = ateEpoch - DIAS_JANELA_DEVOLUCOES * 24 * 60 * 60;
    const devolucoesPorPedido = await buscarDevolucoesShopeePorPedido(loja, desdeEpoch, ateEpoch);

    let atualizados = 0;
    for (const [orderSn, info] of Object.entries(devolucoesPorPedido)) {
      const idUnico = `shopee:${orderSn}`;
      const marcou = await marcarDevolucao(idUnico, {
        claimId: info.return_sn,
        status: info.status,
        reasonId: info.reason,
        reembolsado: info.reembolsado,
      });
      if (marcou) atualizados++;
    }
    return atualizados;
  } catch (err) {
    erros.push({ fonte: `devolucoes_shopee:${loja}`, mensagem: err.message });
    return 0;
  }
}

// Instrumentação temporária pra medir o custo real de CPU de cada bloco
// (Flex, Todos ML, Shopee, Devoluções) - ver CLAUDE.md, seção de orçamento
// de CPU. Os números de antes eram estimativa por frequência, não medição;
// isso loga o tempo de parede de cada bloco pra puxar dos logs da Vercel
// depois de rodar um tempo, e decidir com dado real quais throttles dá
// pra alargar. Remover depois de decidido (baixo custo, mas é só ruído
// permanente se ficar pra sempre).
async function medirTempo(nome, fn) {
  const inicio = Date.now();
  try {
    return await fn();
  } finally {
    console.log(`[collect-timing] ${nome}=${Date.now() - inicio}ms`);
  }
}

// Projeção Financeira (Mercado Pago + Shopee + Omie) NÃO roda automaticamente
// no cron — é cara demais pra rodar sem controle (Shopee faz 1 chamada extra
// por pedido em aberto, Omie pagina boa parte do histórico de títulos, ver
// lib/shopeeProjecao.js/lib/omieContasPagar.js) e o dado não precisa estar
// sempre fresco. Em vez disso, é 100% sob demanda: o botão "Atualizar agora"
// em public/projecao-financeira.html chama esta mesma rota com ?acao=
// projecao-financeira-manual, autenticado pela sessão de admin do login
// único (não pelo CRON_SECRET) — decisão do dono do projeto.
//
// Buscar as 6 partes (MP x2, Shopee x2, Omie x2) numa função só, sequencial,
// já causou timeout de verdade em produção: a Shopee Ricapet sozinha pode
// fazer até 300 chamadas de API (ver MAX_CONSULTAS_ESCROW em
// lib/shopeeProjecao.js) e já bateu nesse teto — passa fácil do tempo de
// função da Vercel. Por isso ?fonte= busca só UMA parte por vez (o frontend
// chama as 6 em sequência, mostrando progresso) — cada chamada fica curta o
// suficiente pra nunca estourar. Sem ?fonte=, mantém o comportamento antigo
// (busca tudo numa chamada só) só por compatibilidade — não é mais o que a
// tela usa.
const FONTES_PROJECAO = {
  'mercado-pago': { contas: ['ricapet', 'thapets'], chave: 'mercadoPago', coletar: coletarProjecaoFinanceira },
  shopee: { contas: LOJAS_SHOPEE, chave: 'shopee', coletar: coletarProjecaoFinanceiraShopee },
  omie: { contas: ['ricapet', 'thapets'], chave: 'omie', coletar: coletarContasPagar },
};

async function coletarUmaPecaProjecaoFinanceira(fonte, conta) {
  const def = FONTES_PROJECAO[fonte];
  if (!def) throw new Error(`fonte inválida: ${fonte}. Use mercado-pago, shopee ou omie.`);
  if (!def.contas.includes(conta)) throw new Error(`conta/loja inválida pra ${fonte}: ${conta}`);

  const anterior = (await kvGet('entrega_turbo:ultima_coleta_projecao_financeira')) || { contas: {} };
  const contas = anterior.contas || {};
  contas[conta] = contas[conta] || {};
  try {
    contas[conta][def.chave] = await def.coletar(conta);
  } catch (err) {
    contas[conta][def.chave] = { erro: err.message };
  }

  const resultadoFinal = { atualizado_em: new Date().toISOString(), contas };
  await kvSet('entrega_turbo:ultima_coleta_projecao_financeira', resultadoFinal);
  return resultadoFinal;
}

async function coletarProjecaoFinanceiraManual(req, res) {
  const sessao = req.query.sessao || (req.body && req.body.sessao);
  const resultado = await obterAdminSessao(sessao, getDb(), 'projecao-financeira');
  if (resultado.erro) {
    res.status(resultado.status).json({ error: resultado.erro });
    return;
  }

  const fonte = req.query.fonte;
  if (fonte) {
    const conta = req.query.conta || req.query.loja;
    if (!conta) { res.status(400).json({ error: 'Use ?fonte=mercado-pago|shopee|omie&conta=ricapet|thapets' }); return; }
    try {
      const resultadoFinal = await coletarUmaPecaProjecaoFinanceira(fonte, conta);
      res.status(200).json({ ok: true, ...resultadoFinal });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
    return;
  }

  // Compatibilidade: sem ?fonte=, busca tudo numa chamada só (arriscado, ver
  // aviso acima) — o frontend não usa mais este caminho.
  const contas = { ricapet: {}, thapets: {} };

  for (const conta of ['ricapet', 'thapets']) {
    try {
      contas[conta].mercadoPago = await coletarProjecaoFinanceira(conta);
    } catch (err) {
      contas[conta].mercadoPago = { erro: err.message };
    }
  }

  for (const loja of LOJAS_SHOPEE) {
    try {
      contas[loja].shopee = await coletarProjecaoFinanceiraShopee(loja);
    } catch (err) {
      contas[loja].shopee = { erro: err.message };
    }
  }

  for (const conta of ['ricapet', 'thapets']) {
    try {
      contas[conta].omie = await coletarContasPagar(conta);
    } catch (err) {
      contas[conta].omie = { erro: err.message };
    }
  }

  const resultadoFinal = { atualizado_em: new Date().toISOString(), contas };
  await kvSet('entrega_turbo:ultima_coleta_projecao_financeira', resultadoFinal);
  res.status(200).json({ ok: true, ...resultadoFinal });
}

module.exports = async (req, res) => {
  if (req.query.acao === 'projecao-financeira-manual') {
    return await coletarProjecaoFinanceiraManual(req, res);
  }

  const cronSecret = process.env.CRON_SECRET;
  const isVercelCron = req.headers['x-vercel-cron'] !== undefined;
  const hasValidSecret = cronSecret && req.query.secret === cronSecret;

  if (!isVercelCron && !hasValidSecret) {
    res.status(401).json({ error: 'Não autorizado' });
    return;
  }

  const ultimaExecucao = await kvGet('entrega_turbo:ultima_execucao_ts');
  const agora = Date.now();
  if (ultimaExecucao && agora - ultimaExecucao < INTERVALO_MINIMO_MS) {
    res.status(200).json({
      ok: true,
      pulado: true,
      motivo: `Última execução há ${Math.round((agora - ultimaExecucao) / 1000)}s, mínimo é ${INTERVALO_MINIMO_MS / 1000}s.`,
    });
    return;
  }
  await kvSet('entrega_turbo:ultima_execucao_ts', agora);

  const erros = [];

  // -------- Shopee: throttle próprio, roda no máximo a cada 15 min --------
  const ultimaExecucaoShopee = await kvGet('entrega_turbo:ultima_execucao_shopee_ts');
  const deveRodarShopee = !ultimaExecucaoShopee || (agora - ultimaExecucaoShopee >= INTERVALO_MINIMO_SHOPEE_MS);

  let totalShopeeTurbo = null; // null = não rodou nesta execução

  if (deveRodarShopee) {
    await medirTempo('shopee', async () => {
    await kvSet('entrega_turbo:ultima_execucao_shopee_ts', agora);

    let pedidosShopee = [];
    for (const loja of ['ricapet', 'thapets']) {
      try {
        const pedidos = await coletarPedidosTurbo(loja, HORAS_RETROATIVAS);
        pedidosShopee = pedidosShopee.concat(pedidos);
      } catch (err) {
        erros.push({ fonte: `shopee:${loja}`, mensagem: err.message });
      }
    }

    // Grava/atualiza no histórico "ao vivo" (persistente, com categoria) —
    // sem isso, um pedido Turbo preso (nunca coletado) desaparecia do
    // painel depois de sair da janela de busca recente (6h), mesmo
    // continuando parado de verdade. Também reverifica quem já estava
    // "aguardando", pra pegar mudança de status independente de aparecer
    // de novo na busca recente.
    try {
      await registrarHistoricoTurboLive(pedidosShopee);
    } catch (err) {
      erros.push({ fonte: 'historico_turbo_live', mensagem: err.message });
    }
    await reverificarPendentesTurbo(erros);

    try {
      await registrarNoHistoricoTurbo(pedidosShopee, (pedido) => ({
        marketplace: pedido.marketplace,
        conta: pedido.conta || null,
        order_id: pedido.order_id,
        date_created: pedido.date_created,
        total_amount: pedido.total_amount,
        estado: pedido.estado || null,
        cidade: pedido.cidade || null,
        itens: pedido.itens || [],
      }));
    } catch (err) {
      erros.push({ fonte: 'historico', mensagem: err.message });
    }

    for (const loja of LOJAS_SHOPEE) {
      await coletarNovosParaHistoricoTodosShopee(loja, erros);
    }

    await reverificarPendentesShopeeTodos(erros);

    // Snapshot de TODOS os pedidos Shopee ainda aguardando (qualquer forma
    // de entrega, não só Entrega Turbo) — pedido do painel de expedição pra
    // dar visibilidade de volume além do que já tem promessa expressa.
    // Reaproveita o histórico geral que a coleta acima acabou de atualizar,
    // sem nenhuma chamada de API nova (mesmo orçamento de CPU de
    // dashboard-data.js, só leitura do Turso).
    try {
      const pedidosShopeeAguardando = await listarShopeeAguardando(HORAS_JANELA_SHOPEE_TODOS);
      // coletados_hoje: só pra seção "Coletados hoje" da TV (ver
      // listarColetadosHojeTodos). Fica fora de "pedidos" de propósito —
      // index.html e analytics-todos-data leem "pedidos" como aguardando.
      const shopeeColetadosHoje = await listarColetadosHojeTodos('shopee');
      await kvSet('entrega_turbo:ultima_coleta_shopee_todos', {
        atualizado_em: new Date().toISOString(),
        pedidos: pedidosShopeeAguardando,
        total: pedidosShopeeAguardando.length,
        coletados_hoje: shopeeColetadosHoje,
      });
    } catch (err) {
      erros.push({ fonte: 'shopee_todos_snapshot', mensagem: err.message });
    }

    // Só grava depois de TUDO rodar (Turbo, histórico Turbo E histórico
    // geral) — salvar antes fazia erros das etapas seguintes nunca
    // aparecerem pra quem lê entrega_turbo:ultima_coleta (bug real: erros
    // do coletor de "Todos os pedidos" da Shopee ficavam invisíveis, porque
    // o kvSet já tinha serializado o array `erros` antes desse coletor rodar).
    const pedidosAoVivo = await listarRecentesTurbo(HORAS_JANELA_FLEX);
    const resultado = {
      atualizado_em: new Date().toISOString(),
      pedidos: pedidosAoVivo,
      total: pedidosAoVivo.filter((p) => p.categoria === 'aguardando').length,
      erros,
    };
    await kvSet('entrega_turbo:ultima_coleta', resultado);
    totalShopeeTurbo = resultado.total;
    });
  }

  // -------- Mercado Livre: roda toda vez (não usa proxy, sem limite de cota) --------
  await medirTempo('flex', async () => {
    for (const conta of Object.keys(SELLER_IDS)) {
      await coletarNovosFlex(conta, erros);
    }
    await reverificarPendentesFlex(erros);
  });

  const pedidosFlexAtuais = await listarRecentes(HORAS_JANELA_FLEX);
  const resultadoFlex = {
    atualizado_em: new Date().toISOString(),
    pedidos: pedidosFlexAtuais,
    total: pedidosFlexAtuais.length,
    entregues: pedidosFlexAtuais.filter((p) => p.categoria === 'entregue').length,
    coletados_nao_entregues: pedidosFlexAtuais.filter((p) => p.categoria === 'coletado').length,
    aguardando_coleta: pedidosFlexAtuais.filter((p) => (p.categoria || 'aguardando') === 'aguardando').length,
    nao_entregues: pedidosFlexAtuais.filter((p) => p.categoria === 'nao_entregue').length,
  };
  await kvSet('entrega_turbo:ultima_coleta_flex', resultadoFlex);

  // -------- Todos os pedidos (ML): throttle próprio, roda no máximo a cada 5 min --------
  const ultimaExecucaoTodosML = await kvGet('entrega_turbo:ultima_execucao_todos_ml_ts');
  const deveRodarTodosML = !ultimaExecucaoTodosML || (agora - ultimaExecucaoTodosML >= INTERVALO_MINIMO_TODOS_ML_MS);
  if (deveRodarTodosML) {
    await medirTempo('todos_ml', async () => {
      await kvSet('entrega_turbo:ultima_execucao_todos_ml_ts', agora);
      for (const conta of Object.keys(SELLER_IDS)) {
        await coletarNovosParaHistoricoTodos(conta, erros);
      }
      await reverificarPendentesMlTodos(erros);
      try { await conferirMlSaidosSemBipagem(); } catch (err) { erros.push({ fonte: 'ml_geral_conferencia', mensagem: err.message }); }

      // Snapshot de TODOS os pedidos ML ainda aguardando despacho (qualquer
      // forma de entrega, não só Flex) — equivalente ao
      // entrega_turbo:ultima_coleta_shopee_todos acima, pro painel de
      // expedição (tv.html) ter o mesmo "geral" nas duas plataformas.
      // Reaproveita o histórico que o loop acima acabou de atualizar, sem
      // nenhuma chamada de API nova.
      try {
        // Todos os pedidos ML aguardando aparecem na TV; o prazo vem do ML
        // (prazo_despacho) e quem ainda não tem data mostra o motivo no card
        // (Ricardo, 24/12/2026: "quero que os pedidos apareçam normalmente").
        const pedidosMlAguardando = await listarMlAguardando(HORAS_JANELA_SHOPEE_TODOS);
        const mlColetadosHoje = await listarColetadosHojeTodos('mercado_livre');
        await kvSet('entrega_turbo:ultima_coleta_ml_todos', {
          atualizado_em: new Date().toISOString(),
          pedidos: pedidosMlAguardando,
          total: pedidosMlAguardando.length,
          coletados_hoje: mlColetadosHoje,
        });
      } catch (err) {
        erros.push({ fonte: 'ml_todos_snapshot', mensagem: err.message });
      }
    });
  }

  // -------- Devoluções: enriquece pedidos já coletados, throttle próprio --------
  const ultimaExecucaoDevolucoes = await kvGet('entrega_turbo:ultima_execucao_devolucoes_ts');
  const deveRodarDevolucoes = !ultimaExecucaoDevolucoes || (agora - ultimaExecucaoDevolucoes >= INTERVALO_MINIMO_DEVOLUCOES_MS);
  if (deveRodarDevolucoes) {
    await medirTempo('devolucoes', async () => {
      await kvSet('entrega_turbo:ultima_execucao_devolucoes_ts', agora);
      for (const conta of Object.keys(SELLER_IDS)) {
        await enriquecerDevolucoes(conta, erros);
      }
      for (const loja of LOJAS_SHOPEE) {
        await enriquecerDevolucoesShopee(loja, erros);
      }
    });
  }

  // -------- "Total de atraso da semana" (TV) — só lê o Turso, throttle próprio --------
  // Correção única do prazo oficial dos Flex já resolvidos (lib/prazoFlexHistorico.js):
  // até 4s por rodada; depois de concluída, só lê 1 linha do kv.
  let prazosFlexConcluiuAgora = false;
  try {
    const r = await corrigirPrazosFlex({ tempoMaxMs: 4000 });
    prazosFlexConcluiuAgora = r.concluiu_agora;
    if (r.processados !== undefined) console.log(`[flex-prazos] processados=${r.processados} corrigidos=${r.corrigidos} sem_sla=${r.sem_sla} concluido=${r.concluido}`);
  } catch (err) {
    erros.push({ fonte: 'flex_prazos', mensagem: err.message });
  }

  const ultimaExecucaoAtrasoSemana = await kvGet('entrega_turbo:ultima_execucao_atraso_semana_ts');
  const deveRodarAtrasoSemana = prazosFlexConcluiuAgora || !ultimaExecucaoAtrasoSemana || (agora - ultimaExecucaoAtrasoSemana >= INTERVALO_MINIMO_ATRASO_SEMANA_MS);
  if (deveRodarAtrasoSemana) {
    await medirTempo('atraso_semana', async () => {
      await kvSet('entrega_turbo:ultima_execucao_atraso_semana_ts', agora);
      try {
        const atrasoSemana = await calcularAtrasoSemana();
        await kvSet('entrega_turbo:atraso_semana', atrasoSemana);
      } catch (err) {
        erros.push({ fonte: 'atraso_semana', mensagem: err.message });
      }
    });
  }

  // -------- Conferência de entrega (pedidos já bipados) — throttle de 1h --------
  const ultimaConferenciaEntregas = await kvGet('entrega_turbo:ultima_execucao_entregas_ts');
  if (!ultimaConferenciaEntregas || (agora - ultimaConferenciaEntregas >= INTERVALO_MINIMO_ENTREGAS_MS)) {
    await medirTempo('entregas', async () => {
      await kvSet('entrega_turbo:ultima_execucao_entregas_ts', agora);
      const resumo = await conferirEntregas(erros);
      // Quem bipou (dez/2026, aprovado pelo Ricardo): resolve até 50 bipagens
      // pendentes por hora (1-2 chamadas Omie/ML cada), pra o nome aparecer
      // sozinho na tela Status dos Pedidos sem clicar em "Resolver pendentes".
      try {
        const r = await resolverBipagensPendentes(getDb(), { limite: 50, tempoMaxMs: TEMPO_MAXIMO_RESOLVER_BIPAGEM_MS, concorrencia: 4 });
        resumo.bipagens_resolvidas = r.resolvidos;
        resumo.bipagens_processadas = r.processados;
        resumo.bipagens_erros = r.resumoErros;
        // Diagnóstico (Ricardo, 24/12/2026: 63% das bipagens dos últimos 16
        // dias sem pedido ligado). Só leitura, filtrando por data (índice).
        await garantirIndiceBipagemTs(getDb());
        const desdeBip = Math.floor((Date.now() - 16 * 24 * 3600 * 1000) / 1000);
        const rsDiag = await getDb().execute({
          sql: `SELECT CASE WHEN order_id_resolvido IS NOT NULL THEN 'resolvida'
                            WHEN resolver_erro IS NOT NULL THEN 'erro: ' || substr(resolver_erro, 1, 60)
                            WHEN n_id_pedido IS NULL THEN 'sem_n_id_pedido'
                            ELSE 'na_fila' END AS situacao,
                       COUNT(*) AS qtd, MIN(bipado_em_ts) AS primeira, MAX(bipado_em_ts) AS ultima
                FROM bipagem_diaria WHERE bipado_em_ts >= ? GROUP BY situacao ORDER BY qtd DESC LIMIT 15`,
          args: [desdeBip],
        });
        console.log(`[bipagem-resolver] processadas=${r.processados} resolvidas=${r.resolvidos} erros=${JSON.stringify(r.resumoErros)} situacao_16d=` +
          rsDiag.rows.map((x) => `${x.situacao}:${x.qtd}(${diaSp(new Date(Number(x.primeira) * 1000).toISOString())}..${diaSp(new Date(Number(x.ultima) * 1000).toISOString())})`).join(' | '));
      } catch (err) {
        erros.push({ fonte: 'bipagem_resolver_auto', mensagem: err.message });
      }
      await kvSet('entrega_turbo:ultima_conferencia_entregas', { ...resumo, em: new Date().toISOString() });
    });
  }

  // -------- Lucro por venda: comissão/frete dos pedidos novos — throttle de 15 min --------
  const ultimaExecucaoLucro = await kvGet('entrega_turbo:ultima_execucao_lucro_ts');
  if (!ultimaExecucaoLucro || (agora - ultimaExecucaoLucro >= INTERVALO_MINIMO_LUCRO_MS)) {
    await medirTempo('lucro', async () => {
      await kvSet('entrega_turbo:ultima_execucao_lucro_ts', agora);
      try {
        const r = await preencherCustosPedidos({ tempoMaxMs: TEMPO_MAXIMO_LUCRO_MS });
        await kvSet('entrega_turbo:ultima_coleta_lucro', { ...r, em: new Date().toISOString() });
      } catch (err) {
        erros.push({ fonte: 'lucro_custos', mensagem: err.message });
      }
    });
  }

  const ultimaExecucaoLucroOmie = await kvGet('entrega_turbo:ultima_execucao_lucro_omie_ts');
  if (!ultimaExecucaoLucroOmie || (agora - ultimaExecucaoLucroOmie >= INTERVALO_MINIMO_LUCRO_OMIE_MS)) {
    await medirTempo('lucro_omie', async () => {
      await kvSet('entrega_turbo:ultima_execucao_lucro_omie_ts', agora);
      try {
        const r = await atualizarCustosOmie({ tempoMaxMs: TEMPO_MAXIMO_LUCRO_OMIE_MS });
        if (r && r.erro) erros.push({ fonte: `lucro_omie:${r.conta}:${r.mes}`, mensagem: r.erro });
      } catch (err) {
        erros.push({ fonte: 'lucro_omie', mensagem: err.message });
      }
    });
  }

  // -------- Anúncios ativos (Lucratividade) — 1 passada por dia, em partes --------
  const ultimaExecucaoAnuncios = await kvGet('entrega_turbo:ultima_execucao_anuncios_ts');
  if (!ultimaExecucaoAnuncios || (agora - ultimaExecucaoAnuncios >= INTERVALO_MINIMO_ANUNCIOS_MS)) {
    await medirTempo('anuncios', async () => {
      await kvSet('entrega_turbo:ultima_execucao_anuncios_ts', agora);
      try {
        const r = await sincronizarAnuncios({ tempoMaxMs: TEMPO_MAXIMO_ANUNCIOS_MS });
        (r.passos || []).filter((x) => x.erro).forEach((x) => erros.push({ fonte: `anuncios:${x.chave}`, mensagem: x.erro }));
      } catch (err) {
        erros.push({ fonte: 'anuncios', mensagem: err.message });
      }
    });
  }

  // -------- Estoque no Full (Meu Estoque) — 1 passada por dia, em partes --------
  const ultimaExecucaoFull = await kvGet('entrega_turbo:ultima_execucao_full_ts');
  if (!ultimaExecucaoFull || (agora - ultimaExecucaoFull >= INTERVALO_MINIMO_FULL_MS)) {
    await medirTempo('full', async () => {
      await kvSet('entrega_turbo:ultima_execucao_full_ts', agora);
      try {
        const r = await sincronizarFull({ tempoMaxMs: TEMPO_MAXIMO_FULL_MS });
        if (r.passos.length) console.log('[full-api]', JSON.stringify(r.passos));
        r.passos.filter((x) => x.erro).forEach((x) => erros.push({ fonte: `full:${x.conta}`, mensagem: x.erro }));
      } catch (err) {
        erros.push({ fonte: 'full', mensagem: err.message });
      }
    });
  }

  // -------- BI Estratégico — só lê o Turso, throttle próprio (1h) --------
  const ultimaExecucaoBi = await kvGet('entrega_turbo:ultima_execucao_bi_ts');
  if (!ultimaExecucaoBi || (agora - ultimaExecucaoBi >= INTERVALO_MINIMO_BI_MS)) {
    await medirTempo('bi', async () => {
      await kvSet('entrega_turbo:ultima_execucao_bi_ts', agora);
      try {
        const ate = hojeSaoPaulo();
        const r = await reagregarDias(somarDias(ate, -(DIAS_JANELA_BI - 1)), ate);
        await kvSet('entrega_turbo:bi_ultima_agregacao', { ...r, em: new Date().toISOString() });
      } catch (err) {
        erros.push({ fonte: 'bi', mensagem: err.message });
      }
    });
  }

  // Projeção Financeira (Mercado Pago + Shopee) NÃO roda aqui — é 100% sob
  // demanda, via ?acao=projecao-financeira-manual (ver
  // coletarProjecaoFinanceiraManual, tratado no topo deste arquivo).

  // Se a Shopee não rodou nesta execução, mantém o último total conhecido
  // (lido do banco) em vez de reportar 0 — evita a falsa impressão de que
  // a coleta zerou só porque essa execução pulou a Shopee de propósito.
  if (totalShopeeTurbo === null) {
    const ultimaColetaSalva = await kvGet('entrega_turbo:ultima_coleta');
    totalShopeeTurbo = (ultimaColetaSalva && ultimaColetaSalva.total) || 0;
  }

  // -------- Balanço mensal de estoque: manda pra planilha 1x por mês --------
  try {
    await enviarBalancoMensalSeNecessario();
  } catch (err) {
    erros.push({ fonte: 'balanco_mensal_estoque', mensagem: err.message });
  }

  res.status(200).json({
    ok: true,
    total_coletado: totalShopeeTurbo,
    total_coletado_flex: resultadoFlex.total,
    shopee_rodou_nesta_execucao: deveRodarShopee,
    erros,
  });
};
