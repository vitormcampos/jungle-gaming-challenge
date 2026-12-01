# Arquitetura do Distributed Wagering Processor

O serviço recebe operações de apostas por HTTP ou SQS e mantém saldo, transações e ledger no PostgreSQL. A consistência financeira depende de transações, locks e restrições do banco, inclusive quando há várias instâncias, mensagens duplicadas ou falhas de processo. A publicação de eventos acontece depois do commit, por uma Outbox transacional.

## Stack e decisões

O desafio pede NestJS, TypeScript, PostgreSQL e SQS; Bun é o runtime e runner adotado no projeto. A solução usa ESM e TypeScript estrito. As escolhas adicionais são:

| Escolha | Motivo e custo |
|---|---|
| MikroORM 7.2 com driver PostgreSQL | Oferece Unit of Work, Identity Map e transações. Mappings ficam separados das entidades de domínio; o adapter concentra SQL, locks e erros de persistência. |
| PostgreSQL como árbitro de concorrência | Locks por wallet e constraints funcionam entre processos, ao custo de serializar operações na mesma wallet. Wallets distintas podem avançar em paralelo. |
| Inbox e Outbox no banco | Incluem deduplicação de comandos e intenção de publicação na transação financeira. Exigem workers, monitoramento e consumidores capazes de tratar eventos duplicados. |
| MiniStack local e Testcontainers | Permitem exercitar PostgreSQL e SQS isolados nos testes. O emulador não comprova todos os comportamentos da AWS. |
| `@nestjs/config` e `@nestjs/schedule` | Validam configuração e executam a recuperação de referências. O agendamento é local a cada processo; a coordenação é feita no PostgreSQL. |

O Compose local usa PostgreSQL 16 e MiniStack. As migrations SQL versionadas em `db/migrations/` são executadas sob demanda, não no bootstrap. O rollback inicial remove as tabelas financeiras e deve ser usado apenas em bancos descartáveis. Comandos e configuração estão no [README](./README.md).

## Componentes e limites

```mermaid
flowchart LR
    HTTP[API HTTP] --> Parser[Validação de entrada]
    SQS[SQS de comandos] --> Consumer[Consumidor SQS]
    Consumer --> Parser
    Parser --> App[Casos de uso de wagering]
    App --> Domain[Domínio: Money, wallet e transação]
    App --> Ports[Ports de persistência]
    Recovery[Agendador de referências] --> App
    Recovery --> Claims[Port de claims]
    Ports --> Adapter[Adapter MikroORM / PostgreSQL]
    Claims --> Adapter
    Adapter --> DB[(PostgreSQL: saldo, ledger, Inbox e Outbox)]
    DB --> Relay[Relay da Outbox]
    Relay --> Events[SQS de eventos]
```

O domínio em `src/wagering/domain/` não depende de NestJS, ORM, HTTP ou AWS SDK. HTTP e SQS compartilham o parser e o caso de uso de submissão. A aplicação usa ports específicos de wagering em `src/wagering/application/ports/`; não há repositório CRUD genérico nem Unit of Work transversal.

`WageringPersistence.transaction()` fornece repositórios ligados ao mesmo `EntityManager` transacional. O adapter MikroORM abre e repete a transação com um fork novo por tentativa; os repositórios não fazem commit ou flush independentes. Leituras e claims de referências pendentes têm ports próprios. `WageringModule` faz os bindings; métricas e cliente SQS têm módulos próprios.

## Dinheiro e ledger

`Money` é imutável e guarda unidades menores em `bigint`. Contratos e eventos usam, por exemplo, `{ "amount": "25.00", "currency": "BRL" }`. A entrada exige string decimal não negativa com exatamente duas casas; formato ou precisão inválidos são rejeitados, sem arredondamento. A moeda é validada pela lista de moedas do ICU disponível no Bun, e operações entre moedas diferentes são rejeitadas. Valores negativos existem apenas em operações internas explícitas.

