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

  function chaveConta(v) {
    return (v.marketplace === 'shopee' ? 'shopee_' : 'ml_') + String(v.conta || '').toLowerCase();
  }

  function calcularVenda(v, cfg) {
    const comPreco = v.itens.length && v.itens.every((i) => typeof i.preco === 'number');
    const venda = comPreco ? v.itens.reduce((s, i) => s + i.preco * i.qtd, 0) : (v.total || 0);
    const unidades = v.itens.reduce((s, i) => s + (i.qtd || 0), 0);
    const semCmv = !v.itens.length || v.itens.some((i) => typeof i.custo !== 'number');
    const cmv = v.itens.reduce((s, i) => s + (typeof i.custo === 'number' ? i.custo * i.qtd : 0), 0);
    const c = (cfg && cfg.contas && cfg.contas[chaveConta(v)]) || { custo_fixo_pct: 0, imposto_pct: 0, lucro_ideal_pct: 0 };
    const comissao = typeof v.comissao === 'number' ? v.comissao : 0;
    const frete = typeof v.frete === 'number' ? v.frete : 0;
    const bruto = venda - comissao - frete;
    const fixo = venda * c.custo_fixo_pct / 100;
    const imposto = venda * c.imposto_pct / 100;
    const lucro = bruto - cmv - fixo - imposto;
    const pct = venda ? lucro / venda : 0;
    const faixa = lucro < 0 ? 'prejuizo' : (pct * 100 < c.lucro_ideal_pct ? 'abaixo' : 'acima');
    return { ...v, chave_conta: chaveConta(v), venda, unidades, semCmv, cmv, comissao, frete, bruto, fixo, imposto, lucro, pct, faixa, lucro_ideal_pct: c.lucro_ideal_pct, pendente: v.situacao === 'pendente' };
  }

  // Pagamento ML: todos / confirmado / cancelado. Status Shopee: ver STATUS_SHOPEE.
  function passaStatus(v, pagamentoMl, statusShopee) {
    const cancelada = v.situacao === 'cancelado';
    if (v.marketplace === 'shopee') {
      if (!statusShopee || statusShopee === 'todos') return true;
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

  const api = { STATUS_SHOPEE, chaveConta, calcularVenda, passaStatus, somar, faixas };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else raiz.RelatoriosCalc = api;
})(typeof window !== 'undefined' ? window : this);
