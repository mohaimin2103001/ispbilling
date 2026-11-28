import { generateKey, unwrapKey, wrapKey } from "@isp/crypto";
import type { Tx } from "@isp/db";

/** Per-tenant data key, created on first use and stored wrapped by the master key (KEK). */
export async function tenantDek(tx: Tx, tenantId: string, kek: Buffer): Promise<Buffer> {
  const [row] = await tx<{ wrapped_dek: Buffer }[]>`SELECT wrapped_dek FROM tenant_keys WHERE tenant_id = ${tenantId}`;
  if (row) return unwrapKey(row.wrapped_dek, kek);
  const dek = generateKey();
  await tx`INSERT INTO tenant_keys (tenant_id, wrapped_dek) VALUES (${tenantId}, ${wrapKey(dek, kek)}) ON CONFLICT DO NOTHING`;
  const [again] = await tx<{ wrapped_dek: Buffer }[]>`SELECT wrapped_dek FROM tenant_keys WHERE tenant_id = ${tenantId}`;
  return unwrapKey(again!.wrapped_dek, kek);
}
