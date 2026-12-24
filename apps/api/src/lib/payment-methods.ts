/**
 * The ways a merchant can take money, and what each one needs. `online` companies give keys for an automatic payment page;
 * `manual` ones are a number or a QR the customer pays to, and the office checks the TrxID.
 * No online payment page is connected in this software yet: the details are only kept safe for it, and the screen says so.
 */
export interface PayMethod { kind: "online" | "manual"; needs: string[]; optional?: string[] }

export const PAY_METHODS: Record<string, PayMethod> = {
  bkash: { kind: "online", needs: ["appKey", "appSecret", "username", "password"] },
  nagad: { kind: "online", needs: ["merchantId", "merchantPrivateKey", "gatewayPublicKey"], optional: ["merchantNumber"] },
  sslcommerz: { kind: "online", needs: ["storeId", "storePassword"] },
  shurjopay: { kind: "online", needs: ["username", "password", "orderPrefix"] },
  aamarpay: { kind: "online", needs: ["storeId", "signatureKey"] },
  rocket: { kind: "manual", needs: ["accountNumber"] },
  upay: { kind: "manual", needs: ["accountNumber"] },
  bangla_qr: { kind: "manual", needs: ["qr"] },
};

/** A small PNG, JPG or WebP. SVG is refused: it can carry scripts, and customers see this picture. */
export const isPicture = (v: string) => {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(v);
  if (!m) return false;
  const b = Buffer.from(m[2]!.slice(0, 24), "base64");
  return m[1] === "png" ? b.subarray(0, 4).toString("hex") === "89504e47"
    : m[1] === "jpeg" ? b.subarray(0, 3).toString("hex") === "ffd8ff"
      : b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP";
};
