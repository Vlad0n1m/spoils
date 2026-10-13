import { sql } from "drizzle-orm";
import { ALPHA_SURVEY } from "@extract/shared";
import type { Db } from "../inventory/db";
import { tallySurvey, type SurveyTally } from "./buckets";
import { countedActor, countedActorUnless } from "./exclude";

/**
 * /admin/feedback: every bug report (all statuses, newest first) and the alpha survey (tallies and the
 * answer list). Read-only: bugs are reviewed on /admin/testers. Bug reports are listed whoever sent them
 * (ours are marked); the survey tallies leave our own traffic out unless ?internal=1.
 * Index use: bug_reports_status_idx is (status, created_at), so "all statuses newest first" is a scan +
 * sort of bug_reports, capped at BUG_LIMIT (small table); alpha_survey is one row per player (scan).
 */

export const BUG_LIMIT = 300;

export interface AdminFeedback {
  generatedAt: number;
  internal: boolean;
  bugs: Array<{ id: number; userId: string; nickname: string; text: string; context: string | null; status: string; createdAt: number; reviewedAt: number | null; ours: boolean }>;
  bugCounts: Array<{ status: string; n: number }>;
  survey: {
    total: number;
    tallies: SurveyTally[];
    answers: Array<{ userId: string; nickname: string; at: number; answers: Record<string, string>; ours: boolean }>;
  };
}

const ms = (v: Date | string | null | undefined): number | null => (v ? new Date(v).getTime() : null);

export async function adminFeedback(db: Db, internal: boolean, nowMs = Date.now()): Promise<AdminFeedback> {
  const [bugs, counts, survey] = await Promise.all([
    db.execute<{
      id: number;
      user_id: string;
      nickname: string;
      text: string;
      context: string | null;
      status: string;
      created_at: Date | string;
      reviewed_at: Date | string | null;
      counted: boolean;
    }>(sql`
      select b.id, b.user_id, u.nickname, b.text, b.context, b.status, b.created_at, b.reviewed_at,
        ${countedActor(sql`b.user_id`)} as counted
      from bug_reports b join users u on u.id = b.user_id
      order by b.created_at desc, b.id desc
      limit ${BUG_LIMIT}`),
    db.execute<{ status: string; n: number }>(sql`select status, count(*)::int as n from bug_reports group by 1 order by 1`),
    db.execute<{ user_id: string; nickname: string; at: Date | string; answers: Record<string, string>; counted: boolean }>(sql`
      select s.user_id, u.nickname, s.at, s.answers, ${countedActor(sql`s.user_id`)} as counted
      from alpha_survey s join users u on u.id = s.user_id
      where ${countedActorUnless(internal, sql`s.user_id`)}
      order by s.at desc`),
  ]);
  const answers = survey.rows.map((r) => ({
    userId: r.user_id,
    nickname: r.nickname,
    at: ms(r.at) ?? 0,
    answers: r.answers ?? {},
    ours: !r.counted,
  }));
  return {
    generatedAt: nowMs,
    internal,
    bugs: bugs.rows.map((r) => ({
      id: Number(r.id),
      userId: r.user_id,
      nickname: r.nickname,
      text: r.text,
      context: r.context,
      status: r.status,
      createdAt: ms(r.created_at) ?? 0,
      reviewedAt: ms(r.reviewed_at),
      ours: !r.counted,
    })),
    bugCounts: counts.rows.map((r) => ({ status: r.status, n: Number(r.n) })),
    survey: { total: answers.length, tallies: tallySurvey(ALPHA_SURVEY, answers.map((a) => a.answers)), answers },
  };
}
