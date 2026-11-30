import { DriverException } from '@mikro-orm/core';
import {
  BadRequestException,
  Catch,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';
import { WageringError } from '../../application/wagering-error.js';
import { DomainError } from '../../domain/domain-error.js';

@Catch(BadRequestException, WageringError, DomainError, DriverException)
export class WageringHttpFilter implements ExceptionFilter {
  catch(
    error: BadRequestException | WageringError | DomainError | DriverException,
    host: ArgumentsHost,
  ): void {
    const response = host.switchToHttp().getResponse<Response>();

    if (error instanceof BadRequestException) {
      response.status(400).json({ failureCode: 'INVALID_COMMAND' });
      return;
    }

    if (error instanceof DriverException) {
      const code = error.code ?? '';
      const transient =
        code.startsWith('08') ||
        [
          '40P01',
          '40001',
          '55P03',
          '57P01',
          '57P02',
          '57P03',
          '53300',
          'ECONNREFUSED',
          'ECONNRESET',
          'ETIMEDOUT',
        ].includes(code);

      response.status(transient ? 503 : 500).json({
        failureCode: transient ? 'TEMPORARILY_UNAVAILABLE' : 'INTERNAL_ERROR',
        ...(transient && { retryable: true }),
      });
      return;
    }

    const { failureCode } = error;
    const status =
      failureCode === 'WALLET_NOT_FOUND' ||
      failureCode === 'TRANSACTION_NOT_FOUND'
        ? 404
        : failureCode === 'WALLET_ALREADY_EXISTS' ||
            failureCode === 'TRANSACTION_ID_CONFLICT'
          ? 409
          : failureCode === 'INVALID_TRANSACTION_STATE'
            ? 500
            : 400;

    response
      .status(status)
      .json({ failureCode: status === 500 ? 'INTERNAL_ERROR' : failureCode });
  }
}
