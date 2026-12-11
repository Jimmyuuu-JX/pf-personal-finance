import { DatabaseSync } from 'node:sqlite';
import { createWriteStream } from 'node:fs';
import { link, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const dir = process.env.LEDGER_DATA_DIR ?? fileURLToPath(new URL('./data', import.meta.url));
process.umask(0o077);
await mkdir(dir, { recursive: true, mode: 0o700 });
if ((await readdir(dir)).length) throw new Error('恢复需要空的数据目录，请保留现有账本并选一个新目录');
const temporary = await mkdtemp(join(dir, '.restore-'));
try {
  const snapshot = join(temporary, 'snapshot.sqlite');
  await pipeline(process.stdin, createWriteStream(snapshot, { flags: 'wx', mode: 0o600 }));
  const db = new DatabaseSync(snapshot, { readOnly: true });
  try {
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') {
      throw new Error('账本备份损坏');
    }
    db.prepare('SELECT id, name, currency, kind, archived FROM accounts LIMIT 0');
    db.prepare('SELECT snapshot_id, account_id, amount FROM snapshot_items LIMIT 0');
    db.prepare('SELECT id, kind, month, paid_on, net FROM payslips LIMIT 0');
    db.prepare('SELECT id, status, summary FROM docs LIMIT 0');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('账本备份中的账户引用无效');
  } finally {
    db.close();
  }
  await link(snapshot, join(dir, 'ledger.sqlite'));
  console.log('已恢复账本，可启动服务核对流水');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
