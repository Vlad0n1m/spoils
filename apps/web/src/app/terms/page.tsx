import type { Metadata } from "next";
import Link from "next/link";
import { WORLD } from "@extract/shared";
import { LegalPage, LegalSection, legalLinkCls } from "@/components/legal-page";
import { BRAND } from "@/lib/brand";

/** Contact address for questions about these terms (to be confirmed before launch). */
const SUPPORT_EMAIL = "support@spoils.gg";
const EFFECTIVE = "2026-10-13";

const DESCRIPTION = `The rules for playing ${BRAND.name}: accounts, fair play, virtual items, on-chain items and tokens, wipes and liability.`;

export const metadata: Metadata = {
  alternates: { canonical: "/terms" },
  title: `Terms of Use — ${BRAND.name}`,
  description: DESCRIPTION,
  openGraph: { title: `${BRAND.name} Terms of Use`, description: DESCRIPTION, type: "website", siteName: BRAND.name },
};

const CYCLE_MIN = Math.round(WORLD.CYCLE_MS / 60_000);

const SECTIONS: [string, string][] = [
  ["game", "The game"],
  ["accounts", "Accounts"],
  ["fair-play", "Fair play"],
  ["virtual-items", "Virtual items and CR"],
  ["onchain", "On-chain items, wallets and tokens"],
  ["wipes", "Wipes and resets"],
  ["third-parties", "Third-party services"],
  ["warranty", "No warranty"],
  ["liability", "Limitation of liability"],
  ["termination", "Suspension and termination"],
  ["changes", "Changes"],
  ["contact", "Contact"],
];

const mail = (
  <a href={`mailto:${SUPPORT_EMAIL}`} className={legalLinkCls}>
    {SUPPORT_EMAIL}
  </a>
);

