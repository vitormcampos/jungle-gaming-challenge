import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { CreateWallet } from './application/create-wallet.js';
import { ProcessWagerTransaction } from './application/process-wager-transaction.js';
import { postgresConfig } from './infrastructure/persistence/postgres.config.js';

@Module({
  imports: [
    MikroOrmModule.forRootAsync({
      driver: PostgreSqlDriver,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        postgresConfig(config.getOrThrow<string>('databaseUrl')),
    }),
  ],
  providers: [CreateWallet, ProcessWagerTransaction],
  exports: [CreateWallet, ProcessWagerTransaction],
})
export class WageringModule {}
