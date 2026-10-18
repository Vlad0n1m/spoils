import { sql } from "drizzle-orm";
import {
  AUTOSELL,
  BASE,
  RES_PLAN,
  RESOURCE_KEYS,
  RESOURCE_NAME,
  costScaleChangeDeny,
  parseReleasedParam,
  releaseChanges,
  releasedResourcesAt,
} from "@extract/shared";
import { adminAudit, economyParamLog } from "../../db/schema";
import { PARAM, mintMultParam, setParam } from "../economy/params";
import { seasonStartOf } from "../guild/base";
import type { Db } from "../inventory/db";
import { seasonNow, type SeasonInfo } from "../season/config";
import type {
  AdminAuditEntry,
  AdminParam,
  AdminParamSetBody,
  AdminParamSetResult,
  AdminParamsDto,
  AdminReadOnlyParam,
  AdminReleasedDto,
  AdminReleasedSetBody,
  AdminReleasedSetResult,
  AdminUser,
} from "./types";

/**
 * Stop-cranes (docs/ALPHA_PLAN.md B7) over the economy_params rows that the live code reads. No new
 * money numbers: the range is the one the code already enforces (AUTOSELL.MIN..MAX of the daily
 * regulator) and the pause is a 0/1 switch (market_paused: P2P list / buy). Loot v2 (WP-3): the
 * pool's k and the kit sale pause are gone with the pool and the kit; the regulator's mint_mult_t<N>
 * is read-only here (HW §10.15: no manual edit).
 * Every change runs in one transaction with an admin_audit row (who, when, old → new, note) and
 * is refused when the value moved since the admin looked at it (`expected`).
 * WP-12 (GS §4.2, B-1, B-3): the guild base's price multiplier base_cost_scale (both ways before the
 * season starts, only down from the start) and the resource release switch released_resources (its own
 * JSON editor, setReleasedResources); every edit of either is public in economy_param_log ("Economy
 * changes" on /economy and /season).
 */

interface ParamSpec {
  key: string;
  label: string;
  help: string;
  kind: "number" | "int";
  min: number;
  max: number;
  step: number;
  /** Same default as lib/economy/params.ts DEFAULTS (asserted by admin.test.ts). */
  def: number;
  quick: Array<{ label: string; value: number }>;
  /** A public economy parameter: a hand edit also goes to economy_param_log (reason 'manual'). */
  publicLog?: boolean;
  /** Refuses a change the rules forbid (the message), null = allowed. */
  guard?: (from: number, to: number, now: number, season: SeasonInfo) => string | null;
}

export const EDITABLE_PARAMS: readonly ParamSpec[] = [
  {
    key: PARAM.AUTOSELL_MULT,
    label: "Множитель автопродажи хлама",
    help:
      "CR за хлам при выходе = цена хлама × множитель. Читают расчёт выхода (applyExit), вход на карту и открытие карты " +
      `(сервер показывает цены), склад и /economy. Крон economy-daily раз в сутки сдвигает его на ±${Math.round(AUTOSELL.STEP * 100)} % от текущего значения ` +
      `в пределах ${AUTOSELL.MIN}–${AUTOSELL.MAX}, если ветеранов не меньше ${AUTOSELL.MIN_SAMPLE}.`,
    kind: "number",
    min: AUTOSELL.MIN,
    max: AUTOSELL.MAX,
    step: 0.01,
    def: 1,
    quick: [
      { label: `Минимум (${AUTOSELL.MIN})`, value: AUTOSELL.MIN },
      { label: "По умолчанию (1)", value: 1 },
    ],
    publicLog: true,
  },
  {
    key: PARAM.MARKET_PAUSED,
    label: "Пауза рынка (0 — работает, 1 — пауза)",
    help:
      "1: рынок игроков не принимает новые лоты и ничего не продаёт — выставление и покупка отвечают 503 market_paused " +
      "с сообщением игроку, деньги не списываются. Снять свой лот можно и во время паузы. Торговцы за CR работают как обычно.",
    kind: "int",
    min: 0,
    max: 1,
    step: 1,
    def: 0,
    quick: [
      { label: "Пауза (1)", value: 1 },
      { label: "Рынок работает (0)", value: 0 },
    ],
  },
  {
    key: PARAM.BASE_COST_SCALE,
    label: "Множитель цен базы гильдии",
    help:
      "Цена шага апгрейда базы и требования шлюзов (GS §4.2, B-1, B-3) × множитель, шлюз всегда не дороже шага. До старта " +
      "сезона — в обе стороны по econ-sim (WP-18), после старта — только вниз. Каждое изменение публично: журнал «Economy " +
      "changes» на /economy и /season. Читают вкладка Base и апгрейд.",
    kind: "number",
    min: BASE.COST_SCALE_EDIT_RANGE[0],
    max: BASE.COST_SCALE_EDIT_RANGE[1],
    step: 0.01,
    def: BASE.COST_SCALE_DEFAULT,
    quick: [{ label: `По умолчанию (${BASE.COST_SCALE_DEFAULT})`, value: BASE.COST_SCALE_DEFAULT }],
    publicLog: true,
    guard: (from, to, now, season) =>
      costScaleChangeDeny({ from, to, seasonStartsAt: seasonStartOf(season), now }) === "only_down"
        ? "После старта сезона множитель цен базы только снижается (GS §4.2)."
        : null,
  },
  {
    key: PARAM.EVENT_DENSITY,
    label: "Плотность ивентов мира (0…2)",
    help:
      "× шанс ресурсного ивента и × часовой бюджет BP планировщика (HW §9.2, RES_PLAN.DENSITY). Действует со следующего часа " +
      "планирования; каждое изменение публично (журнал «Economy changes» на /economy и /season). 0 — новых ивентов нет.",
    kind: "number",
    min: RES_PLAN.DENSITY.MIN,
    max: RES_PLAN.DENSITY.MAX,
    step: 0.1,
    def: RES_PLAN.DENSITY.DEFAULT,
    quick: [
      { label: `По умолчанию (${RES_PLAN.DENSITY.DEFAULT})`, value: RES_PLAN.DENSITY.DEFAULT },
      { label: "Без ивентов (0)", value: 0 },
    ],
    publicLog: true,
  },
];

