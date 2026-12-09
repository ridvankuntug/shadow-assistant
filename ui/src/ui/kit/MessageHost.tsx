import { Toaster as SonnerToaster } from "sonner";
import "./kit.css";

// Below the top bar: its icons are one touch target high, plus a little air.
const TOP = "calc(env(safe-area-inset-top, 0px) + var(--touch) + var(--space-md))";

/**
 * Where messages appear: top centre, below the top bar. On a phone the toaster
 * spans the screen with zero side offsets (the box keeps its own margin), so it
 * never reaches past the viewport. No auto close: a message stays until it is
 * hidden or the user closes it.
 */
export function MessageHost({ label }: { label: string }) {
  return (
    <SonnerToaster
      position="top-center"
      theme="dark"
      containerAriaLabel={label}
      offset={{ top: TOP }}
      mobileOffset={{ top: TOP, left: 0, right: 0 }}
      duration={Infinity}
    />
  );
}

