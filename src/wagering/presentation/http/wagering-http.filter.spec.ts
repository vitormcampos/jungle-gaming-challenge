import {
  BadRequestException,
  Logger,
  type ArgumentsHost,
} from '@nestjs/common';
import { WageringError } from '../../application/wagering-error.js';
import { WageringHttpFilter } from './wagering-http.filter.js';

describe('WageringHttpFilter', () => {
  afterEach(() => vi.restoreAllMocks());

  it('maps malformed input and logs only stable codes and correlation context', () => {
    const response = {
      get: vi.fn().mockReturnValue('correlation-123'),
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    const host = {
      switchToHttp: () => ({ getResponse: () => response }),
    } as unknown as ArgumentsHost;
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    new WageringHttpFilter().catch(
      new BadRequestException({ amount: '25.00' }),
      host,
    );

    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({
      failureCode: 'INVALID_COMMAND',
    });
    expect(warn).toHaveBeenCalledWith(
      'http_request_failed',
      expect.objectContaining({
        event: 'http_request_failed',
        correlationId: 'correlation-123',
        failureCode: 'INVALID_COMMAND',
        statusCode: 400,
      }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('25.00');
  });

  it('keeps stable not-found failure codes in the response and logs', () => {
    const response = {
      get: vi.fn().mockReturnValue(undefined),
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    const host = {
      switchToHttp: () => ({ getResponse: () => response }),
    } as unknown as ArgumentsHost;
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    new WageringHttpFilter().catch(new WageringError('WALLET_NOT_FOUND'), host);

    expect(response.status).toHaveBeenCalledWith(404);
    expect(response.json).toHaveBeenCalledWith({
      failureCode: 'WALLET_NOT_FOUND',
    });
    expect(warn).toHaveBeenCalledWith(
      'http_request_failed',
      expect.objectContaining({
        correlationId: undefined,
        failureCode: 'WALLET_NOT_FOUND',
        statusCode: 404,
      }),
    );
  });
});
