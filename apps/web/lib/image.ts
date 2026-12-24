/** Saves a picture or PDF that came as a data: address. Large ones only download as a file object. */
export function saveDataUrl(name: string, dataUrl: string) {
  const [head, body] = [dataUrl.slice(5, dataUrl.indexOf(",")), dataUrl.slice(dataUrl.indexOf(",") + 1)];
  const type = head.split(";")[0] || "application/octet-stream";
  const bytes = Uint8Array.from(head.includes("base64") ? atob(body) : decodeURIComponent(body), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `${name}.${({ "image/jpeg": "jpg", "image/svg+xml": "svg" } as Record<string, string>)[type] ?? type.split("/")[1] ?? "bin"}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** A phone picture is several MB. This makes it small enough to keep with a person's record. */
export async function smallPhoto(file: File, max = 480): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * k));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * k));
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff"; // a see-through PNG would turn black as JPEG
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.85);
  } finally {
    URL.revokeObjectURL(url);
  }
}
