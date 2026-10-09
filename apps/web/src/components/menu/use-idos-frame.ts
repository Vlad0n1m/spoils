"use client";

import { useEffect, useState } from "react";
import { inIdosClient } from "@/lib/edition";

/**
 * True when the page runs inside the iDos Games client (the iDos shell bundle, or framed by an iDos
 * page; lib/edition.ts inIdosClient). iDos blocks wallet hosts there, so wallet connect actions are
 * replaced by "Open on spoils.gg to connect a wallet". Read after mount, so the server render and the
 * first client render match.
 */
export function useInIdosClient(): boolean {
  const [inside, setInside] = useState(false);
  useEffect(() => {
    setInside(inIdosClient());
  }, []);
  return inside;
}