/** Shown read-only: internal state, or a knob the live World v6 code does not read. */
const MINT_NOTE =
  "Множитель бюджета торгуемого (лут v2, HW §10.15): двигает только economy-daily по M/D за 7 дней, каждый шаг — в economy_param_log. Ручной правки нет.";
const POOL_GONE = "Пул потерянного закрыт лутом v2 (миграция 033): не читается.";
const READ_ONLY_NOTES: Record<string, string> = {
  [PARAM.DAILY_RAN_ON]: "UTC-день последнего запуска economy-daily (регулятор запускается раз в сутки).",
  [mintMultParam(1)]: MINT_NOTE,
  [mintMultParam(2)]: `${MINT_NOTE} Steppe считается комнатой T2.`,
  [mintMultParam(3)]: MINT_NOTE,
  [mintMultParam(4)]: MINT_NOTE,
  tax_acc: POOL_GONE,
  pool_risk_k: POOL_GONE,
  pool_min_reserve: POOL_GONE,
  pool_max_per_match: POOL_GONE,
  kit_sale_paused: "Платный стартовый набор за SOL убран лутом v2: не читается.",
  seeded_at: "Засев пула и NPC-лотов убран лутом v2: не читается.",
};
const GS_BOOT_PREFIX = "gs_boot:";

type Row = { key: string; value: unknown; updated_at: Date | string };

function ms(v: Date | string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const t = (v instanceof Date ? v : new Date(v)).getTime();
  return Number.isFinite(t) ? t : null;
}

function effective(spec: ParamSpec, stored: unknown): number {
  return typeof stored === "number" && Number.isFinite(stored) ? stored : spec.def;
}

function toParam(spec: ParamSpec, row: Row | undefined): AdminParam {
  return {
    key: spec.key,
    label: spec.label,
    help: spec.help,
    kind: spec.kind,
    min: spec.min,
    max: spec.max,
    step: spec.step,
    def: spec.def,
    value: effective(spec, row?.value),
    stored: !!row,
    updatedAt: ms(row?.updated_at),
    quick: spec.quick,
  };
}

function toAudit(r: {
  id: number | string;
  at: Date | string;
  admin_nickname: string;
  action: string;
  target: string;
  old_value: unknown;
  new_value: unknown;
  note: string | null;
}): AdminAuditEntry {
  return {
    id: Number(r.id),
    at: ms(r.at) ?? 0,
    admin: r.admin_nickname,
    action: r.action,
    target: r.target,
    oldValue: r.old_value,
    newValue: r.new_value,
    note: r.note,
  };
}

/** Latest admin_audit rows, newest first (admin_audit_at_idx, bounded). */
export async function listAudit(db: Pick<Db, "execute">, limit = 50): Promise<AdminAuditEntry[]> {
  const n = Math.max(1, Math.min(200, Math.floor(limit)));
  const r = await db.execute<Parameters<typeof toAudit>[0]>(sql`
    select id, at, admin_nickname, action, target, old_value, new_value, note
    from admin_audit order by at desc, id desc limit ${n}`);
  return r.rows.map(toAudit);
}

