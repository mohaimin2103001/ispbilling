/**
 * How long a recording is, read from the file itself: the price of a voice message depends on it, so the browser's word
 * is not enough. WAV and MP3 are what voice gateways play. Null: not one of the two, or damaged.
 */
export function audioSeconds(buf: Buffer): number | null {
  return wavSeconds(buf) ?? mp3Seconds(buf);
}

function wavSeconds(b: Buffer): number | null {
  if (b.length < 44 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WAVE") return null;
  let bytesPerSec = 0;
  for (let at = 12; at + 8 <= b.length; ) {
    const id = b.toString("latin1", at, at + 4);
    const size = b.readUInt32LE(at + 4);
    if (id === "fmt " && at + 20 <= b.length) bytesPerSec = b.readUInt32LE(at + 16);
    // The size in the header can lie; what is really there counts.
    if (id === "data") return bytesPerSec > 0 ? Math.min(size, b.length - at - 8) / bytesPerSec || null : null;
    at += 8 + size + (size % 2);
  }
  return null;
}

const V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATES = [44100, 48000, 32000];

function mp3Seconds(b: Buffer): number | null {
  let at = 0;
  if (b.length > 10 && b.toString("latin1", 0, 3) === "ID3") at = 10 + ((b[6]! & 127) << 21 | (b[7]! & 127) << 14 | (b[8]! & 127) << 7 | (b[9]! & 127));
  let seconds = 0;
  let frames = 0;
  let lost = 0;
  while (at + 4 <= b.length) {
    const version = (b[at + 1]! >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const bitrate = (version === 3 ? V1 : V2)[b[at + 2]! >> 4];
    const rate = RATES[(b[at + 2]! >> 2) & 3];
    const isFrame = b[at] === 0xff && (b[at + 1]! & 0xe0) === 0xe0 && version !== 1 && ((b[at + 1]! >> 1) & 3) === 1 && bitrate && rate;
    if (!isFrame) {
      at++;
      if (++lost > 4096 && !frames) return null;
      continue;
    }
    const hz = version === 3 ? rate : version === 2 ? rate / 2 : rate / 4;
    const samples = version === 3 ? 1152 : 576;
    seconds += samples / hz;
    frames++;
    at += Math.floor((samples / 8) * bitrate * 1000 / hz) + ((b[at + 2]! >> 1) & 1);
  }
  return frames >= 5 ? seconds : null;
}
