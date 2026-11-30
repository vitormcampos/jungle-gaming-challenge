import type { WalletResult } from '../../application/wagering.types.js';
import { safeInteger } from '../../domain/safe-integer.js';

export function walletResponse(result: WalletResult) {
  return {
    id: result.walletId,
    playerId: result.playerId,
    balance: result.balance,
    version: safeInteger(result.version),
  };
}
