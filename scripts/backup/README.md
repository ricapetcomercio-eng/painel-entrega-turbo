# Cópia de segurança do painel

Copia para o computador o que só existe no banco do painel: ponto, bipagem,
estoque (inclusive a contagem física) e configurações. Só lê; nunca grava no
painel. Aos domingos inclui também o histórico de pedidos.

**Não entram:** as chaves de acesso do Mercado Livre, Mercado Pago e Shopee
(numa perda total, autoriza-se de novo) e as tabelas que o sistema recalcula.

## Instalar (uma vez)

1. Crie a pasta `C:\BACKUP_PAINEL` e copie para ela `backup_painel.py` e
   `backup_painel.bat`.
2. O `C:\FECHAMENTO\painel_config.ini` do fechamento já serve. Se este for
   outro computador, copie esse arquivo para a mesma pasta dos dois acima.
3. Dê dois cliques em `backup_painel.bat`. Tem que aparecer **COPIA PRONTA**.
4. Para rodar todo dia às 12h40, no Prompt de Comando:
   `schtasks /Create /SC DAILY /ST 12:40 /TN "Backup do painel" /TR "C:\BACKUP_PAINEL\backup_painel.bat auto"`

O computador precisa estar ligado nesse horário. A cópia tem dado pessoal de
funcionário: não ponha em pasta compartilhada nem no GitHub. Para proteger
também contra defeito no computador, sincronize a pasta com um drive privado.

Ficam guardadas as 30 últimas cópias e a primeira de cada um dos 12 últimos meses.

## Restaurar

O arquivo `.db` é um banco SQLite comum, com as mesmas tabelas. **Não restaure
por cima do banco no ar**: chame o Claude com o arquivo e diga o que se perdeu.
