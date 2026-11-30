import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { CreateWallet } from '../../application/create-wallet.js';
import { ProcessWagerTransaction } from '../../application/process-wager-transaction.js';
import { WageringQueries } from '../../application/wagering-queries.js';
import { ProviderAuthGuard } from './provider-auth.guard.js';
import {
  invalidInput,
  moneyInput,
  objectInput,
  textInput,
  uuidInput,
  wagerInput,
} from '../wager-input.js';

function decodeCursor(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !/^[\w-]{1,128}$/.test(value))
    return invalidInput();
  const buffer = Buffer.from(value, 'base64url');
  if (buffer.toString('base64url') !== value) return invalidInput();

  const [timestamp, id, extra] = buffer.toString('utf8').split('|');
  const createdAt = new Date(timestamp);
  if (
    extra !== undefined ||
    !Number.isFinite(createdAt.getTime()) ||
    createdAt.toISOString() !== timestamp
  )
    return invalidInput();

  return { createdAt, id: uuidInput(id) };
}

@Controller()
@UseGuards(ProviderAuthGuard)
export class WageringController {
  constructor(
    @Inject(CreateWallet) private readonly create: CreateWallet,
    @Inject(ProcessWagerTransaction)
    private readonly process: ProcessWagerTransaction,
    @Inject(WageringQueries) private readonly queries: WageringQueries,
  ) {}

  @Post('wallets')
  createWallet(
    @Body() value: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const correlationId = randomUUID();
    response.setHeader('X-Correlation-Id', correlationId);
    const body = objectInput(value);

    return this.create.execute({
      playerId: textInput(body.playerId),
      openingBalance: moneyInput(body.openingBalance),
      correlationId,
    });
  }

  @Get('wallets/:walletId')
  wallet(@Param('walletId') id: unknown) {
    return this.queries.wallet(uuidInput(id));
  }

  @Get('wallets/:walletId/ledger')
  async ledger(
    @Param('walletId') id: unknown,
    @Query('limit') limit: unknown,
    @Query('cursor') cursor: unknown,
  ) {
    if (
      limit !== undefined &&
      (typeof limit !== 'string' || !/^(?:[1-9]\d?|100)$/.test(limit))
    )
      return invalidInput();

    const result = await this.queries.ledger(
      uuidInput(id),
      limit === undefined ? 50 : Number(limit),
      decodeCursor(cursor),
    );

    return {
      items: result.items,
      nextCursor: result.next
        ? Buffer.from(
            `${result.next.createdAt.toISOString()}|${result.next.id}`,
          ).toString('base64url')
        : null,
    };
  }

  @Post('wallets/:walletId/reconciliation')
  @HttpCode(200)
  reconcile(
    @Param('walletId') id: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const correlationId = randomUUID();
    response.setHeader('X-Correlation-Id', correlationId);

    return this.queries.reconcile(uuidInput(id), correlationId);
  }

  @Post('wagering/transactions')
  async submit(
    @Body() value: unknown,
    @Headers('idempotency-key') key: unknown,
    @Res() response: Response,
  ) {
    const correlationId = randomUUID();
    response.setHeader('X-Correlation-Id', correlationId);

    const result = await this.process.execute({
      ...wagerInput(value, key),
      correlationId,
    });

    response
      .status(
        result.status === 'PENDING_REFERENCE'
          ? 202
          : result.status === 'REJECTED'
            ? 422
            : 200,
      )
      .json(result);
  }

  @Get('wagering/transactions/:transactionId')
  transaction(@Param('transactionId') id: unknown) {
    return this.queries.transaction({ id: uuidInput(id) });
  }

  @Get('wagering/transactions/external/:providerId/:externalTransactionId')
  external(
    @Param('providerId') provider: unknown,
    @Param('externalTransactionId') external: unknown,
  ) {
    return this.queries.transaction({
      providerId: textInput(provider),
      externalTransactionId: textInput(external),
    });
  }
}
