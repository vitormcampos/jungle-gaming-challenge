# Instruções do projeto — Distributed Wagering Processor

Este repositório implementa o desafio técnico da Jungle Gaming descrito neste documento. Trate correção financeira, concorrência entre instâncias, idempotência persistente e recuperação após falhas como requisitos centrais — não como melhorias opcionais. Antes de alterar uma área, confira o código e `ARCHITECTURE.md` para respeitar as decisões já adotadas; não invente uma decisão arquitetural conflitante sem atualizá-la e justificá-la.

## Stack e convenções

- Runtime, package manager e test runner: **Bun 1.x**. Linguagem: TypeScript estrito. Framework: NestJS. Banco: PostgreSQL. Mensageria: AWS SQS via LocalStack ou MiniStack. Ambiente local: Docker Compose.
- ORM adotado: **MikroORM 7.2 com driver PostgreSQL**. Mantenha migrations SQL versionadas e reversíveis; não execute `schema:update` nem aplique migrations no bootstrap. `bun run migration:up` e `bun run migration:down` exigem `DATABASE_URL`; o rollback inicial apaga dados e fica restrito a bancos descartáveis.
- Projeto ESM: imports relativos TypeScript terminam em `.js`; não usar `__dirname` (preferir `import.meta.dirname`). Executar suítes com `bun test`, conforme alinhamento ao desafio autorizado pelo usuário. Manter mocks estilo Vitest (`vi.fn()`) via API de compatibilidade do Bun, não Jest; não iniciar um runner Vitest separado.
- Confira os scripts em `package.json`: `bun run build`, `bun run lint`, `bun run test` (unitários), `bun run test:e2e` (smoke HTTP) e `bun run test:integration` (PostgreSQL e MiniStack com Docker/Testcontainers).
- Consulte a documentação atual do NestJS em `https://docs.nestjs.com/llms.txt` quando necessário. Prefira integrações oficiais do Nest para capacidades cobertas por elas; não adicione dependências sem necessidade e justificativa.
- Mantenha `README.md` atualizado com setup/comandos e `ARCHITECTURE.md` com decisões, trade-offs, limitações, taxonomia de falhas e transições de estado.

## Invariantes inegociáveis

1. **Dinheiro nunca usa `number`, `float` ou `double`**, nem em cálculos intermediários. Receber e serializar como string decimal de escala fixa 2. Use aritmética decimal exata (por exemplo, unidades menores inteiras ou tipo decimal apropriado), preserve multi-moeda e rejeite precisão/formato inválidos; não arredonde silenciosamente.
2. `Money` é imutável, independente de Nest/ORM, valida a moeda em operações e expõe factories. Entidades de domínio encapsulam estado: construtor privado/protegido, factories estáticas (`create`/`from`/`open`) e `rehydrate` para reconstruir estado persistido sem reaplicar regras de transição.
3. O ledger é **auditável e append-only**: nunca atualizar/apagar lançamentos. Toda mudança de saldo e seu lançamento correspondente são confirmados na mesma transação SQL; rejeições e operações sem efeito no saldo não criam lançamento. Um lançamento por transação/wallet, no máximo.
4. Saldo nunca fica negativo e concorrência é resolvida no banco para a unidade `walletId`. Não implementar `read → calculate → update` desprotegido, lock global, cache em memória como idempotência ou dependência de FIFO como garantia. A solução deve continuar correta com pelo menos três processos simultâneos.
5. A persistência da transação, saldo, ledger, inbox (quando aplicável) e outbox deve ser atômica. **Nunca publicar evento antes do commit**; eventos confirmados não podem ser perdidos.
6. Aplicar garantias no **schema PostgreSQL**, não só em validação da aplicação: unicidades, foreign keys, checks (incluindo não negatividade), imutabilidade do ledger e índices necessários. Usar locks/controle otimista e restrições para proteger contra corridas entre instâncias; documentar estratégia e retry limitado.

## Domínio e processamento

