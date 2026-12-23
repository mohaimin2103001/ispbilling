import type { Mailer } from "../context.js";

/** Sends mail through an HTTP mail service that accepts {from, to, subject, text} (Resend and compatible). */
export function createHttpMailer(o: { url: string; apiKey: string; from: string }): Mailer {
  return {
    async send(m) {
      const res = await fetch(o.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${o.apiKey}` },
        body: JSON.stringify({ from: o.from, to: [m.to], subject: m.subject, text: m.text }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`mail service answered ${res.status}`);
    },
  };
}
