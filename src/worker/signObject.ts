import { DurableObject } from 'cloudflare:workers';
import { GibClient } from '../gib/client';
import { depsFor } from './deps';
import type { Env } from './env';
import { SignApi, SignDesk } from './sign';

/** GİB calls from the signing page give up after this long, so a hung portal cannot block the page. */
const GIB_TIMEOUT_MS = 30_000;

/** The one place where signing state lives. Errors are turned into page messages in SignDesk, never logged here. */
export class SignObject extends DurableObject<Env> implements SignApi {
  private readonly desk: SignDesk;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const st = ctx.storage;
    this.desk = new SignDesk({
      get: (k) => st.get(k),
      put: (k, v) => st.put(k, v),
      delete: (k) => st.delete(k),
      setAlarm: (at) => st.setAlarm(at),
      deleteAlarm: () => st.deleteAlarm(),
    }, () => ({
      ...depsFor(env),
      newClient: () => new GibClient({
        baseUrl: env.GIB_BASE_URL || undefined,
        fetchImpl: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(GIB_TIMEOUT_MS) }),
      }),
    }), () => env.OWNER_PASSPHRASE);
  }

  tryPassphrase(ip: string, typed: string) { return this.desk.tryPassphrase(ip, typed); }
  startWebSession() { return this.desk.startWebSession(); }
  webSession(id: string) { return this.desk.webSession(id); }
  endWebSession(id: string) { return this.desk.endWebSession(id); }
  view(ettn?: string, date?: string) { return this.desk.view(ettn, date); }
  send(ettns: string[]) { return this.desk.send(ettns); }
  resend() { return this.desk.resend(); }
  verify(code: string) { return this.desk.verify(code); }
  cancel() { return this.desk.cancel(); }
  result() { return this.desk.result(); }

  async alarm(): Promise<void> { await this.desk.expire(); }
}

export function signDesk(env: Env): SignApi {
  // eeur: close to the portal and the owner
  return env.SIGN_DESK.get(env.SIGN_DESK.idFromName('owner'), { locationHint: 'eeur' }) as unknown as SignApi;
}
