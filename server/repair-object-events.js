/**
 * Rename custom events stored as "[object Object]".
 *
 * Before the tracker understood ZTA.trackEvent('download', { os: 'mac' }), it
 * sent the properties object as the event name, which was stored as
 * "[object Object]" with the intended name in its category. This moves the
 * category back to the name and sets the category to 'custom', which is what
 * the fixed tracker records for that call. The properties themselves were
 * never stored, so they can't be recovered.
 *
 * Dry run by default (counts only). Writes only with --apply.
 *
 *   docker exec zta node server/repair-object-events.js
 *   docker exec zta node server/repair-object-events.js --apply
 */
import { turso } from '../netlify/functions/lib/turso.js';

const apply = process.argv.includes('--apply');
const BROKEN = '[object Object]';
const RESERVED = ['pageview', 'engagement', 'heartbeat'];

// The intended name: the stored category, trimmed; reserved names get the
// custom_ prefix track.js gives them. Rows without a category are left alone.
const NAME_SQL = `CASE
  WHEN trim(json_extract(json_extract(payload, '$.event_data'), '$.category')) IN (${RESERVED.map(() => '?').join(', ')})
    THEN 'custom_' || trim(json_extract(json_extract(payload, '$.event_data'), '$.category'))
  ELSE trim(json_extract(json_extract(payload, '$.event_data'), '$.category'))
END`;
const HAS_NAME = `COALESCE(trim(json_extract(json_extract(payload, '$.event_data'), '$.category')), '') != ''`;

const preview = await turso.execute({
  sql: `SELECT site_id, ${NAME_SQL} AS name, COUNT(*) AS n
        FROM pageviews
        WHERE event_type = ? AND json_valid(payload) AND ${HAS_NAME}
        GROUP BY 1, 2 ORDER BY 1, 3 DESC`,
  args: [...RESERVED, BROKEN]
});
const unnamed = await turso.execute({
  sql: `SELECT COUNT(*) AS n FROM pageviews WHERE event_type = ? AND NOT (json_valid(payload) AND ${HAS_NAME})`,
  args: [BROKEN]
});

console.log(`${apply ? 'Renaming' : 'Would rename'}:`);
for (const row of preview.rows) console.log(`  ${row.site_id}  "${BROKEN}" -> "${row.name}"  ${row.n} events`);
console.log(`Left alone (no category to name them by): ${unnamed.rows[0].n}`);

if (!apply) {
  console.log('\nDry run. Run again with --apply to write.');
  process.exit(0);
}

const result = await turso.execute({
  sql: `UPDATE pageviews SET
          event_type = ${NAME_SQL},
          payload = json_set(payload,
            '$.event_name', ${NAME_SQL},
            -- || '' keeps event_data a JSON string, as track.js writes it.
            '$.event_data', json_object(
              'category', 'custom',
              'label', json_extract(json_extract(payload, '$.event_data'), '$.label'),
              'value', json_extract(json_extract(payload, '$.event_data'), '$.value')) || '')
        WHERE event_type = ? AND json_valid(payload) AND ${HAS_NAME}`,
  args: [...RESERVED, ...RESERVED, BROKEN]
});
console.log(`\nRenamed ${result.rowsAffected} events.`);
