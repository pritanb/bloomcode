import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTables } from '../tables.js';
import { createApp } from '../../src/server/core/app.js';

// Attempts captured from LeetCode by the browser extension, and what its credential may do.
let app: Awaited<ReturnType<typeof createApp>>, dir: string, scoped: string, now: Date;
const EXTENSION = `chrome-extension://${'a'.repeat(32)}`;
const call = (
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  payload?: object,
  headers: Record<string, string | undefined> = {},
) =>
  app.inject({
    method,
    url,
    // An undefined header is left off the request.
    headers: Object.fromEntries(
      Object.entries({
        authorization: `Bearer ${scoped}`,
        origin: EXTENSION,
        ...headers,
      }).filter(([, value]) => value !== undefined),
    ) as Record<string, string>,
    ...(payload ? { payload } : {}),
  });
const host = { authorization: 'Bearer host', origin: undefined };
const submission = (id: string, rating: string, submittedAt: string, extra = {}) => ({
  submissionId: id,
  slug: 'two-sum',
  title: 'Two Sum',
  difficulty: 'Easy',
  topics: ['Array', 'Hash Table'],
  language: 'python3',
  code: 'class Solution:\n    pass',
  submittedAt,
  rating,
  ...extra,
});
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bloom-capture-'));
  now = new Date('2026-12-01T09:00:00Z');
  app = await createApp({ dbPath: join(dir, 'study.sqlite'), token: 'host', clock: () => now });
  scoped = readFileSync(join(dir, 'capture-token'), 'utf8').trim();
  await call('PATCH', '/api/settings', { timezone: 'UTC' }, host);
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

it('saves a rated submission once as a completed attempt and puts the problem on the ladder', async () => {
  const first = await call(
    'POST',
    '/api/capture',
    submission('1001', 'struggled', '2026-12-01T08:55:00Z', {
      confidence: 2,
      notes: 'Forgot the complement lookup.',
      activeSeconds: 593,
    }),
  );
  expect(first.statusCode).toBe(200);
  expect(first.json()).toMatchObject({
    duplicate: false,
    title: 'Two Sum',
    nextReviewDate: '2026-12-02',
  });
  const saved = readTables(app.tutorJobs.db);
  expect(saved.problems).toMatchObject([{ slug: 'two-sum', difficulty: 'Easy', exposed: 1 }]);
  expect(saved.attempts).toMatchObject([
    {
      status: 'completed',
      outcome: 'solved',
      help: 'major',
      confidence: 2,
      notes: 'Forgot the complement lookup.',
      language: 'python',
      code: 'class Solution:\n    pass',
      activeSeconds: 593,
      studyDate: '2026-12-01',
      evidence: 'near_transfer',
      nextReviewDate: '2026-12-02',
    },
  ]);
  // Rating the same submission again, even differently, changes nothing.
  const again = await call(
    'POST',
    '/api/capture',
    submission('1001', 'easy', '2026-12-01T08:55:00Z'),
  );
  expect(again.json()).toMatchObject({ duplicate: true, nextReviewDate: '2026-12-02' });
  expect(readTables(app.tutorJobs.db)).toEqual(saved);

  // Next day it is due as itself; solving it again cleanly moves it up to three days.
  now = new Date('2026-12-02T09:00:00Z');
  const due = (await call('GET', '/api/dashboard', undefined, host)).json().dueReviews;
  expect(due).toMatchObject([{ title: 'Two Sum', due: '2026-12-02', stage: 'repair' }]);
  expect(
    (await call('POST', '/api/capture', submission('1002', 'easy', '2026-12-02T08:00:00Z'))).json(),
  ).toMatchObject({ duplicate: false, nextReviewDate: '2026-12-05' });
  expect((await call('GET', '/api/dashboard', undefined, host)).json().dueReviews).toEqual([]);
  // Time, confidence and notes are optional.
  expect(readTables(app.tutorJobs.db).attempts[1]).toMatchObject({
    help: 'none',
    activeSeconds: null,
    confidence: null,
    notes: '',
    evidence: 'retention',
  });
});