/** Public /terms (Solana Mobile dApp Store listing). Plain English; no jurisdiction or entity on purpose. */
export default function TermsPage() {
  return (
    <LegalPage
      kicker="Legal"
      title="Terms of Use"
      effective={EFFECTIVE}
      sections={SECTIONS}
      intro={
        <p>
          These terms apply when you play {BRAND.name} on the website, in the Android app or through iDos Games. By playing
          you agree to them and to our{" "}
          <Link href="/privacy" className={legalLinkCls}>
            Privacy Policy
          </Link>
          . If you do not agree, please do not play.
        </p>
      }
    >
      <LegalSection id="game" title="1. The game">
        <ul>
          <li>{BRAND.name} is a free-to-play online PvP extraction shooter. You do not have to pay anything to play.</li>
          <li>
            The game is in <strong>alpha (early access)</strong>. Expect bugs, downtime, balance changes and lost progress.
            Features, items and rules can change or be removed at any time. The{" "}
            <Link href="/alpha" className={legalLinkCls}>
              alpha rules
            </Link>{" "}
            are part of these terms.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="accounts" title="2. Accounts">
        <ul>
          <li>You can play as a guest, sign up with an email, or sign in through iDos Games.</li>
          <li>
            Keep your login details safe; you are responsible for what happens on your account. Tell us at {mail} if you think
            someone else has accessed it.
          </li>
          <li>Pick a nickname that does not impersonate others and is not offensive. We may change or remove a nickname that is.</li>
          <li>One account per person. Do not sell, buy, share or transfer accounts.</li>
          <li>You must be at least 13 years old, and old enough under the law where you live to accept these terms.</li>
        </ul>
      </LegalSection>

      <LegalSection id="fair-play" title="3. Fair play">
        <p>You agree not to:</p>
        <ul>
          <li>use cheats, hacks, bots, macros, modified clients or any tool that automates play or gives an unfair advantage;</li>
          <li>exploit bugs or glitches (report them instead), or arrange kills or wins with other players to farm rewards;</li>
          <li>create or use extra accounts to farm items, CR, quests, rewards or tokens, or pass loot between your own accounts;</li>
          <li>attack, overload, reverse-engineer or interfere with our servers, or access other players&rsquo; accounts;</li>
          <li>harass, threaten or scam other players, or use the game for anything illegal.</li>
        </ul>
        <p>
          Every item and currency change is journaled. If you break these rules we may roll back items, CR and rewards, revoke
          rewards that were not yet paid, and suspend or ban your account.
        </p>
      </LegalSection>

      <LegalSection id="virtual-items" title="4. Virtual items and CR">
        <ul>
          <li>
            Items, CR (credits), the alpha test balance, cosmetics and other in-game content are a limited license to use
            within the game. You do not own them, and they have <strong>no cash value</strong>.
          </li>
          <li>
            CR and in-game items cannot be exchanged for SOL, tokens or real money by us, and we do not buy them back. Do not
            trade them for real money outside the game.
          </li>
          <li>We may change, rebalance or remove items, prices and currencies, for example to fix bugs or the economy.</li>
        </ul>
      </LegalSection>

      <LegalSection id="onchain" title="5. On-chain items, wallets and tokens">
        <ul>
          <li>
            In-game items stay in the game. The store and the player market take payment in SPOILS from your linked Solana wallet;
            on the market the buyer&rsquo;s wallet pays the seller directly, in the same transaction.
          </li>
          <li>
            Your wallet is yours: you control its keys and sign every transaction yourself. We cannot reverse, cancel or
            recover a transaction, and we cannot restore access to a wallet you lost.
          </li>
          <li>
            <strong>Blockchain transactions are final and irreversible.</strong> Check every transaction before you sign it.
            Network fees, delays and failures are outside our control.
          </li>
          <li>
            We make <strong>no promise about the value</strong> of any item, asset or token, or that a market for them will
            exist.
          </li>
          <li>
            <strong>The SPOILS token is not an investment.</strong> It is a reward token run through iDos Games. Nothing in the
            game is a promise of earnings, profit or income, and you should not play or buy anything expecting to make money.
            Rewards can change, run out or end at any time.
          </li>
          <li>You are responsible for any taxes that apply to you and for following the laws where you live.</li>
        </ul>
      </LegalSection>

      <LegalSection id="wipes" title="6. Wipes and resets">
        <ul>
          <li>
            The map resets every {CYCLE_MIN} minutes. Gear you carry when a map resets, or when you die, can be lost; that is
            part of the game.
          </li>
          <li>
            During the alpha there may be an item wipe that removes items, CR and the test balance. Your account, level and
            cosmetics are planned to stay; see the alpha rules for details.
          </li>
          <li>We are not obliged to restore lost progress or items, though we try to return items lost because of our bugs.</li>
        </ul>
      </LegalSection>

      <LegalSection id="third-parties" title="7. Third-party services">
        <p>
          Wallet apps (such as Phantom, Solflare or Seed Vault), the Solana network, iDos Games, Telegram, X and app stores are
          run by others and governed by their own terms and policies. We are not responsible for them, for their availability,
          or for losses caused by them.
        </p>
      </LegalSection>

      <LegalSection id="warranty" title="8. No warranty">
        <p>
          The game is provided <strong>&ldquo;as is&rdquo; and &ldquo;as available&rdquo;</strong>, without warranties of any
          kind, to the extent the law allows. We do not promise that it will be uninterrupted, error-free, secure or that any
          data, item or progress will be kept.
        </p>
      </LegalSection>

      <LegalSection id="liability" title="9. Limitation of liability">
        <p>
          To the extent the law allows, {BRAND.name} and the people who build it are not liable for any indirect, incidental or
          consequential damages, or for loss of data, items, tokens, funds or profits, arising from your use of the game,
          blockchain networks or third-party services. Nothing in these terms limits liability that cannot be limited by law.
        </p>
      </LegalSection>

      <LegalSection id="termination" title="10. Suspension and termination">
        <p>
          You can stop playing at any time and ask us to delete your account (see the{" "}
          <Link href="/privacy#rights" className={legalLinkCls}>
            Privacy Policy
          </Link>
          ). We may suspend or close accounts that break these terms, and we may change, pause or shut down the game. On-chain
          assets in your wallet stay in your wallet.
        </p>
      </LegalSection>

      <LegalSection id="changes" title="11. Changes">
        <p>
          We may update these terms as the game changes. The effective date at the top shows the latest version; important
          changes are also announced in the{" "}
          <Link href="/news" className={legalLinkCls}>
            patch notes
          </Link>
          . If you keep playing after a change, the new terms apply.
        </p>
      </LegalSection>

      <LegalSection id="contact" title="12. Contact">
        <p>Questions about these terms: {mail}.</p>
      </LegalSection>
    </LegalPage>
  );
}