/** Every economy_params row: editable stop-cranes, the read-only rest, and the audit tail. */
export async function readAdminParams(db: Pick<Db, "execute">): Promise<AdminParamsDto> {
  const [rows, audit] = await Promise.all([
    db.execute<Row>(sql`select key, value, updated_at from economy_params order by key limit 500`),
    listAudit(db),
  ]);
  const byKey = new Map(rows.rows.map((r) => [r.key, r]));
  const params = EDITABLE_PARAMS.map((s) => toParam(s, byKey.get(s.key)));
  const editable = new Set([...EDITABLE_PARAMS.map((s) => s.key), PARAM.RELEASED_RESOURCES]);
  const readOnly: AdminReadOnlyParam[] = [];
  for (const r of rows.rows) {
    if (editable.has(r.key)) continue;
    const note =
      READ_ONLY_NOTES[r.key] ??
      (r.key.startsWith(GS_BOOT_PREFIX) ? "Последний запуск игрового сервера (для возврата вещей после перезапуска)." : "Не используется админкой.");
    readOnly.push({ key: r.key, note, value: r.value, updatedAt: ms(r.updated_at) });
  }
  return { params, readOnly, audit, released: releasedDto(byKey.get(PARAM.RELEASED_RESOURCES), await seasonNow(db)) };
}

// ---------------------------------------------------------------------------- released_resources (WP-12, B-1)

/** The released_resources row as the editor shows it: the stored JSON and the release time it gives each resource. */
function releasedDto(row: Row | undefined, season: SeasonInfo): AdminReleasedDto {
  const value = row ? row.value : null;
  const at = releasedResourcesAt(value, seasonStartOf(season));
  return {
    value,
    stored: !!row,
    updatedAt: ms(row?.updated_at),
    effective: RESOURCE_KEYS.map((r) => ({ resource: r, name: RESOURCE_NAME[r], at: at[r] ?? null })),
  };
}

/** Keys sorted at every level, so two readings of one jsonb value compare equal. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Validates a POST /api/admin/params/released body (`value` may be null: the schedule). */
export function parseReleasedSetBody(raw: unknown): AdminReleasedSetBody | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  if (!("value" in b) || !("expected" in b)) return null;
  if (b.note !== undefined && b.note !== null && typeof b.note !== "string") return null;
  const note = typeof b.note === "string" ? b.note.trim().slice(0, 500) : "";
  return { value: b.value, expected: b.expected, ...(note ? { note } : {}) };
}

/**
 * Sets economy_params.released_resources (B-1: which resources count for the base's gates, and from when;
 * HW §9.1 phases). Strictly parsed (parseReleasedParam), refused when the stored value moved since the admin
 * looked at it, and public: one economy_param_log line per resource whose release time changed
 * (`release_<resource>`, ms or null = held back, reason 'release') plus the admin_audit row, in one transaction.
 */
export async function setReleasedResources(
  db: Db,
  admin: AdminUser,
  body: AdminReleasedSetBody,
  now = new Date(),
  seasonIn?: SeasonInfo,
): Promise<AdminReleasedSetResult> {
  const season = seasonIn ?? (await seasonNow(db));
  const parsed = parseReleasedParam(body.value);
  if (!parsed) {
    return {
      ok: false,
      error: "bad_value",
      message: `Нужно null (график фаз), список ресурсов или объект «ресурс → время ISO». Ресурсы: ${RESOURCE_KEYS.join(", ")}.`,
    };
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`insert into economy_params (key, value) values (${PARAM.RELEASED_RESOURCES}, 'null'::jsonb) on conflict (key) do nothing`);
    const cur = await tx.execute<Row>(sql`select key, value, updated_at from economy_params where key = ${PARAM.RELEASED_RESOURCES} for update`);
    const before = cur.rows[0]?.value ?? null;
    if (canonical(before) !== canonical(body.expected)) {
      return { ok: false as const, error: "stale" as const, message: "Значение уже изменилось. Обновите страницу.", current: before };
    }
    const start = seasonStartOf(season);
    const changes = releaseChanges(releasedResourcesAt(before, start), releasedResourcesAt(parsed.value, start));
    await tx.execute(sql`
      update economy_params set value = ${JSON.stringify(parsed.value)}::jsonb, updated_at = ${now} where key = ${PARAM.RELEASED_RESOURCES}`);
    for (const c of changes) {
      await tx.execute(sql`
        insert into economy_param_log (key, from_value, to_value, reason, data, at)
        values (${`release_${c.resource}`}, ${JSON.stringify(c.from)}::jsonb, ${JSON.stringify(c.to)}::jsonb, 'release', '{}'::jsonb, ${now})`);
    }
    const ins = await tx
      .insert(adminAudit)
      .values({
        adminId: admin.id,
        adminNickname: admin.nickname,
        action: "param_set",
        target: PARAM.RELEASED_RESOURCES,
        oldValue: before,
        newValue: parsed.value,
        note: body.note ?? null,
        at: now,
      })
      .returning();
    const a = ins[0]!;
    return {
      ok: true as const,
      released: releasedDto({ key: PARAM.RELEASED_RESOURCES, value: parsed.value, updated_at: now }, season),
      changed: changes.length,
      audit: toAudit({
        id: a.id,
        at: a.at,
        admin_nickname: a.adminNickname,
        action: a.action,
        target: a.target,
        old_value: a.oldValue,
        new_value: a.newValue,
        note: a.note,
      }),
    };
  });
}

