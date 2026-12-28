// Optional wake-up call for receivers that accept one. Carries no message body: the receiver fetches it with its token.
import { createHmac } from 'node:crypto';

export function sign(secret, timestamp, body) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export function createWebhook({ url, secret, fetchImpl = fetch, delays = [0, 2000, 10_000], log = () => {} }) {
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('webhook URL must be http(s)');
  return async (message) => {
    const { id, kind, priority, sender, title, created_at } = message;
    const body = JSON.stringify({ event: 'message', id, kind, priority, sender, title, created_at });
    for (const delay of delays) {
      await new Promise((r) => setTimeout(r, delay));
      const timestamp = String(Math.floor(Date.now() / 1000));
      try {
        const response = await fetchImpl(target, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
          headers: {
            'content-type': 'application/json',
            'x-muse-timestamp': timestamp,
            ...(secret ? { 'x-muse-signature': `sha256=${sign(secret, timestamp, body)}` } : {}),
          },
          body,
        });
        if (response.ok) return true;
        log(`webhook id=${id} status=${response.status}`);
      } catch (error) {
        log(`webhook id=${id} failed: ${error.name}`); // never the URL: it may carry a secret
      }
    }
    return false;
  };
}