- Tipos: `OPENING` (somente interno), `BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`. `OPENING` nunca pode entrar pela API ou SQS. Saldo de abertura positivo gera `OPENING` e crédito no ledger atomicamente.
- Operações: `BET` debita e pode ser rejeitada por saldo insuficiente; `WIN` credita; `LOSS` registra resultado sem mover saldo; `REFUND` credita e reverte uma `BET` processada; `ROLLBACK` inverte `BET`, `WIN` ou `REFUND` processada. Reversões exigem referência, mesmo provider/player/wallet/moeda/rodada, valor integral igual ao referenciado e não podem ocorrer duas vezes pelo mesmo tipo. Reversão que causaria saldo negativo tem rejeição/código diferente de aposta sem saldo.
- `REFUND`/`ROLLBACK` com referência ausente ou ainda não terminal e compatível são persistidos como `PENDING_REFERENCE`, e reprocessados com backoff e limite/TTL documentado. A reserva de reversão é por `(provider_id, wallet_id, reference_external_transaction_id, kind)`. Ao esgotar tentativas, rejeitar com código estável que identifique referência ausente e emitir evento correspondente.
- Estados terminais (`PROCESSED`, `REJECTED`, `FAILED`) não podem ser alterados. Tentativa de transição a partir de terminal é erro de programação. Documentar transições permitidas. Rejeições de negócio são terminais e auditáveis; erros transitórios de infraestrutura não devem ser convertidos em rejeições de negócio.
- `version` da wallet começa em 1 e só aumenta quando o saldo muda. `LOSS` e outras operações sem efeito não incrementam versão.
- `Money` em contratos/eventos tem `{ amount: "25.00", currency: "BRL" }`; valores monetários em eventos/logs não devem virar números. O teto dos casos de uso é `999999999999999999.99`: acima dele, entrada inválida é `AMOUNT_OUT_OF_RANGE`; crédito que ultrapassaria o saldo máximo é rejeição auditável `BALANCE_LIMIT_EXCEEDED`.

## Idempotência, banco e concorrência

- `Idempotency-Key` é obrigatório no contrato HTTP: o provider reutiliza a mesma chave e o mesmo payload nos retries, inclusive após timeout. `wager_idempotency_keys` vincula `(provider_id, idempotency_key)` à transação. `wager_transactions` guarda o hash SHA-256 canônico (sem chave nem metadados de transporte) e o snapshot original da resposta.
- A mesma chave com o mesmo payload retorna o snapshot original, inclusive o saldo observado, com `idempotentReplay: true`; hash diferente retorna `TRANSACTION_ID_CONFLICT`. O ID externo também é único por provider: uma chave nova com mesmo ID externo e hash vincula-se à transação existente, sem novo efeito.
- **Idempotência evita duplicar a mesma operação; lock por wallet serializa operações distintas que disputam saldo.** Confira replay antes e depois do lock `SELECT ... FOR UPDATE`. Uma colisão de unicidade conhecida aborta a transação inteira; o retry relê o vencedor e distingue replay de conflito. Mantenha até três tentativas em transações novas, também para `40P01` e `40001`. Preserve o update condicional por saldo/versão anterior e o check de saldo no banco. Wallets distintas avançam em paralelo.
- Inbox deduplica persistentemente por `(consumerName, messageId)`. Inbox, operação financeira e outbox pertencem à mesma transação SQL. Mensagem só recebe ack após commit; redelivery não repete efeitos.

## Eventos e SQS

