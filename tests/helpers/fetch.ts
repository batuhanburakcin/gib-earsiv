export interface Call { url: URL; method: string; form: URLSearchParams; headers: Headers }
export type Handler = (call: Call, n: number) => Response | Promise<Response>;

/** Records every request and answers with handler(call, index). */
export function fakeFetch(handler: Handler): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = async (input: unknown, init: RequestInit = {}) => {
    const call: Call = {
      url: new URL(String(input)),
      method: init.method ?? 'GET',
      form: new URLSearchParams(typeof init.body === 'string' ? init.body : ''),
      headers: new Headers(init.headers),
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fetch: f as typeof fetch, calls };
}

export const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' }, ...init });
