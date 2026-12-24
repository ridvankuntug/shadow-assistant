import { useLayoutEffect, useRef, type RefObject } from "react";
import type { PermissionOffer as Offer } from "../assistant/state.ts";
import type { PcGrantScope } from "../protocol/types.ts";
import { moveFocusOut } from "./focusReturn.ts";
import { pcPermissionLabel, PERMISSION_OFFER_DONE, PERMISSION_OFFER_LABEL } from "./strings.ts";

type Props = {
  offer: Offer;
  /** False while a turn runs: the buttons stay, but cannot be pressed. */
  enabled: boolean;
  onGrant: (offerId: string, scope: PcGrantScope) => void;
};

/**
 * The permission buttons on the answer of a refused PC command (T93). Pressed once, they give way to a line of
 * text; what the command did is the next answer. However the buttons go away (pressed, expired, dropped), a focus
 * that was on them stays at this place, for the keyboard and a screen reader.
 */
export function PermissionOffer({ offer, enabled, onGrant }: Props) {
  const group = useRef<HTMLDivElement>(null);
  const target = pcPermissionLabel(offer.label, offer.action);
  // The whole offer goes away (dropped): its bubble takes the focus.
  useFocusOut(group, ".msg");
  return (
    <div ref={group} className="permission-offer" role="group" aria-label={`İzin: ${target}`} tabIndex={-1}>
      <p className="msg-note">
        {target}
        {offer.state !== "open" && ` · ${PERMISSION_OFFER_DONE[offer.state]}`}
      </p>
      {offer.state === "open" && (
        <Buttons enabled={enabled} onPress={(scope) => onGrant(offer.offerId, scope)} />
      )}
    </div>
  );
}

function Buttons({ enabled, onPress }: { enabled: boolean; onPress: (scope: PcGrantScope) => void }) {
  const row = useRef<HTMLDivElement>(null);
  // Only the buttons go away: the group takes the focus.
  useFocusOut(row, ".permission-offer");
  return (
    <div ref={row} className="permission-offer-actions">
      <button type="button" className="btn btn-primary" disabled={!enabled} onClick={() => onPress("once")}>
        {PERMISSION_OFFER_LABEL.once}
      </button>
      <button type="button" className="btn btn-ghost" disabled={!enabled} onClick={() => onPress("always")}>
        {PERMISSION_OFFER_LABEL.always}
      </button>
    </div>
  );
}

/** On unmount, while the element is still on the page: a focus inside it moves to the ancestor `to`. */
function useFocusOut(ref: RefObject<HTMLElement | null>, to: string): void {
  useLayoutEffect(() => {
    const el = ref.current;
    return () => void moveFocusOut(el, document.activeElement, el?.closest<HTMLElement>(to));
  }, [ref, to]);
}