O limite dos casos de uso é `999999999999999999.99`. Uma entrada maior retorna `AMOUNT_OUT_OF_RANGE`; um crédito válido que ultrapassaria o saldo máximo gera rejeição persistida `BALANCE_LIMIT_EXCEEDED`. O próprio `Money` mantém precisão arbitrária. No PostgreSQL, valores são `NUMERIC`, com checks de escala e magnitude para rejeitar precisão excedente em vez de arredondá-la. Dinheiro não passa por `number`.

Cada mudança de saldo gera um lançamento na mesma transação SQL. `LOSS`, rejeições e abertura com saldo zero não geram lançamento. O ledger é append-only: trigger bloqueia `UPDATE`, `DELETE` e `TRUNCATE`; unicidade limita a um lançamento por transação e wallet. Foreign keys compostas e checks protegem vínculos de wallet, moeda, transação, valor e aritmética. A versão da wallet começa em 1 e só aumenta quando o saldo muda.

## Fluxo transacional e concorrência

```mermaid
sequenceDiagram
    participant C as HTTP ou consumidor SQS
    participant A as Caso de uso
    participant DB as PostgreSQL
    participant R as Relay Outbox
    participant Q as SQS de eventos
    C->>A: Comando validado
    A->>DB: BEGIN e reserva da Inbox para SQS
    A->>DB: Consultar replay / conflito
    A->>DB: SELECT wallet FOR UPDATE
    A->>DB: Consultar replay novamente
    A->>A: Aplicar regras de domínio
    A->>DB: Transação, chave, saldo/ledger quando aplicáveis e Outbox
    A->>DB: COMMIT
    A-->>C: Resultado e ACK do SQS após commit
    R->>DB: Claim de eventos confirmados
    R->>Q: Publicar evento
    R->>DB: Marcar publicado se lease ainda válido
```

O diagrama mostra o caminho normal. Um replay pode retornar antes do lock; erros causam rollback. A reserva Inbox só existe para comandos SQS. Rejeições e operações sem movimento não alteram saldo nem ledger.

O lock `SELECT ... FOR UPDATE` serializa decisões sobre uma `walletId`. O update de saldo também confere saldo e versão anteriores, e o banco impõe saldo não negativo. Duas apostas distintas de `80.00` sobre `100.00` não podem ambas debitar: uma é processada e a outra recebe `INSUFFICIENT_FUNDS`. Wallets diferentes não compartilham um lock global.

O adapter repete a transação inteira, em fork novo, por até três tentativas para deadlock `40P01`, falha de serialização `40001` e corridas de unicidade conhecidas. Uma violação de unicidade aborta a tentativa inteira; a próxima lê o vencedor. Erros de infraestrutura não viram rejeição de negócio automaticamente. A migration também protege estados terminais com trigger e define unicidades, foreign keys, checks e índices.

## Idempotência

`Idempotency-Key` é obrigatório no HTTP e único por provider. O provider deve reenviar a mesma chave e os mesmos dados em qualquer retry, inclusive após timeout. O ID externo também é único por provider.

A aplicação calcula SHA-256 sobre JSON canônico dos campos de negócio: provider, ID externo, player, wallet, rodada, jogo, tipo, valor, moeda e referência quando presente. UUID e Money são normalizados; chave idempotente e metadados de transporte ficam fora do hash. `wager_idempotency_keys` vincula a chave à transação, que guarda o hash e o snapshot da primeira resposta.

- Mesma chave e hash retornam o snapshot original com `idempotentReplay: true`, inclusive o saldo observado naquela resposta.
- Nova chave com mesmo ID externo e hash é vinculada à transação existente, sem novo efeito.
- Hash diferente para a chave ou ID externo retorna `TRANSACTION_ID_CONFLICT`.

