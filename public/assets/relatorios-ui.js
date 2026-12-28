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

  // ---------- Avisos com botão para resolver (dez/2026) ----------
  // Pedido do Ricardo: cada aviso traz na própria mensagem o botão que resolve
  // a pendência. Aviso só informativo ganha "Entendi" (não aparece mais).
  (function estiloAvisos() {
    if (document.getElementById('rel-avisos-css')) return;
    const st = document.createElement('style'); st.id = 'rel-avisos-css';
    st.textContent = '.alert-acoes{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:8px}'
      + '.alert-acoes .btn{font-size:12px;padding:5px 12px;min-height:30px}'
      + '.alert-acoes .alert-status{font-size:11.5px;color:var(--text-secondary)}'
      + '.rel-custos-lista{max-height:52vh;overflow:auto;margin:0 -4px;padding:0 4px}'
      + '.rel-custos-lista td{padding:6px 4px;border-bottom:1px solid var(--border-soft);font-size:12.5px;vertical-align:middle}'
      + '.rel-custos-lista .sub{display:block;font-size:11px;color:var(--text-secondary)}'
      + '.rel-custos-lista input{width:110px;text-align:right}'
      + '.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}';
    document.head.appendChild(st);
  })();
  const CHAVE_DISPENSADOS = 'ricapet_relatorios_avisos_dispensados';
  function dispensados() { try { return JSON.parse(localStorage.getItem(CHAVE_DISPENSADOS) || '{}'); } catch (_) { return {}; } }
  function avisoDispensado(id) { return !!dispensados()[id]; }
  function dispensarAviso(id) { const d = dispensados(); d[id] = Date.now(); try { localStorage.setItem(CHAVE_DISPENSADOS, JSON.stringify(d)); } catch (_) { /* sem localStorage */ } }
  /**
   * Monta um aviso. botoes: [{ acao, rotulo, principal }]. O clique é tratado
   * pela página (delegação em #alertas, atributo data-alerta).
   */
  function aviso({ cls = '', titulo, texto, botoes = [], role = false }) {
    const acoes = botoes.length ? `<div class="alert-acoes">${botoes.map((b) => `<button type="button" class="btn${b.principal ? ' primary' : ''}" data-alerta="${esc(b.acao)}">${esc(b.rotulo)}</button>`).join('')}<span class="alert-status" aria-live="polite"></span></div>` : '';
    return `<div class="alert${cls ? ' ' + cls : ''}"${role ? ' role="alert"' : ''}><div><b>${titulo}</b><p>${texto}</p>${acoes}</div></div>`;
  }
  /**
   * Explica por que vendas continuam sem comissão/frete: status da Shopee que
   * ainda não tem repasse (não pago, em cancelamento) e o resultado do último
   * "Buscar agora" (a tela recarrega depois da busca e o status do botão some).
   */
  function motivoPendentes(pend, ultimaBusca) {
    const partes = [];
    const st = (v) => String(v.status_pedido || '').toUpperCase();
    const naoPagos = pend.filter((v) => v.marketplace === 'shopee' && st(v) === 'UNPAID').length;
    const emCanc = pend.filter((v) => v.marketplace === 'shopee' && ['IN_CANCEL', 'TO_RETURN'].includes(st(v))).length;
    if (naoPagos) partes.push(`${num(naoPagos)} ${naoPagos === 1 ? 'é pedido Shopee ainda não pago' : 'são pedidos Shopee ainda não pagos'} (a Shopee só informa comissão e frete depois do pagamento)`);
    if (emCanc) partes.push(`${num(emCanc)} ${emCanc === 1 ? 'está' : 'estão'} em cancelamento na Shopee`);
    if (ultimaBusca) {
      const hora = new Date(ultimaBusca.em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
      const ids = new Set(pend.map((v) => String(v.id)));
      const falhas = ultimaBusca.falhas.filter((f) => ids.has(String(f.id)));
      if (falhas.length) {
        const porErro = {}; falhas.forEach((f) => { const e = String(f.erro || 'sem resposta'); porErro[e] = (porErro[e] || 0) + 1; });
        const lista = Object.entries(porErro).slice(0, 3).map(([e, n]) => `${esc(e)} (${num(n)})`).join('; ');
        partes.push(`última busca às ${hora}: o marketplace ainda não tem o dado — ${lista}`);
      } else partes.push(`última busca às ${hora}: ${num(ultimaBusca.ok)} ${ultimaBusca.ok === 1 ? 'venda atualizada' : 'vendas atualizadas'}; as que sobraram o marketplace ainda não liberou`);
    }
    return partes.length ? ' ' + partes.map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join('. ') + '.' : '';
  }
  /** "Mostrar só as pagas": ML confirmado + Shopee sem não pagos e cancelados. */
  function soPagas() {
    const pag = document.getElementById('f-pag'), sh = document.getElementById('f-shopee');
    if (pag) pag.value = 'confirmado';
    if (sh) sh.value = 'pagos';
    (sh || pag).dispatchEvent(new Event('change'));
  }
  function statusDoBotao(botao, texto) {
    const st = botao.closest('.alert-acoes') && botao.closest('.alert-acoes').querySelector('.alert-status');
    if (st) st.textContent = texto;
  }
  async function postar(tipo, corpo) {
    const s = sessao();
    const resp = await fetch('/api/debug?tipo=' + tipo, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: s && s.token, ...corpo }) });
    if (resp.status === 401) { window.RicapetAuth.sair(); throw new Error('Sessão expirada'); }
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || !json.ok) throw new Error(json.error || ('HTTP ' + resp.status));
    return json;
  }
  /** Itens sem custo (para a janela "Informar custos"), agrupados por SKU. */
  // Venda/anúncio sem SKU no marketplace: o custo fica gravado pelo código do anúncio
  // ou, em venda antiga sem código, pelo título. Mesma regra de chavesCustoSemSku
  // (api/analytics-todos-data.js).
  function chaveCustoSemSku(i) {
    if (i.item_id != null && String(i.item_id).trim()) return 'anuncio:' + String(i.item_id).trim();
    const t = String(i.titulo || '').trim();
    return t ? 'titulo:' + t.slice(0, 150) : null;
  }
  function semCustoPorSku(lista) {
    const m = new Map();
    lista.forEach((i) => {
      if (i.custo != null) return;
      const chave = i.sku ? null : chaveCustoSemSku(i);
      const k = i.sku ? 's:' + i.sku : (chave ? 'a:' + chave : 'x:' + (i.titulo || i.produto || ''));
      const g = m.get(k) || { sku: i.sku || null, chave, item_id: i.item_id || null, onde: new Set(), produto: i.produto && i.produto !== '—' ? i.produto : (i.titulo || ''), vendas: 0 };
      const cta = CONTAS.find((c) => c.marketplace === i.marketplace && c.conta === String(i.conta || '').toLowerCase());
      if (cta) g.onde.add(cta.rotulo); else if (i.marketplace) g.onde.add(i.marketplace === 'shopee' ? 'Shopee' : 'Mercado Livre');
      g.vendas += 1; m.set(k, g);
    });
    return [...m.values()].map((g) => ({ ...g, onde: [...g.onde].join(', ') })).sort((a, b) => b.vendas - a.vendas);
  }
  /**
   * Busca automática ao abrir a tela (Ricardo, 23/12/2026: "buscar ao abrir a
   * tela"): se há venda sem comissão/frete que o marketplace já pode informar
   * (Shopee não paga/em cancelamento fica de fora), aperta o "Buscar agora"
   * sozinho, 1 vez por carregamento e no máximo a cada 10 min por navegador.
   */
  const CHAVE_AUTO_BUSCA = 'ricapet_relatorios_autobusca';
  function autoBuscarCustos(estado, caixa, pend) {
    if (estado.autoBuscou) return; estado.autoBuscou = true;
    const st = (v) => String(v.status_pedido || '').toUpperCase();
    const buscaveis = pend.filter((v) => !(v.marketplace === 'shopee' && ['UNPAID', 'IN_CANCEL', 'TO_RETURN'].includes(st(v))));
    if (!buscaveis.length) return;
    let ultima = 0; try { ultima = Number(localStorage.getItem(CHAVE_AUTO_BUSCA)) || 0; } catch (_) {}
    if (Date.now() - ultima < 10 * 60 * 1000) return;
    const b = caixa && caixa.querySelector('[data-alerta="buscar-custos"]'); if (!b) return;
    try { localStorage.setItem(CHAVE_AUTO_BUSCA, String(Date.now())); } catch (_) {}
    estado.pendentesIds = buscaveis.map((v) => v.id);
    setTimeout(() => b.click(), 0);
  }
  /** "Buscar agora" das vendas sem comissão/frete: até 5 partes de 40 por clique. */
  async function buscarCustosAgora(ids, botao) {
    const lotes = []; for (let i = 0; i < ids.length && lotes.length < 5; i += 40) lotes.push(ids.slice(i, i + 40));
    botao.disabled = true;
    let ok = 0, falhas = [];
    try {
      for (let i = 0; i < lotes.length; i++) {
        statusDoBotao(botao, `Buscando no marketplace… parte ${i + 1} de ${lotes.length}`);
        const r = await postar('relatorios-buscar-custos', { ids: lotes[i] });
        ok += (r.resumo.mercado_livre || 0) + (r.resumo.shopee || 0) - (r.resumo.erros || 0);
        falhas = falhas.concat(r.resumo.falhas || []);
      }
    } finally { botao.disabled = false; }
    return { ok, falhas, restantes: Math.max(0, ids.length - lotes.length * 40) };
  }
  /** "Buscar agora" dos anúncios: até 8 partes de 8s por clique. */
  async function buscarAnunciosAgora(botao, tentarDeNovo) {
    botao.disabled = true;
    try {
      for (let i = 0; i < 8; i++) {
        statusDoBotao(botao, `Buscando anúncios… parte ${i + 1}`);
        const r = await postar('relatorios-buscar-anuncios', { tentar_de_novo: tentarDeNovo && i === 0 });
        if (r.resumo.pronto) return true;
      }
      return false;
    } finally { botao.disabled = false; }
  }
  /**
   * Janela "Informar custos": um campo por SKU sem custo. O custo salvo aqui
   * vale mais que o da TABELA_AUXILIAR (Ricardo, 22/12/2026).
   * itens: [{ sku, produto, vendas }].
   */
  function abrirCustosSku(itens, aoSalvar) {
    let fundo = document.getElementById('rel-custos-fundo');
    if (!fundo) {
      fundo = document.createElement('div'); fundo.id = 'rel-custos-fundo'; fundo.className = 'modal-backdrop';
      const cx = document.createElement('div'); cx.id = 'rel-custos'; cx.className = 'modal'; cx.setAttribute('role', 'dialog'); cx.setAttribute('aria-modal', 'true'); cx.setAttribute('aria-labelledby', 'rel-custos-titulo');
      document.body.append(fundo, cx);
      fundo.addEventListener('click', fechar);
      document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && cx.classList.contains('aberto')) fechar(); });
    }
    const caixa = document.getElementById('rel-custos');
    const semSku = itens.filter((i) => !i.sku && !i.chave).length;
    // Com SKU, ou sem SKU mas com anúncio/título para guardar o custo.
    const comSku = itens.filter((i) => i.sku || i.chave).map((i) => i.sku ? i : { ...i, sku: i.chave, rotulo: (i.item_id ? `Anúncio ${i.item_id} (sem SKU)` : 'Anúncio sem SKU') + (i.onde ? ` · ${i.onde}` : '') });
    caixa.innerHTML = `<h3 id="rel-custos-titulo" style="margin:0 0 4px;font-size:15px">Informar custo dos produtos</h3>
      <p style="margin:0 0 12px;font-size:12px;color:var(--text-secondary)">Custo por unidade (R$). Vale na hora em todas as telas de Relatórios. A planilha enviada aqui guarda todos os SKUs dela, mesmo os que não estão nesta lista; o custo enviado aqui vale mais que o da TABELA_AUXILIAR.${semSku ? ` ${num(semSku)} ${semSku === 1 ? 'venda/anúncio não tem' : 'vendas/anúncios não têm'} SKU no marketplace e não ${semSku === 1 ? 'pode' : 'podem'} receber custo aqui: cadastre o SKU no anúncio.` : ''}</p>
      ${comSku.length ? `<div class="rel-custos-planilha" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 10px">
        <button type="button" class="btn" id="rel-custos-baixar">Baixar planilha (Excel)</button>
        <button type="button" class="btn" id="rel-custos-enviar">Enviar planilha preenchida</button>
        <input type="file" id="rel-custos-arquivo" accept=".xlsx,.xls,.csv" hidden>
        <span style="font-size:11.5px;color:var(--text-secondary)">Baixe, preencha a coluna "Custo (R$)" e envie de volta (ou envie sua planilha com as colunas SKU e Custo). Depois clique em Salvar custos.</span>
      </div>` : ''}
      <div class="rel-custos-lista"><table style="width:100%;border-collapse:collapse"><tbody>${comSku.map((i, ix) => `<tr><td><b>${esc(i.rotulo || i.sku)}</b><span class="sub">${esc(i.produto || '')}${i.vendas ? ' · ' + num(i.vendas) + (i.vendas === 1 ? ' ocorrência' : ' ocorrências') : ''}</span></td><td style="text-align:right"><label class="sr-only" for="rel-custo-${ix}">Custo de ${esc(i.rotulo || i.sku)}</label><input id="rel-custo-${ix}" class="rel-input" inputmode="decimal" data-sku="${esc(i.sku)}" placeholder="R$ 0,00"></td></tr>`).join('') || '<tr><td>Nenhum SKU para informar.</td></tr>'}</tbody></table></div>
      <p id="rel-custos-status" class="updated-note" aria-live="polite" style="margin:8px 0 0"></p>
      <div class="modal-acoes"><button type="button" class="btn" id="rel-custos-cancelar">Cancelar</button><button type="button" class="btn primary" id="rel-custos-salvar"${comSku.length ? '' : ' disabled'}>Salvar custos</button></div>`;
    fundo.classList.add('aberto'); caixa.classList.add('aberto');
    (caixa.querySelector('input') || caixa.querySelector('#rel-custos-cancelar')).focus();
    caixa.querySelector('#rel-custos-cancelar').onclick = fechar;
    const st = caixa.querySelector('#rel-custos-status');
    let extras = {}; // custos da planilha para SKUs que não estão nesta lista
    if (comSku.length) {
      // Planilha: baixa os SKUs sem custo e lê de volta a coluna de custo.
      // Só preenche os campos; quem grava é o "Salvar custos", depois de conferir.
      caixa.querySelector('#rel-custos-baixar').onclick = async () => {
        try {
          const X = await carregarXlsx();
          // "Onde" (plataforma · conta) ajuda a achar o anúncio sem SKU; a coluna SKU
          // dele vem como "anuncio:MLB…" e não pode ser alterada (é a chave do custo).
          const linhas = [['SKU', 'Produto', 'Onde', 'Ocorrências', 'Custo (R$)'], ...comSku.map((i) => [i.sku, i.produto || '', i.onde || '', i.vendas || 0, null])];
          const ws = X.utils.aoa_to_sheet(linhas);
          ws['!cols'] = [{ wch: 32 }, { wch: 70 }, { wch: 22 }, { wch: 12 }, { wch: 12 }];
          const wb = X.utils.book_new(); X.utils.book_append_sheet(wb, ws, 'Custos');
          X.writeFile(wb, 'custos-produtos-' + hojeSP() + '.xlsx');
        } catch (e) { st.textContent = 'Não foi possível gerar a planilha: ' + e.message; }
      };
      const arquivo = caixa.querySelector('#rel-custos-arquivo');
      caixa.querySelector('#rel-custos-enviar').onclick = () => arquivo.click();
      arquivo.onchange = async () => {
        const f = arquivo.files && arquivo.files[0]; arquivo.value = '';
        if (!f) return;
        st.textContent = 'Lendo a planilha…';
        try {
          const X = await carregarXlsx();
          const wb = X.read(await f.arrayBuffer(), { type: 'array' });
          const linhas = X.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: null });
          const norm = (t) => String(t == null ? '' : t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
          const iCab = linhas.findIndex((l) => l.some((c) => norm(c) === 'sku'));
          if (iCab < 0) throw new Error('não achei a coluna "SKU" na 1ª aba');
          const cab = linhas[iCab].map(norm);
          const cSku = cab.indexOf('sku'); const cCusto = cab.findIndex((c) => c.startsWith('custo'));
          if (cCusto < 0) throw new Error('não achei a coluna "Custo (R$)"');
          // Procura primeiro o SKU exato (Coletor65x53_Azul ≠ Coletor65x53_azul); maiúscula/minúscula
          // diferente só vale quando não há outro SKU que se confunda com ele.
          const exato = new Map(); const semCaixa = new Map();
          caixa.querySelectorAll('input[data-sku]').forEach((inp) => {
            const k = inp.dataset.sku.trim();
            if (!exato.has(k)) exato.set(k, []); exato.get(k).push(inp);
            const kl = k.toLowerCase(); if (!semCaixa.has(kl)) semCaixa.set(kl, new Set()); semCaixa.get(kl).add(k);
          });
          const acharCampos = (sku) => {
            if (exato.has(sku)) return exato.get(sku);
            const parecidos = semCaixa.get(sku.toLowerCase());
            return parecidos && parecidos.size === 1 ? exato.get([...parecidos][0]) : null;
          };
          let preenchidos = 0, invalidos = 0, foraDaLista = 0;
          extras = {};
          linhas.slice(iCab + 1).forEach((l) => {
            const sku = l[cSku] == null ? '' : String(l[cSku]).trim(); const v = l[cCusto];
            if (!sku || v == null || String(v).trim() === '') return;
            const campos = acharCampos(sku);
            const n = typeof v === 'number' ? v : lerNumero(String(v).replace(/^R\$\s*/i, ''));
            // SKU que não está nesta lista também é guardado (Ricardo, 22/12/2026: enviar a
            // planilha uma vez só, em qualquer tela). Vale mais que a TABELA_AUXILIAR.
            if (!campos) { if (n != null && !Number.isNaN(n) && n >= 0 && /^[^\u0000-\u001f\u007f<>]{1,160}$/.test(sku) && !['__proto__', 'constructor', 'prototype'].includes(sku)) { extras[sku] = Math.round(n * 100) / 100; foraDaLista += 1; } return; }
            if (n == null || Number.isNaN(n) || n < 0) { invalidos += 1; campos.forEach((inp) => inp.setAttribute('aria-invalid', 'true')); return; }
            campos.forEach((inp) => { inp.value = numBR(Math.round(n * 100) / 100); inp.removeAttribute('aria-invalid'); }); preenchidos += 1;
          });
          st.textContent = preenchidos
            ? `${num(preenchidos)} ${preenchidos === 1 ? 'custo preenchido' : 'custos preenchidos'} pela planilha. Confira e clique em Salvar custos.`
            : 'Nenhum custo preenchido na planilha.';
          if (invalidos) st.textContent += ` ${num(invalidos)} com valor inválido (marcados).`;
          if (foraDaLista) st.textContent = (preenchidos ? st.textContent.replace(' Confira e clique em Salvar custos.', '') : '') + ` ${num(foraDaLista)} ${foraDaLista === 1 ? 'SKU de fora desta lista também será salvo' : 'SKUs de fora desta lista também serão salvos'} (valem em todas as telas). Clique em Salvar custos.`;
        } catch (e) { st.textContent = 'Não foi possível ler a planilha: ' + e.message; }
      };
    }
    caixa.querySelector('#rel-custos-salvar').onclick = async () => {
      const custos = {}; let erro = false;
      caixa.querySelectorAll('input[data-sku]').forEach((inp) => {
        if (!inp.value.trim()) { inp.removeAttribute('aria-invalid'); return; }
        const n = lerNumero(inp.value);
        if (n == null || Number.isNaN(n) || n < 0) { erro = true; inp.setAttribute('aria-invalid', 'true'); return; }
        inp.removeAttribute('aria-invalid'); custos[inp.dataset.sku.trim()] = n;
      });
      if (erro) { st.textContent = 'Confira os campos marcados (valor em reais, ex.: 12,50).'; return; }
      Object.entries(extras).forEach(([k, v]) => { if (!(k in custos)) custos[k] = v; });
      if (!Object.keys(custos).length) { st.textContent = 'Preencha pelo menos um custo.'; return; }
      st.textContent = 'Salvando…';
      try {
        // Em partes de 200, para planilha grande não esbarrar no limite do servidor.
        const pares = Object.entries(custos); let r = null;
        for (let i = 0; i < pares.length; i += 200) {
          if (pares.length > 200) st.textContent = `Salvando… ${num(Math.min(i + 200, pares.length))} de ${num(pares.length)}`;
          r = await postar('relatorios-custo-sku-set', { custos: Object.fromEntries(pares.slice(i, i + 200)) });
        }
        fechar(); aoSalvar(r.custos_sku, pares.length);
      } catch (e) { st.textContent = 'Não foi possível salvar: ' + e.message; }
    };
    function fechar() { fundo.classList.remove('aberto'); caixa.classList.remove('aberto'); }
  }

  // SheetJS (mesma versão usada no Estoque), carregado só quando alguém usa a planilha.
  let xlsxPromessa = null;
  function carregarXlsx() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    if (!xlsxPromessa) xlsxPromessa = new Promise((ok, falha) => {
      const sc = document.createElement('script');
      sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
      sc.onload = () => (window.XLSX ? ok(window.XLSX) : falha(new Error('biblioteca de planilha não carregou')));
      sc.onerror = () => { xlsxPromessa = null; falha(new Error('sem conexão para carregar a biblioteca de planilha')); };
      document.head.append(sc);
    });
    return xlsxPromessa;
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

  window.RelUI = { CONTAS, rotuloConta, esc, brl, num, pct, hojeSP, diaSP, fmtDataHora, rotuloDia, rotuloMes, lerNumero, numBR, buscar, salvarConfig, montarSeletorContas, abrirConfig, abrirAjuste, abrirDetalheCustos, aviso, motivoPendentes, soPagas, semCustoPorSku, avisoDispensado, dispensarAviso, statusDoBotao, buscarCustosAgora, autoBuscarCustos, buscarAnunciosAgora, abrirCustosSku, baixarCsv, carregarXlsx, iniciarSidebar };
})();
