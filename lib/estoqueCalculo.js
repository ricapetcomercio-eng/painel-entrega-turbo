// lib/estoqueCalculo.js
// "Cálculo do saldo" (public/estoque-saldo.html, pedido do Ricardo em
// 22/12/2026): mostra, por produto/cor/tamanho, a conta
//   contado na contagem física (JSONBin) em <data>
//   − peças baixadas por venda depois dessa data (estoque_baixas)
//   + peças devolvidas ao estoque depois dessa data (estorno)
//   = saldo esperado, comparado com o saldo atual (estoque_saldo).
// SÓ LEITURA: não grava saldo nem baixa. A soma é feita no navegador.
//
// Também devolve, para cada baixa, como ela ficaria com a regra do PR #279
// (kit baixa todas as peças da coluna UNIDADE e cai na linha do catálogo),
// para o Ricardo ver o "antes e depois" antes de decidir um recálculo.

const { getDb } = require('./db');
const { buscarProdutoPorSku, NAO_MAPEADO } = require('./tabelaProdutos');
const { resolverLinhasCatalogo } = require('./estoqueSaldo');
const { PRODUTO_ROLO, TAMANHO_ROLO, ehFull, rolosContados } = require('./montagem');

// Deploy do PR #279 ficou pronto em produção em 22/12/2026 15:47:42 UTC.
// Baixa gravada antes disso usou a regra antiga (1 peça por kit, linha do
// SKU sem passar pelo catálogo).
const CORTE_REGRA_KIT = '2026-12-22T15:47:42.000Z';

function chave(produto, cor, tamanho) { return `${produto}|${cor}|${tamanho}`; }

async function lerContagem() {
  const apiKey = process.env.JSONBIN_ESTOQUE_API_KEY;
  const binId = process.env.JSONBIN_ESTOQUE_BIN_ID;
  if (!apiKey || !binId) throw new Error('Contagem física indisponível (faltam as variáveis do JSONBin).');
  const resp = await fetch(`https://api.jsonbin.io/v3/b/${binId}/latest`, { headers: { 'X-Master-Key': apiKey } });
  if (!resp.ok) throw new Error(`JSONBin respondeu ${resp.status} ao buscar a contagem física.`);
  const json = await resp.json();
  const est = (json.record && json.record.estoque) || {};
  return { stock: est.stock || {}, rolls: est.rolls || {}, atualizadaEm: est.updatedAt || null };
}

// Baixa com a regra nova: mesma linha que reconciliarEstoque usa hoje e a
// quantidade multiplicada pelas peças do SKU. Baixa já gravada com a regra
// nova volta igual. `partes` tem 2 linhas no par do Arranhador de Braço vendido
// antes de o par ser dividido em direito + esquerdo; já dividido, volta igual.
// O mesmo vale para produto montado na hora (sem carpete + rolo), menos no Full.
function comRegraNova(b) {
  const info = buscarProdutoPorSku(b.sku);
  if (info === NAO_MAPEADO) return { partes: [{ linha: null, qtd: b.quantidade }], motivo: 'sku_sem_mapeamento' };
  const unidades = Number(info.unidades) >= 1 ? Number(info.unidades) : 1;
  const antiga = !b.aplicado_em || b.aplicado_em < CORTE_REGRA_KIT;
  const pecas = antiga ? b.quantidade * unidades : b.quantidade;
  const linhas = resolverLinhasCatalogo(info, b.sku, pecas, { montar: !ehFull(b.forma_entrega) });
  const jaDividida = linhas.length > 1 && linhas.some((l) => l.produto === b.produto);
  if (jaDividida) return { partes: [{ linha: chave(b.produto, b.cor, b.tamanho), qtd: pecas }] };
  return { partes: linhas.map((l) => ({ linha: chave(l.produto, l.cor, l.tamanho), qtd: l.quantidade })) };
}

