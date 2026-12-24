import { useRef } from "react";
import type { PermissionOffer as Offer } from "../assistant/state.ts";
import type { PcGrantScope } from "../protocol/types.ts";
import { pcPermissionLabel, PERMISSION_OFFER_DONE, PERMISSION_OFFER_LABEL } from "./strings.ts";

type Props = {
  offer: Offer;
  /** False while a turn runs: the buttons stay, but cannot be pressed. */
  enabled: boolean;
  onGrant: (offerId: string, scope: PcGrantScope) => void;
};

/**
 * The permission buttons on the answer of a refused PC command (T93). Pressed once, they give way to a line of
 * text; what the command did is the next answer. The group keeps the focus of a button that goes away, so the
 * keyboard and a screen reader stay at this place.
 */
export function PermissionOffer({ offer, enabled, onGrant }: Props) {
  const group = useRef<HTMLDivElement>(null);
  const target = pcPermissionLabel(offer.label, offer.action);
  const press = (scope: PcGrantScope) => {
    group.current?.focus({ preventScroll: true });
    onGrant(offer.offerId, scope);
  };
  return (
    <div ref={group} className="permission-offer" role="group" aria-label={`İzin: ${target}`} tabIndex={-1}>
      <p className="msg-note">
        {target}
        {offer.state !== "open" && ` · ${PERMISSION_OFFER_DONE[offer.state]}`}
      </p>
      {offer.state === "open" && (
        <div className="permission-offer-actions">
          <button type="button" className="btn btn-primary" disabled={!enabled} onClick={() => press("once")}>
            {PERMISSION_OFFER_LABEL.once}
          </button>
          <button type="button" className="btn btn-ghost" disabled={!enabled} onClick={() => press("always")}>
            {PERMISSION_OFFER_LABEL.always}
          </button>
        </div>
      )}
    </div>
  );
}
