"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

export interface MeUser {
  id: string;
  email: string;
  nickname: string;
  /** US dollar cents (integer). */
  balanceCents: string;
  depositAddress: string;
  isGuest?: boolean;
}

interface SessionCtx {
  user: MeUser | null;
  /** WP-13 (GS §8.4): a live ban — signed in, but every action is refused; the lobby shows the sanction. */
  restricted: boolean;
  loading: boolean;
  refresh: () => Promise<void>;
  setUser: (u: MeUser | null) => void;
}

const Ctx = createContext<SessionCtx | null>(null);

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<MeUser | null>(null);
  const [restricted, setRestricted] = useState(false);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/me", { credentials: "include" });
      const data = await res.json();
      setUser(data.user ?? null);
      setRestricted(data.restricted === true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo(
    () => ({ user, restricted, loading, refresh, setUser }),
    [user, restricted, loading, refresh],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useSession outside SessionProvider");
  return ctx;
}
