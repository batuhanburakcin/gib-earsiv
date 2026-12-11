import { execFileSync, spawnSync } from 'child_process';

export const KEYCHAIN_SERVICE = 'earsiv-gib';
export type Exec = (cmd: string, args: string[]) => string;

const defaultExec: Exec = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export function readCredentials(exec: Exec = defaultExec): { userid: string; password: string } {
  let meta: string;
  try {
    meta = exec('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE]);
  } catch {
    throw new Error("GİB bilgileri Anahtar Zinciri'nde yok. Önce şunu çalıştırın: ./earsiv giris-kaydet");
  }
  const m = /"acct"<blob>="([^"]+)"/.exec(meta);
  if (!m) throw new Error('Anahtar Zinciri kaydında kullanıcı kodu bulunamadı');
  const password = exec('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', m[1], '-w']).trim();
  return { userid: m[1], password };
}

/** `security` prompts for the password itself, so it never appears in argv or in this process. */
export function saveCredentialsInteractive(userid: string): void {
  const r = spawnSync('security', ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', userid, '-w'], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('Anahtar Zinciri kaydı başarısız');
}