- Contrato SQS canônico: `{ messageId, type: "WagerTransactionRequested", occurredAt, data }`; `idempotencyKey` fica em `data`, e o timestamp ISO/metadados não entram no hash. Eventos novos usam `data`; envelopes legados já confirmados na Outbox continuam publicáveis sem mudar eventId.
- API HTTP e consumidor SQS reutilizam o mesmo caso de uso de domínio/aplicação. SQS FIFO é otimização, não garantia de consistência. Classifique erros: negócio terminal (ack após persistir resultado), transitório (retry/backoff) e permanente (DLQ), com limite explícito. Em `SIGTERM`, concluir mensagens em andamento ou devolver visibilidade.
- Outbox é publicada por worker compatível com múltiplas instâncias, com claim/lease ou mecanismo equivalente no banco, tentativas e retry. Pode haver entrega duplicada; consumidores devem ser idempotentes. Recuperar publicação após crash entre commit e publish.
- Eventos mínimos: `WagerTransactionProcessed` (inclusive `LOSS`), `WagerTransactionRejected`, `WalletBalanceChanged` (somente quando saldo muda) e `WagerTransactionPendingReference`.
- Cada evento é uma classe concreta de um envelope abstrato `IntegrationEvent`, com `eventType` e `version` no tipo. Incluir IDs de evento/correlação/causação apropriados. Payload JSON estável/versionável; serializar `Money` como strings decimais.

## API, falhas e segurança

- Implementar os endpoints previstos no desafio: criação/consulta de wallet, ledger paginado com cursor estável e opaco, consulta de transações por ID interno e externo, submissão de transação, reconciliação e health.
- Contratos HTTP seguem o desafio: `initialBalance` na criação; wallet com `id` e `version` numérica; consulta externa em `/providers/:providerId/wagering/transactions/:externalTransactionId`; reconciliação com `checkedEntries` numérico. Contadores não monetários devem ser inteiros seguros; dinheiro continua string decimal.
- Respostas HTTP distinguem consistentemente payload inválido, conflito de idempotência, rejeição de negócio, aceite pendente e falha transitória. Usar `failureCode` estável legível por máquina; não obrigar o provedor a interpretar texto de mensagem.
- Somente rollback confirmado com erro determinístico allowlisted `22001` permite nova transação de auditoria `FAILED`/`PROCESSING_FAILED`, sem saldo/ledger e com replay/lock/Inbox/Outbox atômicos. HTTP retorna 500 auditável; SQS só dá ACK após commit da auditoria. Se ela falhar, redrive permanente para DLQ. Erros desconhecidos/constraints e transitórios nunca viram FAILED automaticamente.
- Reconciliação compara saldo armazenado ao reconstruído pelo ledger. Divergência deve ser respondida, logada e contabilizada; nunca corrigir saldo silenciosamente.
- Autenticação não é pontuada e pode ficar fora do escopo, desde que a decisão, desenho futuro e ponto de extensão estejam em `ARCHITECTURE.md`. Se implementada, integrar IdP externo (não criar autenticação artesanal/tabela local de senhas). Health fica aberto. Mensagens SQS são canal interno confiável, mas identidade/dados do provider continuam sujeitos a validações de domínio.

## Observabilidade e testes

- Logs estruturados (JSON) incluem contexto/correlation IDs, messageId, transactionId, walletId e providerId quando disponíveis; não registrar segredos, payload financeiro completo ou dados sensíveis.
- Cobrir métricas de transações por status, duplicatas, retries, DLQ, conflitos de lock, lag da outbox e latência de processamento. Separar `/health/live` de `/health/ready`; readiness verifica PostgreSQL e SQS.
- Testes unitários para `Money`, wallet, transições/regras de todas as operações, conflitos de moeda e chave idempotente com payload divergente.
- As suítes executam com runner nativo `bun test`, configs/preload Bun e `vi.fn()` de `bun:test`. Não reintroduzir Vitest/Vite como runner/dependência. Scripts desabilitam `.env`, e Nest ignora o arquivo em NODE_ENV=test. Use **Testcontainers** para testes de integração: PostgreSQL já atende às specs 03/04; adicione MiniStack/LocalStack para os cenários SQS. Injete as URLs dinâmicas e não use o `.env`, o Compose ou o banco de desenvolvimento. Mocks isolados não comprovam atomicidade, redelivery, concorrência ou recuperação. O smoke HTTP atual não conecta ao banco.
- Testar concorrência real, não simulações sequenciais: mesma aposta 50 vezes em paralelo gera um débito; duas apostas de 80 sobre saldo 100 resultam em uma processada, uma rejeitada e saldo 20; wallets distintas avançam em paralelo; pelo menos três instâncias; crash após commit antes de ack; dois publishers; reversão antes da referência; reinício e consistência final.
- Em todos os cenários financeiros, verificar `wallet.balance == saldo reconstruído pelo ledger`, além de contagens e estados das transações. Ao alterar comportamento, executar os testes focados e reportar claramente o que foi e não foi validado.

