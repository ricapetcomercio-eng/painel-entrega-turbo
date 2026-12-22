# Trocar a senha do Painel TV sem apagar a tela

A senha fica no fim do endereço da TV (`tv.html?token=...`). Nunca escreva o
valor aqui, em página ou em código: o repositório é público.

A ordem importa. Enquanto as duas senhas existirem, as duas funcionam.

1. **Publicar esta mudança.** Nada muda na TV; a senha antiga continua valendo.
2. **Criar a senha nova.** No PowerShell do computador:
   `-join ((48..57)+(65..90)+(97..122) | Get-Random -Count 40 | % {[char]$_})`
   Guarde o resultado em lugar seguro (não mande por chat nem WhatsApp).
3. **Vercel** > projeto `ricapetadministrativo` > Settings > Environment
   Variables: criar `DASHBOARD_TOKEN_NOVO` com a senha nova, ambiente
   Production. Depois, Deployments > última publicação > Redeploy. Não mexer
   em `DASHBOARD_TOKEN` ainda.
4. **Testar em outro aparelho**, antes da TV:
   `https://ricapetadministrativo.vercel.app/tv.html?token=SENHA_NOVA`.
   Se os pedidos aparecem, a senha nova está valendo.
5. **Trocar no galpão**: abrir `abrir_painel_tv.ps1` (pasta RobotOmie) no
   Bloco de Notas, trocar só o que vem depois de `token=`, salvar e abrir a TV
   de novo por ele. Repetir em cada TV, atalho ou favorito que use o endereço.
6. **Conferir** que todas as TVs mostram pedidos com a senha nova.
7. **Desligar a antiga**: na Vercel, apagar `DASHBOARD_TOKEN` e fazer Redeploy.
8. **Confirmar**: o endereço antigo deve mostrar "erro 401" e as TVs devem
   continuar com pedidos.

**Se uma TV mostrar erro 401 depois do passo 7**, ela ainda usa o endereço
antigo: refaça o passo 5 nela.

Nunca deixe as duas variáveis apagadas ao mesmo tempo: sem nenhuma, a rota
fica aberta para qualquer pessoa.
