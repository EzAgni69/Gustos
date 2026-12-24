"use client";

import { useCallback, useEffect, useRef } from "react";

/**
 * Tells whether an answer still belongs to what is on screen. Call it when a
 * load starts; the function it returns says "false" once a newer load started
 * or the page was left, so a slow answer never replaces a newer one.
 */
export function useLatest(): () => () => boolean {
  const current = useRef(0);
  useEffect(
    () => () => {
      current.current++;
    },
    []
  );
  return useCallback(() => {
    const mine = ++current.current;
    return () => mine === current.current;
  }, []);
}

/** Runs `refresh` at once, then at most every `everyMs`; a burst ends with one last run. */
export function useThrottled(refresh: () => void, everyMs = 5_000): () => void {
  const latest = useRef(refresh);
  latest.current = refresh;
  const last = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    },
    []
  );
  return useCallback(() => {
    if (timer.current) return;
    const run = () => {
      timer.current = null;
      last.current = Date.now();
      latest.current();
    };
    const wait = last.current + everyMs - Date.now();
    if (wait <= 0) run();
    else timer.current = setTimeout(run, wait);
  }, [everyMs]);
}
