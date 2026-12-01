# Distributed Wagering Processor

Serviço para processar operações financeiras de apostas enviadas por provedores de jogos. Recebe transações por HTTP ou SQS, mantém o saldo de cada jogador e registra suas movimentações em um ledger auditável.

O serviço precisa lidar com entregas duplicadas, reversões fora de ordem e várias instâncias disputando a mesma wallet. PostgreSQL concentra as garantias de saldo, idempotência e atomicidade; inbox e outbox permitem recuperar o processamento assíncrono após falhas. O ledger registra movimentações por wallet, não partidas dobradas.

A stack usa Bun, TypeScript, NestJS, PostgreSQL, MikroORM e SQS, com MiniStack para execução local. As regras, decisões e limitações estão em [ARCHITECTURE.md](ARCHITECTURE.md).

**Segurança:** a API não implementa autenticação. Restrinja o acesso à API e às métricas na rede; não exponha o serviço publicamente como está. A decisão e o ponto de integração com um provedor de identidade estão documentados na arquitetura.

## Executar localmente

Pré-requisitos: Bun 1.x, Docker com Compose e `curl`. Os exemplos usam `jq` para extrair o ID da wallet. As portas 5432, 4566 e 3000 devem estar disponíveis para a configuração padrão.

```bash
bun install
cp .env.example .env
docker compose up -d --wait
bun run migration:up
bun run start:dev
```

Execute os próximos comandos em outro terminal, na raiz do projeto. O Compose inicia PostgreSQL e MiniStack; a API roda no host. As migrations versionadas ficam em `db/migrations/` e não são aplicadas no bootstrap. Com as configurações padrão, a API acessa PostgreSQL em `localhost:5432` e MiniStack em `localhost:4566`.

Confira se o processo e as dependências estão disponíveis:

```bash
curl -sS http://localhost:3000/health/live
curl -sS http://localhost:3000/health/ready
```

`docker compose down` encerra os serviços e preserva os volumes. `docker compose down -v` apaga os dados locais. A migration inicial de rollback também remove as tabelas financeiras; use `bun run migration:down` apenas em banco descartável. Para executar a versão compilada, use `bun run build` e `bun run start:prod`.

## Experimente por HTTP

Os comandos abaixo criam uma wallet com `100.00 BRL` e debitam `25.00 BRL`. Execute-os na mesma sessão de shell. Para repetir o roteiro desde o início com os dados preservados, escolha outro `PLAYER_ID`.

```bash
PLAYER_ID="player-$(date +%s)"
WALLET_ID=$(curl -sS http://localhost:3000/wallets \
  -H 'Content-Type: application/json' \
  -d "{\"playerId\":\"$PLAYER_ID\",\"initialBalance\":{\"amount\":\"100.00\",\"currency\":\"BRL\"}}" | jq -er '.id')
echo "Wallet: $WALLET_ID"

BET_ID="bet-$PLAYER_ID"
PAYLOAD="{\"providerId\":\"provider-1\",\"externalTransactionId\":\"$BET_ID\",\"playerId\":\"$PLAYER_ID\",\"walletId\":\"$WALLET_ID\",\"roundId\":\"round-1\",\"gameId\":\"game-1\",\"kind\":\"BET\",\"money\":{\"amount\":\"25.00\",\"currency\":\"BRL\"}}"
curl -sS http://localhost:3000/wagering/transactions \
  -H 'Content-Type: application/json' -H "Idempotency-Key: provider-1:$BET_ID" \
  -d "$PAYLOAD"
echo
```

A resposta deve indicar `PROCESSED`, saldo `75.00` e `idempotentReplay: false`. Repita a requisição com a mesma chave e payload:

```bash
curl -sS http://localhost:3000/wagering/transactions \
  -H 'Content-Type: application/json' -H "Idempotency-Key: provider-1:$BET_ID" \
  -d "$PAYLOAD"
echo
curl -sS "http://localhost:3000/wallets/$WALLET_ID/ledger?limit=50"
echo
curl -sS -X POST "http://localhost:3000/wallets/$WALLET_ID/reconciliation"
echo
```

O replay retorna o saldo da resposta original e `idempotentReplay: true`, sem novo débito. O ledger contém o crédito de abertura e o débito da aposta; a reconciliação deve indicar `consistent: true`. A consulta da wallet mostra o saldo atual, que pode ser diferente do snapshot de um replay após outras operações.

Esse roteiro demonstra o contrato, mas não comprova, sozinho, concorrência ou recuperação de falhas. Os testes de integração exercitam esses cenários com serviços reais em containers.

## Experimente por SQS

