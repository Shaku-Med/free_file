import type { CSSProperties } from "react";
import { Toaster as SonnerToaster, type ToasterProps } from "sonner";
import { platformOf, useDeviceStyle } from "~/lib/device";
import { cn } from "~/lib/utils";

/** Clear of the tab bar and the mini player, both 0 when not showing. */
const ABOVE_BARS = "calc(var(--app-bottom-nav-h, 0px) + var(--app-mini-player-h, 0px) + 12px)";

/**
 * Toasts in the app's own colours. On a phone they take the system's shape
 * (styled in app.css): on iPhone the capsule that drops in under the Dynamic
 * Island, in Liquid Glass on iOS 26; on Android Material 3's snackbar, above
 * the tab bar. Desktop keeps the card in the corner.
 */
export function Toaster(props: ToasterProps) {
  const style = useDeviceStyle();
  const platform = platformOf(style);
  const look =
    style === "ios-glass" ? "toaster-glass" : platform === "ios" ? "toaster-ios" : platform === "material" ? "toaster-material" : null;
  const ios = platform === "ios";

  return (
    <SonnerToaster
      className={cn("toaster group", look)}
      // Sonner's own surface follows its light or dark setting, not the app's theme, so point it at ours.
      style={
        {
          "--normal-bg": "var(--card)",
          "--normal-text": "var(--card-foreground)",
          "--normal-border": "var(--border)",
        } as CSSProperties
      }
      position={ios ? "top-center" : platform ? "bottom-center" : "bottom-right"}
      // Phones swipe a toast away instead, as the system does.
      closeButton={!platform}
      // One at a time on a phone: a new one takes the place of the last.
      visibleToasts={platform ? 1 : 3}
      swipeDirections={ios ? ["top"] : platform ? ["left", "right", "bottom"] : undefined}
      gap={8}
      offset={
        ios
          ? { top: "calc(env(safe-area-inset-top) + 12px)" }
          : { bottom: "calc(var(--app-bottom-nav-h, 0px) + var(--app-mini-player-h, 0px) + 24px)" }
      }
      mobileOffset={
        ios
          ? { top: "calc(env(safe-area-inset-top) + 8px)", left: "12px", right: "12px" }
          : { bottom: ABOVE_BARS, left: "12px", right: "12px" }
      }
      toastOptions={{
        classNames: look
          ? {
              toast: "group toast",
              success: "[&_[data-icon]]:text-primary",
              error: "[&_[data-icon]]:text-destructive",
              warning: "[&_[data-icon]]:text-primary",
              info: "[&_[data-icon]]:text-muted-foreground",
            }
          : {
              toast:
                "group toast items-start gap-3 rounded-2xl px-4 py-3 group-[.toaster]:border-border group-[.toaster]:bg-card group-[.toaster]:text-card-foreground group-[.toaster]:shadow-lg group-[.toaster]:shadow-black/15",
              title: "text-sm font-semibold leading-5",
              description: "group-[.toast]:text-muted-foreground text-[13px] leading-[18px]",
              icon: "mt-0.5",
              success: "[&_[data-icon]]:text-primary",
              error: "[&_[data-icon]]:text-destructive",
              warning: "[&_[data-icon]]:text-primary",
              info: "[&_[data-icon]]:text-muted-foreground",
              closeButton:
                "group-[.toaster]:border-border group-[.toaster]:bg-card group-[.toaster]:text-muted-foreground hover:group-[.toaster]:bg-muted",
              actionButton: "group-[.toast]:rounded-full group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
              cancelButton: "group-[.toast]:rounded-full group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
            },
      }}
      {...props}
    />
  );
}

// Re-export the imperative API so callers don't import sonner directly.
export { toast } from "sonner";
