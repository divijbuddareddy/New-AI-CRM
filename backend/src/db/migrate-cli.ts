import { Db } from './db';
import { migrate } from './migrate';

(async () => {
  const db = await Db.connect();
  try {
    await migrate(db);
    console.log('[migrate] done');
  } finally {
    await db.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
