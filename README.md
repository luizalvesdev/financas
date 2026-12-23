# Finanças

App de finanças para uma casa (casal ou família), feito com Expo / React Native. Roda no iOS, no Android e na web, com um layout próprio para telas largas.

## O que faz

- **Lançamentos**: despesas e receitas por mês, com categoria, conta ou cartão, forma de pagamento (pix, débito, crédito, dinheiro) e quem gastou.
- **Lançamento por IA**: o usuário escreve uma frase como "gastei 10 reais hoje num salgado" e o app monta o lançamento. Usa Claude Haiku pela API da Anthropic ou pelo Bedrock.
- **Compras direto do banco**: cada pessoa conecta o próprio banco pelo Meu Pluggy (Open Finance, só leitura) em Ajustes. As compras no cartão chegam uma vez por dia, a IA escolhe a categoria, e o que ficar em dúvida ou parecer repetido espera conferência em Lançamentos.
- **Carteira**: o que cada pessoa tem investido no banco conectado, em Investimentos, com a divisão por tipo e por pessoa. A renda fixa de um banco pode ser marcada como reserva de emergência: fica separada dos investimentos, com quanto tempo de gasto da casa ela cobre. É lido junto com as compras e mostra o valor informado pelo banco.
- **Aportes do mês**: meta mensal em fixo e variável, comparada com o que os bancos informam: compras menos vendas e resgates. A meta não mexe no saldo: só o que foi investido sai dele. Um investimento recorrente vale como previsão: entra no saldo de cada mês, e as compras que chegam do banco da mesma pessoa tomam o lugar dele em vez de somar. O que for investido fora dos bancos conectados é lançado à mão.
- **Cartão de crédito por fatura**: cada cartão tem um dia de fechamento, e a compra entra na fatura do mês certo.
- **Parcelamentos**: compras parceladas viram um plano, com as parcelas lançadas mês a mês e a opção de quitar antecipado.
- **Recorrentes**: despesas e receitas fixas ficam em uma seção própria e são lançadas automaticamente.
- **Categorias**: cada uma pode dizer o que entra nela ("ração, brinquedos, veterinário"), e a IA segue isso ao lançar.
- **Painel**: resumo do mês, gasto por categoria e metas por categoria.
- **Múltiplas casas**: cada casa tem seus próprios dados, e novos membros entram por código de convite. Os dados de uma casa nunca aparecem para outra.

## Tecnologias

- **App**: Expo SDK 58, React 19, React Native 0.88, Expo Router (rotas em `src/app/`), React Compiler.
- **API**: API routes do Expo Router (`src/app/api/[...path]+api.ts`), validação com Zod, autenticação própria com sessões e senha em PBKDF2.
- **Banco**: PostgreSQL na Neon (driver serverless) com Drizzle ORM e migrações em `drizzle/`.
- **IA**: SDKs `@anthropic-ai/sdk` e `@anthropic-ai/bedrock-sdk`.
- **Build e deploy**: EAS Build e EAS Hosting (perfis em `eas.json`).

## App instalado (PWA)

A versão web pode ser instalada no celular pelo navegador ("Adicionar à Tela de Início" no iPhone, "Instalar app" no Android). Cada deploy chega sozinho: ao abrir, o app carrega a versão publicada, e se ele já estava aberto em segundo plano aparece um aviso com o botão **Atualizar**. Publique sempre com `npm run deploy:web`, porque o `expo export` sozinho não gera o service worker.

- `public/`: manifest e ícones.
- `scripts/sw.template.js` e `scripts/build-pwa.mjs`: service worker e a versão gravada no build.
- `src/lib/app-update.ts`: verificação de versão nova.

## Estrutura

```
src/
  app/        rotas e telas (Expo Router), incluindo a API
  components/ componentes de interface reutilizáveis
  features/   telas e fluxos por assunto (lançamentos, painel, planos, recorrentes, ajustes)
  lib/        cliente da API, autenticação, dados e tema no app
  server/     regras de negócio, autenticação, IA e acesso ao banco
  shared/     tipos e cálculos usados pelo app e pelo servidor (datas, faturas)
  db/         schema do banco (Drizzle)
drizzle/      migrações SQL
scripts/      importação de planilha, manutenção de dados e teste de isolamento
```

## Variáveis de ambiente

| Variável | Para que serve |
| --- | --- |
| `DATABASE_URL` | Conexão com o PostgreSQL (Neon). |
| `DATABASE_URL_UNPOOLED` | Conexão direta, usada pelas migrações. |
| `ANTHROPIC_API_KEY` | Chave da API da Anthropic, usada no lançamento por IA. |
| `AWS_BEARER_TOKEN_BEDROCK`, `AWS_REGION`, `BEDROCK_MODEL_ID` | Alternativa à Anthropic, usando o Bedrock. |
| `BANK_SECRET_KEY` | 32 bytes em base64 (`openssl rand -base64 32`). Criptografa o acesso ao Pluggy de cada pessoa. Se for trocada, todos precisam conectar o banco de novo. |
| `PLUGGY_API_URL` | Só para testes: troca o endereço da API do Pluggy. |
| `APP_ORIGIN` | Endereço da API que os apps nativos chamam. Definido nos perfis de build em `eas.json`. |

## Scripts

- `npm run build:web` exporta a web e gera o service worker do PWA. `npm run deploy:web` faz isso e publica no EAS Hosting.
- `npm run lint` e `npm run typecheck` verificam o código.
- `npm run db:generate`, `db:migrate` e `db:studio` cuidam do banco com o Drizzle Kit.
- `scripts/tenant-isolation.test.mjs` testa, contra um servidor rodando, que uma casa não enxerga os dados de outra.
- `scripts/bank.test.mjs` testa a chegada das compras, contra um servidor rodando, com a IA de verdade e um Pluggy falso.
- `scripts/import_planilha.py` importa uma planilha anual (uma aba por mês). Os membros e as contas ficam em `scripts/import_config.json`, que não vai para o git. O formato está em `scripts/import_config.example.json`.
