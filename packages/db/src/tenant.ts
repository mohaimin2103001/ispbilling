import postgres from "postgres";

export type Sql = postgres.Sql;
export type Tx = postgres.Sql; // TransactionSql extends Sql

export interface TenantCtx {
  tenantId: string;
  userId?: string;
}

export function createSql(url: string, opts: { max?: number } = {}): Sql {
  return postgres(url, { max: opts.max ?? 10, onnotice: () => {}, prepare: false /* PgBouncer transaction mode */ });
}

/**
 * Every tenant query runs inside this. `set_config(..., true)` is transaction-local, so it is safe
 * behind PgBouncer's transaction pooling, and Row-Level Security filters every statement by tenant.
 * Handlers must NOT call external services inside `fn` — enqueue a job instead.
 */
export async function tenantTx<T>(sql: Sql, ctx: TenantCtx, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${ctx.tenantId}, true), set_config('app.user_id', ${ctx.userId ?? ""}, true)`;
    return fn(tx as unknown as Tx);
  }) as Promise<T>;
}
