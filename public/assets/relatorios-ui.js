// Peças comuns de Indicadores Financeiros e Vendas (dez/2026): formatação,
// busca de dados, filtros de período e a janela "Parametrização %"
// (custo fixo, imposto e lucro ideal por conta, igual às configurações da
// loja no Seconds). Regras de cálculo: assets/relatorios-calc.js.
(function () {
  const CONTAS = [
    { chave: 'ml_ricapet', rotulo: 'ML Ricapet', marketplace: 'mercado_livre', conta: 'ricapet' },
    { chave: 'ml_thapets', rotulo: 'ML Thapets', marketplace: 'mercado_livre', conta: 'thapets' },
    { chave: 'shopee_ricapet', rotulo: 'Shopee Ricapet', marketplace: 'shopee', conta: 'ricapet' },
    { chave: 'shopee_thapets', rotulo: 'Shopee Thapets', marketplace: 'shopee', conta: 'thapets' },
  ];
  const rotuloConta = (chave) => (CONTAS.find((c) => c.chave === chave) || { rotulo: chave }).rotulo;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const brl = (v) => (v == null || !isFinite(v) ? '—' : v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
  const num = (v) => (v == null || !isFinite(v) ? '—' : v.toLocaleString('pt-BR'));
  const pct = (v, casas = 2) => (v == null || !isFinite(v) ? '—' : (v * 100).toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas }) + '%');
  const hojeSP = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const diaSP = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
  const fmtDataHora = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }); };
  const rotuloDia = (d) => d.slice(8, 10) + '/' + d.slice(5, 7);
  const rotuloMes = (m) => ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'][Number(m.slice(5, 7)) - 1] + '/' + m.slice(0, 4);
  const lerNumero = (txt) => {
    const t = String(txt == null ? '' : txt).trim().replace(/[R$%\s]/g, '');
    if (!t) return null;
    const milhar = /^\d{1,3}(\.\d{3})+$/.test(t);
    const n = Number(t.includes(',') || milhar ? t.replace(/\./g, '').replace(',', '.') : t);
    return isFinite(n) ? n : NaN;
  };
  const numBR = (v) => (v == null ? '' : v.toLocaleString('pt-BR', { maximumFractionDigits: 2 }));

  function sessao() { return window.RicapetAuth && window.RicapetAuth.sessao; }

  async function buscar(params) {
    const p = new URLSearchParams({ visao: 'relatorios', ...params });
    const s = sessao();
    if (s) p.set('sessao', s.token);
    const resp = await fetch('/api/analytics-todos-data?' + p.toString());
    if (resp.status === 401) { window.RicapetAuth.sair(); throw new Error('Sessão expirada'); }
    const json = await resp.json().catch(() => ({}));
    if (resp.status === 403) { window.RicapetAuth.mostrarAcessoNegado(json.error); throw new Error(json.error || 'Sem acesso'); }
    if (!resp.ok || !json.ok) throw new Error(json.error || ('HTTP ' + resp.status));
    return json;
  }

  async function salvarConfig(config) {
    const s = sessao();
    const resp = await fetch('/api/debug?tipo=relatorios-config-set', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: s && s.token, config }),
    });
    if (resp.status === 401) { window.RicapetAuth.sair(); throw new Error('Sessão expirada'); }
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || !json.ok) throw new Error(json.error || ('HTTP ' + resp.status));
    return json.config;
  }

  // Seletor de contas (várias), com "Todas".
  function montarSeletorContas(el, aoMudar) {
    el.innerHTML = `<span class="rotulo">Contas</span>
      <label><input type="checkbox" value="todas" checked> Todas</label>
      ${CONTAS.map((c) => `<label><input type="checkbox" value="${c.chave}" checked> ${c.rotulo}</label>`).join('')}`;
    const caixas = [...el.querySelectorAll('input')];
    el.addEventListener('change', (ev) => {
      const todas = caixas[0];
      if (ev.target === todas) caixas.slice(1).forEach((c) => { c.checked = todas.checked; });
      else todas.checked = caixas.slice(1).every((c) => c.checked);
      aoMudar();
    });
    return () => caixas.slice(1).filter((c) => c.checked).map((c) => c.value);
  }

  // Janela "Parametrização %": custo fixo, imposto e lucro ideal por conta.
  function abrirConfig(config, aoSalvar) {
    let fundo = document.getElementById('rel-config-fundo');
    if (!fundo) {
      fundo = document.createElement('div'); fundo.id = 'rel-config-fundo'; fundo.className = 'modal-backdrop';
      const caixa = document.createElement('div'); caixa.id = 'rel-config'; caixa.className = 'modal'; caixa.setAttribute('role', 'dialog'); caixa.setAttribute('aria-modal', 'true'); caixa.setAttribute('aria-labelledby', 'rel-config-titulo');
      document.body.append(fundo, caixa);
      fundo.addEventListener('click', fechar);
      document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && caixa.classList.contains('aberto')) fechar(); });
    }
    const caixa = document.getElementById('rel-config');
    const linhas = CONTAS.map((c) => {
      const v = config.contas[c.chave] || {};
      const campo = (k, r) => `<td><input class="rel-input" inputmode="decimal" name="${c.chave}.${k}" value="${numBR(v[k])}" aria-label="${r} ${c.rotulo}"></td>`;
      return `<tr><td>${c.rotulo}</td>${campo('custo_fixo_pct', 'Custo fixo')}${campo('imposto_pct', 'Imposto')}${campo('lucro_ideal_pct', 'Lucro ideal')}</tr>`;
    }).join('');
    caixa.innerHTML = `<h3 id="rel-config-titulo" style="margin:0 0 4px;font-size:15px">Parametrização %</h3>
      <p style="margin:0 0 12px;font-size:12px;color:var(--text-secondary)">Percentuais aplicados sobre o preço de venda, por conta. Lucro ideal = % de lucro líquido que separa "abaixo" e "acima do lucro ideal".</p>
      <div class="table-scroll"><table><thead><tr><th>Conta</th><th>Custo fixo (%)</th><th>Imposto (%)</th><th>Lucro ideal (%)</th></tr></thead><tbody>${linhas}</tbody></table></div>
      <p id="rel-config-status" class="updated-note" aria-live="polite" style="margin:10px 0 0">${config.atualizado_em ? 'Última alteração: ' + fmtDataHora(config.atualizado_em) + (config.atualizado_por ? ' por ' + esc(config.atualizado_por) : '') : 'Valores iniciais copiados da configuração da loja no Seconds.'}</p>
      <div class="modal-acoes"><button type="button" class="btn" id="rel-config-cancelar">Cancelar</button><button type="button" class="btn primary" id="rel-config-salvar">Salvar</button></div>`;
    fundo.classList.add('aberto'); caixa.classList.add('aberto');
    caixa.querySelector('input').focus();
    caixa.querySelector('#rel-config-cancelar').onclick = fechar;
    caixa.querySelector('#rel-config-salvar').onclick = async () => {
      const novo = { contas: {}, metas: config.metas };
      let erro = false;
      caixa.querySelectorAll('.rel-input').forEach((inp) => {
        const [conta, campo] = inp.name.split('.');
        const n = lerNumero(inp.value);
        if (n == null || Number.isNaN(n) || n < 0 || n > 100) { erro = true; inp.setAttribute('aria-invalid', 'true'); } else inp.removeAttribute('aria-invalid');
        (novo.contas[conta] = novo.contas[conta] || {})[campo] = n;
      });
      const st = caixa.querySelector('#rel-config-status');
      if (erro) { st.textContent = 'Confira os campos marcados: use um número de 0 a 100.'; return; }
      st.textContent = 'Salvando…';
      try { const salvo = await salvarConfig(novo); fechar(); aoSalvar(salvo); } catch (e) { st.textContent = 'Não foi possível salvar: ' + e.message; }
    };
    function fechar() { fundo.classList.remove('aberto'); caixa.classList.remove('aberto'); }
  }

  // Janela "Editar Lucratividade" de um anúncio (igual ao Seconds): % próprios
  // por anúncio. Campo vazio = usa o % da conta. Não altera nada no marketplace.
  function abrirAjuste(info, config, aoSalvar) {
    let fundo = document.getElementById('rel-ajuste-fundo');
    if (!fundo) {
      fundo = document.createElement('div'); fundo.id = 'rel-ajuste-fundo'; fundo.className = 'modal-backdrop';
      const cx = document.createElement('div'); cx.id = 'rel-ajuste'; cx.className = 'modal'; cx.setAttribute('role', 'dialog'); cx.setAttribute('aria-modal', 'true'); cx.setAttribute('aria-labelledby', 'rel-ajuste-titulo');
      document.body.append(fundo, cx);
      fundo.addEventListener('click', fechar);
      document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && cx.classList.contains('aberto')) fechar(); });
    }
    const caixa = document.getElementById('rel-ajuste');
    const daConta = (config.contas && config.contas[info.conta_chave]) || {};
    const atual = (config.anuncios && config.anuncios[info.chave]) || {};
    const campo = (k, rot, ajuda, padrao) => `<label class="filtro" style="margin-bottom:10px">${rot}<input class="rel-input" style="width:100%;text-align:left" inputmode="decimal" name="${k}" value="${numBR(atual[k])}" placeholder="${esc(padrao)}"><span class="sub">${ajuda}</span></label>`;
    caixa.innerHTML = `<h3 id="rel-ajuste-titulo" style="margin:0 0 4px;font-size:15px">Editar lucratividade</h3>
      <p style="margin:0 0 12px;font-size:12px;color:var(--text-secondary)">${esc(info.titulo || '')}<br>${esc(info.item_id || '')} · ${esc(rotuloConta(info.conta_chave))}. Vale para este anúncio em todas as telas de Relatórios. Campo vazio = usa o % da conta.</p>
      ${campo('custo_fixo_pct', '% custo fixo', 'Sobre o preço de venda.', 'Conta: ' + numBR(daConta.custo_fixo_pct) + '%')}
      ${campo('imposto_pct', '% imposto', 'Sobre o preço de venda.', 'Conta: ' + numBR(daConta.imposto_pct) + '%')}
      ${campo('lucro_ideal_pct', '% lucro ideal', 'Separa "abaixo" e "acima do lucro ideal".', 'Conta: ' + numBR(daConta.lucro_ideal_pct) + '%')}
      ${campo('valor_adicional', 'Valor adicional (R$ por unidade)', 'Somado ao custo do produto (ex.: embalagem, brinde). Negativo abate.', 'Nenhum')}
      ${campo('desconto_comissao_pct', '% desconto na comissão', 'Desconto que o marketplace dá na comissão deste anúncio.', 'Nenhum')}
      <p id="rel-ajuste-status" class="updated-note" aria-live="polite" style="margin:6px 0 0">${atual.atualizado_em ? 'Última alteração: ' + fmtDataHora(atual.atualizado_em) + (atual.atualizado_por ? ' por ' + esc(atual.atualizado_por) : '') : ''}</p>
      <div class="modal-acoes"><button type="button" class="btn" id="rel-ajuste-limpar">Usar os % da conta</button><button type="button" class="btn" id="rel-ajuste-cancelar">Cancelar</button><button type="button" class="btn primary" id="rel-ajuste-salvar">Salvar</button></div>`;
    fundo.classList.add('aberto'); caixa.classList.add('aberto');
    caixa.querySelector('input').focus();
    caixa.querySelector('#rel-ajuste-cancelar').onclick = fechar;
    const st = caixa.querySelector('#rel-ajuste-status');
    async function enviar(ajuste) {
      st.textContent = 'Salvando…';
      try {
        const s = sessao();
        const resp = await fetch('/api/debug?tipo=relatorios-anuncio-set', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: s && s.token, chave: info.chave, ajuste }) });
        if (resp.status === 401) { window.RicapetAuth.sair(); throw new Error('Sessão expirada'); }
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok || !json.ok) throw new Error(json.error || ('HTTP ' + resp.status));
        config.anuncios = config.anuncios || {};
        if (json.ajuste) config.anuncios[info.chave] = { ...json.ajuste, atualizado_em: new Date().toISOString() }; else delete config.anuncios[info.chave];
        fechar(); aoSalvar(config);
      } catch (e) { st.textContent = 'Não foi possível salvar: ' + e.message; }
    }
    caixa.querySelector('#rel-ajuste-limpar').onclick = () => enviar(null);
    caixa.querySelector('#rel-ajuste-salvar').onclick = () => {
      const ajuste = {}; let erro = false;
      caixa.querySelectorAll('.rel-input').forEach((inp) => {
        const n = lerNumero(inp.value);
        const pctCampo = inp.name !== 'valor_adicional';
        if (Number.isNaN(n) || (n != null && pctCampo && (n < 0 || n > 100))) { erro = true; inp.setAttribute('aria-invalid', 'true'); } else inp.removeAttribute('aria-invalid');
        ajuste[inp.name] = n;
      });
      if (erro) { st.textContent = 'Confira os campos marcados (% de 0 a 100).'; return; }
      enviar(ajuste);
    };
    function fechar() { fundo.classList.remove('aberto'); caixa.classList.remove('aberto'); }
  }

  // Janelas de detalhe da comissão e do frete de uma venda (igual ao Seconds).
  // Busca o detalhe guardado pela coleta (1 linha) só quando a pessoa clica.
  const TIPO_ANUNCIO_ML = { gold_pro: 'Premium', gold_special: 'Clássico', gold: 'Ouro', free: 'Grátis' };
  function linhasTabela(linhas) {
    return `<table class="rel-det"><tbody>${linhas.map(([rot, val, forte]) => `<tr${forte ? ' class="total"' : ''}><td>${rot}</td><td class="num">${val}</td></tr>`).join('')}</tbody></table>`;
  }
  function conteudoDetalhe(tipo, venda, d) {
    const det = d.detalhe;
    if (!det) return '<p class="sub">Detalhe ainda não coletado para esta venda. A coleta completa as vendas dos últimos 35 dias aos poucos (a cada 15 min, das 6h às 18h).</p>';
    const nota = venda && venda.ajustado && typeof venda[tipo] === 'number' && d[tipo] != null && Math.abs(venda[tipo] - d[tipo]) > 0.005
      ? `<p class="sub">Na tabela aparece ${brl(venda[tipo])} por causa do desconto na comissão configurado no anúncio.</p>` : '';
    if (det.mk === 'ml') {
      if (tipo === 'comissao') {
        const linhas = (det.itens || []).map((i) => [`${esc(i.titulo || 'Item')}<span class="sub">${esc(TIPO_ANUNCIO_ML[i.tipo] || i.tipo || '')} · ${num(i.qtd)} × ${brl(i.tarifa)} por unidade (preço ${brl(i.preco)})</span>`, brl(i.tarifa * i.qtd)]);
        linhas.push(['Total da tarifa de venda', brl(d.comissao), true]);
        return linhasTabela(linhas) + '<p class="sub">Valor informado pelo Mercado Livre no pedido; já inclui a taxa fixa por unidade quando houver.</p>' + nota;
      }
      const e = det.envio;
      if (!e) return '<p class="sub">Pedido sem envio pelo Mercado Livre (frete zero).</p>';
      return linhasTabela([
        ['Custo total do envio', brl(e.total)],
        ['Pago pelo comprador', brl(e.comprador)],
        ['Desconto do Mercado Livre', brl(e.desconto)],
        ['Pago por você', brl(e.vendedor), true],
      ]);
    }
    if (tipo === 'comissao') {
      return linhasTabela([
        ['Comissão', brl(det.commission_fee)],
        ['Taxa de serviço', brl(det.service_fee)],
        ['Taxa de transação', brl(det.seller_transaction_fee)],
        ['Comissão de afiliados', brl(det.order_ams_commission_fee)],
        ['Total', brl(d.comissao), true],
      ]) + (det.escrow_amount != null ? `<p class="sub">Valor a receber da Shopee neste pedido: ${brl(det.escrow_amount)}.</p>` : '') + nota;
    }
    const linhas = [
      ['Frete cobrado pela transportadora', brl(det.actual_shipping_fee)],
      ['Pago pelo comprador', brl(det.buyer_paid_shipping_fee)],
      ['Subsídio de frete da Shopee', brl(det.shopee_shipping_rebate)],
    ];
    if (det.reverse_shipping_fee) linhas.push(['Frete de devolução', brl(det.reverse_shipping_fee)]);
    linhas.push(['Pago por você', brl(d.frete), true]);
    return linhasTabela(linhas);
  }
  async function abrirDetalheCustos(venda, tipo) {
    let fundo = document.getElementById('rel-det-fundo');
    if (!fundo) {
      fundo = document.createElement('div'); fundo.id = 'rel-det-fundo'; fundo.className = 'modal-backdrop';
      const cx = document.createElement('div'); cx.id = 'rel-det'; cx.className = 'modal'; cx.setAttribute('role', 'dialog'); cx.setAttribute('aria-modal', 'true'); cx.setAttribute('aria-labelledby', 'rel-det-titulo');
      document.body.append(fundo, cx);
      fundo.addEventListener('click', fecharDet);
      document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && cx.classList.contains('aberto')) fecharDet(); });
    }
    const caixa = document.getElementById('rel-det');
    const titulo = tipo === 'comissao' ? 'Detalhe da comissão' : 'Detalhe do frete';
    const cab = `<h3 id="rel-det-titulo" style="margin:0 0 4px;font-size:15px">${titulo}</h3>
      <p style="margin:0 0 12px;font-size:12px;color:var(--text-secondary)">${esc(rotuloConta(venda.chave_conta))} · Pedido ${esc(venda.order_id)}</p>`;
    const rodape = '<div class="modal-acoes"><button type="button" class="btn" id="rel-det-fechar">Fechar</button></div>';
    caixa.innerHTML = cab + '<div class="loading-note" aria-live="polite">Carregando…</div>' + rodape;
    fundo.classList.add('aberto'); caixa.classList.add('aberto');
    caixa.querySelector('#rel-det-fechar').onclick = fecharDet;
    caixa.querySelector('#rel-det-fechar').focus();
    let corpo;
    try {
      const d = await buscar({ acao: 'detalhe', id: venda.id, pagina: document.body.dataset.paginaRel || 'vendas' });
      corpo = conteudoDetalhe(tipo, venda, d);
    } catch (e) { corpo = `<div class="alert danger" role="alert">Não foi possível carregar: ${esc(e.message)}</div>`; }
    caixa.innerHTML = cab + corpo + rodape;
    caixa.querySelector('#rel-det-fechar').onclick = fecharDet;
    caixa.querySelector('#rel-det-fechar').focus();
    function fecharDet() { fundo.classList.remove('aberto'); caixa.classList.remove('aberto'); }
  }

  // Exportação simples para planilha (CSV com ; — abre direto no Excel).
  function baixarCsv(nome, cabecalho, linhas) {
    const cel = (v) => { const t = v == null ? '' : (typeof v === 'number' ? String(v).replace('.', ',') : String(v)); return /[;"\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
    const texto = '\ufeff' + [cabecalho, ...linhas].map((l) => l.map(cel).join(';')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([texto], { type: 'text/csv;charset=utf-8' }));
    a.download = nome; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function iniciarSidebar() {
    const s = sessao();
    const nome = document.getElementById('sidebarNomeUsuario');
    const av = document.getElementById('sidebarAvatarInicial');
    if (s && nome && av) { nome.textContent = s.nome; av.textContent = s.nome.charAt(0).toUpperCase(); }
    const sair = document.getElementById('linkSair');
    if (sair) sair.addEventListener('click', (ev) => { ev.preventDefault(); window.RicapetAuth.sair(); });
    window.RicapetAuth.aplicarVisibilidadeMenu();
  }

  window.RelUI = { CONTAS, rotuloConta, esc, brl, num, pct, hojeSP, diaSP, fmtDataHora, rotuloDia, rotuloMes, lerNumero, numBR, buscar, salvarConfig, montarSeletorContas, abrirConfig, abrirAjuste, abrirDetalheCustos, baixarCsv, iniciarSidebar };
})();