A aplicação verifica replay antes e depois do lock da wallet. Constraints resolvem colisões que envolvem wallets diferentes; o retry lê o resultado confirmado. Para incompatibilidade de player, o snapshot usa saldo `null` para não expor saldo de outra pessoa. Idempotência impede repetir uma operação; o lock da wallet controla operações distintas que disputam o mesmo saldo.

## Operações e estados

| Tipo | Efeito |
|---|---|
| `OPENING` | Interno; abertura positiva credita e cria lançamento. Não é aceito por HTTP ou SQS. |
| `BET` | Debita se houver saldo; caso contrário é rejeitada. |
| `WIN` | Credita; pode referenciar uma `BET` da mesma rodada. |
| `LOSS` | Registra resultado processado sem alterar saldo, versão ou ledger. |
| `REFUND` | Credita a reversão integral de uma `BET` processada. |
| `ROLLBACK` | Inverte integralmente uma `BET`, `WIN` ou `REFUND` processada. |

Reversões exigem referência do mesmo provider, player, wallet, moeda e rodada, com valor integral igual. A mesma transação referenciada não pode ser revertida duas vezes pelo mesmo tipo. A reserva para reversões ativas e processadas usa `(provider_id, wallet_id, reference_external_transaction_id, kind)`. Uma reversão que deixaria o saldo negativo recebe `REVERSAL_WOULD_OVERDRAW`, distinto de saldo insuficiente para aposta.

```text
PENDING           -> PROCESSED | REJECTED | FAILED | PENDING_REFERENCE
PENDING_REFERENCE -> PROCESSED | REJECTED | FAILED
PROCESSED, REJECTED, FAILED -> terminais
```

Transicionar a partir de um estado terminal é erro de programação. Se a referência de `REFUND` ou `ROLLBACK` estiver ausente ou em estado não terminal compatível, a operação fica em `PENDING_REFERENCE`. Referência incompatível ou terminal rejeitada/falha não pode ser revertida. Códigos de falha estáveis incluem `INVALID_REFERENCE`, `REVERSAL_ALREADY_APPLIED`, `REVERSAL_AMOUNT_MISMATCH`, `CURRENCY_MISMATCH` e `WALLET_PLAYER_MISMATCH`.

A recuperação persiste tentativas, próximo horário e expiração. O primeiro retry ocorre após um segundo, com backoff exponencial até 15 minutos; após 20 tentativas ou 24 horas, o que ocorrer primeiro, a transação é rejeitada com `REFERENCE_NOT_FOUND`. Cada processo agenda sua varredura, mas o claim usa `FOR UPDATE SKIP LOCKED` e lease de 60 segundos. O caso de uso verifica o token e bloqueia a transação pendente e a wallet antes de alterar estado, saldo, ledger e Outbox atomicamente. Falha transitória desfaz a tentativa; lease expirado permite nova recuperação. O replay preserva o snapshot original de aceite; a consulta da transação mostra o estado atual.

## SQS, Inbox e Outbox

O envelope de comando é `{ messageId, type: "WagerTransactionRequested", occurredAt, data }`, com `idempotencyKey` dentro de `data`. `occurredAt` deve ser ISO válido, mas timestamp e correlação não entram no hash de negócio. A Inbox usa `(consumerName, messageId)` e um hash dos dados de negócio e da chave; reutilizar o mesmo ID com outro comando causa `INBOX_PAYLOAD_CONFLICT`.

Inbox, operação financeira e Outbox compartilham a transação. O consumidor confirma a mensagem apenas após commit, inclusive para rejeição de negócio, aceite pendente e `FAILED` auditado. Se o processo cair entre commit e ACK, a redelivery encontra a Inbox e não repete o efeito. Falhas transitórias não recebem ACK e usam backoff de 2 a 60 segundos conforme o número de recebimentos. Falhas permanentes são liberadas para redrive; a configuração local usa DLQ após cinco recebimentos. Há duas lanes de long polling por instância. No shutdown, novos recebimentos são interrompidos e o trabalho em andamento é aguardado; em encerramento forçado, a visibilidade permite redelivery. FIFO e deduplicação do broker são otimizações, não a base da consistência.

