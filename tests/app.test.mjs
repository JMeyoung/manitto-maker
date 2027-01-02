import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { after, beforeEach, test } from 'node:test';
import { createServer } from 'vite';

// Local stand-in for the database API; a real project is never contacted.
let reply = { status: 200, body: null };
const api = createHttpServer((_req, res) => {
  res.writeHead(reply.status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(reply.body));
});
await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));

const memoryStorage = () => {
  const items = new Map();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
  };
};

async function load(url) {
  process.env.VITE_SUPABASE_URL = url;
  process.env.VITE_SUPABASE_ANON_KEY = url && 'test';
  const vite = await createServer({
    configFile: false,
    envDir: false,
    logLevel: 'error',
    server: { middlewareMode: true, ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  after(() => vite.close());
  return vite;
}

const remoteVite = await load(`http://127.0.0.1:${api.address().port}`);
const remote = await remoteVite.ssrLoadModule('/src/services/groupService.ts');
const { performCyclicMatching } = await remoteVite.ssrLoadModule('/src/utils/matching.ts');
const local = await (await load('')).ssrLoadModule('/src/services/groupService.ts');

after(() => api.close());
beforeEach(() => {
  globalThis.localStorage = memoryStorage();
  globalThis.sessionStorage = memoryStorage();
});

test('matching is one cycle with unique codes', () => {
  for (let size = 3; size <= 30; size++) {
    const names = Array.from({ length: size }, (_, i) => `n${i}`);
    const matches = performCyclicMatching(names);
    const next = new Map(matches.map((m) => [m.giver, m.receiver]));
    const seen = new Set();
    for (let name = names[0]; !seen.has(name); name = next.get(name)) seen.add(name);
    assert.equal(seen.size, size);
    assert.equal(new Set(matches.map((m) => m.password)).size, size);
  }
});

test('matching needs at least three people', () => {
  assert.throws(() => performCyclicMatching(['a', 'b']));
});

test('server errors are reported instead of saved only in this browser', async () => {
  reply = { status: 500, body: { message: 'down' } };
  const id = '11111111-1111-4111-8111-111111111111';
  await assert.rejects(remote.createGroup('g', 'l', 'password'));
  await assert.rejects(remote.updateGroupNames(id, ['a']));
  await assert.rejects(remote.saveGroupMatches(id, []));
  assert.equal(localStorage.getItem('manitto_groups'), null);
});

test('the leader list from the server hides the draw order', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const matches = [['c', 'a'], ['a', 'b'], ['b', 'c']].map(([giver, receiver]) => ({ giver, receiver, password: '1234' }));
  const group = { id, group_name: 'g', leader_name: 'l', created_at: '2027-01-02', is_matched: true, names: ['a', 'b', 'c'], matches };
  reply = { status: 200, body: { status: 'ok', group } };
  await remote.findGroupForAdmin('g', 'l', 'password');
  const listed = (await remote.getGroupForAdmin(id)).matches.map((m) => m.giver);
  assert.deepEqual(listed, ['a', 'b', 'c']);
});

test('the leader page needs the password in this tab', async () => {
  await assert.rejects(remote.getGroupForAdmin('11111111-1111-4111-8111-111111111111'), /비밀번호/);
});

test('a wrong or locked password is reported as an error or no result', async () => {
  reply = { status: 200, body: { status: 'wrong' } };
  assert.equal(await remote.findGroupForAdmin('g', 'l', 'x'), null);
  reply = { status: 200, body: { status: 'locked' } };
  await assert.rejects(remote.findGroupForAdmin('g', 'l', 'x'), /잠겼/);
});

test('local group works from creation to reveal', async () => {
  const names = ['c', 'a', 'd', 'b'];
  const id = await local.createGroup('g', 'l', 'pw');
  await local.updateGroupNames(id, names);
  const matches = performCyclicMatching(names);
  await local.saveGroupMatches(id, matches);

  const listed = (await local.getGroupForAdmin(id)).matches.map((m) => m.giver);
  assert.deepEqual(listed, ['a', 'b', 'c', 'd']);
  const { giver, receiver, password } = matches[0];
  assert.deepEqual(await local.revealMatch(id, giver, password), { status: 'ok', receiver });
  assert.equal((await local.revealMatch(id, giver, '0000')).status, 'wrong');
  assert.equal((await local.findGroupForAdmin('g', 'l', 'pw')).id, id);
});
