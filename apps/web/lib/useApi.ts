"use client";
import { useCallback, useEffect, useState } from "react";
import { useAppShell } from "../components/Shell";
import { api } from "./api";
import { errText } from "./errors";

/** Minimal data hook: loads on mount / when `path` changes, exposes reload and a readable error. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const { lang } = useAppShell();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) return;
    let live = true;
    api<T>(path)
      .then((d) => live && (setData(d), setFailure(null)))
      .catch((e: unknown) => live && setFailure(e));
    return () => {
      live = false;
    };
  }, [path, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error: failure ? errText(lang, failure) : null, reload };
}

export const uuid = () => crypto.randomUUID();
