import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTables } from '../tables.js';
import { createApp } from '../../src/server/core/app.js';

// Changing saved attempts afterwards. Deleting one takes back what it changed (scores, the
// plan tick and the review); its time can be corrected.
let app: Awaited<ReturnType<typeof createApp>>, dir: string, tagId: string;
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, key?: string) =>
  app.inject({
    method,
    url,
    headers: { authorization: 'Bearer host', ...(key ? { 'idempotency-key': key } : {}) },
    ...(payload ? { payload } : {}),
  });
const problem = async (slug: string) =>
  (
    await call('POST', '/api/problems', {
      title: slug,
      url: `https://leetcode.com/problems/${slug}/`,
      difficulty: 'Easy',
      tags: [{ tagId }],
    })
  ).json() as { id: string };
/** A finished attempt, as the practice workspace saves it. */
async function attempt(start: object, outcome: 'solved' | 'not_solved') {
  const a = (await call('POST', '/api/attempts', start)).json();
  return (
    await call(
      'POST',
      `/api/attempts/${a.id}/finish`,
      { version: a.version, outcome, help: 'none', activeSeconds: 300 },
      `finish-${a.id}`,
    )
  ).json() as { id: string; version: number };
}
const remove = (a: { id: string; version: number }, key: string, version = a.version) =>
  call('POST', `/api/attempts/${a.id}/delete`, { version }, key);
const tables = () => readTables(app.tutorJobs.db);
const topicScore = () => (tables().topics as { score: number }[])[0]!.score;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bloom-delete-'));
  app = await createApp({
    dbPath: join(dir, 'study.sqlite'),
    token: 'host',
    clock: () => new Date('2026-12-01T09:00:00Z'),
  });
  tagId = (await call('POST', '/api/tags', { name: 'Arrays & Hashing' })).json().id;
  app.tutorJobs.db
    .prepare(
      "INSERT INTO topics (id, name, score, version, provisional) VALUES ('t1', 'Arrays & Hashing', 2, 1, 0)",
    )
    .run();
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

it('deletes a finished attempt and takes back its scores, plan tick and review', async () => {
  const p = await problem('first');
  const q = await problem('second');
  const plan = (await call('POST', '/api/daily-plan/ensure', {})).json();
  const item = plan.items.find((i: { problemId: string }) => i.problemId === p.id);
  // Three easy attempts move the topic 2 -> 2.1 -> 2.2 -> 2.05.
  const first = await attempt({ problemId: p.id, planItemId: item.id, context: 'mixed' }, 'solved');
  const second = await attempt({ problemId: q.id, context: 'mixed' }, 'solved');
  const third = await attempt({ problemId: q.id, context: 'review' }, 'not_solved');
  expect(topicScore()).toBe(2.05);
  expect(tables().review_targets).toHaveLength(2);

  // A stale version is refused; the same request sent twice deletes once.
  expect((await remove(first, 'stale', first.version + 1)).statusCode).toBe(409);
  for (let i = 0; i < 2; i++)
    expect((await remove(first, 'delete-first')).json()).toEqual({ deleted: true });
  let saved = tables();
  expect(saved.attempts.map((a) => (a as { id: string }).id)).toEqual([second.id, third.id]);
  // The later movements keep their size and shift down by the 0.1 that went.
  expect(topicScore()).toBe(1.95);
  expect(saved.score_decisions).toMatchObject([
    { attemptId: second.id, oldScore: 2, newScore: 2.1 },
    { attemptId: third.id, oldScore: 2.1, newScore: 1.95 },
  ]);
  // Its only attempt gone, the problem has no review and its plan item is open again.
  expect(saved.review_targets).toMatchObject([{ problemId: q.id }]);
  expect(saved.plan_items.find((i) => (i as { id: string }).id === item.id)).toMatchObject({
    attemptId: null,
    status: 'queued',
  });

  // Deleting a problem's latest attempt removes the review it set; the earlier one stays.
  expect(saved.review_targets).toMatchObject([{ stage: 'repair', effectiveDate: '2026-12-02' }]);
  expect((await remove(third, 'delete-third')).statusCode).toBe(200);
  saved = tables();
  expect(saved.attempts).toMatchObject([{ id: second.id }]);
  expect(saved.review_targets).toMatchObject([
    { problemId: q.id, action: 'none', effectiveDate: null },
  ]);
  expect(topicScore()).toBe(2.1);
  expect((await call('GET', '/api/dashboard')).json().dueReviews).toEqual([]);
});

it('corrects the time on a finished attempt, and only there', async () => {
  const p = await problem('timed');
  const done = await attempt({ problemId: p.id, context: 'mixed' }, 'solved');
  const time = (id: string, version: number, activeSeconds: number | null) =>
    call('PATCH', `/api/attempts/${id}/time`, { version, activeSeconds });
  expect((await time(done.id, done.version + 1, 60)).statusCode).toBe(409);
  const edited = (await time(done.id, done.version, 593)).json();
  expect(edited).toMatchObject({ activeSeconds: 593, version: done.version + 1 });
  // Empty means unknown.
  expect((await time(done.id, edited.version, null)).json().activeSeconds).toBeNull();
  expect((await time(done.id, edited.version + 1, -5)).statusCode).toBe(400);
  const open = (await call('POST', '/api/attempts', { problemId: p.id, context: 'review' })).json();
  expect((await time(open.id, open.version, 60)).statusCode).toBe(409);
});

it('refuses to delete an attempt in progress, which is cancelled instead', async () => {
  const p = await problem('open');
  const a = (await call('POST', '/api/attempts', { problemId: p.id, context: 'mixed' })).json();
  expect((await remove(a, 'delete-open')).statusCode).toBe(409);
  expect(tables().attempts).toHaveLength(1);
});
