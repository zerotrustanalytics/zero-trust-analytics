#!/usr/bin/env node
/**
 * One-off: copy every user's stored Stripe subscription (user.subscription) into launchkit/billing's store.
 * The hourly stripe-sync does this once (and checkout/portal/confirm adopt just the signed-in account on demand); run it to do it up front, or again after a rollback window
 * (a customer who subscribed through the old code in between). Idempotent: an account that already has a billing
 * record is left alone, and user records are never changed.
 *
 *   node scripts/migrate-billing.js        (same env as the functions: TURSO_DATABASE_URL, SELF_HOSTED, ...)
 */
import { migrateUsers, getBilling } from '../netlify/functions/lib/billing.js';

const ctx = getBilling();
if (!ctx) { console.error('STRIPE_SECRET_KEY is not set: billing is not configured.'); process.exit(1); }
const { kv } = ctx;
const { migrated, failed } = await migrateUsers({ billing: ctx.billing, accounts: ctx.accounts, kv, plans: ctx.plans });
await kv.set('meta/users-migrated', { at: Date.now(), count: migrated.length, failed: failed.length });
console.log(`Migrated ${migrated.length} account(s) into billing${migrated.length ? ': ' + migrated.join(', ') : ''}.`);
for (const f of failed) console.error(`Skipped ${f.email}: ${f.code} ${f.message}`);
if (failed.length) { console.error(`${failed.length} account(s) skipped; fix them and run this again (it only touches accounts billing does not know yet).`); process.exitCode = 2; }
