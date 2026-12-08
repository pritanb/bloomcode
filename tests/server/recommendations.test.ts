import { afterEach, expect, it } from 'vitest';
import { readTables } from '../tables.js';
import { createApp } from '../../src/server/core/app.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The built-in plan (tutor off): the weakest topics, never a list. Due reviews stand apart.
const apps: Awaited<ReturnType<typeof createApp>>[] = [];
type Item = {
  id: string;
  problemId: string;
  title: string;
  status: string;
  reason: string;
  reviewOf: string | null;
  recommendationKind?: string;
};
async function fixture(dbPath = ':memory:', start = '2026-09-16T01:00:00Z') {
  let now = new Date(start);
  const app = await createApp({ dbPath, token: 'test', clock: () => now });
  apps.push(app);
  const request = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
    app.inject({
      method,
      url,
      headers: { authorization: 'Bearer test', 'idempotency-key': crypto.randomUUID() },
      ...(payload ? { payload } : {}),
    });
  await request('PATCH', '/api/settings', { timezone: 'UTC' });
  const problem = (slug: string, difficulty: string | null, topic?: string, extra = {}) => ({
    key: slug,
    title: slug,
    url: `https://leetcode.com/problems/${slug}/`,
    difficulty,
    ...(topic ? { tags: [topic] } : {}),
    ...extra,
  });
  // Imported like the problem bank: tagged, rated and unseen.
  await request('POST', '/api/import', {
    importId: 'fixture',
    dryRun: false,
    source: { retrievedAt: '2026-09-16T00:00:00Z' },
    problems: [
      problem('ah-a', 'Easy', 'Arrays & Hashing'),
      problem('ah-b', 'Easy', 'Arrays & Hashing'),
      problem('ah-c', 'Easy', 'Arrays & Hashing'),
      problem('tp-a', 'Easy', 'Two Pointers'),
      problem('tp-b', 'Easy', 'Two Pointers'),
      problem('tp-c', 'Easy', 'Two Pointers'),
      // Above the 1,850 target (Hard ≈ 2,262), completed elsewhere, or without a topic.
      problem('graph-hard', 'Hard', 'Graphs'),
      problem('done-before', 'Easy', 'Arrays & Hashing', { legacyCompleted: true }),
      problem('untagged', 'Easy'),
    ],
    attempts: [],
    topics: [],
    movements: [],
    records: [],
  });
  // Read IDs directly: listing problems with their tags would mark them as seen.
  const ids = new Map<string, string>(
    (
      app.tutorJobs.db.prepare('SELECT id, slug FROM problems').all() as {
        id: string;
        slug: string;
      }[]
    ).map((p) => [p.slug, p.id]),
  );
  const ensure = async (date?: string) =>
    (await request('POST', '/api/daily-plan/ensure', date ? { date } : {})).json() as {
      id: string;
      version: number;
      date: string;
      items: Item[];
    };
  /** Start (from Today, or directly) and finish an attempt. */
  const practise = async (problemId: string, result: object, planItemId?: string) => {
    const a = (
      await request('POST', '/api/attempts', {
        problemId,
        context: planItemId ? 'mixed' : 'targeted',
        ...(planItemId ? { planItemId } : {}),
      })
    ).json();
    const done = await request('POST', `/api/attempts/${a.id}/finish`, {
      version: a.version,
      ...result,
    });
    expect(done.statusCode).toBe(200);
    return a as { id: string; evidence: string };
  };
  const target = async (problemId: string) =>
    (await request('GET', '/api/reviews'))
      .json()
      .find((r: { problemId: string }) => r.problemId === problemId) as {
      stage: string;
      action: string;
      effectiveDate: string | null;
    };
  return {
    app,
    request,
    ids,
    ensure,
    practise,
    target,
    at: (iso: string) => {
      now = new Date(iso);
    },
  };
}
const titles = (items: { title: string }[]) => items.map((i) => i.title);
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

