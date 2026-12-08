// Deleting a finished attempt, and taking back what it changed: its topic-score movements,
// its tick on the daily plan and, when it was the problem's latest attempt, its review.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Db, many, maybe, run, update } from '../db/db.js';
import { conflict } from '../db/errors.js';
import { idempotent } from '../db/idempotency.js';
import { bumpPlan } from '../plans/plan-model.js';
import { getTopic } from '../topics/topic-model.js';
import { attempts, checkVersion, getAttempt, version } from './attempt-model.js';

const score = (value: number) => Math.round(Math.min(5, Math.max(1, value)) * 100) / 100;

/**
 * Each topic's score moves back by what the attempt moved it. Later movements on that topic
 * keep their size and shift by the same amount, so the topic's history still adds up.
 */
function takeBackScores(db: Db, attemptId: string) {
  const moved = many<{ topicId: string }>(
    db,
    'SELECT DISTINCT topicId FROM score_decisions WHERE attemptId = ?',
    attemptId,
  );
  for (const { topicId } of moved) {
    let shift = 0;
    for (const d of many<{
      id: string;
      attemptId: string | null;
      oldScore: number;
      newScore: number;
    }>(
      db,
      'SELECT id, attemptId, oldScore, newScore FROM score_decisions WHERE topicId = ? ORDER BY rowid',
      topicId,
    )) {
      if (d.attemptId === attemptId) shift += d.oldScore - d.newScore;
      else if (shift)
        update(db, 'score_decisions', d.id, {
          oldScore: score(d.oldScore + shift),
          newScore: score(d.newScore + shift),
        });
    }
    const t = getTopic(db, topicId);
    if (shift && t.score !== null)
      update(db, 'topics', t.id, { score: score(t.score + shift), version: t.version + 1 });
  }
  // A later decision for the same attempt and topic points at the one it replaced.
  run(db, 'UPDATE score_decisions SET supersedesId = NULL WHERE attemptId = ?', attemptId);
  run(db, 'DELETE FROM score_decisions WHERE attemptId = ?', attemptId);
}

/** Call inside a transaction. */
export function deleteAttempt(db: Db, id: string, expectedVersion: number) {
  const a = getAttempt(db, id);
  checkVersion(a, expectedVersion);
  if (a.status !== 'completed') throw conflict('Cancel an attempt in progress instead');
  const [latest] = attempts(
    db,
    `WHERE a.problemId = ? AND a.status = 'completed'
     ORDER BY coalesce(a.finishedAt, a.startedAt) DESC, a.rowid DESC LIMIT 1`,
    a.problemId,
  );
  takeBackScores(db, a.id);
  // A plan item this attempt ticked off is open again.
  for (const item of many<{ id: string; planId: string }>(
    db,
    'SELECT id, planId FROM plan_items WHERE attemptId = ?',
    a.id,
  )) {
    update(db, 'plan_items', item.id, { attemptId: null, status: 'queued' });
    bumpPlan(db, item.planId);
  }
  run(
    db,
    `DELETE FROM insight_corrections WHERE observationId IN
       (SELECT id FROM insight_observations WHERE attemptId = ?)`,
    a.id,
  );
  for (const table of ['insight_observations', 'insight_jobs', 'attempt_signals', 'attempt_topics'])
    run(db, `DELETE FROM ${table} WHERE attemptId = ?`, a.id);
  run(db, 'DELETE FROM attempts WHERE id = ?', a.id);
  // The review on a problem follows its latest attempt. With that attempt gone, nothing is
  // scheduled; an earlier attempt's review does not come back on its own.
  if (latest?.id === a.id) {
    if (
      maybe(db, "SELECT 1 FROM attempts WHERE problemId = ? AND status = 'completed'", a.problemId)
    )
      run(
        db,
        `UPDATE review_targets SET action = 'none', stage = 'retired', recommendedDate = NULL,
           effectiveDate = NULL, version = version + 1 WHERE problemId = ?`,
        a.problemId,
      );
    else run(db, 'DELETE FROM review_targets WHERE problemId = ?', a.problemId);
  }
  return { deleted: true };
}

export function registerAttemptDelete(app: FastifyInstance, db: Db) {
  app.post<{ Params: { id: string } }>('/api/attempts/:id/delete', (req) => {
    const b = z.object({ version }).strict().parse(req.body);
    return idempotent(db, `delete:${req.params.id}`, req.headers['idempotency-key'], b, () =>
      deleteAttempt(db, req.params.id, b.version),
    );
  });
}
