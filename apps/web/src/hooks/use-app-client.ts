"use client";

import { useEffect, useState } from "react";
import { detectAppClient, readAppClientSignals, readDeviceModel, type AppClient } from "@/lib/app-client";

/**
 * The client the page runs in (lib/app-client.ts): "seeker", "android-app" or "web". Read after mount, so the
 * server render and the first client render match ("web" until then); the Chrome device model can upgrade
 * an Android app to "seeker" a moment later.
 */
export function useAppClient(): AppClient {
  const [client, setClient] = useState<AppClient>("web");
  useEffect(() => {
    let live = true;
    const signals = readAppClientSignals();
    setClient(detectAppClient(signals));
    if (/android/i.test(signals.userAgent)) {
      void readDeviceModel().then((model) => {
        if (live && model) setClient(detectAppClient({ ...signals, model }));
      });
    }
    return () => {
      live = false;
    };
  }, []);
  return client;
}