it('persists the target rating and ignores retired list settings', async () => {
  const { request } = await fixture();
  const saved = await request('PATCH', '/api/settings', {
    recommendations: { targetRating: 1800 },
  });
  expect(saved.json().recommendations).toEqual({ targetRating: 1800 });
  for (const bad of [
    { targetRating: 900 },
    { targetRating: 3000 },
    { listId: null, strategy: 'topic', startTopic: null, completed: 'exclude', refresherSlots: 1 },
  ])
    expect((await request('PATCH', '/api/settings', { recommendations: bad })).statusCode).toBe(
      400,
    );
});

it('plans the weakest topics first, one problem each, never above target or already done', async () => {
  const { request, ensure } = await fixture();
  await request('PATCH', '/api/settings', { questionsPerDay: 3 });
  const plan = await ensure();
  // Equal levels go fundamentals first; one per topic, then round again.
  expect(titles(plan.items)).toEqual(['ah-a', 'tp-a', 'ah-b']);
  expect(plan.items[0]).toMatchObject({
    reason: 'Arrays & Hashing · your level 1300',
    recommendationKind: 'topic',
    reviewOf: null,
  });
  expect(plan.items[0]).toHaveProperty('rating', { value: 1252, estimated: true });
  await request('PATCH', '/api/settings', { questionsPerDay: 20 });
  const all = titles((await ensure('2026-09-17')).items);
  for (const never of ['graph-hard', 'done-before', 'untagged']) expect(all).not.toContain(never);
});

it('brings a problem back as itself on the 1, 3, 7 and 14 day ladder, apart from the plan', async () => {
  const { request, ids, ensure, practise, target, at } = await fixture();
  await request('PATCH', '/api/settings', { questionsPerDay: 3 });
  const solo = { outcome: 'solved', help: 'none', activeSeconds: 300, confidence: 5 };
  const due = async () =>
    ((await request('GET', '/api/dashboard')).json().dueReviews as { title: string }[]).map(
      (r) => r.title,
    );
  // Day 1: a struggle, a hinted solve and a clean first solve.
  await practise(ids.get('ah-a')!, { outcome: 'not_solved', help: 'major', activeSeconds: 900 });
  await practise(ids.get('tp-a')!, { outcome: 'solved', help: 'small', activeSeconds: 600 });
  await practise(ids.get('tp-b')!, solo);
  expect(await target(ids.get('ah-a')!)).toMatchObject({
    stage: 'repair',
    effectiveDate: '2026-09-17',
  });
  expect(await target(ids.get('tp-a')!)).toMatchObject({ effectiveDate: '2026-09-19' });
  expect(await target(ids.get('tp-b')!)).toMatchObject({
    stage: 'mixed',
    effectiveDate: '2026-09-30',
  });
  expect(await due()).toEqual([]);

  // Day 2: the struggle is due as the same problem. The plan holds only new questions.
  at('2026-09-17T01:00:00Z');
  expect(await due()).toEqual(['ah-a']);
  const day2 = await ensure();
  expect(titles(day2.items)).not.toContain('ah-a');
  expect(day2.items.every((i) => i.reviewOf === null)).toBe(true);
  // Each clean solve moves it one step up: 3, 7, then 14 days.
  const review = async () => (await practiseAs('review', ids.get('ah-a')!, solo)).evidence;
  const practiseAs = async (context: string, problemId: string, result: object) => {
    const a = (await request('POST', '/api/attempts', { problemId, context })).json();
    await request('POST', `/api/attempts/${a.id}/finish`, { version: a.version, ...result });
    return a as { evidence: string };
  };
  expect(await review()).toBe('retention');
  expect(await target(ids.get('ah-a')!)).toMatchObject({
    stage: 'reconstruction',
    effectiveDate: '2026-09-20',
  });
  expect(await due()).toEqual([]);
  at('2026-09-20T01:00:00Z');
  await review();
  expect(await target(ids.get('ah-a')!)).toMatchObject({
    stage: 'transfer',
    effectiveDate: '2026-09-27',
  });
  at('2026-09-27T01:00:00Z');
  await review();
  expect(await target(ids.get('ah-a')!)).toMatchObject({
    stage: 'mixed',
    effectiveDate: '2026-10-11',
  });

  // A struggle on the way restarts it at one day.
  at('2026-10-11T01:00:00Z');
  await practiseAs('review', ids.get('ah-a')!, {
    outcome: 'solved',
    help: 'solution',
    activeSeconds: 900,
  });
  expect(await target(ids.get('ah-a')!)).toMatchObject({
    stage: 'repair',
    effectiveDate: '2026-10-12',
  });

  // A clean solve at the 14-day step ends the reviews, until a later struggle restarts them.
  await practiseAs('review', ids.get('tp-b')!, solo);
  expect(await target(ids.get('tp-b')!)).toMatchObject({
    stage: 'retired',
    action: 'none',
    effectiveDate: null,
  });
  expect(await due()).not.toContain('tp-b');
  await practiseAs('review', ids.get('tp-b')!, {
    outcome: 'not_solved',
    help: 'none',
    activeSeconds: 900,
  });
  expect(await target(ids.get('tp-b')!)).toMatchObject({
    stage: 'repair',
    action: 'recommended',
    effectiveDate: '2026-10-12',
  });
});

