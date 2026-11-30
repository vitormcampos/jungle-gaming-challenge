import type { ExecutionContext } from '@nestjs/common';
import { ProviderAuthGuard } from './provider-auth.guard.js';

describe('ProviderAuthGuard', () => {
  it('keeps the challenge API open until an external identity provider is integrated', () => {
    expect(new ProviderAuthGuard().canActivate({} as ExecutionContext)).toBe(true);
  });
});
