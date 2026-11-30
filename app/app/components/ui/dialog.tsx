import * as React from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { XIcon } from "lucide-react"

import { cn } from "~/lib/utils"
import {
  NativeSheet,
  NativeSheetClose,
  NativeSheetContent,
  NativeSheetDescription,
  NativeSheetTitle,
  NativeSheetTrigger,
  OutsideNativeSheet,
  useNativeSheet,
  useSheetsOnPhone,
} from "./native-sheet"

/**
 * On a phone a dialog is the app's sheet, with its detents and gestures;
 * elsewhere it stays a dialog. A full screen view (an image viewer, the upload
 * flow) passes `presentation="fullscreen"` and keeps the whole screen there.
 */
function Dialog({
  presentation = "sheet",
  children,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root> & { presentation?: "sheet" | "fullscreen" }) {
  const phone = useSheetsOnPhone()
  if (phone && presentation === "sheet") return <NativeSheet open={props.open} defaultOpen={props.defaultOpen} onOpenChange={props.onOpenChange} modal={props.modal}>{children}</NativeSheet>
  // Opened from inside a sheet (a comment's image viewer), its parts would
  // otherwise render as that sheet's and take over its drag handle.
  return (
    <DialogPrimitive.Root data-slot="dialog" {...props}>
      <OutsideNativeSheet>{children}</OutsideNativeSheet>
    </DialogPrimitive.Root>
  )
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  const sheet = useNativeSheet()
  if (sheet) return <NativeSheetTrigger data-slot="dialog-trigger" {...props} />
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  const sheet = useNativeSheet()
  if (sheet) return <NativeSheetClose data-slot="dialog-close" {...props} />
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "fixed inset-0 z-[2147483646] bg-black/60",
        "data-[state=open]:animate-in data-[state=closed]:animate-out",
        "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
        "duration-200",
        className
      )}
      {...props}
    />
  )
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  /** When true, hides the default top-right close control—use `DialogClose` in your header. Default false. */
  shouldClose = false,
  overlayClassName,
  edgeToEdge = false,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  shouldClose?: boolean
  overlayClassName?: string
  /**
   * Covers the whole screen on phones, under the status bar and home indicator,
   * like the Photos viewer. Only for content that keeps its own controls clear
   * of the safe areas; everything else stays inset.
   */
  edgeToEdge?: boolean
}) {
  const showBuiltinClose = showCloseButton && !shouldClose
  const sheet = useNativeSheet()

  if (sheet) {
    // The page's own layout classes go on the sheet's body, never its frame, so the sheet keeps its shape.
    return (
      <NativeSheetContent
        data-slot="dialog-content"
        showClose={showBuiltinClose}
        bodyClassName={cn("grid gap-4 px-6", className)}
        {...(props as Omit<React.ComponentProps<typeof NativeSheetContent>, "title">)}
      >
        {children}
      </NativeSheetContent>
    )
  }

  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay className={overlayClassName} />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        className={cn(
          "fixed top-[50%] left-[50%] z-[2147483647] translate-x-[-50%] translate-y-[-50%]",
          "bg-background",
          "grid gap-4 p-6",
          "rounded-2xl border border-border/50",
          "shadow-2xl shadow-black/20",
          "duration-300 ease-out",
          "data-[state=open]:animate-in data-[state=closed]:animate-out",
          "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
          "data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
          "data-[state=closed]:slide-out-to-top-[2%] data-[state=open]:slide-in-from-top-[2%]",
          "max-h-[calc(var(--app-vvh,100dvh)-2rem)] overflow-y-auto overscroll-contain",
          "max-sm:content-start max-sm:overflow-y-auto",
          className,
          // Full-screen on mobile, but inset into the safe area so content
          // clears the status bar / home indicator (works for full-bleed p-0
          // modals too, since it shifts the whole box rather than its padding).
          // Sized from the visible viewport, not `bottom`, which an installed
          // iOS app or the keyboard can push off screen.
          !edgeToEdge && [
            "max-sm:!top-[calc(env(safe-area-inset-top)+var(--app-vv-top,0px))] max-sm:!bottom-auto max-sm:!left-0 max-sm:!right-0",
            "max-sm:!translate-x-0 max-sm:!translate-y-0",
            "max-sm:!w-screen max-sm:!h-[calc(var(--app-vvh,100dvh)-env(safe-area-inset-top)-env(safe-area-inset-bottom))] max-sm:!max-w-none max-sm:!max-h-none",
            "max-sm:!rounded-none max-sm:!border-0 max-sm:!shadow-none",
          ],
        )}
        {...props}
      >
        {children}
        {showBuiltinClose && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className={cn(
              "absolute top-4 right-4 z-10",
              "flex items-center justify-center",
              "h-7 w-7 rounded-full",
              "bg-muted/80 hover:bg-muted text-muted-foreground hover:text-foreground",
              "transition-all duration-150",
              "focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background",
              "disabled:pointer-events-none",
              "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg]:size-3.5"
            )}
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-1.5 text-center sm:text-left", className)}
      {...props}
    />
  )
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    />
  )
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  const sheet = useNativeSheet()
  if (sheet) return <NativeSheetTitle data-slot="dialog-title" className={cn("text-lg leading-none font-semibold tracking-tight", className)} {...props} />
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-lg leading-none font-semibold tracking-tight", className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  const sheet = useNativeSheet()
  if (sheet) return <NativeSheetDescription data-slot="dialog-description" className={cn("text-muted-foreground text-sm leading-relaxed", className)} {...props} />
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-muted-foreground text-sm leading-relaxed", className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
