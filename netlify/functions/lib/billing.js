/**
 * BILLING (launchkit/billing over ZTA)
 * ====================================
 * The Stripe work itself (checkout, portal, verified + idempotent webhook, pull sync) is launchkit/billing,
 * vendored unchanged in vendor/launchkit. ZTA's plans, prices and checkout extras live in billing.config.mjs (repo root).
 * This file is the thin layer: a store for launchkit, and the adapter that keeps the user record (`user.plan`, `user.subscription`) in step with the subscription.
 *
 * The user record stays the app's entitlement: getUserStatus() and the plan limits read it exactly as before.
 * Billing's own state lives in the `billing` blob store (orgs/, customers/, events/, sessions/, pending/, ...).
 * The "org" for billing is a hash of the user's (trimmed, lowercased) email, never the email itself: launchkit folds
 * characters outside [A-Za-z0-9._@-] to '_' in its keys, so raw emails like 'a+b@x.com' and 'a_b@x.com' would share
 * one record. `accounts/<orgId>` in the billing store maps the hash back to the email that the user record is keyed by.
 */
import { createBillingFromConfig } from '../../../vendor/launchkit/billing-config.js';
import { createHash } from 'node:crypto';
import { getStore } from './blob-store.js';
import { getUser } from './storage.js';
import { configFor, soldPlanIds } from '../../../billing.config.mjs';

export const BILLING_STORE = 'billing';
const USERS_STORE = 'users';

/** launchkit's 4-method store (get/set/del/list) over a blob store. */
export function blobKv(name = BILLING_STORE) {
  const s = () => getStore({ name, consistency: 'strong' });
  return {
    async get(k) { return (await s().get(k, { type: 'json' })) ?? null; },
    async set(k, v) { await s().setJSON(k, v); },
    async del(k) { await s().delete(k); },
    async list(prefix = '') { const { blobs } = await s().list({ prefix }); return blobs.map((b) => b.key).sort(); },
  };
}

/** The plan ids billing sells (from billing.config.mjs): those with a price id set. */
export const ztaPlanIds = (source = process.env) => soldPlanIds(source);

/** The collision-free billing org id for an account: hex SHA-256 of its trimmed, lowercased email. */
export const normalizeEmail = (email) => String(email ?? '').trim().toLowerCase();
export const billingOrgId = (email) => createHash('sha256').update(normalizeEmail(email)).digest('hex');

// Legacy `user.subscription.status` values the rest of the app reads.
const legacyStatus = (s) => (s === 'trialing' ? 'active' : s);

/**
 * The user record is the app's entitlement. `mirrorUser` writes `plan` and `subscription` on it in the shape the app
 * already reads, creating the user the way the old webhook did (a gatekeep/Clerk user who never existed in our DB).
 * Billing calls it (`entitlements.onChange`) after the new state is stored, when plan, status or the cancel flag change.
 */
