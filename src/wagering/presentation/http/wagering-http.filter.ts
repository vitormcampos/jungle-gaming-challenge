import { DriverException } from '@mikro-orm/core';
import {
  BadRequestException,
  Catch,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';
import { WageringError } from '../../application/wagering-error.js';
import { DomainError } from '../../domain/domain-error.js';

@Catch(BadRequestException, WageringError, DomainError, DriverException)
export class WageringHttpFilter implements ExceptionFilter {
  private readonly logger = new Logger(WageringHttpFilter.name);
  catch(
    error: BadRequestException | WageringError | DomainError | DriverException,
    host: ArgumentsHost,
  ): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const correlationId = response.get('X-Correlation-Id');

    if (error instanceof BadRequestException) {
      this.logFailure(correlationId, 'INVALID_COMMAND', 400);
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

      const statusCode = transient ? 503 : 500;
      const failureCode = transient
        ? 'TEMPORARILY_UNAVAILABLE'
        : 'INTERNAL_ERROR';
      this.logFailure(correlationId, failureCode, statusCode);
      response.status(statusCode).json({
        failureCode,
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

    const responseFailureCode =
      status === 500 ? 'INTERNAL_ERROR' : failureCode;
    this.logFailure(correlationId, responseFailureCode, status, error.name);
    response.status(status).json({ failureCode: responseFailureCode });
  }

  private logFailure(
    correlationId: string | undefined,
    failureCode: string,
    statusCode: number,
    errorType?: string,
  ) {
    this.logger.warn('http_request_failed', {
      event: 'http_request_failed',
      correlationId,
      failureCode,
      statusCode,
      errorType,
    });
  }
}
