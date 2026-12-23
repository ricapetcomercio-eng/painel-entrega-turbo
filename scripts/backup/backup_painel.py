# -*- coding: utf-8 -*-
"""Copia de seguranca do banco do painel (ponto, bipagem, estoque, configuracoes).

Roda no computador do Ricardo. So LE o painel; nunca grava nada nele.
Usa o mesmo C:\\FECHAMENTO\\painel_config.ini do fechamento (url e secret).

    python backup_painel.py              copia do que so existe no painel
    python backup_painel.py --completo   inclui o historico de pedidos (demora mais)
    python backup_painel.py --pasta D:\\COPIAS

Aos domingos a copia ja sai completa. Guarda as 30 ultimas copias diarias e a
primeira de cada um dos 12 ultimos meses. Precisa so do Python, sem instalar nada.
A copia tem dado pessoal de funcionario: guarde em pasta privada.
"""
import argparse
import configparser
import datetime
import json
import os
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

PASTA_PADRAO = r'C:\BACKUP_PAINEL'
NOME = re.compile(r'^painel_(\d{4}-\d{2}-\d{2})_\d{4}(_completo)?\.db$')
DIARIAS, MENSAIS = 30, 12


class ErroBackup(Exception):
    pass


def carregar_config(caminho):
    for c in [caminho, r'C:\FECHAMENTO\painel_config.ini',
              os.path.join(os.path.dirname(os.path.abspath(__file__)), 'painel_config.ini')]:
        if c and os.path.isfile(c):
            cfg = configparser.ConfigParser(interpolation=None)
            cfg.read(c, encoding='utf-8-sig')
            url = cfg.get('painel', 'url', fallback='').strip().rstrip('/')
            secret = cfg.get('painel', 'secret', fallback='').strip()
            if url and secret and not secret.startswith('COLE_AQUI'):
                return url, secret
            raise ErroBackup(f'Faltam "url" e/ou "secret" em {c}.')
    raise ErroBackup(r'Nao achei o painel_config.ini (o mesmo do fechamento, em C:\FECHAMENTO).')


def pedir(url, secret, **params):
    """GET com ate 3 tentativas. O segredo nunca aparece nas mensagens."""
    endereco = f'{url}/api/debug?' + urllib.parse.urlencode({'tipo': 'backup', 'secret': secret, **params})
    for tentativa in range(3):
        try:
            with urllib.request.urlopen(endereco, timeout=60) as r:
                dados = json.loads(r.read().decode('utf-8'))
            if not dados.get('ok'):
                raise ErroBackup('O painel respondeu sem confirmar a copia.')
            return dados
        except urllib.error.HTTPError as e:
            if e.code == 401:
                raise ErroBackup('O painel recusou o segredo (401). Confira o "secret" no painel_config.ini.')
            motivo = f'erro {e.code}'
        except (urllib.error.URLError, OSError, ValueError) as e:
            motivo = e.__class__.__name__
        if tentativa < 2:
            time.sleep(2 * (tentativa + 1))
    raise ErroBackup(f'O painel nao respondeu direito ({motivo}) ao ler {params.get("tabela", "a lista")}.')


def copiar(url, secret, destino, completo):
    tabelas = pedir(url, secret, **({'completo': '1'} if completo else {}))['tabelas']
    if not any(t['nome'] == 'registros_ponto' for t in tabelas):
        raise ErroBackup('A lista do painel veio sem as batidas de ponto; copia cancelada.')
    con = sqlite3.connect(destino)
    contagem = {}
    try:
        for t in tabelas:
            nome = t['nome']
            con.execute(t['sql'])
            depois, recebidas = 0, 0
            while depois is not None:
                pag = pedir(url, secret, tabela=nome, depois_de=depois)
                for linha in pag['linhas']:
                    cols = ', '.join(f'"{c}"' for c in linha)
                    con.execute(f'INSERT OR REPLACE INTO "{nome}" ({cols}) VALUES ({", ".join("?" * len(linha))})',
                                list(linha.values()))
                recebidas += len(pag['linhas'])
                if pag['proximo'] is not None and pag['proximo'] <= depois:
                    raise ErroBackup(f'A leitura de {nome} nao avancou; copia cancelada.')
                depois = pag['proximo']
            contagem[nome] = con.execute(f'SELECT COUNT(*) FROM "{nome}"').fetchone()[0]
            print(f'  {nome}: {contagem[nome]} linhas')
        contagem_fisica = pedir(url, secret, tabela='contagem_fisica')['contagem']
        con.execute('CREATE TABLE copia_contagem_fisica (json TEXT)')
        con.execute('INSERT INTO copia_contagem_fisica VALUES (?)', [json.dumps(contagem_fisica, ensure_ascii=False)])
        con.commit()
        if con.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            raise ErroBackup('O arquivo da copia saiu com defeito.')
    finally:
        con.close()
    if not contagem.get('funcionarios') or not contagem.get('registros_ponto'):
        raise ErroBackup('A copia veio sem funcionarios ou sem batidas de ponto; nao vou considerar valida.')
    return contagem


def limpar_antigas(pasta):
    """Apaga so arquivos painel_AAAA-MM-DD_HHMM.db que passaram do prazo."""
    copias = sorted(a for a in os.listdir(pasta) if NOME.match(a))
    manter = set(copias[-DIARIAS:])
    por_mes = {}
    for a in copias:
        por_mes.setdefault(NOME.match(a).group(1)[:7], a)
    manter.update(por_mes[m] for m in sorted(por_mes)[-MENSAIS:])
    for a in copias:
        if a not in manter:
            os.remove(os.path.join(pasta, a))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--completo', action='store_true')
    ap.add_argument('--pasta', default=PASTA_PADRAO)
    ap.add_argument('--config')
    args = ap.parse_args()
    agora = datetime.datetime.now()
    completo = args.completo or agora.weekday() == 6
    parcial = None
    try:
        url, secret = carregar_config(args.config)
        os.makedirs(args.pasta, exist_ok=True)
        final = os.path.join(args.pasta, f'painel_{agora:%Y-%m-%d_%H%M}{"_completo" if completo else ""}.db')
        parcial = final + '.parcial'
        if os.path.exists(parcial):
            os.remove(parcial)
        print('Copiando o banco do painel...')
        copiar(url, secret, parcial, completo)
        os.replace(parcial, final)
        limpar_antigas(args.pasta)
        print(f'\nCOPIA PRONTA: {final} ({os.path.getsize(final) / 1048576:.1f} MB)')
        return 0
    except (ErroBackup, OSError, sqlite3.Error) as e:
        if parcial and os.path.exists(parcial):
            os.remove(parcial)
        print(f'\nA COPIA NAO FOI FEITA: {e}')
        return 1


if __name__ == '__main__':
    sys.exit(main())
