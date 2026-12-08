// Review scheduling: when a problem should come back, and the stored review target.
import { randomUUID } from 'node:crypto';
import type { DueReview, ReviewTarget } from '../../shared/contracts.js';
import { type Db, insert, many, update } from '../db/db.js';
import { ApiError } from '../db/errors.js';
import { problemRating } from '../topics/ratings.js';
import type { AttemptRecord } from './attempt-model.js';
export function addDays(day: string, days: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
/** The review ladder: each step's stage name and the days until the problem comes back. */
const LADDER: [stage: string, days: number][] = [
  ['repair', 1],
  ['reconstruction', 3],
  ['transfer', 7],
  ['mixed', 14],
];
/**
 * Interval rules v2. The same problem comes back on a ladder of 1, 3, 7 and 14 days.
 * A struggle (not solved, or major/solution/unknown help) restarts it at 1 day.
 * A solve with a small hint comes back in 3 days.
 * A solve with no help moves one step up from `prior`, the problem's current stage; a
 * first solve starts at 14 days, and a clean solve at 14 days retires the problem.
 */
export function recommendation(
  a: Pick<AttemptRecord, 'outcome' | 'help' | 'studyDate'>,
  prior?: string | null,
): { date: string | null; stage: string } {
  const struggled = a.outcome !== 'solved' || ['major', 'solution', 'unknown'].includes(a.help);
  const at = LADDER.findIndex(([stage]) => stage === prior);
  const step = struggled ? 0 : a.help === 'small' ? 1 : at < 0 ? LADDER.length - 1 : at + 1;
  const next = prior === 'retired' && !struggled && a.help === 'none' ? undefined : LADDER[step];
  return next
    ? { date: addDays(a.studyDate, next[1]), stage: next[0] }
    : { date: null, stage: 'retired' };
}
/** Review targets with their problem's title. `where` may refer to the target as `r`. */
export function reviewTargets(db: Db, where = '', ...params: string[]): ReviewTarget[] {
  return many<ReviewTarget>(
    db,
    `SELECT r.*, p.title AS problemTitle FROM review_targets r JOIN problems p ON p.id = r.problemId ${where} ORDER BY r.rowid`,
    ...params,
  );
}
export function updateTarget(
  db: Db,
  problemId: string,
  recommendedDate: string | null,
  stage: string,
  choice?: { action: ReviewTarget['action']; date?: string | null },
): ReviewTarget {
  const [prior] = reviewTargets(db, 'WHERE r.problemId = ?', problemId);
  const t = prior
    ? { ...prior, version: prior.version + 1, recommendedDate, stage }
    : {
        id: randomUUID(),
        problemId,
        recommendedDate,
        effectiveDate: recommendedDate,
        action: 'recommended' as ReviewTarget['action'],
        version: 1,
        stage,
      };
  if (choice && choice.action !== 'recommended') {
    if ((choice.action === 'manual' || choice.action === 'snooze') && !choice.date)
      throw new ApiError(400, 'VALIDATION', 'A date is required for this review action');
    t.action = choice.action;
    t.effectiveDate = choice.action === 'none' ? null : choice.date!;
  } else if (t.action === 'recommended') t.effectiveDate = recommendedDate;
  const { id, recommendedDate: rec, effectiveDate, action, version, stage: st } = t;
  if (prior)
    update(db, 'review_targets', id, {
      recommendedDate: rec,
      effectiveDate,
      action,
      version,
      stage: st,
    });
  else
    insert(db, 'review_targets', {
      id,
      problemId,
      recommendedDate: rec,
      effectiveDate,
      action,
      version,
      stage: st,
    });
  return reviewTargets(db, 'WHERE r.id = ?', id)[0]!;
}
/**
 * Move a problem's own review on after an attempt at it. The learner's own choice of date
 * stands; otherwise the ladder decides, and a finished ladder ends the reviews.
 */
export function scheduleNext(
  db: Db,
  a: Pick<AttemptRecord, 'problemId' | 'outcome' | 'help' | 'studyDate'>,
  choice: { action: ReviewTarget['action']; date?: string | null } = { action: 'recommended' },
): ReviewTarget {
  const [prior] = reviewTargets(db, 'WHERE r.problemId = ?', a.problemId);
  const next = recommendation(a, prior?.stage);
  if (prior && choice.action === 'recommended') {
    // A hand-set date that has come due was served by this attempt, and a problem whose
    // reviews had ended was practised again: both go back on the ladder.
    const served =
      ['manual', 'snooze'].includes(prior.action) &&
      prior.effectiveDate !== null &&
      prior.effectiveDate <= a.studyDate;
    const ended = prior.action === 'none' && ['retired', 'covered'].includes(prior.stage);
    if (served || ended) update(db, 'review_targets', prior.id, { action: 'recommended' });
  }
  return updateTarget(
    db,
    a.problemId,
    next.date,
    next.stage,
    next.date === null && choice.action === 'recommended' ? { action: 'none' } : choice,
  );
}
/** Problems whose review has come due, longest overdue first. Each comes back as itself. */
export function dueReviews(db: Db, day: string): DueReview[] {
  return many<{
    id: string;
    problemId: string;
    title: string;
    url: string;
    slug: string;
    difficulty: string | null;
    due: string;
    stage: string;
    lastAttemptAt: string | null;
    attemptId: string | null;
  }>(
    db,
    `SELECT r.id, r.problemId, p.title, p.url, p.slug, p.difficulty, r.effectiveDate AS due, r.stage,
       (SELECT max(coalesce(a.finishedAt, a.startedAt)) FROM attempts a
         WHERE a.problemId = p.id AND a.status = 'completed') AS lastAttemptAt,
       (SELECT a.id FROM attempts a WHERE a.problemId = p.id AND a.status != 'completed') AS attemptId
     FROM review_targets r JOIN problems p ON p.id = r.problemId
     WHERE r.action != 'none' AND r.effectiveDate <= ?
       AND EXISTS (SELECT 1 FROM attempts a WHERE a.problemId = p.id AND a.status = 'completed')
     ORDER BY r.effectiveDate, p.title`,
    day,
  ).map(({ slug, ...r }) => ({
    ...r,
    rating: problemRating(db, { slug, difficulty: r.difficulty }),
  }));
}
