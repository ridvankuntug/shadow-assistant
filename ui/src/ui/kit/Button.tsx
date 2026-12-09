import { Button as BaseButton } from "@base-ui/react/button";
import "./kit.css";

/** A kit button (T64.0): Base UI's accessible button with the theme's look. */
export function Button({ className, ...props }: Omit<BaseButton.Props, "className"> & { className?: string }) {
  return <BaseButton {...props} className={className ? `kit-button ${className}` : "kit-button"} />;
}