it('lets the learner say whether an easy solve comes back', async () => {
  const rate = async (id: string, rating: string, day: string, review?: boolean) =>
    (
      await call(
        'POST',
        '/api/capture',
        submission(id, rating, `${day}T08:00:00Z`, review === undefined ? {} : { review }),
      )
    ).json().nextReviewDate;
  // Easy with no review: nothing is scheduled, and it never shows as due.
  expect(await rate('3001', 'easy', '2026-12-01', false)).toBeNull();
  now = new Date('2027-03-01T09:00:00Z');
  expect((await call('GET', '/api/dashboard', undefined, host)).json().dueReviews).toEqual([]);
  // A later struggle puts it back on the ladder; a clean run then climbs 3, 7 and 14 days.
  now = new Date('2027-04-10T09:00:00Z');
  expect(await rate('3002', 'struggled', '2027-03-01')).toBe('2027-03-02');
  expect(await rate('3003', 'easy', '2027-03-02', true)).toBe('2027-03-05');
  expect(await rate('3004', 'easy', '2027-03-05', true)).toBe('2027-03-12');
  expect(await rate('3005', 'easy', '2027-03-12', true)).toBe('2027-03-26');
  // The ladder is done, but asking for it again brings it back once more.
  expect(await rate('3006', 'easy', '2027-03-26', true)).toBe('2027-04-09');
  // Without asking, the finished ladder ends the reviews.
  expect(await rate('3007', 'easy', '2027-04-09')).toBeNull();
});

it('ticks off a planned question solved on LeetCode, and refuses a problem open in the app', async () => {
  const tag = (await call('POST', '/api/tags', { name: 'Arrays & Hashing' }, host)).json();
  const add = async (slug: string) =>
    (
      await call(
        'POST',
        '/api/problems',
        {
          title: slug,
          url: `https://leetcode.com/problems/${slug}/`,
          difficulty: 'Easy',
          tags: [{ tagId: tag.id }],
        },
        host,
      )
    ).json() as { id: string };
  await add('planned-a');
  const open = await add('planned-b');
  const plan = (await call('POST', '/api/daily-plan/ensure', {}, host)).json();
  const item = plan.items.find((i: { title: string }) => i.title === 'planned-a');
  const captured = await call(
    'POST',
    '/api/capture',
    submission('2001', 'ok', '2026-12-01T08:00:00Z', { slug: 'planned-a', title: 'planned-a' }),
  );
  expect(captured.json()).toMatchObject({ duplicate: false, nextReviewDate: '2026-12-04' });
  const after = (await call('POST', '/api/daily-plan/ensure', {}, host)).json();
  expect(after.items.find((i: { id: string }) => i.id === item.id)).toMatchObject({
    status: 'completed',
    attemptId: captured.json().attemptId,
  });

  await call('POST', '/api/attempts', { problemId: open.id, context: 'targeted' }, host);
  const before = readTables(app.tutorJobs.db);
  const refused = await call(
    'POST',
    '/api/capture',
    submission('2002', 'ok', '2026-12-01T08:30:00Z', { slug: 'planned-b', title: 'planned-b' }),
  );
  expect(refused.statusCode).toBe(409);
  expect(readTables(app.tutorJobs.db)).toEqual(before);
});

it('lets the extension credential save a capture and nothing else', async () => {
  expect((await call('GET', '/api/capture')).json()).toEqual({ app: 'BloomCode' });
  // The credential reaches no other route, and cannot read itself back.
  for (const [method, url] of [
    ['GET', '/api/settings'],
    ['GET', '/api/attempts'],
    ['GET', '/api/capture/token'],
    ['POST', '/api/backup'],
    ['PATCH', '/api/settings'],
  ] as const)
    expect((await call(method, url, method === 'GET' ? undefined : {})).statusCode).toBe(403);
  // Another origin is refused even with the credential; an extension origin without it too.
  const body = submission('3001', 'ok', '2026-12-01T08:00:00Z');
  expect(
    (await call('POST', '/api/capture', body, { origin: 'https://leetcode.com' })).statusCode,
  ).toBe(403);
  expect(
    (await call('POST', '/api/capture', body, { authorization: 'Bearer wrong' })).statusCode,
  ).toBe(403);
  expect((await call('POST', '/api/capture', body, { authorization: undefined })).statusCode).toBe(
    403,
  );
  expect(
    (await call('GET', '/api/settings', undefined, { ...host, origin: EXTENSION })).statusCode,
  ).toBe(403);
  expect(readTables(app.tutorJobs.db).attempts).toEqual([]);
  // Settings shows it for pasting into the extension.
  expect((await call('GET', '/api/capture/token', undefined, host)).json()).toEqual({
    token: scoped,
  });
  // A submission from the future is not a real one.
  expect(
    (await call('POST', '/api/capture', submission('3002', 'ok', '2026-12-03T08:00:00Z')))
      .statusCode,
  ).toBe(400);
});
