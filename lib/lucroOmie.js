// lib/lucroOmie.js
// Custos do mês para a tela "Lucro por venda", direto do Omie (decisão do
// Ricardo, 18/12/2026): contas PAGAS no mês (data do pagamento), Ricapet +
// Thapets, buscadas 1x por dia pelo coletor. Quando o Omie tem o mês, ele
// vale mais que o Fechamento Mensal.
//
// Guarda só o total por grupo (categoria "pai" no Omie) e categoria; a
// classificação (custo fixo / CMV extra / fora) é feita na leitura por
// classificarLancamento (lib/lucroVenda.js), então mudar a regra não exige
// buscar de novo.
//
// ⚠️ Campos do Omie ainda NÃO conferidos com resposta real (a documentação
// pública já enganou este projeto antes, ver lib/omieContasPagar.js):
//   ListarMovimentos (financas/mf/): movimentos[].detalhes.{cNatureza,
//     dDtPagamento, cCodCateg, nValorTitulo}, .resumo.nValPago,
//     .categorias[].{cCodCateg, nDistrValor, nDistrPercentual};
//   ListarCategorias (geral/categorias/): categoria_cadastro[].{codigo,
//     descricao, categoria_superior}.
// Por isso cada coleta grava `diagnostico` (campos vistos, quantos sem data
// ou sem categoria) para conferir sem rodar nada à mão.

const { kvGet, kvSet } = require('./kv');
const { dataFusoLoja } = require('./registrosPonto');

const CONTAS = ['ricapet', 'thapets'];
const CHAVE = 'entrega_turbo:lucro_custos_omie';
const CHAVE_CATEGORIAS = 'entrega_turbo:omie_categorias';
const TTL_CATEGORIAS_MS = 7 * 24 * 60 * 60 * 1000;
const REGISTROS_POR_PAGINA = 500;
const MAX_PAGINAS = 20;

function configOmie(conta) {
  const p = `OMIE_${conta.toUpperCase()}`;
  const appKey = process.env[`${p}_APP_KEY`];
  const appSecret = process.env[`${p}_APP_SECRET`];
  if (!appKey || !appSecret) throw new Error(`Credenciais do Omie (${conta}) não configuradas.`);
  return { appKey, appSecret };
}

