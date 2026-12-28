import { readFileSync } from 'node:fs';

/** The REST side of `bind()`: call(operation, args, signal). */
export function createClient({ url, tokenFile, token, fetchImpl = fetch }) {
  const bearer = token ?? readFileSync(tokenFile, 'utf8').trim();
  return async (operation, args = {}, signal) => {
    const response = await fetchImpl(new URL(`v1/${operation}`, `${url.replace(/\/$/, '')}/`), {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify(args),
      signal,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(result.error ?? `hub answered ${response.status}`), { status: response.status });
    return result;
  };
}
