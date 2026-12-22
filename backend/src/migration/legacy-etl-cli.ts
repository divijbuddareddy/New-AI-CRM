import { Db } from '../db/db';
import { migrate } from '../db/migrate';
import { seedBase } from '../db/seed';
import { loadMapping, rollbackBatch, runLoad, runProfile, writeSampleExport } from './legacy-etl';

const usage = `Usage:
  npm run migrate:legacy -- sample   <folder>                 write a synthetic Frappe export
  npm run migrate:legacy -- profile  <folder> [--mapping f]   data-quality report (read only)
  npm run migrate:legacy -- load     <folder> [--mapping f] [--approve-unmapped]
  npm run migrate:legacy -- rollback <batch-id>
Stop the API server first when using the embedded database (PGlite allows one process).`;

async function main() {
  const [cmd, arg, ...rest] = process.argv.slice(2);
  if (!cmd || !arg) {
    console.log(usage);
    process.exit(1);
  }
  if (cmd === 'sample') {
    console.log(`Sample export written to ${writeSampleExport(arg)}`);
    return;
  }
  const mi = rest.indexOf('--mapping');
  const mappingPath = mi >= 0 ? rest[mi + 1] : undefined;
  const db = await Db.connect();
  try {
    await migrate(db, () => undefined);
    await seedBase(db, () => undefined);
    if (cmd === 'profile') {
      const r = await runProfile(db, arg, loadMapping(arg, mappingPath));
      console.log(JSON.stringify(r, null, 2));
      if (!r.report.ready_to_load) process.exitCode = 2;
    } else if (cmd === 'load') {
      const r = await runLoad(db, arg, loadMapping(arg, mappingPath), { approveUnmapped: rest.includes('--approve-unmapped'), log: console.log });
      console.log(JSON.stringify({ batch_id: r.batch_id, status: r.status, stats: r.stats, errors: r.errors.slice(0, 20) }, null, 2));
    } else if (cmd === 'rollback') {
      console.log(JSON.stringify(await rollbackBatch(db, arg), null, 2));
    } else {
      console.log(usage);
      process.exitCode = 1;
    }
  } catch (e: any) {
    console.error(e?.message ?? e);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}
main();
