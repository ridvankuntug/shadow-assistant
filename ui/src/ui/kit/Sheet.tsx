import type { ReactNode } from "react";
import { Drawer } from "vaul";
import "./kit.css";

/**
 * A bottom sheet for phones (T64.0): Vaul's drawer (drag to close, focus kept
 * inside) with the theme's look. Not used yet; the screens move to it with T64.4.
 */
export function Sheet({
  open,
  onOpenChange,
  title,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Shown and announced as the sheet's name. */
  title: string;
  children: ReactNode;
}) {
  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange}>
      <Drawer.Portal>
        <Drawer.Overlay className="kit-sheet-overlay" />
        <Drawer.Content className="kit-sheet" aria-describedby={undefined}>
          <Drawer.Title className="kit-sheet-title">{title}</Drawer.Title>
          <div className="kit-sheet-content">{children}</div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
