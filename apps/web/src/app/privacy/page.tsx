import type { Metadata } from "next";
import Link from "next/link";
import { INTEGRITY, REPLAY } from "@extract/shared";
import { LegalPage, LegalSection, legalLinkCls } from "@/components/legal-page";
import { BRAND } from "@/lib/brand";

/** Contact address for privacy requests (to be confirmed before launch). */
const SUPPORT_EMAIL = "support@spoils.gg";
const EFFECTIVE = "2026-10-14";

const DESCRIPTION = `What data ${BRAND.name} collects, why, who it is shared with, how long it is kept and how to have it deleted.`;

export const metadata: Metadata = {
  alternates: { canonical: "/privacy" },
  title: `Privacy Policy — ${BRAND.name}`,
  description: DESCRIPTION,
  openGraph: { title: `${BRAND.name} Privacy Policy`, description: DESCRIPTION, type: "website", siteName: BRAND.name },
};

const SECTIONS: [string, string][] = [
  ["collect", "What we collect"],
  ["wallets", "Wallets and blockchain data"],
  ["storage", "Cookies and local storage"],
  ["use", "How we use data"],
  ["third-parties", "Third parties"],
  ["retention", "How long we keep data"],
  ["rights", "Your choices and deletion"],
  ["children", "Children"],
  ["changes", "Changes"],
  ["contact", "Contact"],
];

const mail = (
  <a href={`mailto:${SUPPORT_EMAIL}`} className={legalLinkCls}>
    {SUPPORT_EMAIL}
  </a>
);

/**
 * Public /privacy (Solana Mobile dApp Store listing). Every line is derived from the code: db/schema.ts
 * (users, raids, replays, social, seeker, onchain, analytics tables), lib/session.ts (the session cookie),
 * lib/analytics (the visitor and platform cookies),
 * lib/auth-rate-limit.ts (IP in memory only), lib/seeker, lib/wallet, lib/onchain, lib/idos,
 * components/trailer.tsx, and the fair-play signals of lib/integrity (WP-13: HMAC session marks, exit
 * telemetry, wallet funding roots, sanctions, the payout address). Update it when any of those start
 * collecting something new. The session marks may only be switched on (INTEGRITY_HASH_SECRET) once this
 * text is live (GS §7.6).
 */
