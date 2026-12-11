import { DatabaseSync, backup } from 'node:sqlite';
import { constants } from 'node:fs';
import { chmod, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 3) {
  console.error('用法：npm run backup -- /path/to/ledger-backup.sqlite');
  process.exit(1);
}
const destination = resolve(process.argv[2]);
const dataDir = process.env.LEDGER_DATA_DIR ?? fileURLToPath(new URL('./data', import.meta.url));
const db = new DatabaseSync(join(dataDir, 'ledger.sqlite'), { readOnly: true });
const temp = await mkdtemp(join(tmpdir(), 'ledger-backup-'));
try {
  const snapshot = join(temp, 'ledger.sqlite');
  await backup(db, snapshot);
  await chmod(snapshot, 0o600);
  await copyFile(snapshot, destination, constants.COPYFILE_EXCL);
  console.log(destination);
} finally {
  db.close();
  await rm(temp, { recursive: true, force: true });
}
