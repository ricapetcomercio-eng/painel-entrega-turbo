// Cálculo das telas de Relatórios (Indicadores Financeiros e Vendas).
// Mesmo arquivo roda no navegador (window.RelatoriosCalc) e no Node
// (require, usado em api/analytics-todos-data.js e nos testes).
//
// Regra (igual ao Seconds, ver lib/relatoriosConfig.js):
//   venda      = Σ preço × qtd do pedido
//   L. bruto   = venda − comissão − frete          (comissão e frete reais)
//   CMV        = Σ custo do SKU (TABELA_AUXILIAR) × qtd
//   fixo       = venda × % custo fixo da conta
//   imposto    = venda × % imposto da conta
//   lucro      = L. bruto − CMV − fixo − imposto
//   faixa      = prejuízo (lucro < 0) / abaixo do ideal (% < lucro ideal) / acima
(function (raiz) {
  const STATUS_SHOPEE = {
    concluidos: ['COMPLETED'],
    enviados: ['SHIPPED', 'TO_CONFIRM_RECEIVE'],
    a_enviar: ['READY_TO_SHIP', 'PROCESSED', 'RETRY_SHIP'],
    nao_pagos: ['UNPAID'],
    cancelados: ['CANCELLED', 'IN_CANCEL', 'TO_RETURN'],
  };
  // "Pagos" (botão "Mostrar só as pagas"): tudo menos não pago e cancelado.
  STATUS_SHOPEE.pagos = [...STATUS_SHOPEE.concluidos, ...STATUS_SHOPEE.enviados, ...STATUS_SHOPEE.a_enviar];

  function chaveConta(v) {
    return (v.marketplace === 'shopee' ? 'shopee_' : 'ml_') + String(v.conta || '').toLowerCase();
  }

  function chaveAnuncio(marketplace, conta, itemId) {
    return itemId ? `${marketplace === 'shopee' ? 'shopee' : 'mercado_livre'}:${String(conta || '').toLowerCase()}:${itemId}` : null;
  }
  // % da conta com o ajuste do anúncio por cima (campo vazio = o da conta).
  function paramsAnuncio(cfg, marketplace, conta, itemId) {
    const ch = (marketplace === 'shopee' ? 'shopee_' : 'ml_') + String(conta || '').toLowerCase();
    const c = (cfg && cfg.contas && cfg.contas[ch]) || { custo_fixo_pct: 0, imposto_pct: 0, lucro_ideal_pct: 0 };
    const k = chaveAnuncio(marketplace, conta, itemId);
    const a = (k && cfg && cfg.anuncios && cfg.anuncios[k]) || null;
    const pega = (campo) => (a && a[campo] != null ? a[campo] : c[campo]);
    return {
      custo_fixo_pct: pega('custo_fixo_pct'), imposto_pct: pega('imposto_pct'), lucro_ideal_pct: pega('lucro_ideal_pct'),
      valor_adicional: (a && a.valor_adicional) || 0, desconto_comissao_pct: (a && a.desconto_comissao_pct) || 0, ajustado: !!a,
    };
  }

  // Ajustes por anúncio (Seconds, "Editar Lucratividade"): % de custo fixo,
  // imposto e lucro ideal próprios; desconto % na comissão; valor adicional
  // somado ao custo (R$ por unidade; negativo abate).
  function calcularVenda(v, cfg) {
    const comPreco = v.itens.length && v.itens.every((i) => typeof i.preco === 'number');
    const venda = comPreco ? v.itens.reduce((s, i) => s + i.preco * i.qtd, 0) : (v.total || 0);
    const unidades = v.itens.reduce((s, i) => s + (i.qtd || 0), 0);
    const semCmv = !v.itens.length || v.itens.some((i) => typeof i.custo !== 'number');
    const params = v.itens.map((i) => paramsAnuncio(cfg, v.marketplace, v.conta, i.item_id));
    const valorItem = (i) => (comPreco ? i.preco * i.qtd : (v.itens.length ? venda / v.itens.length : venda));
    const pesos = v.itens.map((i) => (venda ? valorItem(i) / venda : 0));
    const p0 = params.length ? params : [paramsAnuncio(cfg, v.marketplace, v.conta, null)];
    const w0 = pesos.length ? pesos : [1];
    const soma = (f) => p0.reduce((s, p, ix) => s + f(p, ix), 0);
    const cmv = v.itens.reduce((s, i, ix) => s + (typeof i.custo === 'number' ? i.custo * i.qtd : 0) + params[ix].valor_adicional * i.qtd, 0);
    const comissaoBruta = typeof v.comissao === 'number' ? v.comissao : 0;
    const comissao = comissaoBruta * soma((p, ix) => w0[ix] * (1 - p.desconto_comissao_pct / 100));
    const frete = typeof v.frete === 'number' ? v.frete : 0;
    const bruto = venda - comissao - frete;
    const fixo = venda * soma((p, ix) => w0[ix] * p.custo_fixo_pct / 100);
    const imposto = venda * soma((p, ix) => w0[ix] * p.imposto_pct / 100);
    const lucro = bruto - cmv - fixo - imposto;
    const pct = venda ? lucro / venda : 0;
    let principal = 0; w0.forEach((w, ix) => { if (w > w0[principal]) principal = ix; });
    const ideal = p0[principal].lucro_ideal_pct;
    const faixa = lucro < 0 ? 'prejuizo' : (pct * 100 < ideal ? 'abaixo' : 'acima');
    return { ...v, chave_conta: chaveConta(v), venda, unidades, semCmv, cmv, comissao, frete, bruto, fixo, imposto, lucro, pct, faixa, lucro_ideal_pct: ideal, ajustado: params.some((p) => p.ajustado), pendente: v.situacao === 'pendente' };
  }

  // Pagamento ML: todos / confirmado / cancelado. Status Shopee: ver STATUS_SHOPEE.
  function passaStatus(v, pagamentoMl, statusShopee) {
    const cancelada = v.situacao === 'cancelado';
    if (v.marketplace === 'shopee') {
      if (!statusShopee || statusShopee === 'todos') return true;
      if (statusShopee === 'pagos' && cancelada) return false;
      return (STATUS_SHOPEE[statusShopee] || []).includes(String(v.status_pedido || '').toUpperCase());
    }
    if (!pagamentoMl || pagamentoMl === 'todos') return true;
    return pagamentoMl === 'cancelado' ? cancelada : !cancelada;
  }

  function vazio() {
    return { vendas: 0, unidades: 0, venda: 0, comissao: 0, frete: 0, bruto: 0, cmv: 0, fixo: 0, imposto: 0, lucro: 0 };
  }
  function somar(lista) {
    const t = vazio();
    lista.forEach((v) => {
      t.vendas += 1; t.unidades += v.unidades; t.venda += v.venda; t.comissao += v.comissao; t.frete += v.frete;
      t.bruto += v.bruto; t.cmv += v.cmv; t.fixo += v.fixo; t.imposto += v.imposto; t.lucro += v.lucro;
    });
    return t;
  }
  function faixas(lista) {
    const out = { prejuizo: { vendas: 0, lucro: 0 }, abaixo: { vendas: 0, lucro: 0 }, acima: { vendas: 0, lucro: 0 } };
    lista.forEach((v) => { out[v.faixa].vendas += 1; out[v.faixa].lucro += v.lucro; });
    return out;
  }

  // Lucratividade de um anúncio (1 unidade, preço de hoje). ML: comissão, T.O.
  // e frete vêm do marketplace; Shopee: % médio real das vendas da loja
  // (taxasShopee[conta]), marcado como estimado.
  function calcularAnuncio(a, cfg, taxasShopee) {
    const c = paramsAnuncio(cfg, a.marketplace, a.conta, a.item_id);
    const venda = typeof a.preco === 'number' ? a.preco : 0;
    let comissao; let to; let frete; let estimado = false; let semTaxa = false;
    if (a.marketplace === 'shopee') {
      const t = taxasShopee && taxasShopee[String(a.conta || '').toLowerCase()];
      estimado = true; semTaxa = !t;
      comissao = (t ? venda * t.comissao_pct / 100 : 0) * (1 - c.desconto_comissao_pct / 100);
      frete = t ? venda * t.frete_pct / 100 : 0;
      to = 0;
    } else {
      comissao = typeof a.comissao === 'number' ? a.comissao : 0;
      comissao *= 1 - c.desconto_comissao_pct / 100;
      to = typeof a.taxa_fixa === 'number' ? a.taxa_fixa : 0;
      frete = typeof a.frete === 'number' ? a.frete : 0;
    }
    const semCmv = typeof a.custo !== 'number';
    const cmv = (semCmv ? 0 : a.custo) + c.valor_adicional;
    const bruto = venda - comissao - to - frete;
    const fixo = venda * c.custo_fixo_pct / 100;
    const imposto = venda * c.imposto_pct / 100;
    const lucro = bruto - cmv - fixo - imposto;
    const pct = venda ? lucro / venda : 0;
    const faixa = lucro < 0 ? 'prejuizo' : (pct * 100 < c.lucro_ideal_pct ? 'abaixo' : 'acima');
    const vendidos = typeof a.vendidos_30d === 'number' ? a.vendidos_30d : 0;
    return { ...a, chave_conta: chaveConta(a), venda, comissao, to, frete, bruto, cmv, semCmv, fixo, imposto, lucro, pct, faixa, estimado, semTaxa, ajustado: c.ajustado, chave_anuncio: chaveAnuncio(a.marketplace, a.conta, a.item_id),
      lucro_ideal_pct: c.lucro_ideal_pct, lucro_estimado: lucro * vendidos, faturamento_estimado: venda * vendidos };
  }

  const api = { STATUS_SHOPEE, chaveConta, chaveAnuncio, paramsAnuncio, calcularVenda, calcularAnuncio, passaStatus, somar, faixas };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else raiz.RelatoriosCalc = api;
})(typeof window !== 'undefined' ? window : this);
