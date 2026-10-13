/**
 * Pure aggregation helpers of /admin/gameplay, /admin/players and /admin/feedback (unit-tested in
 * buckets.test.ts without a DB): histogram buckets, the hour × weekday load grid, killer groups,
 * level bands, the activity calendar and survey tallies.
 */

export interface Bucket {
  label: string;
  /** Inclusive lower bound. */
  lo: number;
  /** Exclusive upper bound (Infinity for the last). */
  hi: number;
}

/** Time on the map before an exit (on_map_ms), for the time-to-death distribution. */
export const ON_MAP_BUCKETS: readonly Bucket[] = [
  { label: "< 30 с", lo: 0, hi: 30_000 },
  { label: "30–60 с", lo: 30_000, hi: 60_000 },
  { label: "1–2 мин", lo: 60_000, hi: 120_000 },
  { label: "2–5 мин", lo: 120_000, hi: 300_000 },
  { label: "5–10 мин", lo: 300_000, hi: 600_000 },
  { label: "10–20 мин", lo: 600_000, hi: 1_200_000 },
  { label: "20+ мин", lo: 1_200_000, hi: Infinity },
];

/** NPC kills of one exit (raid_exits.npc_kills). */
export const NPC_KILL_BUCKETS: readonly Bucket[] = [
  { label: "0", lo: 0, hi: 1 },
  { label: "1", lo: 1, hi: 2 },
  { label: "2", lo: 2, hi: 3 },
  { label: "3–5", lo: 3, hi: 6 },
  { label: "6–10", lo: 6, hi: 11 },
  { label: "11+", lo: 11, hi: Infinity },
];

/** Shard entries in one shard-cycle (occupancy). */
export const SHARD_FILL_BUCKETS: readonly Bucket[] = [
  { label: "пусто", lo: 0, hi: 1 },
  { label: "1", lo: 1, hi: 2 },
  { label: "2–3", lo: 2, hi: 4 },
  { label: "4–7", lo: 4, hi: 8 },
  { label: "8–15", lo: 8, hi: 16 },
  { label: "16+", lo: 16, hi: Infinity },
];

/** Counts per bucket from (value, count) rows; negatives go to the first bucket. */
export function bucketize(buckets: readonly Bucket[], rows: Array<{ v: number; n: number }>): Array<{ label: string; value: number }> {
  const out = buckets.map((b) => ({ label: b.label, value: 0 }));
  for (const r of rows) {
    const v = Math.max(0, Number(r.v) || 0);
    const i = buckets.findIndex((b) => v >= b.lo && v < b.hi);
    out[i < 0 ? buckets.length - 1 : i]!.value += Number(r.n) || 0;
  }
  return out;
}

/** Postgres isodow (1 = Monday … 7 = Sunday) labels, the heatmap's row order. */
export const WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"] as const;

/** 7 × 24 grid [weekday 0 = Monday][UTC hour] from (isodow, hour, n) rows; out-of-range rows are dropped. */
export function heatGrid(rows: Array<{ dow: number; hour: number; n: number }>): number[][] {
  const g = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  for (const r of rows) {
    const d = Number(r.dow) - 1;
    const h = Number(r.hour);
    if (!Number.isInteger(d) || !Number.isInteger(h) || d < 0 || d > 6 || h < 0 || h > 23) continue;
    g[d]![h]! += Number(r.n) || 0;
  }
  return g;
}

/** Who killed a player, from PlayerExitReport.killedByRole (NPC_ROLE: 0 human, 1 boss, 2 guard, 3 marauder). */
export type KillerGroup = "human" | "boss" | "guard" | "marauder" | "unknown";

export const KILLER_GROUP_LABEL: Record<KillerGroup, string> = {
  human: "Игроки",
  boss: "Боссы",
  guard: "Охрана боссов",
  marauder: "Мародёры",
  unknown: "Нет данных (старые отчёты)",
};

export function killerGroup(role: number | string | null | undefined, name: string | null | undefined): KillerGroup {
  if (role === null || role === undefined || role === "") return name ? "human" : "unknown";
  switch (Number(role)) {
    case 0:
      return name ? "human" : "unknown";
    case 1:
      return "boss";
    case 2:
      return "guard";
    case 3:
      return "marauder";
    default:
      return "unknown";
  }
}

