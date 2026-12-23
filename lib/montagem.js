// lib/montagem.js
// Produtos montados na hora (Ricardo, 23/12/2026): a contagem só tem a versão
// "<produto> Sem Carpete". Venda que sai da EMPRESA tira 1 sem carpete e a
// metragem do pedaço de carpete no rolo da cor. Venda do FULL não passa por
// aqui: lá o produto já vai pronto e sai pronto.
//
// AREA_M2_POR_PECA repete FIXED_AREA_PER_UNIT de public/estoque.html (se mudar
// lá, mudar aqui). Produto montado sem medida tira só o sem carpete.

const PRODUTO_ROLO = 'Rolo de Carpete';
const TAMANHO_ROLO = 'm²';
const CORES_ROLO = ['Azul', 'Bege', 'Chumbo', 'Cinza', 'Grafite', 'Marrom', 'Preto'];

const AREA_M2_POR_PECA = {
  'Arranhador Cara de Gato': 0.50 * 0.40,
  'Arranhador Parede': 0.46 * 0.16,
  'Arranhador Rampa': 0.38 * 0.23,
  'Arranhador Túnel': 0.50 * 0.40,
  'Brinquedo Interativo': 0.30 * 0.30,
  'Casinha 09': 0.76 * 0.70,
  Degrau: 0.30 * 0.20,
};

const ehFull = (formaEntrega) => /full/i.test(formaEntrega || '');

/** m² de um rolo contado: "100x7000" (cm) = 70 m². */
function areaDoRolo(tamanho) {
  const m = String(tamanho).match(/^(\d+)x(\d+)$/i);
  return m ? (m[1] / 100) * (m[2] / 100) : 0;
}

/** { cor: { m2, em } } da contagem de rolos (JSONBin). `em` = contagem mais nova da cor. */
function rolosContados(rolls, atualizadaEm) {
  const saida = {};
  for (const [cor, tams] of Object.entries(rolls || {})) {
    let m2 = 0; let em = null;
    for (const [tam, cel] of Object.entries(tams || {})) {
      m2 += (Number(cel && cel.proprio) || 0) * areaDoRolo(tam);
      const d = cel && cel.atualizadoEm;
      if (d && (!em || d > em)) em = d;
    }
    saida[cor] = { m2: Math.round(m2 * 1000) / 1000, em: em || atualizadaEm || null };
  }
  return saida;
}

module.exports = { PRODUTO_ROLO, TAMANHO_ROLO, CORES_ROLO, AREA_M2_POR_PECA, ehFull, rolosContados };
