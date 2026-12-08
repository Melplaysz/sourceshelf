import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const port = 3917, base = `http://localhost:${port}/api`;
let proc, cookie = '';
const call = async (p, method = 'GET', body) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
  cookie = (r.headers.get('set-cookie') || '').split(';')[0] || cookie;
  return { status: r.status, data: await r.json() };
};
test.before(async () => {
  proc = spawn('node', ['server/index.js'], { env: { ...process.env, PORT: port, DB_FILE: path.join(tmpdir(), `ss-${Date.now()}.db`), ADMIN_PASSWORD: 'testpass123' } });
  await new Promise((r) => setTimeout(r, 1500));
});
test.after(() => proc.kill());

test('validation, duplicates, evaluation, roles', async () => {
  assert.equal((await call('/auth/register', 'POST', { name: 'A', email: 'x', password: 'short' })).status, 400);
  assert.equal((await call('/auth/register', 'POST', { name: 'Amina', email: 'a@x.ke', password: 'password1' })).status, 200);
  assert.equal((await call('/sources', 'POST', { url: 'nope', title: 'x', type: 'Website', subject: 'y' })).status, 400);
  const add = await call('/sources', 'POST', { url: 'https://example.com/?utm_source=a', title: 'Example site', type: 'Website', subject: 'Testing' });
  assert.equal(add.status, 201);
  assert.equal((await call('/sources', 'POST', { url: 'https://example.com', title: 'Example again', type: 'Website', subject: 'Testing' })).status, 409);
  assert.equal((await call(`/sources/${add.data.id}/eval`, 'POST', { cur: 5, rel: 4, aut: 3, acc: 4, pur: 5 })).status, 200);
  assert.equal((await call(`/sources/${add.data.id}`)).data.score, 4.2);
  assert.equal((await call(`/sources/${add.data.id}/verify`, 'POST', { verified: true, note: 'checked' })).status, 403);
  assert.equal((await call('/admin/stats')).status, 403);
});