it('rebuilds only unstarted items with a version guard and preserves all saved work', async () => {
  const { app, request, ensure } = await fixture();
  await request('PATCH', '/api/settings', { questionsPerDay: 4 });
  const plan = await ensure();
  const [doneItem, activeItem] = plan.items;
  const done = (
    await request('POST', '/api/attempts', {
      problemId: doneItem!.problemId,
      planItemId: doneItem!.id,
      context: 'targeted',
    })
  ).json();
  await request('POST', `/api/attempts/${done.id}/finish`, {
    version: done.version,
    outcome: 'solved',
    help: 'none',
    activeSeconds: 30,
    reviewAction: 'manual',
    reviewDate: '2026-12-01',
  });
  const a = (
    await request('POST', '/api/attempts', {
      problemId: activeItem!.problemId,
      planItemId: activeItem!.id,
      context: 'targeted',
    })
  ).json();
  await request('PATCH', `/api/attempts/${a.id}/draft`, {
    version: a.version,
    code: 'saved draft',
    notes: 'keep this',
  });
  const before = readTables(app.tutorJobs.db);
  const current = await ensure();
  expect(
    (await request('POST', `/api/daily-plans/${plan.id}/rebuild`, { version: plan.version }))
      .statusCode,
  ).toBe(409);
  const rebuilt = await request('POST', `/api/daily-plans/${plan.id}/rebuild`, {
    version: current.version,
  });
  expect(rebuilt.statusCode).toBe(200);
  for (const id of [doneItem!.id, activeItem!.id])
    expect(rebuilt.json().items.find((i: { id: string }) => i.id === id)).toEqual(
      current.items.find((i) => i.id === id),
    );
  expect(new Set(titles(rebuilt.json().items)).size).toBe(rebuilt.json().items.length);
  const after = readTables(app.tutorJobs.db);
  for (const table of Object.keys(before).filter((t) => !['daily_plans', 'plan_items'].includes(t)))
    expect(after[table]).toEqual(before[table]);
});

