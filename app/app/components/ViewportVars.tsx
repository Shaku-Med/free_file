import { useEffect } from "react";

/** Less hidden than this is the browser's toolbar moving, not a keyboard. */
const KEYBOARD_MIN = 120;

/**
 * Publishes the visible viewport as `--app-vvh` and `--app-vv-top`. On iOS,
 * especially installed to the home screen, the layout viewport can be taller
 * than what's on screen and the keyboard only shrinks the visual one, so
 * anything sized from `100dvh` or pinned with `bottom` can end up off screen.
 */
export default function ViewportVars() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement.style;
    let frame = 0;
    const publish = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        root.setProperty("--app-vvh", `${vv.height}px`);
        root.setProperty("--app-vv-top", `${Math.max(0, vv.offsetTop)}px`);
        // Pages scroll inside the app's own container, never the document. An
        // installed iOS app still scrolls the document to show a focused field
        // and leaves it there once the keyboard is gone, cutting off the bottom.
        const doc = document.scrollingElement;
        const keyboardGone = window.innerHeight - vv.height < KEYBOARD_MIN && vv.scale < 1.01;
        if (doc && keyboardGone && doc.scrollTop !== 0) window.scrollTo(0, 0);
      });
    };
    publish();
    vv.addEventListener("resize", publish);
    vv.addEventListener("scroll", publish);
    return () => {
      cancelAnimationFrame(frame);
      vv.removeEventListener("resize", publish);
      vv.removeEventListener("scroll", publish);
      root.removeProperty("--app-vvh");
      root.removeProperty("--app-vv-top");
    };
  }, []);

  return null;
}
