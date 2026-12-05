import type { PayfastCheckoutResponse } from './client';

/**
 * Send the browser to PayFast with the form the API built and signed.
 * Every field goes unchanged: editing any of them breaks the signature.
 * Sandbox vs live is decided by the API (PAYFAST_SANDBOX), never here.
 */
const PAYFAST_HOSTS = new Set(['www.payfast.co.za', 'sandbox.payfast.co.za']);

/**
 * Only ever post the shopper to PayFast itself. If the API response were tampered with
 * (or a misconfigured API pointed elsewhere) this stops the browser from sending the
 * shopper, and the signed order fields, to another site.
 */
export function assertPayfastAction(action: string, method: string): void {
  let url: URL;
  try {
    url = new URL(action);
  } catch {
    throw new Error('Unexpected payment page address.');
  }
  // `npm run dev` against the mock API (mock/server.mjs) posts to a local fake PayFast.
  const devMock = !!import.meta.env?.DEV && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  const realPayfast = url.protocol === 'https:' && PAYFAST_HOSTS.has(url.hostname) && !url.port;
  if ((!realPayfast && !devMock) || String(method).toUpperCase() !== 'POST') {
    throw new Error('Unexpected payment page address.');
  }
}

export function redirectToPayfast(checkout: PayfastCheckoutResponse): void {
  assertPayfastAction(checkout.action, checkout.method);
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = checkout.action;
  for (const [name, value] of Object.entries(checkout.fields)) {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }
  document.body.appendChild(form);
  form.submit();
}

/** PayFast returns to the client's fixed return_url without our ids, so remember them here. */
const KEY = 'khana:lastCheckout';
export type LastCheckout = { kind: 'order' | 'booking'; id: string };

export function rememberCheckout(c: LastCheckout): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(c));
  } catch {
    /* private mode: the success page falls back to ?order= / ?booking= */
  }
}

export function lastCheckout(): LastCheckout | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as LastCheckout) : null;
  } catch {
    return null;
  }
}
