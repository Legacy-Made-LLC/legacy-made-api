/**
 * Look after communities from the command line, until there's a screen for it.
 * Prints codes and totals only, never who uses them.
 *
 * Usage (after `npm run build`, with the API's environment):
 *   npm run communities -- pilot "Maple Court" 100 2028-01-15    (free, ends then)
 *   npm run communities -- create "Maple Court" 100 2028-01-15   (paid through then)
 *   npm run communities -- add <communityId> 10
 *   npm run communities -- renew <communityId> 2029-01-15              (they paid: a month or a year)
 *   npm run communities -- cancel <communityId>
 *   npm run communities -- totals <communityId>
 *   npm run communities -- move-out <code>
 *   npm run communities -- remove <code> <email>
 */
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { AuthModule } from 'src/auth/auth.module';
import { CommunitiesService } from 'src/communities/communities.service';
import { configSchema } from 'src/config';
import { ApiConfigModule } from 'src/config/api-config.module';
import { DbService } from 'src/db/db.service';
import { EmailModule } from 'src/email/email.module';

type Admin = Pick<
  CommunitiesService,
  | 'create'
  | 'addApartments'
  | 'renew'
  | 'cancel'
  | 'totals'
  | 'moveOut'
  | 'removeAccount'
>;

/** "7K2MQ9XB" as printed on a card: "7K2M-Q9XB" */
const onCard = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;
const typed = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** The last moment of a day, so a community is covered through all of it. */
function endOf(day: string): Date {
  const date = new Date(`${day}T23:59:59Z`);
  // JS rolls 2028-02-30 over to March, so check it reads back the same
  if (
    !/^\d{4}-\d\d-\d\d$/.test(day) ||
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== day
  )
    throw new Error(`Not a date: "${day}". Use YYYY-MM-DD.`);
  return date;
}

function howMany(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 2000)
    throw new Error(`Not a number of apartments: "${value}" (1 to 2000).`);
  return n;
}

/** Run one command and return the lines to print. */
export async function run(admin: Admin, args: string[]): Promise<string[]> {
  const [command, first = '', second = '', third = ''] = args;
  const need = (n: number) => {
    if (args.length !== n + 1)
      throw new Error(`"${command}" takes ${n} values.`);
  };
  switch (command) {
    case 'pilot':
    case 'create': {
      need(3);
      const { id, codes } = await admin.create({
        displayName: first,
        apartments: howMany(second),
        paidThrough: endOf(third),
        isPilot: command === 'pilot',
      });
      return [`Community ${id}`, ...codes.map(onCard)];
    }
    case 'add':
      need(2);
      return (await admin.addApartments(first, howMany(second))).map(onCard);
    case 'renew':
      need(2);
      await admin.renew(first, endOf(second));
      return [`Paid through ${second}.`];
    case 'cancel':
      need(1);
      await admin.cancel(first);
      return [
        'Cancelled. Covered to the paid-through date, then the wind-down.',
      ];
    case 'totals': {
      need(1);
      const { apartments, apartmentsUsing } = await admin.totals(first);
      return [
        `${apartments} apartments`,
        `In use: ${apartmentsUsing ?? 'fewer than 5'}`,
      ];
    }
    case 'move-out':
      need(1);
      return [`New code: ${onCard(await admin.moveOut(typed(first)))}`];
    case 'remove':
      need(2);
      await admin.removeAccount(typed(first), second);
      return ['Removed. The spot is free again.'];
    default:
      throw new Error(
        'Commands: pilot, create, add, renew, cancel, totals, move-out, remove',
      );
  }
}

async function main(): Promise<number> {
  // Defined here, not at the top level: ConfigModule validates the
  // environment as soon as forRoot() runs, and tests import this file.
  @Module({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        validate: (env) => configSchema.parse(env),
      }),
      ApiConfigModule,
      AuthModule, // provides the CLS service DbService needs
      EmailModule,
    ],
    providers: [
      CommunitiesService,
      // DbModule's DbService runs migrations at start; a command must not.
      {
        provide: DbService,
        useClass: class extends DbService {
          override async onModuleInit() {}
        },
      },
    ],
  })
  class CommunityAdminModule {}

  const app = await NestFactory.createApplicationContext(CommunityAdminModule, {
    logger: ['error', 'warn'],
  });
  try {
    const lines = await run(app.get(CommunitiesService), process.argv.slice(2));
    console.log(lines.join('\n'));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return 1;
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  void main().then((code) => process.exit(code));
}
