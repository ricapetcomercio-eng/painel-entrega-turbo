// Transparência Financeira — TODOS os cálculos num lugar só.
// Usado por public/transparencia.html (navegador) e pelos testes (Node).
// Entrada: meses compactados do Fechamento Mensal (lib/transparencia.js)
// + premissas. Nunca inventa número: o que falta volta como null e a tela
// mostra "indisponível".
(function (raiz, fabrica) {
  const api = fabrica();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else raiz.TransparenciaCalc = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ------------------------------------------------------------------
  // Grupos de custo (lançamentos do fechamento) e onde cada um entra.
  // CMV e taxas de marketplace NÃO estão aqui: vêm do quadro de metas.
  // ------------------------------------------------------------------
  const GRUPOS = {
    publicidade: { rotulo: 'Publicidade e anúncios', tipo: 'variavel' },
    logistica: { rotulo: 'Frete, embalagem e logística', tipo: 'variavel' },
    impostos: { rotulo: 'Impostos sobre vendas', tipo: 'variavel' },
    comissoes: { rotulo: 'Marketplace e comissões (fora da planilha de taxas)', tipo: 'variavel' },
    folha: { rotulo: 'Folha de pagamento', tipo: 'fixa' },
    encargos: { rotulo: 'Encargos trabalhistas e benefícios', tipo: 'fixa' },
    aluguel: { rotulo: 'Aluguel, estrutura e contas da casa', tipo: 'fixa' },
    administrativo: { rotulo: 'Administrativo, sistemas e bancos', tipo: 'fixa' },
    outras_fixas: { rotulo: 'Outras despesas fixas', tipo: 'fixa' },
    financiamento: { rotulo: 'Empréstimos e financiamentos', tipo: 'abaixo' },
    retirada: { rotulo: 'Retirada dos sócios', tipo: 'abaixo' },
    investimento: { rotulo: 'Investimentos (lançados como custo)', tipo: 'abaixo' },
    ignorar: { rotulo: 'Não considerar', tipo: 'fora' },
  };
  const ORDEM_GRUPOS = Object.keys(GRUPOS);

  function norm(s) {
    return String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  }

  // Sugestão automática (só enquanto o Ricardo não confirmar a classificação).
  // A ordem importa: encargos antes de folha (ex. "FIXO COM PESSOAL › FGTS").
  const REGRAS = [
    ['retirada', /retirad|pro.?labore|distribuic|lucro.*soci|soci[oa]s?\b|aporte/],
    ['financiamento', /pronamp|emprestim|financiament|consorcio|bndes|capital de giro|parcela banc/],
    ['encargos', /fgts|inss|\bvt\b|\bvr\b|vale.?transp|vale.?refei|vale.?alim|beneficio|plano de saude|unimed|odonto|cesta|seguro de vida|exame (admis|demiss|periodic)|sindic|encargo|gps\b|esocial|dctfweb/],
    ['folha', /salari|folha|13\s*o?\b|decimo|ferias|rescis|hora extra|adiantamento|bonus equipe|bonifica|com pessoal|funcionari|diarista|freela/],
    ['publicidade', /\bads?\b|anuncio|marketing|publicidad|propaganda|google|facebook|instagram|\bmeta\b|tiktok|influenc|patrocin/],
    ['logistica', /frete|transport|logistic|correio|lalamove|motoboy|\buber\b|armazen|embalag|caixa de papel|fita|etiqueta|envio/],
    ['impostos', /simples|imposto|\bdas\b|icms|difal|darf|tribut|iss\b|pis|cofins/],
    ['comissoes', /comiss|tarifa (ml|mercado|shopee)|mercado livre|shopee|amazon|magalu|shein|mercado pago|pagar\.?me|appmax/],
    ['aluguel', /aluguel|condominio|iptu|energia|\bluz\b|enel|agua|sabesp|internet|telefon|celular|seguro|manutenc|limpeza|galpao|reforma|seguranca|alarme/],
    ['administrativo', /sistema|omie|bling|tiny|yampi|contab|software|assinatura|tarifa|iof|banco|cartorio|honorari|advog|juridic|certificado|dominio|hospedag|escritorio|papelaria|adm/],
    ['investimento', /investiment|maquina|equipament|computador|notebook|impressora|movel|moveis|prateleira|estante/],
    ['outras_fixas', /fixo|fixa/],
  ];
  function sugerirGrupo(chave) {
    const n = norm(chave);
    for (const [g, re] of REGRAS) if (re.test(n)) return g;
    return null;
  }
  // Grupo efetivo de uma chave: classificação salva > sugestão > não classificado.
  function grupoDe(chave, mapa) {
    const k = norm(chave);
    if (mapa && mapa[k]) return { grupo: mapa[k], fonte: 'confirmado' };
    const s = sugerirGrupo(k);
    if (s) return { grupo: s, fonte: 'sugestao' };
    return { grupo: 'outras_fixas', fonte: 'nao_classificado' };
  }

  // ------------------------------------------------------------------
  // Mês: transforma o fechamento compactado em indicadores.
  // ------------------------------------------------------------------
  function calcularMes(m, premissas) {
    const p = premissas || {};
    const tratarRetirada = (p.retirada && p.retirada.tratar) || 'separado';
    const F = m.resumo ? m.resumo.faturamento_bruto : null;
    const metas = m.metas || {};
    let cmv = metas.cmv != null ? metas.cmv : null;
    let taxas = metas.taxas != null ? metas.taxas : null;
    // Sem quadro de metas: só dá pra saber CMV + taxas juntos (F − lucro bruto).
    let cmvTaxasJuntos = null;
    if ((cmv == null || taxas == null) && F != null && m.resumo.lucro_bruto != null) {
      cmvTaxasJuntos = F - m.resumo.lucro_bruto;
      if (cmv != null && taxas == null) taxas = cmvTaxasJuntos - cmv;
      else if (taxas != null && cmv == null) cmv = cmvTaxasJuntos - taxas;
    }
    const g = {}; ORDEM_GRUPOS.forEach((k) => { g[k] = 0; });
    let porSugestao = 0; let naoClassificado = 0;
    (m.custos || []).forEach((c) => {
      const r = grupoDe(c.chave, p.mapa_custos);
      g[r.grupo] += c.valor;
      if (r.fonte === 'sugestao') porSugestao += c.valor;
      if (r.fonte === 'nao_classificado') naoClassificado += c.valor;
    });
    const variaveis = g.publicidade + g.logistica + g.impostos + g.comissoes;
    let fixas = g.folha + g.encargos + g.aluguel + g.administrativo + g.outras_fixas;
    if (tratarRetirada === 'custo') fixas += g.retirada;
    const custoMercadoria = cmv != null && taxas != null ? cmv + taxas : cmvTaxasJuntos;
    const ok = F != null && custoMercadoria != null;
    const margemBruta = F != null && cmv != null ? F - cmv : null;
    const contribuicao = ok ? F - custoMercadoria - variaveis : null;
    const resultadoOperacional = contribuicao != null ? contribuicao - fixas : null;
    const resultadoLiquido = resultadoOperacional != null ? resultadoOperacional - g.financiamento : null;
    const investimentos = (m.investimentos_total || 0) + g.investimento;
    const retiradaCaixa = tratarRetirada === 'separado' ? g.retirada : 0;
    const geracaoCaixa = resultadoLiquido != null ? resultadoLiquido - retiradaCaixa - investimentos : null;
    const custoTotal = ok ? custoMercadoria + variaveis + fixas : null;
    return {
      mes: m.mes, ano: Number(m.mes.slice(0, 4)), mesNum: Number(m.mes.slice(5, 7)),
      faturamento: F, cmv, taxas, cmvTaxasJuntos: cmv == null || taxas == null ? cmvTaxasJuntos : null,
      grupos: g, variaveis, fixas, financiamento: g.financiamento, retirada: g.retirada,
      investimentos, margemBruta, contribuicao, resultadoOperacional, resultadoLiquido, geracaoCaixa, custoTotal,
      lancamentosTotal: m.lancamentos_total || 0, custosMensaisPlanilha: m.resumo ? m.resumo.custos_mensais : null,
      lucroLiquidoPlanilha: m.resumo ? m.resumo.lucro_liquido : null,
      porSugestao, naoClassificado, variacoesVendidas: m.variacoes_vendidas || 0, produtosVendidos: m.produtos_vendidos || 0,
      unidades: m.unidades_vendidas != null ? m.unidades_vendidas : null,
      unidadesSomaProdutos: m.unidades_soma_produtos != null ? m.unidades_soma_produtos : null,
      canais: m.canais || [], conferenciaErro: !!m.conferencia_erro,
    };
  }

  const CAMPOS_SOMA = ['faturamento', 'cmv', 'taxas', 'variaveis', 'fixas', 'financiamento', 'retirada', 'investimentos',
    'margemBruta', 'contribuicao', 'resultadoOperacional', 'resultadoLiquido', 'geracaoCaixa', 'custoTotal', 'porSugestao', 'naoClassificado', 'unidades', 'lucroLiquidoPlanilha'];

  // Soma de vários meses. Campo vira null se QUALQUER mês não tiver o dado
  // (melhor "indisponível" do que um total pela metade).
  function somar(meses) {
    const t = { meses: meses.length, grupos: {} };
    ORDEM_GRUPOS.forEach((k) => { t.grupos[k] = 0; });
    CAMPOS_SOMA.forEach((c) => {
      t[c] = meses.length && meses.every((m) => m[c] != null) ? meses.reduce((s, m) => s + m[c], 0) : null;
    });
    meses.forEach((m) => ORDEM_GRUPOS.forEach((k) => { t.grupos[k] += m.grupos[k] || 0; }));
    return comPercentuais(t);
  }
  function comPercentuais(t) {
    const F = t.faturamento;
    const pct = (v) => (F && v != null ? (v / F) * 100 : null);
    t.pctCmv = pct(t.cmv); t.pctTaxas = pct(t.taxas); t.pctVariaveis = pct(t.variaveis); t.pctFixas = pct(t.fixas);
    t.margemBrutaPct = pct(t.margemBruta); t.margemContribuicaoPct = pct(t.contribuicao);
    t.margemOperacionalPct = pct(t.resultadoOperacional); t.margemLiquidaPct = pct(t.resultadoLiquido);
    t.pctCustoTotal = pct(t.custoTotal);
    // Ponto de equilíbrio: faturamento em que a contribuição paga as despesas fixas.
    t.pontoEquilibrio = t.margemContribuicaoPct > 0 && t.fixas != null ? t.fixas / (t.margemContribuicaoPct / 100) : null;
    return t;
  }

  // Agrupa por ano. `mesesFiltro` (array de 1..12) = comparação de períodos
  // equivalentes (ex.: só jan–nov de cada ano quando o ano atual está aberto).
  function porAno(mesesCalc, mesesFiltro) {
    const anos = {};
    mesesCalc.forEach((m) => {
      if (mesesFiltro && !mesesFiltro.includes(m.mesNum)) return;
      (anos[m.ano] = anos[m.ano] || []).push(m);
    });
    return Object.keys(anos).sort().map((a) => ({ ano: Number(a), ...somar(anos[a]), lista: anos[a] }));
  }

  // ------------------------------------------------------------------
  // Inflação (IPCA): traz o valor de um ano para "dinheiro de hoje".
  // ------------------------------------------------------------------
  function fatorInflacao(ano, anoBase, ipca) {
    let f = 1;
    for (let a = ano + 1; a <= anoBase; a += 1) {
      const v = ipca && ipca[String(a)];
      if (v == null) return null;
      f *= 1 + v / 100;
    }
    return f;
  }

  function variacaoPct(atual, anterior) {
    if (atual == null || anterior == null || anterior === 0) return null;
    return ((atual - anterior) / Math.abs(anterior)) * 100;
  }

  // ------------------------------------------------------------------
  // Custo de pessoal (empregador). Por R$ 1 de salário por mês:
  //  13º = 1/12; férias + 1/3 = (1/12) × 4/3; encargos (FGTS, INSS patronal,
  //  outros) incidem sobre salário, 13º e férias.
  // ------------------------------------------------------------------
  function fatorEmpregador(eq) {
    if (!eq || eq.inss_patronal_pct == null) return null;
    const enc = ((eq.fgts_pct || 0) + (eq.inss_patronal_pct || 0) + (eq.outros_encargos_pct || 0)) / 100;
    const provisoes = 1 + 1 / 12 + (1 / 12) * (4 / 3);
    return { fator: provisoes * (1 + enc), provisoes, encargos: enc };
  }

  function custoEquipe(eq) {
    const fe = fatorEmpregador(eq);
    if (!fe || eq.folha_salarios == null) return null;
    const ben = (eq.beneficios_pessoa || 0) * eq.colaboradores;
    return { mensal: eq.folha_salarios * fe.fator + ben, salarios: eq.folha_salarios, beneficios: ben, fator: fe.fator };
  }

  const SEMANAS_MES = 52 / 12;

  // Cenários da nova jornada. `jornadaNova` em horas/semana.
  function cenarioJornada(eq, jornadaNova, opcao) {
    const base = custoEquipe(eq);
    if (!base) return null;
    const fe = fatorEmpregador(eq);
    const n = eq.colaboradores;
    const horasAntes = n * eq.jornada_atual_h;
    const horasDepois = n * jornadaNova;
    const horasPerdidasSemana = horasAntes - horasDepois;
    const salarioMedio = eq.folha_salarios / n;
    // Divisor mensal = jornada semanal × 5 (padrão CLT: 44h -> 220).
    const valorHoraAntes = salarioMedio / (eq.jornada_atual_h * 5);
    const valorHoraDepois = salarioMedio / (jornadaNova * 5);
    let extra = 0; let detalhe = '';
    if (opcao === 'horas_extras') {
      const horasMes = horasPerdidasSemana * SEMANAS_MES;
      extra = horasMes * valorHoraDepois * (1 + (eq.he_adicional_pct || 0) / 100) * fe.fator;
      detalhe = `${horasMes.toFixed(0)} h extras por mês para repor as horas`;
    } else if (opcao === 'contratacao') {
      if (eq.novo_salario == null) return { ...base, indisponivel: 'Informe o salário estimado do novo colaborador em Premissas.' };
      extra = eq.novo_salario * fe.fator + (eq.novo_beneficios || 0);
      detalhe = '1 contratação para cobrir as horas';
    } else {
      detalhe = 'reorganização de horários, sem custo extra direto';
    }
    return {
      atual: base.mensal, projetado: base.mensal + extra, diferencaMensal: extra, diferencaAnual: extra * 12,
      horasSemanaAntes: horasAntes, horasSemanaDepois: horasDepois, horasPerdidasSemana,
      custoHoraAumentoPct: variacaoPct(valorHoraDepois, valorHoraAntes), colaboradores: n + (opcao === 'contratacao' ? 1 : 0), detalhe,
    };
  }

  // Aumento salarial de `pct`% sobre a folha atual.
  function aumentoSalarial(eq, pct) {
    const fe = fatorEmpregador(eq);
    if (!fe || eq.folha_salarios == null || pct == null) return null;
    const salario = eq.folha_salarios * (pct / 100);
    const encargosMensais = salario * fe.encargos;
    const decimo = (salario / 12) * (1 + fe.encargos);
    const ferias = (salario / 12) * (4 / 3) * (1 + fe.encargos);
    const mensal = salario + encargosMensais + decimo + ferias;
    return { pct, salario, encargos: encargosMensais, decimo, ferias, mensal, anual: mensal * 12 };
  }

  // Quanto a mais é preciso faturar para pagar `custoMensal` sem perder
  // resultado, usando a margem de contribuição REAL (em %).
  function faturamentoNecessario(custoMensal, mcPct, faturamentoMedio) {
    if (custoMensal == null || !(mcPct > 0)) return null;
    const mensal = custoMensal / (mcPct / 100);
    return { mensal, anual: mensal * 12, pctCrescimento: faturamentoMedio ? (mensal / faturamentoMedio) * 100 : null };
  }

  // Projeção simples: crescimento composto mensal do faturamento; margem de
  // contribuição e despesas fixas constantes + custo novo mensal.
  function projetar(base, crescimentoPct, meses, custoNovoMensal, mesInicial) {
    if (!base || crescimentoPct == null || !(base.mcPct > 0)) return null;
    const out = [];
    let [a, m] = mesInicial.split('-').map(Number);
    for (let i = 1; i <= meses; i += 1) {
      m += 1; if (m > 12) { m = 1; a += 1; }
      const fat = base.faturamento * Math.pow(1 + crescimentoPct / 100, i);
      const mc = fat * (base.mcPct / 100);
      const ro = mc - base.fixas - (custoNovoMensal || 0);
      out.push({ mes: `${a}-${String(m).padStart(2, '0')}`, faturamento: fat, contribuicao: mc, resultado: ro });
    }
    return out;
  }

  // Médias dos últimos N meses com dado completo (base dos simuladores).
  function baseRecente(mesesCalc, n) {
    const validos = mesesCalc.filter((m) => m.faturamento != null && m.contribuicao != null).slice(-n);
    if (!validos.length) return null;
    const t = somar(validos);
    return {
      meses: validos.length, de: validos[0].mes, ate: validos[validos.length - 1].mes,
      faturamento: t.faturamento / validos.length, contribuicao: t.contribuicao / validos.length,
      fixas: t.fixas / validos.length, resultado: t.resultadoOperacional / validos.length,
      mcPct: t.margemContribuicaoPct, folhaLancada: (t.grupos.folha + t.grupos.encargos) / validos.length,
      folhaSalariosLancada: t.grupos.folha / validos.length,
    };
  }

  return {
    GRUPOS, ORDEM_GRUPOS, norm, sugerirGrupo, grupoDe, calcularMes, somar, porAno, fatorInflacao, variacaoPct,
    fatorEmpregador, custoEquipe, cenarioJornada, aumentoSalarial, faturamentoNecessario, projetar, baseRecente,
  };
});
