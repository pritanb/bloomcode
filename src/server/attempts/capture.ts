// Attempts captured from LeetCode by the browser extension: an accepted submission plus the
// learner's one-click rating. Each becomes a completed attempt on the review ladder.
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type Db, insert, maybe, transaction, update } from '../db/db.js';
import { ApiError, conflict } from '../db/errors.js';
import { readSettings } from '../db/settings.js';
import { addProblem, name } from '../catalogue/problem-model.js';
import { completeAssignment, findPlan } from '../plans/plan-model.js';
import { applyAutoScore } from '../scoring/auto-score.js';
import { getAttempt, seconds, studyDate } from './attempt-model.js';
import { addDays, reviewTargets, scheduleNext, updateTarget } from './review-schedule.js';

/** What each rating records as the help used; the extension shows the same wording. */
const HELP = { struggled: 'major', ok: 'small', easy: 'none' } as const;
/** LeetCode's language names for the ones the practice workspace highlights. */
const LANGUAGES: Record<string, string> = {
  python: 'python',
  python3: 'python',
  java: 'java',
  javascript: 'javascript',
  typescript: 'typescript',
  cpp: 'cpp',
  golang: 'go',
};
const capture = z
  .object({
    submissionId: z.string().regex(/^\d{1,20}$/),
    slug: z
      .string()
      .max(200)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    title: name,
    difficulty: z.enum(['Easy', 'Medium', 'Hard']).nullable().optional(),
    topics: z.array(name).max(30).optional(),
    language: z.string().min(1).max(80),
    code: z.string().max(1000000),
    submittedAt: z.iso.datetime({ offset: true }),
    rating: z.enum(['struggled', 'ok', 'easy']),
    confidence: z.number().int().min(1).max(5).nullable().optional(),
    notes: z.string().max(100000).optional(),
    /** The time on LeetCode's timer, when the learner ran it or typed one in. */
    activeSeconds: seconds.optional(),
    /** The learner's own word on whether the problem comes back; left out, the ladder decides. */
    review: z.boolean().optional(),
  })
  .strict();

export function registerCapture(
  app: FastifyInstance,
  db: Db,
  clock: () => Date,
  captureToken: string,
) {
  // The extension's connection test.
  app.get('/api/capture', () => ({ app: 'BloomCode' }));
  // Shown in Settings to paste into the extension. The capture credential cannot read it.
  app.get('/api/capture/token', () => ({ token: captureToken }));
  app.post('/api/capture', (req) => {
    const b = capture.parse(req.body);
    const submitted = new Date(b.submittedAt);
    if (submitted.getTime() > clock().getTime() + 300000)
      throw new ApiError(400, 'VALIDATION', 'The submission time is in the future');
    return transaction(db, () => {
      const sourceKey = `leetcode-submission:${b.submissionId}`;
      const saved = maybe<{ id: string }>(
        db,
        'SELECT id FROM attempts WHERE sourceKey = ?',
        sourceKey,
      );
      const result = (attemptId: string, duplicate: boolean) => {
        const a = getAttempt(db, attemptId);
        const [target] = reviewTargets(db, 'WHERE r.problemId = ?', a.problemId);
        return {
          attemptId,
          duplicate,
          title: a.problem.title,
          nextReviewDate: target?.effectiveDate ?? null,
        };
      };
      // Rating the same submission twice changes nothing.
      if (saved) return result(saved.id, true);
      const p = addProblem(db, {
        title: b.title,
        url: `https://leetcode.com/problems/${b.slug}/`,
        difficulty: b.difficulty,
        leetcodeTopics: b.topics,
      });
      if (maybe(db, "SELECT 1 FROM attempts WHERE problemId = ? AND status != 'completed'", p.id))
        throw conflict('This problem has an attempt open in BloomCode. Finish it there.');
      const seen =
        p.exposed ||
        p.legacyCompleted ||
        !!maybe(db, "SELECT 1 FROM attempts WHERE problemId = ? AND status = 'completed'", p.id);
      const at = submitted.toISOString();
      const day = studyDate(submitted, readSettings(db).timezone);
      const id = randomUUID();
      insert(db, 'attempts', {
        id,
        problemId: p.id,
        // Practised with the topic known, so never unseen evidence.
        context: seen ? 'review' : 'targeted',
        evidence: seen ? 'retention' : 'near_transfer',
        status: 'completed',
        version: 1,
        language: LANGUAGES[b.language] ?? 'other',
        code: b.code,
        outcome: 'solved',
        help: HELP[b.rating],
        confidence: b.confidence ?? null,
        notes: b.notes ?? '',
        // Unknown unless the card passed a time on: the extension sees the submission, not
        // the work before it.
        activeSeconds: b.activeSeconds ?? null,
        startedAt: at,
        finishedAt: at,
        studyDate: day,
        sourceKey,
      });
      update(db, 'problems', p.id, { exposed: true });
      // `review: false` ends this problem's reviews until a later attempt needs help again.
      let target =
        b.review === false
          ? updateTarget(db, p.id, null, 'retired', { action: 'none' })
          : scheduleNext(db, getAttempt(db, id));
      // Asked for again where the ladder has no step left: one more 14-day review.
      if (b.review && target.effectiveDate === null)
        target = scheduleNext(db, getAttempt(db, id), {
          action: 'manual',
          date: addDays(day, 14),
        });
      update(db, 'attempts', id, { nextReviewDate: target.effectiveDate });
      // A question from that day's plan, solved on LeetCode, is done on the plan too.
      const plan = findPlan(db, day, readSettings(db).timezone);
      const item =
        plan &&
        maybe<{ id: string }>(
          db,
          `SELECT id FROM plan_items WHERE planId = ? AND problemId = ? AND attemptId IS NULL
           AND status IN ('active', 'queued', 'optional') ORDER BY position LIMIT 1`,
          plan.id,
          p.id,
        );
      if (item) {
        update(db, 'attempts', id, { planItemId: item.id });
        completeAssignment(db, getAttempt(db, id));
      }
      applyAutoScore(db, getAttempt(db, id), clock);
      return result(id, false);
    });
  });
}
