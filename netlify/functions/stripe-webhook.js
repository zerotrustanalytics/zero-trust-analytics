import { createFunctionLogger } from './lib/logger.js';
import { getBilling } from './lib/billing.js';
import { BillingError } from '../../vendor/launchkit/billing.js';

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export default async function handler(req, context) {
  const logger = createFunctionLogger('stripe-webhook', req, context);

  if (req.method !== 'POST') {
    logger.warn('Invalid HTTP method', { method: req.method });
    return json({ error: 'Method not allowed' }, 405);
  }

  try {
    const ctx = getBilling();   // inside the try: a billing that cannot be built answers 500, it does not throw out of the handler
    if (!ctx || !process.env.STRIPE_WEBHOOK_SECRET?.trim()) {
      logger.error('Stripe billing is not configured (STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET / a STRIPE_PRICE_*)');
      return json({ error: 'Webhook not configured' }, 500);
    }
    // The signature covers the exact bytes: read the body raw, before anything parses it. handleWebhook verifies it
    // before it touches the store, and nothing here migrates or adopts anything.
    const raw = new Uint8Array(await req.arrayBuffer());
    const out = await ctx.billing.handleWebhook(raw, req.headers.get('stripe-signature'));
    logger.info('Webhook processed', { eventType: out.type, handled: out.handled, duplicate: !!out.duplicate, ignored: out.ignored });
    return json({ received: true });
  } catch (err) {
    if (err instanceof BillingError) {
      // Bad signature, stale timestamp, bad payload: Stripe sees the 4xx; our own configuration trouble is a 5xx.
      logger.error('Webhook rejected', { code: err.code });
      return json({ error: err.status >= 500 ? 'Webhook error' : err.code === 'bad-signature' || err.code === 'stale-timestamp' ? 'Invalid signature' : err.message }, err.status || 400);
    }
    // Anything else (store or Stripe trouble): 500, so Stripe retries the event.
    logger.error('Webhook failed', err);
    return json({ error: 'Webhook processing failed' }, 500);
  }
}

export const config = {
  path: '/api/stripe/webhook'
};