async function montarCalculoEstoque() {
  const db = getDb();
  // Índices para ler só as baixas/estornos depois da contagem (sem varrer a
  // tabela toda, ver "Restrição de design nº 2" no CLAUDE.md).
  await db.execute('CREATE INDEX IF NOT EXISTS idx_estoque_baixas_aplicado ON estoque_baixas(aplicado_em)');
  await db.execute('CREATE INDEX IF NOT EXISTS idx_estoque_baixas_revertido ON estoque_baixas(revertido_em)');

  const [contagem, rsSaldo] = await Promise.all([
    lerContagem(),
    db.execute('SELECT produto, cor, tamanho, saldo, atualizado_em FROM estoque_saldo'),
  ]);

  // Itens: catálogo da contagem + tudo que existe no saldo.
  const itens = new Map();
  const add = (produto, cor, tamanho) => {
    const k = chave(produto, cor, tamanho);
    if (!itens.has(k)) itens.set(k, { produto, cor, tamanho, contado: null, contado_em: null, saldo_atual: null, saldo_atualizado_em: null });
    return itens.get(k);
  };
  Object.entries(contagem.stock).forEach(([produto, cores]) => {
    Object.entries(cores || {}).forEach(([cor, tams]) => {
      Object.entries(tams || {}).forEach(([tamanho, cel]) => {
        const it = add(produto, cor, tamanho);
        it.contado = Number(cel && cel.proprio) || 0;
        it.contado_em = (cel && cel.atualizadoEm) || contagem.atualizadaEm || null;
      });
    });
  });
  Object.entries(rolosContados(contagem.rolls, contagem.atualizadaEm)).forEach(([cor, r]) => {
    Object.assign(add(PRODUTO_ROLO, cor, TAMANHO_ROLO), { contado: r.m2, contado_em: r.em });
  });
  rsSaldo.rows.forEach((r) => {
    const it = add(r.produto, r.cor, r.tamanho);
    it.saldo_atual = Number(r.saldo) || 0;
    it.saldo_atualizado_em = r.atualizado_em || null;
  });

  // Desde a contagem mais antiga (ou a data geral da contagem).
  const datas = [...itens.values()].map((i) => i.contado_em).filter(Boolean).sort();
  const desde = datas[0] || contagem.atualizadaEm;
  let baixas = [];
  if (desde) {
    const rs = await db.execute({
      sql: `SELECT b.*, h.forma_entrega FROM (
              SELECT id_unico, item_index, produto, cor, tamanho, quantidade, sku, aplicado_em, revertido, revertido_em
              FROM estoque_baixas WHERE aplicado_em >= ?
              UNION
              SELECT id_unico, item_index, produto, cor, tamanho, quantidade, sku, aplicado_em, revertido, revertido_em
              FROM estoque_baixas WHERE revertido_em >= ?
            ) b LEFT JOIN historico_todos h ON h.id_unico = b.id_unico`,
      args: [desde, desde],
    });
    // Compacto: [pedido, item, chave da linha, sku, qtd, aplicado, revertido, chave nova, qtd nova]
    baixas = rs.rows.flatMap((b) => {
      const qtd = Number(b.quantidade) || 0;
      const nova = comRegraNova({ ...b, quantidade: qtd });
      const k = chave(b.produto, b.cor, b.tamanho);
      // 2ª parte do par: qtd atual 0, para não contar a mesma venda duas vezes.
      return nova.partes.map((p, n) => [b.id_unico, Number(b.item_index), k, b.sku || null, n ? 0 : qtd, b.aplicado_em || null,
        Number(b.revertido) === 1 ? (b.revertido_em || '') : null,
        p.linha && p.linha !== k ? p.linha : null, p.qtd]);
    });
  }

  return {
    contagem_atualizada_em: contagem.atualizadaEm,
    desde,
    corte_regra_kit: CORTE_REGRA_KIT,
    itens: [...itens.values()],
    baixas,
  };
}

module.exports = { montarCalculoEstoque, comRegraNova, CORTE_REGRA_KIT };
