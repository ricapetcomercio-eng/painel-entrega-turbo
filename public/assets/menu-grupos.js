// Ricapet — menu lateral em subgrupos (Ricardo, 23/12/2026).
// Grupos aprovados: Vendas, Financeiro, Operação e Equipe. Cada grupo abre e
// fecha com um clique; o grupo da tela atual fica sempre aberto e o navegador
// lembra os que a pessoa fechou (localStorage['ricapet_menu_grupos_fechados']).
//
// O HTML de cada tela continua com a lista solta de links (e o lápis de
// reordenar, que mora no <script> de cada tela, só sabe lidar com a lista
// solta). Este arquivo roda depois (defer) e monta os grupos em volta dos
// links, na ordem em que estão. Ao clicar no lápis, o menu volta a ser uma
// lista solta para arrastar; ao concluir, os grupos voltam, mantendo a ordem
// arrastada dentro de cada grupo.
//
// Painéis escondidos do menu (tokens-admin.css) também têm grupo, para não
// ficarem soltos se um dia forem reativados. Grupo sem nenhum link visível
// (sem permissão ou escondido) não aparece.
(function () {
  var GRUPOS = [
    { id: 'vendas', rotulo: 'Vendas', chaves: ['status-pedidos', 'vendas', 'lucratividade', 'indicadores', 'metas', 'produtos-vendidos', 'lucro', 'bi'] },
    { id: 'financeiro', rotulo: 'Financeiro', chaves: ['projecao-financeira', 'compras', 'pagamentos', 'fechamento', 'transparencia'] },
    { id: 'operacao', rotulo: 'Operação', chaves: ['bipagem', 'meu-estoque', 'estoque', 'fornecedores', 'dashboard', 'tv'] },
    { id: 'equipe', rotulo: 'Equipe', chaves: ['ponto', 'acessos'] },
  ];
  var CHAVE_FECHADOS = 'ricapet_menu_grupos_fechados';

  var CSS =
    '.sidebar-grupo{margin-bottom:6px}' +
    '.sidebar-grupo-titulo{display:flex;align-items:center;width:100%;gap:6px;background:none;border:0;cursor:pointer;' +
    'font:inherit;font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:.09em;' +
    'color:var(--sidebar-muted,#6b7280);padding:8px 10px 6px;border-radius:8px;text-align:left}' +
    '.sidebar-grupo-titulo:hover{background:var(--sidebar-hover,rgba(0,0,0,.04))}' +
    '.sidebar-grupo-titulo:focus-visible{outline:2px solid var(--brand-primary,#00A9C7);outline-offset:1px}' +
    '.sidebar-grupo-titulo svg{margin-left:auto;transition:transform .15s}' +
    '.sidebar-grupo-titulo[aria-expanded="false"] svg{transform:rotate(-90deg)}' +
    '.sidebar-grupo-itens[hidden]{display:none}' +
    '@media (prefers-reduced-motion:reduce){.sidebar-grupo-titulo svg{transition:none}}';

  function lerFechados() {
    try { var v = JSON.parse(localStorage.getItem(CHAVE_FECHADOS) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
  }
  function salvarFechados(lista) {
    try { localStorage.setItem(CHAVE_FECHADOS, JSON.stringify(lista)); } catch (e) { /* sem localStorage: só não lembra */ }
  }

  function grupoDaChave(chave) {
    for (var i = 0; i < GRUPOS.length; i++) if (GRUPOS[i].chaves.indexOf(chave) >= 0) return GRUPOS[i];
    return null;
  }

  function iniciar() {
    var nav = document.querySelector('.sidebar');
    var titulo = document.getElementById('tituloPaineis') || document.getElementById('sidebarTituloPaineis');
    if (!nav || !titulo || nav.dataset.grupos) return;
    nav.dataset.grupos = '1';

    var estilo = document.createElement('style');
    estilo.textContent = CSS;
    document.head.appendChild(estilo);

    // Mesmo critério do lápis de cada tela: link com data-menu-key + o
    // submenu logo depois dele, se houver, até o separador/rodapé.
    function unidadesSoltas() {
      var unidades = [];
      var el = titulo.nextElementSibling;
      while (el && !el.classList.contains('sidebar-separador') && !el.classList.contains('sidebar-footer')) {
        if (el.dataset && el.dataset.menuKey) {
          var u = [el];
          if (el.nextElementSibling && el.nextElementSibling.classList.contains('sidebar-submenu')) u.push(el.nextElementSibling);
          unidades.push(u);
          el = u[u.length - 1].nextElementSibling;
        } else {
          el = el.nextElementSibling;
        }
      }
      return unidades;
    }

    function linkVisivel(link) {
      return link.style.display !== 'none' && getComputedStyle(link).display !== 'none';
    }

    function atualizarVisibilidade() {
      nav.querySelectorAll('.sidebar-grupo').forEach(function (g) {
        var algum = Array.prototype.some.call(g.querySelectorAll('.sidebar-link[data-menu-key]'), linkVisivel);
        g.hidden = !algum;
      });
    }

    function agrupar() {
      if (nav.querySelector('.sidebar-grupo')) return;
      var unidades = unidadesSoltas();
      var fechados = lerFechados();
      var ancora = titulo;
      GRUPOS.forEach(function (grupo) {
        var doGrupo = unidades.filter(function (u) { return grupoDaChave(u[0].dataset.menuKey) === grupo; });
        if (!doGrupo.length) return;
        var temAtivo = doGrupo.some(function (u) { return u[0].classList.contains('ativo'); });
        var aberto = temAtivo || fechados.indexOf(grupo.id) < 0;

        var caixa = document.createElement('div');
        caixa.className = 'sidebar-grupo';
        caixa.dataset.grupo = grupo.id;
        var botao = document.createElement('button');
        botao.type = 'button';
        botao.className = 'sidebar-grupo-titulo';
        botao.setAttribute('aria-expanded', aberto ? 'true' : 'false');
        botao.setAttribute('aria-controls', 'sidebar-grupo-' + grupo.id);
        botao.innerHTML = '<span></span><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
        botao.firstChild.textContent = grupo.rotulo;
        var itens = document.createElement('div');
        itens.className = 'sidebar-grupo-itens';
        itens.id = 'sidebar-grupo-' + grupo.id;
        itens.hidden = !aberto;
        doGrupo.forEach(function (u) { u.forEach(function (el) { itens.appendChild(el); }); });

        botao.addEventListener('click', function () {
          var abrir = itens.hidden;
          itens.hidden = !abrir;
          botao.setAttribute('aria-expanded', abrir ? 'true' : 'false');
          var lista = lerFechados().filter(function (id) { return id !== grupo.id; });
          if (!abrir) lista.push(grupo.id);
          salvarFechados(lista);
        });

        caixa.appendChild(botao);
        caixa.appendChild(itens);
        ancora.after(caixa);
        ancora = caixa;
      });
      // Link sem grupo (tela nova ainda não classificada) fica depois dos grupos.
      unidades.forEach(function (u) {
        if (grupoDaChave(u[0].dataset.menuKey)) return;
        u.forEach(function (el) { ancora.after(el); ancora = el; });
      });
      atualizarVisibilidade();
    }

    function desagrupar() {
      var ancora = titulo;
      nav.querySelectorAll('.sidebar-grupo').forEach(function (caixa) {
        var itens = caixa.querySelector('.sidebar-grupo-itens');
        Array.prototype.slice.call(itens.children).forEach(function (el) { ancora.after(el); ancora = el; });
        caixa.remove();
      });
    }

    // Lápis: lista solta enquanto edita, grupos de novo ao concluir.
    var original = window.alternarEdicaoMenu;
    if (typeof original === 'function') {
      window.alternarEdicaoMenu = function () {
        var entrando = !nav.classList.contains('modo-edicao');
        if (entrando) desagrupar();
        original.apply(this, arguments);
        if (!entrando) agrupar();
      };
    }

    agrupar();

    // auth.js esconde links sem permissão; refaz a checagem se isso mudar.
    if (window.MutationObserver) {
      new MutationObserver(atualizarVisibilidade).observe(nav, { attributes: true, attributeFilter: ['style', 'class'], subtree: true });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar);
  else iniciar();
})();
