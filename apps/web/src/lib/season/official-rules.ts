/**
 * Official Season Rules (GS §7.6; WP-15): the contest terms printed on /season/rules above the points rules, linked
 * from the pass window and the guild founding window. A paid entry (the pass, a guild) and a prize with money value
 * make the season a contest; these terms say who may take part, how prizes are decided and paid, how a disqualification
 * is argued and what is kept to protect it.
 *
 * THE TEXT IS VLAD'S AND THE LAWYER'S (GS §7.6 «[Влад / юрист — до первой выплаты]»): until they sign it off, the block
 * is a DRAFT built from the points of GS §7.6 and the page says so. The code only shows the text, its version and its
 * sha256 (officialRulesView): publishing the final text is replacing `OFFICIAL_RULES` (version, date, sections, contact)
 * here. Numbers that are rules of the book (the appeal window and its length limit, the fingerprint retention) are read
 * from the book.
 *
 * GS §7.6 asks for «окно апелляции 72 ч и контакт»: the contact is the support address the terms and privacy pages
 * already give (`SEASON_CONTACT_EMAIL`, «to be confirmed before launch» there too) until Vlad names another; it is part
 * of the hashed text, so changing it changes the terms' sha256.
 */
import { createHash } from "node:crypto";
import { INTEGRITY, SEASON_RULES, appealLimitLabel, appealWindowLabel } from "@extract/shared";

/** The address for appeals and disputes (the support address of /terms and /privacy; Vlad confirms it). */
export const SEASON_CONTACT_EMAIL = "support@spoils.gg";

export interface OfficialRules {
  /** True until Vlad and the lawyer publish the final text. */
  draft: boolean;
  /** The terms' own version (e.g. "1.0") and publication day (YYYY-MM-DD); null for the draft. */
  version: string | null;
  publishedAt: string | null;
  sections: ReadonlyArray<{ id: string; title: string; body: readonly string[] }>;
  /** GS §7.6: where appeals and disputes go — printed after the sections, with the address as a mail link. */
  contact: { title: string; body: string; email: string };
}

export const OFFICIAL_RULES: OfficialRules = {
  draft: true,
  version: null,
  publishedAt: null,
  sections: [
    {
      id: "eligibility",
      title: "Who can take part",
      body: [
        "You must be 18 or older, or of legal age where you live if that is higher, to buy a season pass, found a guild or receive a prize.",
        "Residents of excluded countries cannot receive prizes. The list of excluded countries is published here before the season starts.",
        "Staff accounts — the team, accounts excluded from analytics and accounts directly linked to them — score no points and receive no prizes.",
      ],
    },
    {
      id: "skill",
      title: "A contest of skill",
      body: [
        "Prizes are decided by the published formula on this page — the guild board, the prize places and the split inside a guild. There is no lottery and no draw.",
        "Points are earned only by playing raids; they cannot be bought. Taxes on a prize are the recipient's.",
      ],
    },
    {
      id: "review",
      title: "Review, disqualification and appeals",
      body: [
        "Before the payout the top guilds are reviewed: detectors, replays and the points journal. Voided points and disqualifications always name the rule they apply (P-, Z-, A- numbers below).",
        `The provisional standings are published for ${appealWindowLabel()} of appeals; a guild leader appeals from the board (${appealLimitLabel().toLowerCase()}), the review answers before the final standings.`,
      ],
    },
    {
      id: "payout",
      title: "Payout",
      body: [
        "Payout wallets are checked against sanctions lists before a payout; a payout stays held until the check passes.",
        "The payout list is public: guild tag, nickname, share and amount; the transaction signatures are published as a separate list, not tied to nicknames.",
      ],
    },
    {
      id: "data",
      title: "What we keep",
      body: [
        `To protect the contest from multi-accounting we keep salted hashes of the network and the device of each session for ${INTEGRITY.MARKS.RETENTION_DAYS} days (see the privacy page).`,
        `The season's points journal is append-only and published in weekly digests on the season page; the results become final ${SEASON_RULES.FINAL_DAYS} days after the season ends.`,
      ],
    },
  ],
  contact: {
    title: "Appeals and disputes",
    body: `Appeals of the provisional standings (a guild leader, within the ${appealWindowLabel()} window) and any other dispute about points, a prize or a disqualification: write to this address with your nickname and guild tag —`,
    email: SEASON_CONTACT_EMAIL,
  },
};

/** The canonical text of the terms (titles and paragraphs, one per line) — what their sha256 is of. */
export function officialRulesText(r: OfficialRules = OFFICIAL_RULES): string {
  const contact = [`# ${r.contact.title}`, `${r.contact.body} ${r.contact.email}`].join("\n");
  return [...r.sections.map((s) => [`# ${s.title}`, ...s.body].join("\n")), contact].join("\n\n");
}

/** The terms as /season/rules prints them, with the sha256 of their text. */
export function officialRulesView(r: OfficialRules = OFFICIAL_RULES): OfficialRules & { sha256: string } {
  return { ...r, sha256: createHash("sha256").update(officialRulesText(r), "utf8").digest("hex") };
}
