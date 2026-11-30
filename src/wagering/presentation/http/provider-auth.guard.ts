import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';

/** Replace this challenge-only pass-through with external provider identity validation. */
@Injectable()
export class ProviderAuthGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    return true;
  }
}