async function chamarOmie(caminho, call, param, { appKey, appSecret }) {
  const resp = await fetch(`https://app.omie.com/api/v1/${caminho}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ call, app_key: appKey, app_secret: appSecret, param: [param] }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.faultstring) {
    const msg = data.faultstring || `HTTP ${resp.status}`;
    // Omie responde erro quando a página/consulta não tem registros.
    if (/n[aã]o existem registros/i.test(msg)) return null;
    throw new Error(`Omie ${call} (${msg})`);
  }
  return data;
}

const r2 = (v) => Math.round(v * 100) / 100;
const numero = (v) => { const n = typeof v === 'string' ? Number(v.replace(',', '.')) : Number(v); return Number.isFinite(n) ? n : 0; };

/** 'dd/mm/aaaa' -> 'aaaa-mm-dd' (ou null). */
function dataOmieParaDia(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(String(s || ''));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

function limitesDoMes(mes) {
  const [ano, m] = mes.split('-').map(Number);
  const ultimo = new Date(Date.UTC(ano, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return { de: `01/${mm}/${ano}`, ate: `${String(ultimo).padStart(2, '0')}/${mm}/${ano}` };
}

/** Mapa código -> { grupo, categoria } (grupo = descrição da categoria pai). */
async function mapaCategorias(conta, cfg) {
  const chave = `${CHAVE_CATEGORIAS}:${conta}`;
  try {
    const cache = await kvGet(chave);
    if (cache && cache.em && Date.now() - cache.em < TTL_CATEGORIAS_MS && cache.mapa) return cache.mapa;
  } catch (_) { /* sem cache: busca */ }
  const lista = [];
  for (let pagina = 1; pagina <= 20; pagina++) {
    const data = await chamarOmie('geral/categorias/', 'ListarCategorias', { pagina, registros_por_pagina: 500 }, cfg);
    const itens = (data && data.categoria_cadastro) || [];
    lista.push(...itens);
    if (!data || pagina >= (data.total_de_paginas || 0) || !itens.length) break;
  }
  const porCodigo = new Map(lista.map((c) => [String(c.codigo), c]));
  const mapa = {};
  for (const c of lista) {
    const pai = c.categoria_superior ? porCodigo.get(String(c.categoria_superior)) : null;
    // Categoria sem "pai" vira o próprio grupo (nunca grupo vazio, que a
    // regra do Fechamento trata como custo fixo).
    mapa[String(c.codigo)] = { grupo: String((pai ? pai.descricao : c.descricao) || ''), categoria: String(c.descricao || '') };
  }
  try { await kvSet(chave, { em: Date.now(), mapa }); } catch (_) { /* cache é opcional */ }
  return mapa;
}

/** Busca e agrupa por grupo/categoria as contas pagas no mês, de uma conta Omie. */
async function coletarCustosOmieMes(conta, mes, { fimMs = Infinity } = {}) {
  const cfg = configOmie(conta);
  const mapa = await mapaCategorias(conta, cfg);
  const { de, ate } = limitesDoMes(mes);
  const somas = new Map();
  const diag = { movimentos_lidos: 0, no_mes: 0, sem_data_pagamento: 0, sem_categoria: 0, categoria_desconhecida: 0, campos_detalhes: [], campos_resumo: [] };
  let paginas = 0;
  let truncado = false;
  const somar = (codigo, valor) => {
    const info = mapa[String(codigo)];
    if (!codigo) diag.sem_categoria += 1;
    else if (!info) diag.categoria_desconhecida += 1;
    // Sem categoria ou categoria desconhecida: grupo próprio, que cai em "não
    // classificado" na tela em vez de virar custo fixo em silêncio.
    const ch = info ? `${info.grupo}|${info.categoria}` : `${codigo ? 'CATEGORIA DESCONHECIDA' : 'SEM CATEGORIA'}|${codigo ? String(codigo) : ''}`;
    somas.set(ch, (somas.get(ch) || 0) + valor);
  };
  for (let nPagina = 1; nPagina <= MAX_PAGINAS; nPagina++) {
    if (Date.now() > fimMs) { truncado = true; break; }
    const data = await chamarOmie('financas/mf/', 'ListarMovimentos', {
      nPagina, nRegPorPagina: REGISTROS_POR_PAGINA, dDtPagtoDe: de, dDtPagtoAte: ate,
    }, cfg);
    paginas = nPagina;
    const movs = (data && data.movimentos) || [];
    for (const mv of movs) {
      diag.movimentos_lidos += 1;
      const d = mv.detalhes || {};
      const r = mv.resumo || {};
      if (!diag.campos_detalhes.length) { diag.campos_detalhes = Object.keys(d).slice(0, 40); diag.campos_resumo = Object.keys(r).slice(0, 20); }
      const natureza = String(d.cNatureza || '').toUpperCase();
      if (natureza && natureza !== 'P') continue; // só saída (contas a pagar)
      const dia = dataOmieParaDia(d.dDtPagamento);
      if (!dia) { diag.sem_data_pagamento += 1; continue; }
      if (dia.slice(0, 7) !== mes) continue; // o filtro do Omie não é confiável: confere aqui
      const valor = Math.abs(numero(r.nValPago != null ? r.nValPago : d.nValorTitulo));
      if (!valor) continue;
      diag.no_mes += 1;
      const rateio = Array.isArray(mv.categorias) ? mv.categorias.filter((c) => c && c.cCodCateg) : [];
      if (rateio.length > 1) {
        const totalDistr = rateio.reduce((s, c) => s + Math.abs(numero(c.nDistrValor)), 0);
        for (const c of rateio) {
          const parte = totalDistr ? Math.abs(numero(c.nDistrValor)) / totalDistr : numero(c.nDistrPercentual) / 100;
          somar(c.cCodCateg, valor * parte);
        }
      } else {
        somar(d.cCodCateg || (rateio[0] && rateio[0].cCodCateg), valor);
      }
    }
    if (!data || !movs.length || nPagina >= (data.nTotPaginas || 0)) break;
    if (nPagina === MAX_PAGINAS) truncado = true;
  }
  const itens = [...somas.entries()].map(([ch, valor]) => {
    const [referencia, categoria] = ch.split('|');
    return { referencia, categoria, valor: r2(valor) };
  }).sort((a, b) => b.valor - a.valor);
  return { itens, paginas, truncado, diagnostico: diag };
}

/** Meses que a coleta mantém atualizados: o atual e o anterior (pagamento atrasado). */
function mesesAlvo(agora = new Date()) {
  const hoje = dataFusoLoja(agora);
  const [ano, m] = hoje.slice(0, 7).split('-').map(Number);
  const ant = m === 1 ? `${ano - 1}-12` : `${ano}-${String(m - 1).padStart(2, '0')}`;
  return { hoje, meses: [hoje.slice(0, 7), ant] };
}

/**
 * Atualiza UMA combinação (mês × conta) que ainda não foi buscada hoje — o
 * coletor chama a cada rodada, então as 4 combinações do dia se completam em
 * poucas rodadas sem pesar numa só. Devolve o que fez (ou null se nada).
 */
async function atualizarCustosOmie({ tempoMaxMs = 8000, agora = new Date() } = {}) {
  const fimMs = Date.now() + tempoMaxMs;
  const { hoje, meses } = mesesAlvo(agora);
  const salvo = (await kvGet(CHAVE)) || {};
  const porMes = salvo.por_mes || {};
  for (const mes of meses) {
    for (const conta of CONTAS) {
      const atual = porMes[mes] && porMes[mes][conta];
      if (atual && atual.dia === hoje) continue;
      let registro;
      try {
        const r = await coletarCustosOmieMes(conta, mes, { fimMs });
        registro = { dia: hoje, em: Date.now(), ...r };
      } catch (err) {
        // Falha não apaga o dado bom de antes; marca o dia para não repetir a
        // cada minuto (tenta de novo amanhã).
        registro = { ...(atual || {}), dia: hoje, erro: String(err.message || err).slice(0, 300), erro_em: Date.now() };
      }
      porMes[mes] = { ...(porMes[mes] || {}), [conta]: registro };
      // Guarda só os meses que ainda interessam (os 2 atuais + histórico de 12).
      const manter = Object.keys(porMes).sort().slice(-12);
      const enxuto = {};
      for (const k of manter) enxuto[k] = porMes[k];
      await kvSet(CHAVE, { por_mes: enxuto });
      return { mes, conta, itens: (registro.itens || []).length, erro: registro.erro || null, truncado: !!registro.truncado };
    }
  }
  return null;
}

/** Custos do Omie de um mês, juntando as duas contas (null se ainda não há). */
function custosOmieDoMes(salvo, mes) {
  const m = salvo && salvo.por_mes && salvo.por_mes[mes];
  if (!m) return null;
  // Só conta empresa com algum valor: se o Omie devolver vazio (ex.: nome de
  // campo diferente do esperado), a tela volta para o Fechamento em vez de zerar.
  const contas = CONTAS.filter((c) => m[c] && Array.isArray(m[c].itens) && m[c].itens.length > 0);
  if (!contas.length) return null;
  return {
    lancamentos: contas.flatMap((c) => m[c].itens),
    contas,
    faltando: CONTAS.filter((c) => !contas.includes(c)),
    erros: CONTAS.filter((c) => m[c] && m[c].erro).map((c) => ({ conta: c, erro: m[c].erro })),
    truncado: contas.some((c) => m[c].truncado),
    em: Math.max(...contas.map((c) => m[c].em || 0)),
  };
}

module.exports = { CHAVE, CHAVE_CATEGORIAS, atualizarCustosOmie, coletarCustosOmieMes, custosOmieDoMes, dataOmieParaDia, mesesAlvo, mapaCategorias };