/** Level bands for the extract rate by level (PlayerExitReport.level; guests report 0). */
export function levelBand(level: number): string {
  const l = Math.max(0, Math.floor(Number(level) || 0));
  if (l === 0) return "гость (0)";
  if (l <= 3) return String(l);
  if (l <= 5) return "4–5";
  if (l <= 9) return "6–9";
  if (l <= 14) return "10–14";
  return "15+";
}

const BAND_ORDER = ["гость (0)", "1", "2", "3", "4–5", "6–9", "10–14", "15+"];

export interface LevelRateRow {
  band: string;
  extract: number;
  dead: number;
  mia: number;
  total: number;
  /** extract / total, 0..1 (0 when total is 0). */
  rate: number;
}

/** Exit counts by level band, in band order, from (level, exit, n) rows. */
export function extractRateByLevel(rows: Array<{ level: number; exit: string; n: number }>): LevelRateRow[] {
  const m = new Map<string, LevelRateRow>();
  for (const r of rows) {
    const band = levelBand(r.level);
    const x = m.get(band) ?? { band, extract: 0, dead: 0, mia: 0, total: 0, rate: 0 };
    const n = Number(r.n) || 0;
    if (r.exit === "extract") x.extract += n;
    else if (r.exit === "dead") x.dead += n;
    else x.mia += n; // mia and legacy timeout: left on the map at the wipe
    x.total += n;
    m.set(band, x);
  }
  return BAND_ORDER.filter((b) => m.has(b)).map((b) => {
    const x = m.get(b)!;
    return { ...x, rate: x.total ? x.extract / x.total : 0 };
  });
}

/** "7xKX…Hq3m": a wallet without the middle (enough to recognise it, nothing more). */
export function shortWallet(pk: string | null | undefined): string | null {
  if (!pk) return null;
  return pk.length <= 10 ? pk : `${pk.slice(0, 4)}…${pk.slice(-4)}`;
}

/**
 * Activity calendar: whole Monday-based weeks covering [firstDay, lastDay] (YYYY-MM-DD, UTC); each
 * cell is a day key with its count, or null outside the range. Columns = weeks, rows = Mon..Sun.
 */
export function calendarWeeks(firstDay: string, lastDay: string, counts: Map<string, number>): Array<Array<{ day: string; n: number } | null>> {
  const DAY = 86_400_000;
  const a = Date.parse(`${firstDay}T00:00:00Z`);
  const b = Date.parse(`${lastDay}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return [];
  const isoDow = (ms: number) => ((new Date(ms).getUTCDay() + 6) % 7); // 0 = Monday
  const start = a - isoDow(a) * DAY;
  const weeks: Array<Array<{ day: string; n: number } | null>> = [];
  for (let w = start; w <= b; w += 7 * DAY) {
    const col: Array<{ day: string; n: number } | null> = [];
    for (let i = 0; i < 7; i++) {
      const ms = w + i * DAY;
      if (ms < a || ms > b) col.push(null);
      else {
        const day = new Date(ms).toISOString().slice(0, 10);
        col.push({ day, n: counts.get(day) ?? 0 });
      }
    }
    weeks.push(col);
  }
  return weeks;
}

export interface SurveyTally {
  id: string;
  text: string;
  /** Choice → answers (in the question's order); empty for free-text questions. */
  choices: Array<{ choice: string; n: number }>;
  /** Answer sets that answered this question. */
  answered: number;
}

/** Per-question choice counts of alpha_survey answer sets (unknown choices are ignored). */
export function tallySurvey(
  questions: ReadonlyArray<{ id: string; text: string; choices: readonly string[] }>,
  answers: Array<Record<string, string>>,
): SurveyTally[] {
  return questions.map((q) => {
    const counts = new Map(q.choices.map((c) => [c, 0]));
    let answered = 0;
    for (const a of answers) {
      const v = a?.[q.id];
      if (typeof v !== "string" || !v.trim()) continue;
      if (q.choices.length === 0) {
        answered++;
        continue;
      }
      if (!counts.has(v)) continue;
      counts.set(v, counts.get(v)! + 1);
      answered++;
    }
    return { id: q.id, text: q.text, choices: q.choices.map((c) => ({ choice: c, n: counts.get(c) ?? 0 })), answered };
  });
}
