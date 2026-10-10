import clsx from "clsx";

/**
 * Brawl Stars style money pill: a dark bevelled bar with the currency's coin bulging out of its left
 * end, the value in display type and a chunky green "+" on the right. 44 px tall (40 px on a
 * landscape phone).
 */
const pill =
  "menu-chip h-11 gap-2 whitespace-nowrap bg-[#141a29] pl-1 pr-1 text-white tabular-nums focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70 short:h-10";

const plus =
  "grid h-8 w-8 shrink-0 place-items-center rounded-xl border-[3px] border-black bg-[linear-gradient(180deg,#8dff6a,#3fd63a)] text-xl leading-none text-black shadow-[inset_0_2px_0_rgba(255,255,255,0.5)] short:h-7 short:w-7";

/** Coin glyph (CR). */
function Coin() {
  return (
    <svg viewBox="0 0 32 32" className="-ml-3 h-10 w-10 shrink-0 drop-shadow-[0_2px_0_#000] short:h-9 short:w-9" aria-hidden>
      <circle cx="16" cy="16" r="13" fill="#fbbf24" stroke="#000" strokeWidth="3" />
      <circle cx="16" cy="16" r="8" fill="#fcd34d" stroke="#b45309" strokeWidth="2" />
      <path d="M10 10.5a8 8 0 0 1 6-3" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" fill="none" opacity="0.8" />
    </svg>
  );
}

/** SPOILS token glyph: a lime coin with a black "S". */
function SpoilsCoin() {
  return (
    <svg viewBox="0 0 32 32" className="-ml-3 h-10 w-10 shrink-0 drop-shadow-[0_2px_0_#000] short:h-9 short:w-9" aria-hidden>
      <circle cx="16" cy="16" r="13" fill="#ccff00" stroke="#000" strokeWidth="3" />
      <circle cx="16" cy="16" r="8.5" fill="#e6ff66" stroke="#7a9900" strokeWidth="1.6" />
      <path
        d="M19.6 12.4c-.8-1.1-2.1-1.7-3.6-1.7-2 0-3.5 1.1-3.5 2.7 0 3.6 7.2 1.9 7.2 5.4 0 1.7-1.6 2.9-3.7 2.9-1.6 0-3-.7-3.8-1.9"
        fill="none"
        stroke="#000"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      <path d="M10 10.5a8 8 0 0 1 6-3" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" fill="none" opacity="0.85" />
    </svg>
  );
}

/**
 * SPOILS token balance on iDos Games. `onClick` (inside the iDos client): a button with "+" that opens
 * Shop · SPOILS; `href` (anywhere else): a new-tab link to the token's iDos Games page, no "+".
 * `value` null = loading ("—"); `title` says where the number comes from (live or the last read).
 */
export function SpoilsPill({
  value,
  title,
  onClick,
  href,
  className,
}: {
  value: string | null;
  title: string;
  onClick?: () => void;
  href?: string;
  className?: string;
}) {
  const label = value ? `${value} SPOILS. ${title}` : "SPOILS balance loading";
  const body = (
    <>
      <SpoilsCoin />
      <span className="min-w-[2.75rem] text-base tracking-wide text-zooa-lime port:min-w-0 short:text-sm">
        <span className="optical-center">{value ?? "—"}</span>
      </span>
      {onClick ? (
        <span className={plus} aria-hidden>
          <span className="optical-center">+</span>
        </span>
      ) : (
        <span className="pr-2" aria-hidden />
      )}
    </>
  );
  if (onClick) {
    return (
      <button type="button" onClick={onClick} title={title} className={clsx(pill, className)} aria-label={`${label}. Open the SPOILS shop`}>
        {body}
      </button>
    );
  }
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" title={title} className={clsx(pill, className)} aria-label={`${label}. Opens iDos Games in a new tab`}>
      {body}
    </a>
  );
}

/** CR: opens Shop · Traders. `value` null = loading. */
export function CreditsPill({ value, onClick, className }: { value: string | null; onClick: () => void; className?: string }) {
  return (
    <button type="button" onClick={onClick} className={clsx(pill, className)} aria-label={value ? `${value}. Open the traders` : "Credits loading"}>
      <Coin />
      <span className="min-w-[3.5rem] text-base tracking-wide port:min-w-0 short:text-sm">
        <span className="optical-center">{value ?? "—"}</span>
      </span>
      <span className={plus} aria-hidden>
        <span className="optical-center">+</span>
      </span>
    </button>
  );
}
