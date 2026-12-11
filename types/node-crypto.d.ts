// The Worker uses node:crypto through nodejs_compat; only createHash is needed.
declare module 'node:crypto' {
  export function createHash(algorithm: string): { update(data: string): { digest(encoding: 'hex'): string } };
}
