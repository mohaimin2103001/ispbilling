"use client";
import { Shell } from "../../components/Shell";
import { useApi } from "../../lib/useApi";

interface Entry { seq: number; actorId: string | null; action: string; entity: string | null; entityId: string | null; createdAt: string }
type Verify = { ok: true; entries: number } | { ok: false; entries: number; brokenAt: number };

export default function ActivityPage() {
  const log = useApi<{ items: Entry[] }>("/v1/merchant/activity?limit=200");
  const verify = useApi<Verify>("/v1/merchant/activity/verify");
  return (
    <Shell>
      {verify.data && (
        <div className={verify.data.ok ? "notice" : "error"} style={{ marginBottom: 12 }}>
          {verify.data.ok
            ? `Hash chain সম্পূর্ণ ঠিক আছে (${verify.data.entries}টি এন্ট্রি) — কোনো লগ বদলানো হয়নি`
            : `সতর্কতা: ${verify.data.brokenAt} নম্বর এন্ট্রিতে লগ বদলানো/মুছে ফেলা হয়েছে`}
        </div>
      )}
      {log.error && <div className="error">{log.error}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>#</th><th>সময়</th><th>কাজ</th><th>বিষয়</th><th>ব্যবহারকারী</th></tr></thead>
          <tbody>
            {(log.data?.items ?? []).map((e) => (
              <tr key={e.seq}>
                <td>{e.seq}</td><td>{new Date(e.createdAt).toLocaleString("bn-BD")}</td><td>{e.action}</td>
                <td>{e.entity ?? "—"} {e.entityId?.slice(0, 8) ?? ""}</td><td>{e.actorId?.slice(0, 8) ?? "system"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