export default function PrivacyPage() {
  return (
    <LegalPage
      kicker="Legal"
      title="Privacy Policy"
      effective={EFFECTIVE}
      sections={SECTIONS}
      intro={
        <>
          <p>
            This policy explains what data {BRAND.name} (&ldquo;we&rdquo;) collects when you play the game on the website, in
            the Android app or through iDos Games, and what we do with it. We collect only what the game needs to run. We do
            not sell your data, we show no ads, and we use no third-party analytics or advertising SDKs.
          </p>
        </>
      }
    >
      <LegalSection id="collect" title="1. What we collect">
        <ul>
          <li>
            <strong>Account (email sign-up):</strong> your email address, your nickname and a hash of your password (never
            the password itself).
          </li>
          <li>
            <strong>Account (iDos Games sign-in):</strong> your iDos Games user id and the game&rsquo;s iDos Title id, used to
            match you to your {BRAND.name} account. We do not receive your iDos password. You can later add an email and
            password to the same account.
          </li>
          <li>
            <strong>Guest play:</strong> a random session id and a nickname, kept in a session cookie. No email is asked for.
            Raids you play as a guest are stored under that random id and move into your account if you sign up.
          </li>
          <li>
            <strong>Gameplay:</strong> your raids, kills, deaths and extractions, XP and level, items in your stash and gear,
            CR (in-game credits), quest and Alpha Pass progress, unlocked cosmetics, and market listings and trades. Every
            change to items and currencies is written to a journal so we can return lost items and detect cheating.
          </li>
          <li>
            <strong>Map replays:</strong> each map is recorded for the team&rsquo;s review: player positions, shots, hits and
            kills, together with each player&rsquo;s nickname and account id. Replays are visible only to our admins.
          </li>
          <li>
            <strong>Social features:</strong> your friends list and friend requests, parties and party invites, and the time
            you were last active in the menu (used to show friends who is online).
          </li>
          <li>
            <strong>Fair-play signals</strong> (to find one person playing several accounts, bots and cheating in the guild
            season): for each day you play, a one-way keyed hash of your network (only the first part of your IP address —
            /{INTEGRITY.MARKS.IPV4_PREFIX} for IPv4, /{INTEGRITY.MARKS.IPV6_PREFIX} for IPv6 — never the full address), a one-way
            keyed hash of your device (browser or app name, the graphics chip name the game&rsquo;s own renderer reports, screen
            size, time zone, language, basic hardware hints and a random install id kept in your device&rsquo;s local storage)
            and of the visitor cookie. The hashes cannot be turned back
            into the address or the device, use a new key every season, and our team sees only whether two accounts match,
            never the values.
          </li>
          <li>
            <strong>Play statistics for bot detection:</strong> with every raid we keep a few counters — how evenly your inputs
            arrive and how evenly you press buttons (only the spread of the time between presses), how many aim directions you
            use, reaction time from seeing an enemy to the first hit, accuracy by weapon and distance, active time, and a coarse
            list of the map squares you passed. No keystrokes and no exact movements. If a game server crashes, the account
            that sent the last message before it (its type, never its content) is noted for a fair-play review.
          </li>
          <li>
            <strong>Fair-play reviews:</strong> flags our checks raise, any sanctions (for example a chat mute or a season
            disqualification) with their reason, and your appeals.
          </li>
          <li>
            <strong>Things you send us:</strong> bug reports and answers to the in-game alpha survey.
          </li>
          <li>
            <strong>Optional social tasks</strong> (accounts linked to iDos Games): if you complete an X (Twitter) task, the
            link to your post and the post&rsquo;s author handle; if you complete a Telegram task, your Telegram user id.
          </li>
          <li>
            <strong>Technical data:</strong> your IP address is used in memory to rate-limit sign-up and sign-in attempts and
            is not stored in our database. Our web server keeps standard request logs (IP address, time, requested page,
            browser user agent) for security and troubleshooting.
          </li>
        </ul>
        <p>
          Your nickname, level, cosmetics and leaderboard results are public to other players. We do not collect your real
          name, phone number, contacts, precise location, or payment card details.
        </p>
      </LegalSection>

      <LegalSection id="wallets" title="2. Wallets and blockchain data">
        <ul>
          <li>
            <strong>Linking a wallet</strong> is optional. You prove ownership by signing a Sign-In with Solana message; we
            store only the wallet&rsquo;s public address. We never see or store your private keys or seed phrase, and linking
            moves no funds.
          </li>
          <li>
            <strong>Seeker perk:</strong> if you link a wallet, we read from Solana mainnet whether it holds a Seeker Genesis
            Token or SKR, and keep the result (the token address and the amount) to grant the free Seeker cosmetic.
          </li>
          <li>
            <strong>On-chain items and market:</strong> when you move an item to your wallet, list it on the SOL market,
            buy one, or pay for a starter kit from your wallet, you sign a Solana transaction in your own wallet app. We keep
            the transaction signature and the item it concerns. The game also records some match events on chain as hashes of
            internal ids.
          </li>
          <li>
            <strong>Funding check:</strong> for a linked wallet we read public Solana history to see which wallet sent it its
            first SOL, up to {INTEGRITY.ROOT_HOPS} steps back, and compare that with other players&rsquo; wallets (known
            exchanges are skipped). It is a fair-play signal only.
          </li>
          <li>
            <strong>Payout address:</strong> if you choose where season prizes are paid (your linked wallet or your iDos
            account), we keep that choice and when you made it.
          </li>
          <li>
            Blockchain transactions and wallet addresses are <strong>public and permanent</strong>. Anyone can see them, and
            neither we nor anyone else can delete them.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="storage" title="3. Cookies and local storage">
        <ul>
          <li>
            <strong>One session cookie</strong> keeps you signed in (or keeps your guest session). It is HTTP-only, encrypted
            and expires after 7 days. On iDos Games, where browsers block such cookies, the same encrypted session is sent as
            a token instead.
          </li>
          <li>
            <strong>Local storage on your device</strong> remembers your settings (sound, vibration, reduced motion, HUD
            layout) and small flags such as whether you have finished the tutorial or seen the latest news. It never leaves
            your device, except a random install id that goes into the device hash described in &ldquo;Fair-play signals&rdquo;.
          </li>
          <li>
            <strong>Two first-party cookies</strong> help us count players, only on our own site: a random visitor id (no
            name, email or IP behind it; 1 year) that tells us how many visitors open the site and press Play, and a platform
            note (web, Android app or Seeker; 1 year). We count which days you play and on which platform, nothing about what
            you do elsewhere.
          </li>
          <li>We use no advertising cookies and no third-party tracking or analytics.</li>
        </ul>
      </LegalSection>

      <LegalSection id="use" title="4. How we use data">
        <ul>
          <li>To run the game: sign you in, save your progress, items and stats, match you to the live map, and show leaderboards.</li>
          <li>To run social features, the market, quests, Alpha Pass rewards and the Seeker perk.</li>
          <li>
            To keep the game fair and secure: detect cheating, multi-accounting and abuse, and investigate bugs (including with
            replays). Our checks only raise flags for a person on our team to review; nobody is banned automatically, and every
            sanction can be appealed.
          </li>
          <li>To answer your bug reports and requests, and to improve the game from survey answers.</li>
        </ul>
        <p>We do not use your data for advertising or profiling, and we do not sell or rent it to anyone.</p>
      </LegalSection>

      <LegalSection id="third-parties" title="5. Third parties">
        <p>Some features depend on outside services. They receive only what the feature needs, under their own privacy policies:</p>
        <ul>
          <li>
            <strong>Solana RPC providers</strong> receive your wallet address when we check Seeker / SKR holdings, check where a
            linked wallet&rsquo;s first SOL came from, or process on-chain transactions.
          </li>
          <li>
            <strong>Your wallet app</strong> (for example Phantom, Solflare or Seed Vault) handles every signature; we never
            see your keys.
          </li>
          <li>
            <strong>iDos Games</strong> runs its own sign-in and the SPOILS token rewards. If you play through iDos Games or
            link your account to it, we exchange your iDos user id, session check and reward records with iDos Games.
          </li>
          <li>
            <strong>X (Twitter)</strong> — we look up a post you submit for a social task through X&rsquo;s public embed
            service. <strong>Telegram</strong> — our bot checks whether your Telegram account joined our channel.
          </li>
          <li>
            <strong>YouTube</strong> — the landing page shows the trailer&rsquo;s preview image from YouTube; the player itself
            (youtube-nocookie.com) loads only when you press play.
          </li>
        </ul>
        <p>Fonts are served from our own server. We may disclose data if required by law or to protect players and the service.</p>
      </LegalSection>

      <LegalSection id="retention" title="6. How long we keep data">
        <ul>
          <li>Account, gameplay and social data: as long as your account exists.</li>
          <li>
            Map replays: deleted automatically after {REPLAY.RETENTION_DAYS} days. Some are kept longer for fair-play reviews —
            raids of accounts our checks flagged, raids a reviewer marks, and each week the best raids of the members of the top
            guilds of the season — and are deleted {INTEGRITY.REPLAYS.FLAG_PIN_DAYS} days after that season ends at the latest.
          </li>
          <li>Fair-play hashes of network and device: {INTEGRITY.MARKS.RETENTION_DAYS} days, then deleted.</li>
          <li>Session cookie: 7 days. Visitor and platform cookies: 1 year. Wallet sign-in challenges and account link codes: minutes, then removed.</li>
          <li>Web server logs: a limited period for security and troubleshooting.</li>
          <li>Blockchain records: permanent, outside our control.</li>
        </ul>
        <p>
          {BRAND.name} is in alpha: at the end of the alpha, items, CR and the test balance are wiped once (see the{" "}
          <Link href="/alpha" className={legalLinkCls}>
            alpha rules
          </Link>
          ); your account, level and cosmetics stay.
        </p>
      </LegalSection>

      <LegalSection id="rights" title="7. Your choices and deletion">
        <ul>
          <li>You can play as a guest without giving an email, and wallet linking and social tasks are optional.</li>
          <li>
            To get a copy of your data, correct it, or delete your account, email {mail} from the email on your account (or
            tell us your nickname and how you sign in). We will verify that the account is yours and answer within 30 days.
          </li>
          <li>
            On deletion we remove or anonymize your account and the data linked to it. We may keep records we need to prevent
            fraud or resolve disputes, and we cannot remove anything already on a blockchain.
          </li>
        </ul>
        <p>Depending on where you live, you may have further rights under local law; contact us to use them.</p>
      </LegalSection>

      <LegalSection id="children" title="8. Children">
        <p>
          {BRAND.name} is not directed to children under 13, and we do not knowingly collect data from them. If you believe a
          child under 13 has given us data, email {mail} and we will delete it.
        </p>
      </LegalSection>

      <LegalSection id="changes" title="9. Changes">
        <p>
          We will update this policy when the game starts collecting something new or uses data differently. The effective
          date at the top shows the latest version; important changes are also announced in the{" "}
          <Link href="/news" className={legalLinkCls}>
            patch notes
          </Link>
          .
        </p>
      </LegalSection>

      <LegalSection id="contact" title="10. Contact">
        <p>
          {BRAND.name} is the operator of the game. Questions or requests about your data: {mail}.
        </p>
      </LegalSection>
    </LegalPage>
  );
}