it('resumes after restart and across days without repeating finished work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lc-recommendations-'));
  const fixed = await fixture(join(dir, 'test.sqlite'));
  let app = fixed.app;
  apps.splice(apps.indexOf(app), 1); // this test closes and reopens it itself
  let now = new Date('2026-09-16T01:00:00Z');
  const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
    app.inject({
      method,
      url,
      headers: { authorization: 'Bearer test', 'idempotency-key': crypto.randomUUID() },
      ...(payload ? { payload } : {}),
    });
  try {
    await call('PATCH', '/api/settings', {
      questionsPerDay: 1,
      recommendations: { targetRating: 1800 },
    });
    const first = (await call('POST', '/api/daily-plan/ensure', {})).json();
    fixed.at('2026-09-17T01:00:00Z');
    const second = (await call('POST', '/api/daily-plan/ensure', {})).json();
    expect(second.items[0].problemId).toBe(first.items[0].problemId); // unstarted remains eligible
    const attempt = (
      await call('POST', '/api/attempts', {
        problemId: second.items[0].problemId,
        planItemId: second.items[0].id,
        context: 'targeted',
      })
    ).json();
    await call('PATCH', `/api/attempts/${attempt.id}/draft`, {
      version: attempt.version,
      code: 'durable answer',
    });
    await app.close();
    now = new Date('2026-09-18T01:00:00Z');
    app = await createApp({ dbPath: join(dir, 'test.sqlite'), token: 'test', clock: () => now });
    expect((await call('GET', '/api/settings')).json().recommendations).toEqual({
      targetRating: 1800,
    });
    expect((await call('POST', '/api/daily-plan/ensure', {})).json().id).toBe(second.id);
    const saved = (await call('GET', `/api/attempts/${attempt.id}`)).json();
    expect(saved.code).toBe('durable answer');
    await call('POST', `/api/attempts/${attempt.id}/finish`, {
      version: saved.version,
      outcome: 'solved',
      help: 'none',
      activeSeconds: 10,
    });
    const third = (await call('POST', '/api/daily-plan/ensure', { date: '2026-09-19' })).json();
    expect(third.items[0].problemId).not.toBe(attempt.problemId); // never repeated
    expect((await call('POST', '/api/daily-plan/ensure', { date: '2026-09-19' })).json()).toEqual(
      third,
    );
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('lets a snoozed new problem wait, swaps within the candidates and handles an empty library', async () => {
  const { request, ensure } = await fixture();
  await request('PATCH', '/api/settings', { questionsPerDay: 2 });
  const today = await ensure();
  const snoozed = today.items[1]!;
  await request('POST', `/api/plan-items/${snoozed.id}/disposition`, {
    action: 'snooze',
    until: '2026-09-20',
  });
  expect(titles((await ensure('2026-09-18')).items)).not.toContain(snoozed.title);
  // Once its date comes, a never-attempted problem is simply new again (not a check).
  const back = (await ensure('2026-09-21')).items;
  expect(back.every((i) => i.reviewOf === null)).toBe(true);

  const swapped = (
    await request('POST', `/api/plan-items/${today.items[0]!.id}/disposition`, { action: 'swap' })
  ).json();
  // Both of the day's items are now set aside (one snoozed, one swapped): one replacement.
  const live = swapped.items.filter((i: { status: string }) => i.status !== 'skipped');
  expect(live).toHaveLength(1);
  expect(titles(live)).not.toContain('graph-hard');
  expect(titles(live)).not.toContain(snoozed.title);

  const empty = await createApp({ dbPath: ':memory:', token: 'test' });
  apps.push(empty);
  const plan = await empty.inject({
    method: 'POST',
    url: '/api/daily-plan/ensure',
    headers: { authorization: 'Bearer test' },
    payload: {},
  });
  expect(plan.json().items).toEqual([]);
});

it('records topic picks as known-topic (targeted) evidence', async () => {
  const { request, ensure } = await fixture();
  const plan = await ensure();
  const item = plan.items[0]!;
  const started = (
    await request('POST', '/api/attempts', {
      problemId: item.problemId,
      planItemId: item.id,
      context: 'mixed',
    })
  ).json();
  expect(started.evidence).toBe('near_transfer');
  expect((await request('GET', `/api/attempts/${started.id}/context`)).statusCode).toBe(200);
});
