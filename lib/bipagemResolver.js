// lib/bipagemResolver.js
// Traduz bipagem_diaria.n_id_pedido (codigo_pedido INTERNO da Omie — não é
// order_id nem shipment_id de nenhum marketplace, confirmado empiricamente,
// ver CLAUDE.md) pro order_id real do canal de venda (Mercado Livre ou
// Shopee), pra permitir cruzar bipagem com devolução via
// historico_todos.order_id.
//
// Cadeia de resolução (confirmada com dado real de produção):
//   Omie ConsultarPedido(codigo_pedido) -> cabecalho.origem_pedido:
//     "SHP" (Shopee)       -> numero_pedido_cliente JÁ é o order_id.
//     "MLV" (Mercado Livre) -> numero_pedido_cliente é, na verdade, o
//        shipment_id — precisa de mais 1 chamada (GET /shipments/{id})
//        pra pegar o order_id de verdade.
//
// Custo: 1 chamada (Shopee) ou 2 chamadas (ML) por pedido resolvido — por
// isso roda pelo botão "Resolver pendentes" e, desde dez/2026 (decisão do
// Ricardo), 1x por hora no coletor com no máximo 50 linhas por vez.

const { getOmieConfig } = require('./omieContasPagar');
const { getMLAccessToken } = require('./mlAuth');
const { buscarPedidoPorId } = require('./mlAllOrders');

async function consultarPedidoOmie(conta, codigoPedido) {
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
  if (!resp.ok) throw new Error(`Erro Omie ConsultarPedido (${conta}, ${codigoPedido}): ${JSON.stringify(data)}`);
  return data.pedido_venda_produto;
}

