import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Authenticator app codes (TOTP, RFC 6238): six digits that change every 30 seconds. */
const stepMs = 30_000;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Random letters and digits, 5 bits each, none that look alike (no 0, 1, 8 or 9). */
export const newBase32 = (length: number) => Array.from(randomBytes(length), (byte) => alphabet[byte & 31]).join("");

export function fromBase32(text: string) {
  const bits = Array.from(text, (letter) => alphabet.indexOf(letter).toString(2).padStart(5, "0")).join("");
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
}

/** The code for one 30-second step (RFC 4226 says which bits of the hash to use). */
export function codeAt(secret: string, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = createHmac("sha1", fromBase32(secret)).update(counter).digest();
  const number = hash.readUInt32BE(hash.readUInt8(19) & 15) & 0x7fffffff;
  return String(number % 1_000_000).padStart(6, "0");
}

/** The step a code belongs to: now, or one either side for clocks that disagree. */
export function matchingStep(secret: string, code: string, now = new Date()) {
  if (!/^\d{6}$/.test(code)) return undefined;
  const step = Math.floor(now.getTime() / stepMs);
  return [step, step - 1, step + 1].find((each) => timingSafeEqual(Buffer.from(codeAt(secret, each)), Buffer.from(code)));
}