Com a API em execução e `WALLET_ID` e `PLAYER_ID` definidos no roteiro anterior, envie outra aposta. O exemplo usa o AWS SDK já instalado pelo projeto e as credenciais locais do emulador; não exige AWS CLI.

```bash
export WALLET_ID PLAYER_ID
AWS_REGION=us-east-1 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test bun --eval '
import { SQSClient, GetQueueUrlCommand, SendMessageCommand } from "@aws-sdk/client-sqs";
const client = new SQSClient({ region: process.env.AWS_REGION, endpoint: "http://localhost:4566" });
const { QueueUrl } = await client.send(new GetQueueUrlCommand({ QueueName: "wager-transactions.fifo" }));
const messageId = `sqs-bet-${crypto.randomUUID()}`;
const data = { providerId: "provider-1", externalTransactionId: messageId, idempotencyKey: messageId, playerId: process.env.PLAYER_ID, walletId: process.env.WALLET_ID, roundId: "round-2", gameId: "game-1", kind: "BET", money: { amount: "10.00", currency: "BRL" } };
await client.send(new SendMessageCommand({ QueueUrl, MessageBody: JSON.stringify({ messageId, type: "WagerTransactionRequested", occurredAt: new Date().toISOString(), data }), MessageGroupId: process.env.WALLET_ID, MessageDeduplicationId: messageId }));
console.log(`Mensagem enviada: ${messageId}`);
'
```

Após o processamento assíncrono, consulte `GET /wallets/$WALLET_ID` e o ledger. Partindo do exemplo HTTP, o saldo deve chegar a `65.00 BRL`. Em retries, mantenha `messageId`, chave de idempotência e dados de negócio estáveis. O FIFO ajuda na entrega, mas a deduplicação persistente é responsabilidade do banco.

A aplicação cria localmente as filas de comandos, DLQ e eventos. Em AWS, provisione-as antes de iniciar a aplicação e use uma role IAM ou a cadeia de credenciais do SDK, nunca as credenciais do emulador. Nomes e outras opções estão em `.env.example`.

## API

Dinheiro usa strings decimais com duas casas, por exemplo `{"amount":"25.00","currency":"BRL"}`. O modelo valida moeda e não usa `number` para valores monetários.

| Método e rota | Finalidade |
|---|---|
| `POST /wallets` | Cria uma wallet a partir de `playerId` e `initialBalance`. Saldo inicial positivo gera `OPENING` e lançamento de crédito. |
| `GET /wallets/:walletId` | Consulta saldo e versão atuais. |
| `GET /wallets/:walletId/ledger?limit=50&cursor=…` | Consulta o ledger por cursor opaco; use `nextCursor` para a próxima página. Limite máximo: 100. |
| `POST /wallets/:walletId/reconciliation` | Compara o saldo armazenado com o reconstruído pelo ledger, sem corrigir divergências. |
| `POST /wagering/transactions` | Submete uma operação; exige o header `Idempotency-Key`. |
| `GET /wagering/transactions/:transactionId` | Consulta o estado atual por ID interno. |
| `GET /providers/:providerId/wagering/transactions/:externalTransactionId` | Consulta por provedor e ID externo. |
| `GET /health/live` / `GET /health/ready` | Verificam, respectivamente, o processo e as dependências PostgreSQL/SQS. |
| `GET /metrics` | Expõe métricas em formato Prometheus. |

Na submissão, `200` indica processamento; `202`, referência pendente; `422`, rejeição de negócio persistida com `failureCode`; `409`, conflito de idempotência. Erros de entrada retornam `400`, recursos ausentes `404`, falhas transitórias `503` e erros internos ou falhas auditadas `500`. Após timeout ou `503`, repita a operação com a mesma chave e o mesmo payload. Consulte o estado atual da transação quando uma reversão estiver pendente: o replay mantém o snapshot original.

## Testes

```bash
bun run build
bun run lint
bun run test             # unitários
bun run test:e2e         # smoke HTTP sem serviços externos
bun run test:integration # PostgreSQL e MiniStack via Testcontainers; requer Docker
```

As suítes usam o runner nativo `bun test`. Testes de integração recebem URLs dinâmicas dos containers e não dependem do `.env` ou do Compose de desenvolvimento. Também estão disponíveis `bun run test:cov` e `bun run test:watch`.

Os testes de integração cobrem, entre outros cenários, migrations, constraints, idempotência, concorrência entre processos, inbox, outbox e recuperação. MiniStack é um emulador: os testes locais não substituem a validação do comportamento no AWS SQS. Veja o mapa de garantias e testes em [ARCHITECTURE.md](ARCHITECTURE.md).