## Estrutura atual (specs 00–13)

```text
db/
  migrations/                        # histórico SQL compartilhado
  postgres.config.ts                 # registro explícito de mappings e migrations
  postgres-transaction.ts            # helper compartilhado de transação/retry
  migrate.ts                         # comando de migration up/down
src/
  main.ts                            # bootstrap HTTP
  app.module.ts                      # configuração, conexão MikroORM e composição da aplicação
  config/                            # validação de ambiente
  wagering/
    wagering.module.ts              # registra HTTP, casos de uso e workers SQS
    domain/
      entities/                      # wallet, transação e ledger puros
      value-objects/                 # Money
      events/                        # envelope e eventos tipados
    application/                     # comandos, recuperação, consultas, eventos e hash
      ports/                         # transação específica de wagering, leituras e claims
    presentation/                    # validação compartilhada de entradas e adapter HTTP
    infrastructure/sqs/              # filas, consumidor e relay
    infrastructure/persistence/      # adapters e repositories MikroORM; bindings no WageringModule
      entities/                      # mappings MikroORM (wallet, wager, chave, ledger, inbox, outbox)
test/
  app.e2e-spec.ts                    # smoke do wiring HTTP sem serviços externos
  postgres.integration-spec.ts       # migrations e constraints em PostgreSQL
  wagering.integration-spec.ts       # atomicidade, idempotência e concorrência
  wagering-http.integration-spec.ts  # HTTP e reconciliação com PostgreSQL
  wagering-sqs.integration-spec.ts   # Inbox e Outbox com PostgreSQL + MiniStack
```

- Mantenha testes unitários `*.spec.ts` e contratos `*.types.ts` ao lado do código. As entidades do domínio não usam NestJS ou ORM; registre no MikroORM apenas os mappings de `infrastructure/persistence/entities/`.
- Conforme a spec 12 aprovada, aplicação/domain de wagering não importam ORM, mappings ou helpers SQL. Casos de uso dependem de ports específicos de wagering; `WageringPersistence.transaction()` entrega repositories no mesmo contexto transacional. Apenas o adapter MikroORM/PostgreSQL abre/commita/repete a transação (fork novo por tentativa, até três tentativas para `40P01`, `40001` e unicidades conhecidas), classifica erros de persistência e usa o manager do callback de `em.transactional()`. Repositories não fazem flush/commit individual. Não introduza BaseRepository, CRUD genérico ou Unit of Work transversal; locks, updates condicionais, Inbox/Outbox e constraints continuam autoritativos.
- Os scaffolds `AppController`/`AppService`, guard pass-through e Nest Mau/deploy foram removidos; Mau não é alvo operacional confirmado. Recuperação de pendências e health estão implementados. Métricas são dependências obrigatórias; aplicação retorna pelo pipeline Nest no submit. Autenticação continua fora de escopo: conectar guard real de IdP em `WageringController` antes de exposição pública. Consulte `docs/specs/README.md` para acompanhar a entrega.
- O NestJS deste repositório é versão recente e ESM. Consulte a documentação atual antes de usar APIs de versão anterior. Para recursos de primeira parte, considere `@nestjs/typeorm`/MikroORM compatível, `@nestjs/schedule`, `@nestjs/terminus`, `@nestjs/config`, entre outros, antes de adicionar alternativas.
