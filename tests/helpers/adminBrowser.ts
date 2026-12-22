import { codeAt } from "../../src/admin/totp.ts";
import { ana as member, makeTestApp, signedIn, testConfig } from "./testApp.ts";

export type TestApp = Awaited<ReturnType<typeof makeTestApp>>;

/** A browser: keeps the cookie, sends forms the way a page on our own site does. */
export function browser({ app }: TestApp) {
  let cookie = "";
  const send = async (path: string, init: RequestInit = {}) => {
    const response = await app.request(path, { ...init, headers: { Cookie: cookie, ...init.headers } });
    const set = response.headers.get("Set-Cookie");
    if (set) cookie = set.split(";")[0] ?? "";
    return response;
  };
  return {
    get: (path: string) => send(path),
    submit: (path: string, form: Record<string, string> | FormData, origin = testConfig.appOrigin) =>
      send(path, { method: "POST", headers: { Origin: origin }, body: form instanceof FormData ? form : new URLSearchParams(form) }),
    get cookie() {
      return cookie;
    },
    set cookie(value) {
      cookie = value;
    },
  };
}

export const ana = { ...member, email: "admin@example.com" };
export const anaForm = { email: ana.email, password: ana.password };
export const code = (secret: string) => codeAt(secret, Math.floor(Date.now() / 30_000));

/** Ana's account, which `testConfig` lists as an admin's. */
export async function withAna() {
  const testApp = await makeTestApp();
  const { token, id } = await signedIn(testApp, ana);
  return { testApp, token, id };
}

/** Signs Ana in with her password and sets up her authenticator app. */
export async function setUp(testApp: TestApp) {
  const web = browser(testApp);
  await web.submit("/admin/sign-in", anaForm);
  const secret = /name="secret" value="([A-Z2-7]{32})"/.exec(await (await web.get("/admin/code")).text())![1]!;
  const done = await web.submit("/admin/set-up", { secret, code: code(secret) });
  const backupCodes = (await done.text()).match(/[A-Z2-7]{4}(-[A-Z2-7]{4}){3}/g) ?? [];
  return { web, secret, done, backupCodes };
}

/** Whether the browser sees the admin home. */
export const isIn = async (web: ReturnType<typeof browser>) => (await web.get("/admin")).status === 200;
