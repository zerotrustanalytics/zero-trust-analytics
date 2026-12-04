/**
 * Backfill marketing channels (dimension 'channel') for existing data.
 *
 * Channels are classified at ingest from the referrer and UTM tags together
 * (netlify/functions/lib/channels.js). Pageviews stored before that have no
 * channel, so the dashboard's Channels card would show them all as Direct.
 * This fills pageviews.traffic_channel and rebuilds each site's channel
 * rollups; days whose raw events were purged fall back to their referrer
 * rollups (see rebuildChannelRollups). Other rollups are not touched.
 *
 * Safe to run more than once. Dry run by default (prints the plan per site);
 * writes only with --apply. --site <id> limits it to one site.
 *
 *   docker exec zta node server/backfill-channels.js
 *   docker exec zta node server/backfill-channels.js --apply
 *   docker exec zta node server/backfill-channels.js --site site_abc --apply
 */
import { turso, initSchema, rebuildChannelRollups } from '../netlify/functions/lib/turso.js';

const apply = process.argv.includes('--apply');
const siteArg = process.argv.indexOf('--site');
const onlySite = siteArg > -1 ? process.argv[siteArg + 1] : null;

await initSchema();

const sites = onlySite
  ? [onlySite]
  : (await turso.execute('SELECT DISTINCT site_id FROM daily_rollups ORDER BY site_id')).rows.map(r => r.site_id);

console.log(`${apply ? 'Backfilling' : 'Would backfill'} channels for ${sites.length} site(s):`);
for (const siteId of sites) {
  const result = await rebuildChannelRollups(siteId, { dryRun: !apply });
  const channels = Object.entries(result.visitorsByChannel)
    .sort((a, b) => b[1] - a[1])
    .map(([name, visitors]) => `${name} ${visitors}`)
    .join(', ') || 'none (all Direct)';
  console.log(`  ${siteId}  days from raw events: ${result.daysFromRaw}, from referrer rollups: ${result.daysFromReferrers}`);
  console.log(`    visitors with a channel: ${channels}`);
}

if (!apply) {
  console.log('\nDry run. Run again with --apply to write.');
}
process.exit(0);
