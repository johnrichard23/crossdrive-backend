import { createSign } from "node:crypto";
import type { Config } from "../config.ts";
import type { device } from "../db/schema.ts";
import { apnsSender } from "./apns.ts";
import { fcmSender } from "./fcm.ts";

/** What a phone shows. Never personal: anyone can read a locked screen (security rules §2.5). */
export type PushMessage = {
  title: string;
  body: string;
  /** The app opens this on a tap, such as "crossdrive://trips/behia". */
  link: string;
  /** Two messages with the same id show as one. */
  collapseId: string;
  /** After this, a phone that was off no longer gets it. */
  expiresAt: Date;
};

/** Where one message goes. */
export type PushTarget = Pick<typeof device.$inferSelect, "token" | "environment" | "appId">;

/** "dead": the app is gone from that phone, so forget its token. "failed": try again later. */
export type Outcome = "sent" | "dead" | "failed";

/** Sends one message to one phone. Never throws, and never logs the token. */
export type PushSender = (target: PushTarget, message: PushMessage) => Promise<Outcome>;

/** The platforms whose keys are set. */
export type Push = { ios?: PushSender; android?: PushSender };

export const createPush = ({ apns, fcm }: Pick<Config, "apns" | "fcm">): Push => ({
  ...(apns && { ios: apnsSender(apns) }),
  ...(fcm && { android: fcmSender(fcm) }),
});

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A signed note that proves who we are (a JWT). Apple takes ES256, Google RS256. */
export function signedToken(header: { alg: "ES256" | "RS256"; kid?: string }, claims: object, privateKey: string) {
  const text = `${encode(header)}.${encode(claims)}`;
  // JWTs want the short signature form; it only matters for ES256.
  return `${text}.${createSign("SHA256").update(text).sign({ key: privateKey, dsaEncoding: "ieee-p1363" }, "base64url")}`;
}
