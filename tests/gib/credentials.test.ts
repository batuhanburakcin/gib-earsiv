import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { KEYCHAIN_SERVICE, readCredentials } from '../../src/gib/credentials';

test('Anahtar Zinciri kaydından kullanıcı kodu ve şifreyi okur', () => {
  const calls: string[][] = [];
  const exec = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    return args.includes('-w') ? 'pass123\n' : 'keychain: "/x"\nattributes:\n    "acct"<blob>="12345678"\n    "svce"<blob>="earsiv-gib"\n';
  };
  assert.deepEqual(readCredentials(exec), { userid: '12345678', password: 'pass123' });
  assert.deepEqual(calls[1], ['security', 'find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', '12345678', '-w']);
});

test('kayıt yoksa ne yapılacağını söyler', () => {
  const exec = () => { throw new Error('could not be found'); };
  assert.throws(() => readCredentials(exec), /giris-kaydet/);
});