async function buscarOrderIdViaShipment(conta, shipmentId) {
  const accessToken = await getMLAccessToken(conta);
  const resp = await fetch(`https://api.mercadolibre.com/shipments/${shipmentId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`Erro ML /shipments/${shipmentId} (${resp.status}): ${JSON.stringify(data)}`);
  return data.order_id ? String(data.order_id) : null;
}

/**
 * @param {'ricapet'|'thapets'} conta
 * @param {string|number} codigoPedidoOmie — bipagem_diaria.n_id_pedido
 * @returns {Promise<{orderId: string|null, marketplace: 'mercado_livre'|'shopee'|null, erro: string|null}>}
 */
async function resolverPedidoBipagem(conta, codigoPedidoOmie) {
  let pedido;
  try {
    pedido = await consultarPedidoOmie(conta, codigoPedidoOmie);
  } catch (err) {
    return { orderId: null, marketplace: null, erro: err.message };
  }
  if (!pedido || !pedido.cabecalho) {
    return { orderId: null, marketplace: null, erro: 'Pedido não encontrado na Omie.' };
  }

  const origem = pedido.cabecalho.origem_pedido;
  const numeroPedidoCliente = pedido.informacoes_adicionais && pedido.informacoes_adicionais.numero_pedido_cliente;

  if (origem === 'SHP') {
    return {
      orderId: numeroPedidoCliente || null,
      marketplace: 'shopee',
      erro: numeroPedidoCliente ? null : 'Pedido Shopee sem numero_pedido_cliente na Omie.',
    };
  }

  if (origem === 'MLV') {
    if (!numeroPedidoCliente) {
      return { orderId: null, marketplace: 'mercado_livre', erro: 'Pedido ML sem numero_pedido_cliente (shipment_id) na Omie.' };
    }
    try {
      const orderId = await buscarOrderIdViaShipment(conta, numeroPedidoCliente);
      return { orderId, marketplace: 'mercado_livre', erro: orderId ? null : 'Shipment do ML sem order_id.' };
    } catch (err) {
      // Log de produção (24/12/2026): em pedidos recentes o Omie traz no
      // numero_pedido_cliente o número do PEDIDO do ML (2000…), não o do
      // envio, e /shipments responde 404. Nesse caso confere se é um pedido
      // da conta (/orders/{id}) e usa ele. 1 chamada a mais só quando dá 404.
      if (/\(404\)/.test(err.message)) {
        try {
          const pedidoMl = await buscarPedidoPorId(conta, numeroPedidoCliente);
          if (pedidoMl && pedidoMl.id) return { orderId: String(pedidoMl.id), marketplace: 'mercado_livre', erro: null };
        } catch (_) { /* cai no erro original abaixo */ }
      }
      return { orderId: null, marketplace: 'mercado_livre', erro: err.message };
    }
  }

  return { orderId: null, marketplace: null, erro: `origem_pedido desconhecida na Omie: "${origem}"` };
}

const EMPRESA_PARA_CONTA = { Ricapet: 'ricapet', Thapets: 'thapets' };

// Resolve um lote de linhas pendentes de bipagem_diaria (mais recentes
// primeiro). Usado pelo botão "Resolver pendentes" (api/debug.js) e, desde
// dez/2026 (decisão do Ricardo, pra "quem bipou" aparecer sozinho na tela
// Status dos Pedidos), pelo coletor 1x por hora (api/collect.js) com no
// máximo `limite` linhas e `tempoMaxMs` de orçamento. Linha que falha fica
// com resolver_erro e não é tentada de novo.
async function resolverBipagensPendentes(db, { limite = 20, tempoMaxMs = null, concorrencia = 1 } = {}) {
  const inicio = Date.now();
  const rs = await db.execute({
    sql: `SELECT id_unico, empresa, n_id_pedido FROM bipagem_diaria
          WHERE order_id_resolvido IS NULL AND resolver_erro IS NULL AND n_id_pedido IS NOT NULL
          ORDER BY bipado_em_ts DESC LIMIT ?`,
    args: [limite],
  });
  let resolvidos = 0, processados = 0;
  const erros = [];
  const marcarErro = (id, erro) => db.execute({
    sql: 'UPDATE bipagem_diaria SET resolver_erro = ?, resolvido_em = ? WHERE id_unico = ?',
    args: [String(erro).slice(0, 500), new Date().toISOString(), id],
  });
  async function uma(linha) {
    const conta = EMPRESA_PARA_CONTA[linha.empresa];
    if (!conta) {
      const erro = `Empresa desconhecida: ${linha.empresa}`;
      erros.push({ id_unico: linha.id_unico, erro });
      await marcarErro(linha.id_unico, erro);
      return;
    }
    const r = await resolverPedidoBipagem(conta, linha.n_id_pedido);
    if (r.erro || !r.orderId) {
      const erro = r.erro || 'Sem orderId.';
      erros.push({ id_unico: linha.id_unico, n_id_pedido: linha.n_id_pedido, erro });
      await marcarErro(linha.id_unico, erro);
      return;
    }
    await db.execute({
      sql: 'UPDATE bipagem_diaria SET order_id_resolvido = ?, marketplace_resolvido = ?, resolvido_em = ? WHERE id_unico = ?',
      args: [r.orderId, r.marketplace, new Date().toISOString(), linha.id_unico],
    });
    resolvidos++;
  }
  const linhas = rs.rows;
  for (let i = 0; i < linhas.length; i += concorrencia) {
    if (tempoMaxMs && Date.now() - inicio >= tempoMaxMs) break;
    const lote = linhas.slice(i, i + concorrencia);
    await Promise.all(lote.map(uma));
    processados += lote.length;
  }
  const resumoErros = {};
  for (const e of erros) resumoErros[e.erro] = (resumoErros[e.erro] || 0) + 1;
  return { processados, resolvidos, erros, resumoErros };
}

// bipagem_diaria.data vem do robô como DD/MM/AAAA (texto), então filtro de
// intervalo por ela não funciona (confirmado em produção, 24/12/2026). Filtro
// por período usa bipado_em_ts (segundos), com este índice.
async function garantirIndiceBipagemTs(db) {
  await db.execute('CREATE INDEX IF NOT EXISTS idx_bipagem_diaria_ts ON bipagem_diaria(bipado_em_ts)');
}

module.exports = { resolverPedidoBipagem, resolverBipagensPendentes, garantirIndiceBipagemTs, EMPRESA_PARA_CONTA };