export function userAccounts(kv) {
  const users = () => getStore({ name: USERS_STORE, consistency: 'strong' });
  const accountKey = (orgId) => `accounts/${orgId}`;
  const emailOf = async (orgId) => (typeof orgId === 'string' && /^[0-9a-f]{64}$/.test(orgId) ? (await kv.get(accountKey(orgId)))?.email ?? null : null);
  return {
    emailOf,
    /** Record which email an org id belongs to (billing only knows the hash). Returns the org id. */
    async register(email) {
      const orgId = billingOrgId(email);
      if (!(await emailOf(orgId))) await kv.set(accountKey(orgId), { email: String(email).trim() });
      return orgId;
    },
    /** Whether this org id is one we registered. */
    async exists(orgId) {
      return !!(await emailOf(orgId));
    },
    async mirrorUser({ orgId, customerRef, subscriptionRef, plan: planId, status: state, after }) {
      const email = await emailOf(orgId);
      if (!email) return null;
      // An incomplete checkout (billing's `none`) has paid nothing yet.
      const status = legacyStatus(state === 'none' ? 'incomplete' : state);
      const now = new Date().toISOString();
      const existing = await getUser(email);
      const prev = existing?.subscription || {};
      const subscription = {
        ...prev,
        status,
        customerId: customerRef ?? prev.customerId ?? null,
        subscriptionId: subscriptionRef ?? prev.subscriptionId ?? null,
        plan: planId ?? prev.plan,
        createdAt: prev.createdAt || now,
        updatedAt: now,
        ...(after.currentPeriodEnd ? { currentPeriodEnd: new Date(after.currentPeriodEnd).toISOString() } : {}),
        cancelAtPeriodEnd: !!after.cancelAtPeriodEnd,
        ...(status === 'canceled' ? { canceledAt: prev.canceledAt || now } : {}),
      };
      // Canceled drops the account to free; every other state keeps the plan it is on.
      // (An incomplete checkout has paid nothing yet, so it leaves the plan alone.)
      const plan = status === 'canceled' ? 'free' : status === 'incomplete' ? (existing?.plan ?? 'free') : (planId ?? existing?.plan);

      if (existing) {
        await users().setJSON(email, { ...existing, plan, subscription });
        return existing;
      }
      const profile = await kv.get(`profiles/${orgId}`);
      const userId = profile?.userId || 'user_' + Date.now();
      const created = { id: userId, email, createdAt: now, plan, subscription, provider: 'clerk' };
      await users().setJSON(email, created);
      if (profile?.userId) await users().set(`user_id_map_${profile.userId}`, email);
      return created;
    },
    /** A renewal changes only the period end, which `onChange` does not report: keep the user record's copy current. */
    async renewUser(orgId, periodEnd) {
      const email = await emailOf(orgId);
      if (!email) return;
      const user = await getUser(email);
      if (!user?.subscription || !periodEnd) return;
      await users().setJSON(email, { ...user, subscription: { ...user.subscription, currentPeriodEnd: new Date(periodEnd).toISOString(), updatedAt: new Date().toISOString() } });
    },
  };
}

/**
 * Build ZTA's billing from billing.config.mjs. Everything injectable so tests run against a fake Stripe and a memory store.
 * Null when no plan has a price (no STRIPE_PRICE_* set): there is nothing to sell, and the functions answer "not configured".
 */
export function createZtaBilling({ kv = blobKv(), provider, env = process.env, webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim(), bindingSecret = process.env.BILLING_BINDING_SECRET?.trim(), now } = {}) {
  const plans = ztaPlanIds(env);
  if (!plans.length) return null;
  const accounts = userAccounts(kv);
  const billing = createBillingFromConfig(configFor(env), {   // only plans whose STRIPE_PRICE_* is set are sold
    store: kv,
    env,
    ...(provider ? { provider } : {}),
    orgExists: (orgId) => accounts.exists(orgId),
    entitlements: { onChange: (change) => accounts.mirrorUser(change) },
    onPeriod: ({ orgId, period }) => accounts.renewUser(orgId, period.end),
    webhookSecret: webhookSecret || undefined,
    bindingSecret: bindingSecret || undefined,   // >= 32 chars: billing signs the account into each checkout it creates
    ...(now ? { now } : {}),
  });
  return { billing, kv, accounts, plans };
}

let shared = null;
/** The process-wide billing for the functions. Null until STRIPE_SECRET_KEY is set and at least one STRIPE_PRICE_* is. */
export function getBilling() {
  if (!shared) {
    if (!process.env.STRIPE_SECRET_KEY) return null;
    shared = createZtaBilling();   // null when no plan has a price
  }
  return shared;
}
export function resetBilling() { shared = null; migrating = null; }

// ---- migration of stored billing state

/**
 * Adopt one user's old `subscription` ({ customerId, subscriptionId, plan, status }) as launchkit's record for that
 * account (through `billing.adopt`). Returns true when it adopted, false when there was nothing to do (no old
 * subscription, or billing already knows the account). May throw (a 409 conflict, an unknown plan).
 */
