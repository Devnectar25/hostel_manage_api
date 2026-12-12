// Backup and restore on a real database file in a temporary folder.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostel-')); process.env.DATA_DIR = dir;
const { sqlite } = await import('../src/core/db.js'); const { backup } = await import('../src/jobs.js'); const { clock, today, addDays, at } = await import('../src/core/util.js');
const restore = (date) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../../scripts/restore.js'), date], { env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' });
after(() => { clock.set(null); fs.rmSync(dir, { recursive: true, force: true }); });

test('a daily backup can be restored together with its files', () => {
  const file = path.join(dir, 'files/photo-1'); const day = today(); sqlite.exec("CREATE TABLE note (text TEXT); INSERT INTO note VALUES ('first')"); fs.writeFileSync(file, 'photo'); backup();
  sqlite.exec("UPDATE note SET text='second'"); fs.rmSync(file); clock.set(at(addDays(day, 1), '03:00').toISOString()); backup(); assert.ok(fs.existsSync(path.join(dir, `backups/files/photo-1.gone-${today()}`)));
  sqlite.close(); assert.equal(restore('2000-01-01').status, 1); const r = restore(day); assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), 'photo'); assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('before-restore-')));
  const check = spawnSync(process.execPath, ['--input-type=module', '-e', "import {DatabaseSync} from 'node:sqlite';process.stdout.write(new DatabaseSync(process.argv[1]).prepare('SELECT text FROM note').get().text)", path.join(dir, 'hostel.db')], { encoding: 'utf8' }); assert.equal(check.stdout, 'first');
});
