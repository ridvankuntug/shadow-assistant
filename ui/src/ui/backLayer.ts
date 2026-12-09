import { useEffect, useRef } from "react";
import { BackLevel, backOnEscape, connectHostBack, createBackStack, type HostBack } from "./backStack.ts";

/** The page's Back stack (T64.7, ui/backStack.ts): one per page, like the kit's message registry. */
export const backStack = createBackStack();

/**
 * Registers an open layer while [open]: Back (or Escape) then calls [onBack], the layer's own
 * close (the same as its close button). [level]: where it is drawn ([BackLevel]).
 *
 * Registered when it opens, not on each render: a new [onBack] (a new closure every render) is
 * picked up without moving the layer to the top of the stack.
 */
export function useBackLayer(open: boolean, onBack: () => void, level: number = BackLevel.page): void {
  const onBackRef = useRef(onBack);
  // Declared first: runs before the registration below in the same commit.
  useEffect(() => {
    onBackRef.current = onBack;
  });
  useEffect(() => {
    if (!open) return undefined;
    return backStack.push(() => onBackRef.current(), level);
  }, [open, level]);
}

/**
 * Connects the page's stack to the host's Back (absent in a browser, whose Back stays the
 * browser's) and to Escape. Returns the disconnect function.
 */
export function startBackHandling(target: Pick<Window, "addEventListener" | "removeEventListener">, host: HostBack | undefined): () => void {
  const offHost = host ? connectHostBack(backStack, host) : undefined;
  const onKey = (e: KeyboardEvent) => backOnEscape(backStack, e);
  target.addEventListener("keydown", onKey);
  return () => {
    offHost?.();
    target.removeEventListener("keydown", onKey);
  };
}