O relay seleciona eventos disponíveis com `FOR UPDATE SKIP LOCKED`, atribui token e lease de 30 segundos e libera os locks antes de chamar SQS. Marca publicado somente após aceite do SQS e enquanto o lease com o mesmo token estiver válido. Um crash após publicação e antes da marcação pode gerar entrega duplicada: consumidores devem deduplicar por `eventId`. Falhas mantêm o evento persistido e usam backoff exponencial de um segundo até 15 minutos.

Os eventos incluem `WagerTransactionProcessed`, também para `LOSS`; `WagerTransactionRejected`; `WagerTransactionPendingReference`; e `WalletBalanceChanged` somente quando o saldo muda. `WagerTransactionFailed` representa falha permanente auditada. Envelopes novos carregam tipo, versão, IDs de evento, agregado, correlação e causação quando aplicável, timestamp e `data`; Money continua string decimal. Envelopes legados já confirmados com `payload` permanecem publicáveis sem trocar o `eventId`.

## Falhas e contratos HTTP

| Resultado | HTTP | Persistência e efeito |
|---|---:|---|
| Entrada inválida / recurso inexistente | 400 / 404 | Sem efeito financeiro. |
| Wallet duplicada ou conflito idempotente | 409 | Sem segundo efeito financeiro. |
| Operação processada | 200 | Resultado e snapshot original persistidos. |
| Referência pendente | 202 | `PENDING_REFERENCE` persistido para recuperação. |
| Rejeição de negócio | 422 | `REJECTED` e `failureCode` persistidos, sem lançamento. |
| Dependência transitória | 503 | Não é convertida em rejeição; reenviar mesma chave e payload. |
| Falha interna ou permanente auditada | 500 | Erro interno é sanitizado; `FAILED` auditado preserva snapshot para replay. |

Somente após rollback confirmado do erro determinístico allowlisted `22001` pode ocorrer nova transação de auditoria `FAILED`/`PROCESSING_FAILED`. Ela reserva Inbox quando aplicável, verifica replay antes e depois do lock e grava transação, chave e evento na Outbox, sem alterar saldo ou ledger. Se outra requisição venceu a corrida, retorna seu resultado. Se a auditoria falhar, SQS não recebe ACK e o erro permanente segue para redrive. Erros desconhecidos, violações de constraints e falhas transitórias não se tornam `FAILED` automaticamente.

A API cria e consulta wallets, pagina ledger, submete e consulta transações por ID interno ou por `/providers/:providerId/wagering/transactions/:externalTransactionId`, e executa reconciliação. A criação recebe `initialBalance`; respostas de wallet expõem `id` e `version` numérica. O cursor do ledger usa `(created_at, id)` e é opaco e específico da wallet; a paginação não é um snapshot entre requisições. A reconciliação compara saldo e soma exata do ledger em uma consulta, expõe `checkedEntries` numérico, registra e contabiliza divergências, sem corrigir o saldo. Inteiros não monetários são verificados quanto à precisão segura.

## Autenticação e exposição

Não implementei autenticação porque não tinha familiaridade suficiente com Keycloak e o prazo não permitia estudá-lo e integrá-lo com confiança. Autenticação também não era pontuada no desafio. A API não deve ser exposta publicamente como está; endpoints operacionais também precisam de restrição de rede.

Uma extensão possível é integrar um IdP externo via OIDC, como Keycloak, com um guard real em `WageringController`, validando credenciais e vinculando a identidade verificada do provider ao comando. Não há tabela local de senhas nem guard que simule autenticação. Health permanece aberto. SQS é tratado como canal interno confiável, mas identidade e dados do provider continuam sujeitos às regras de domínio.

## Observabilidade e evidências

