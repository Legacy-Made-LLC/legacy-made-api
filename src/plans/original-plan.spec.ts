import { getTableName, SQL, Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DrizzleTransaction } from '../db/db.service';
import {
  readOriginalPlanStateInTx,
  withOriginalPlanFlag,
} from './original-plan';

// Runs against a mock transaction: these tests pin the shape of the one
// statement and how its row is read. The four states against a real database
// are in test/plan-delete.integration.e2e-spec.ts.
describe('original plan', () => {
  const USER_ID = 'test-user-id';
  const dialect = new PgDialect();

  /**
   * A mock tx whose one select answers `rows`, and which records how the
   * statement was built.
   */
  const createMockTx = (rows: unknown[]) => {
    const query = {
      from: jest.fn((table: Table) => {
        void table;
        return query;
      }),
      leftJoin: jest.fn((table: Table, on: SQL) => {
        void table;
        void on;
        return query;
      }),
      where: jest.fn((condition: SQL) => {
        void condition;
        return query;
      }),
      orderBy: jest.fn((...terms: SQL[]) => {
        void terms;
        return query;
      }),
      limit: jest.fn((count: number) => {
        void count;
        return Promise.resolve(rows);
      }),
    };
    const select = jest.fn((fields: Record<string, unknown>) => {
      void fields;
      return query;
    });
    return { tx: { select } as unknown as DrizzleTransaction, select, query };
  };

  describe('readOriginalPlanStateInTx', () => {
    it('reads the user and their oldest plan in one statement', async () => {
      const { tx, select, query } = createMockTx([]);

      await readOriginalPlanStateInTx(tx, USER_ID);

      // One select: the flag and the plan come from the same snapshot.
      expect(select).toHaveBeenCalledTimes(1);
      expect(getTableName(query.from.mock.calls[0][0])).toBe('users');
      expect(getTableName(query.leftJoin.mock.calls[0][0])).toBe('plans');
      expect(dialect.sqlToQuery(query.leftJoin.mock.calls[0][1]).sql).toBe(
        '"plans"."user_id" = "users"."id"',
      );
      const where = dialect.sqlToQuery(query.where.mock.calls[0][0]);
      expect(where.sql).toBe('"users"."id" = $1');
      expect(where.params).toEqual([USER_ID]);
      expect(query.limit).toHaveBeenCalledWith(1);
    });

    it('counts deleted plans: the statement has no deleted_at filter', async () => {
      const { tx, query } = createMockTx([]);

      await readOriginalPlanStateInTx(tx, USER_ID);

      expect(
        dialect.sqlToQuery(query.where.mock.calls[0][0]).sql,
      ).not.toContain('deleted_at');
      expect(
        dialect.sqlToQuery(query.leftJoin.mock.calls[0][1]).sql,
      ).not.toContain('deleted_at');
    });

    it('orders by created_at and breaks ties by id', async () => {
      const { tx, query } = createMockTx([]);

      await readOriginalPlanStateInTx(tx, USER_ID);

      const orderTerms = (query.orderBy.mock.calls[0] as SQL[]).map(
        (term) => dialect.sqlToQuery(term).sql,
      );
      expect(orderTerms).toEqual([
        '"plans"."created_at" asc',
        '"plans"."id" asc',
      ]);
    });

    it('names the oldest plan as the original while the account is not retired', async () => {
      const oldestPlan = { id: 'oldest-plan-id', deletedAt: null };
      const { tx } = createMockTx([{ plansMeRetiredAt: null, oldestPlan }]);

      const state = await readOriginalPlanStateInTx(tx, USER_ID);

      expect(state).toEqual({
        oldestPlan,
        plansMeRetiredAt: null,
        originalPlanId: 'oldest-plan-id',
      });
    });

    it('still names a deleted oldest plan as the original', async () => {
      const oldestPlan = {
        id: 'oldest-plan-id',
        deletedAt: new Date('2026-12-01T00:00:00Z'),
      };
      const { tx } = createMockTx([{ plansMeRetiredAt: null, oldestPlan }]);

      const state = await readOriginalPlanStateInTx(tx, USER_ID);

      expect(state.originalPlanId).toBe('oldest-plan-id');
      expect(state.oldestPlan).toBe(oldestPlan);
    });

    it('has no original plan once the account is retired, whatever plan is oldest now', async () => {
      const retiredAt = new Date('2026-12-05T04:00:00Z');
      const oldestPlan = { id: 'newer-plan-id', deletedAt: null };
      const { tx } = createMockTx([
        { plansMeRetiredAt: retiredAt, oldestPlan },
      ]);

      const state = await readOriginalPlanStateInTx(tx, USER_ID);

      expect(state).toEqual({
        oldestPlan,
        plansMeRetiredAt: retiredAt,
        originalPlanId: null,
      });
    });

    it('answers nulls for a user with no plans', async () => {
      const { tx } = createMockTx([
        { plansMeRetiredAt: null, oldestPlan: null },
      ]);

      await expect(readOriginalPlanStateInTx(tx, USER_ID)).resolves.toEqual({
        oldestPlan: null,
        plansMeRetiredAt: null,
        originalPlanId: null,
      });
    });

    it('answers nulls for a user with no row', async () => {
      const { tx } = createMockTx([]);

      await expect(readOriginalPlanStateInTx(tx, USER_ID)).resolves.toEqual({
        oldestPlan: null,
        plansMeRetiredAt: null,
        originalPlanId: null,
      });
    });
  });

  describe('withOriginalPlanFlag', () => {
    it('is true only for the original plan', () => {
      const state = { originalPlanId: 'plan-a' };

      expect(withOriginalPlanFlag({ id: 'plan-a' }, state)).toEqual({
        id: 'plan-a',
        isOriginalPlan: true,
      });
      expect(withOriginalPlanFlag({ id: 'plan-b' }, state)).toEqual({
        id: 'plan-b',
        isOriginalPlan: false,
      });
    });

    it('is false for every plan when there is no original plan', () => {
      expect(
        withOriginalPlanFlag({ id: 'plan-a' }, { originalPlanId: null })
          .isOriginalPlan,
      ).toBe(false);
    });

    it('keeps the other fields and does not change the plan it was given', () => {
      const plan = { id: 'plan-a', nickname: 'Family plan' };

      const flagged = withOriginalPlanFlag(plan, { originalPlanId: 'plan-a' });

      expect(flagged).toEqual({
        id: 'plan-a',
        nickname: 'Family plan',
        isOriginalPlan: true,
      });
      expect(plan).toEqual({ id: 'plan-a', nickname: 'Family plan' });
    });
  });
});
