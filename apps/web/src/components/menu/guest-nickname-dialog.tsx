"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { authErrorMessage } from "@/lib/auth-error-messages";
import { NICKNAME_RE } from "@/lib/guest-nickname";
import { useSession, type MeUser } from "@/lib/session-context";

/**
 * Account menu → Change nickname, for guests: one-tap guest play starts with a generated name
 * (lib/guest-nickname.ts). POST /api/auth/guest/nickname; the next PLAY carries the new name. No
 * <form>: the iDos frame's sandbox drops form submits, so the button and Enter call save directly.
 * Portaled to <body>: the top bar sits in the menu's own stacking context, under its coach marks,
 * party prompts and toasts.
 */
export function GuestNicknameDialog({ onClose }: { onClose: () => void }) {
  const { user, setUser } = useSession();
  const [nickname, setNickname] = useState(user?.nickname ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const nick = nickname.trim();
  const valid = NICKNAME_RE.test(nick);

  const save = async () => {
    if (busy) return;
    if (!valid) {
      setError("2–16 characters: letters, numbers, underscores.");
      return;
    }
    if (nick === user?.nickname) return onClose();
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/auth/guest/nickname", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nickname: nick }),
        credentials: "include",
      });
      const data = (await r.json().catch(() => null)) as { status?: string; error?: string; user?: MeUser } | null;
      if (r.ok && data?.status === "ok" && data.user) {
        setUser(data.user);
        onClose();
      } else {
        setError(data?.error === "bad_body" ? "2–16 characters: letters, numbers, underscores." : authErrorMessage(data?.error ?? "request_failed"));
      }
    } catch {
      setError("Network error. Check your connection.");
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4 pl-[max(1rem,var(--safe-l))] pr-[max(1rem,var(--safe-r))]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="guest-nick-title"
      onClick={onClose}
    >
      <div onClick={(e) => e.stopPropagation()} className="toon-panel scroll-fade max-h-[calc(100dvh-1.5rem)] w-full max-w-md space-y-4 overflow-y-auto bg-[#161b28] p-6 md:p-8 short:space-y-3 short:p-4">
        <div>
          <h2 id="guest-nick-title" className="toon-text text-3xl tracking-wide text-zooa-lime short:text-2xl">
            Your nickname
          </h2>
          <p className="font-body mt-2 text-base leading-relaxed text-white/70 short:text-sm">
            Other raiders see it on the map and in the kill feed. 2–16 letters, numbers or underscores.
          </p>
        </div>
        <input
          autoFocus
          aria-label="Nickname"
          className="w-full rounded-2xl border-[3px] border-black bg-white px-4 py-3 text-lg tracking-wide text-black placeholder:text-black/35 focus:outline-none focus:ring-4 focus:ring-zooa-lime/60"
          value={nickname}
          onChange={(e) => setNickname(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void save();
          }}
          placeholder="your_nick"
          maxLength={16}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="done"
        />
        {error && (
          <p className="font-body text-sm font-semibold text-rose-300" role="alert">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-3">
          <button type="button" onClick={onClose} className="toon-btn-ghost min-h-11 text-sm">
            Cancel
          </button>
          <button type="button" onClick={() => void save()} disabled={busy || !valid} className="toon-btn min-h-11 text-base tracking-wide">
            {busy ? "…" : "Save"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
