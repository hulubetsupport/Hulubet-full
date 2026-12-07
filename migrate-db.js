'use strict';
require('dotenv').config();
const { migrateDatabase } = require('./lib/db-migrate');

function parseCliArgs(argv) {
  const out = { verifyOnly: false, sinceHours: 0, batchSize: 400 };
  for (const arg of argv) {
    if (arg === '--verify-only') out.verifyOnly = true;
    else if (arg.startsWith('--since-hours=')) out.sinceHours = Math.max(0, Number(arg.split('=')[1]) || 0);
    else if (arg.startsWith('--batch-size=')) out.batchSize = Math.max(50, parseInt(arg.split('=')[1], 10) || 400);
  }
  return out;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const sourceUrl = process.env.SOURCE_DATABASE_URL || '';
  const targetUrl = process.env.TARGET_DATABASE_URL || '';
  if (!sourceUrl || !targetUrl) {
    console.error('Usage: SOURCE_DATABASE_URL="<neon_url>" TARGET_DATABASE_URL="<aletcloud_url>" node migrate-db.js [--verify-only] [--since-hours=2]');
    process.exit(1);
  }
  const result = await migrateDatabase({ sourceUrl, targetUrl, ...opts });
  console.log('\n=== Migration Verification Summary ===');
  for (const t of result.verification.tables) {
    console.log(`  ${t.match ? 'OK  ' : 'DIFF'} ${t.tableName}: source=${t.sourceCount}, target=${t.targetCount}`);
  }
  for (const f of result.verification.financialChecks) {
    console.log(`  ${f.match ? 'OK  ' : 'DIFF'} ${f.name}: source=${f.sourceVal}, target=${f.targetVal}`);
  }
  if (!result.verification.ok) {
    console.error('\nVerification found mismatches! Review DIFF lines above.');
    process.exit(2);
  }
  console.log('\nAll table counts and financial totals match 100%!');
}

if (require.main === module) {
  main().catch(err => {
    console.error('Migration failed:', err.message);
    process.exit(1);
  });
}

module.exports = { parseCliArgs };