/** Validates a POST body. Null when it is not even shaped like AdminParamSetBody. */
export function parseParamSetBody(raw: unknown): AdminParamSetBody | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  if (typeof b.key !== "string" || b.key.length > 64) return null;
  if (typeof b.value !== "number" || !Number.isFinite(b.value)) return null;
  if (typeof b.expected !== "number" || !Number.isFinite(b.expected)) return null;
  if (b.note !== undefined && b.note !== null && typeof b.note !== "string") return null;
  const note = typeof b.note === "string" ? b.note.trim().slice(0, 500) : "";
  return { key: b.key, value: b.value, expected: b.expected, ...(note ? { note } : {}) };
}

/** Rounds to the spec's precision (4 decimals like the regulator; integers for "int"). */
function normalize(spec: ParamSpec, v: number): number {
  return spec.kind === "int" ? v : Math.round(v * 10_000) / 10_000;
}

/**
 * Sets one stop-crane. In one transaction: the economy-daily advisory lock (so the regulator never
 * computes from a value replaced under it), the row lock, the `expected` check, the write and the
 * admin_audit row. Returns the new state, or why nothing changed.
 */
export async function setAdminParam(db: Db, admin: AdminUser, body: AdminParamSetBody, now = new Date()): Promise<AdminParamSetResult> {
  const spec = EDITABLE_PARAMS.find((s) => s.key === body.key);
  if (!spec) return { ok: false, error: "unknown_param", message: "Этот параметр нельзя менять из админки." };
  const value = normalize(spec, body.value);
  if (spec.kind === "int" && !Number.isInteger(body.value)) {
    return { ok: false, error: "out_of_range", message: "Нужно целое число." };
  }
  if (value < spec.min || value > spec.max) {
    return { ok: false, error: "out_of_range", message: `Допустимо от ${spec.min} до ${spec.max}.` };
  }

  return db.transaction(async (tx) => {
    if (spec.key === PARAM.AUTOSELL_MULT) await tx.execute(sql`select pg_advisory_xact_lock(hashtext('economy-daily'))`);
    const cur = await tx.execute<Row>(sql`select key, value, updated_at from economy_params where key = ${spec.key} for update`);
    const before = effective(spec, cur.rows[0]?.value);
    if (before !== body.expected) {
      return {
        ok: false as const,
        error: "stale" as const,
        message: `Значение уже изменилось: сейчас ${before}. Обновите страницу.`,
        current: before,
      };
    }
    const denied = spec.guard ? spec.guard(before, value, now.getTime(), await seasonNow(tx, now.getTime())) : null;
    if (denied) return { ok: false as const, error: "only_down" as const, message: denied, current: before };
    await setParam(tx, spec.key, value);
    // A public economy parameter (the junk autosell multiplier, the guild base's price multiplier) changed by hand
    // goes to the public "Economy changes" journal too (HW §10.15: an emergency edit is public, reason 'manual').
    if (spec.publicLog && value !== before) {
      await tx.insert(economyParamLog).values({ key: spec.key, fromValue: before, toValue: value, reason: "manual", data: {}, at: now });
    }
    const ins = await tx
      .insert(adminAudit)
      .values({
        adminId: admin.id,
        adminNickname: admin.nickname,
        action: "param_set",
        target: spec.key,
        oldValue: before,
        newValue: value,
        note: body.note ?? null,
        at: now,
      })
      .returning();
    const a = ins[0]!;
    const row: Row = { key: spec.key, value, updated_at: now };
    return {
      ok: true as const,
      param: toParam(spec, row),
      audit: toAudit({
        id: a.id,
        at: a.at,
        admin_nickname: a.adminNickname,
        action: a.action,
        target: a.target,
        old_value: a.oldValue,
        new_value: a.newValue,
        note: a.note,
      }),
    };
  });
}