Logs JSON incluem IDs de correlação, mensagem, transação, wallet e provider quando disponíveis; omitem payload financeiro completo e valores monetários, além de campos sensíveis. `/metrics` expõe resultados por estado, duplicatas, retries, conflitos, latência, divergências de reconciliação, backlog e lag da Outbox, referências pendentes e profundidade aproximada da DLQ. Os coletores de gauges são best effort, com timeout de um segundo. `/health/live` verifica o processo; `/health/ready` consulta PostgreSQL e as filas configuradas, também com timeout de um segundo.

| Garantia ou comportamento | Mecanismo | Testes relevantes |
|---|---|---|
| Dinheiro exato e regras de wallet | `bigint`, escala fixa, validação de moeda e operações de domínio | `src/wagering/domain/value-objects/money.spec.ts`, `src/wagering/domain/entities/wallet.entity.spec.ts` |
| Integridade e imutabilidade persistentes | Checks, FKs, unicidade e triggers na migration | `test/postgres.integration-spec.ts` |
| Idempotência e disputa por saldo entre processos | Hash, constraints, replay, lock de wallet e retry transacional | `test/wagering.integration-spec.ts`, `test/wagering-processes.integration-spec.ts` |
| Inbox, Outbox e recuperação após falha | Commit atômico, ACK posterior, leases e redelivery | `test/wagering-sqs.integration-spec.ts`, `test/wagering-processes.integration-spec.ts` |
| Referência fora de ordem | Estado persistido, claim com lease e retry limitado | `src/wagering/application/reference-recovery-policy.spec.ts`, `test/wagering.integration-spec.ts` |
| HTTP, reconciliação e respostas | Adapters HTTP e consulta de saldo/ledger | `test/wagering-http.integration-spec.ts`, `test/wagering-submit.e2e-spec.ts` |
| Separação entre aplicação e infraestrutura | Ports específicos e bindings Nest | `src/wagering/wagering-boundaries.spec.ts` |

Os testes de integração usam Testcontainers com URLs dinâmicas, sem banco de desenvolvimento, Compose ou `.env`. A suíte multiprocesso inicia três processos independentes, testa 50 submissões duplicadas, apostas concorrentes, wallets distintas e `SIGKILL` após commit e antes do ACK; também verifica saldo reconstruído pelo ledger. Os testes SQS cobrem concorrência de publishers e recuperação de publicação. Os comandos de build, lint e testes estão no README. Estas referências descrevem a cobertura existente, não uma execução realizada durante a edição deste documento.

## Perguntas frequentes

**Por que não confiar em FIFO?** FIFO ajuda na ordenação e deduplicação do broker, mas não substitui Inbox persistente, constraints e lock para requisições HTTP, redelivery e concorrência entre instâncias.

**Por que replay retorna saldo antigo?** A resposta original foi persistida para que um retry após timeout tenha o mesmo resultado. A consulta da wallet fornece o saldo atual.

**O evento pode ser entregue mais de uma vez?** Sim. Uma queda depois do publish e antes da marcação na Outbox causa republicação; o consumidor precisa deduplicar por `eventId`.

**Uma referência pendente mantém o mesmo resultado para sempre?** A consulta mostra o estado atualizado após recuperação. O replay da submissão mantém o snapshot original de aceite.

## Limitações

- Não há autenticação nem autorização de identidade do provider. A API e `/metrics` exigem restrição de rede até existir controle adequado.
- MiniStack é um emulador. A suíte de crash usa visibilidade reduzida; comportamento de filas e leases deve ser validado no ambiente AWS antes de produção.
- O cursor do ledger não oferece snapshot consistente entre páginas; escritas concorrentes podem aparecer conforme a posição de paginação.
- A entrega da Outbox é pelo menos uma vez, não exatamente uma vez. Eventos inválidos persistidos continuam em retry e exigem investigação operacional.
- Uma wallet muito disputada é serializada pelo lock de linha; o paralelismo aumenta entre wallets, não dentro da mesma wallet.