async function adoptUser({ billing, accounts, email, user, plans }) {
  const old = user?.subscription;
  if (!old || (!old.customerId && !old.subscriptionId)) return false;
  const orgId = await accounts.register(email);
  const have = await billing.status(orgId);
  if (have.status !== 'none' || have.plan) return false;   // billing already knows this account

  const live = ['active', 'trialing', 'past_due'].includes(old.status);
  const status = !old.subscriptionId || old.status === 'incomplete' ? 'none' : live ? old.status : 'canceled';
  // adopt wants a plan; one with no subscription (status none) never counts as subscribed.
  const wanted = old.plan || user.plan;
  await billing.adopt(orgId, {
    customerRef: old.customerId ?? null,
    subscriptionRef: old.subscriptionId ?? null,
    planId: plans.includes(wanted) ? wanted : plans[0],
    status,
    periodEnd: old.currentPeriodEnd ? Date.parse(old.currentPeriodEnd) || null : null,
  });
  return true;
}

/**
 * Every user's old subscription becomes launchkit's record for that account, so existing customers keep their
 * subscription and the next Stripe event finds them. Idempotent: an account that already has billing state is left
 * alone, and the users' own records are never changed. The cancel-at-period-end flag is not carried: the next Stripe
 * event restores it. One bad account (a conflict, an unknown plan) is collected in `failed` and never stops the rest.
 * Returns { migrated: [email], failed: [{ email, code, message }] }.
 */
export async function migrateUsers({ billing, accounts, kv = blobKv(), usersStore = getStore({ name: USERS_STORE, consistency: 'strong' }), plans = ztaPlanIds(), logger = console } = {}) {
  const acc = accounts ?? userAccounts(kv);
  const migrated = [];
  const failed = [];
  const { blobs } = await usersStore.list();
  for (const { key: email } of blobs) {
    if (!email.includes('@')) continue; // user_id_map_* and friends
    let user;
    try { user = await usersStore.get(email, { type: 'json' }); } catch { continue; }
    try {
      if (await adoptUser({ billing, accounts: acc, email, user, plans })) migrated.push(email);
    } catch (err) {
      failed.push({ email, code: err?.code ?? 'error', message: err?.message ?? String(err) });
      logger.warn?.('Billing migration skipped an account', { email, code: err?.code, message: err?.message });
    }
  }
  return { migrated, failed };
}

/**
 * Adopt a single account on demand: the fallback for a customer who subscribed under the old code and is not migrated
 * yet. Call it only after the request is authenticated and only with that request's own email. Never throws: a
 * conflicting record is logged and the request carries on without the old subscription.
 */
export async function adoptAccount(ctx, email, { plans = ctx.plans ?? ztaPlanIds(), logger = console } = {}) {
  try {
    const user = await getUser(email);
    return await adoptUser({ billing: ctx.billing, accounts: ctx.accounts, email, user, plans });
  } catch (err) {
    logger.warn?.('Billing adoption failed for one account', { code: err?.code, message: err?.message });
    return false;
  }
}

let migrating = null;
/** Run the migration once per process, and once overall (a marker in the billing store). Only the scheduled sync calls this. */
export function ensureMigrated(billingCtx = getBilling()) {
  if (!billingCtx) return Promise.resolve({ migrated: [], failed: [] });
  if (!migrating) {
    migrating = (async () => {
      if (await billingCtx.kv.get('meta/users-migrated')) return { migrated: [], failed: [] };
      const out = await migrateUsers({ billing: billingCtx.billing, accounts: billingCtx.accounts, kv: billingCtx.kv, plans: billingCtx.plans });
      await billingCtx.kv.set('meta/users-migrated', { at: Date.now(), count: out.migrated.length, failed: out.failed.length });
      return out;
    })().catch((e) => { migrating = null; throw e; });
  }
  return migrating;
}
