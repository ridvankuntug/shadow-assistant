import { Button } from "./Button.tsx";
import "./kit.css";

export type MessageContent = {
  title: string;
  /** The body; each line is its own paragraph. */
  text: string;
  /** The close button's accessible name. */
  closeLabel: string;
};

/**
 * The message box itself: the theme's alert look, breaks long words, never wider than
 * its place. No role of its own: the toaster is already a polite live region.
 */
export function MessageBox({ title, text, closeLabel, onClose }: MessageContent & { onClose: () => void }) {
  return (
    <div className="kit-message">
      <div className="kit-message-body">
        <p className="kit-message-title">{title}</p>
        <p className="kit-message-text">{text}</p>
      </div>
      <Button className="kit-message-close" aria-label={closeLabel} onClick={onClose}>
        <span aria-hidden="true">✕</span>
      </Button>
    </div>
  );
}

