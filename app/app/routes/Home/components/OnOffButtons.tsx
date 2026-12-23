import type { ReactNode } from "react";

/** The two part On / Off control of the edit dialog. */
export function OnOffButtons({
  label,
  value,
  onChange,
  disabled,
  onIcon,
  offIcon,
}: {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  onIcon?: ReactNode;
  offIcon?: ReactNode;
}) {
  return (
    <div role="group" aria-label={label} className="flex rounded-lg border border-border/50 overflow-hidden bg-muted/30">
      {[true, false].map((choice) => (
        <button
          key={String(choice)}
          type="button"
          onClick={() => onChange(choice)}
          disabled={disabled}
          aria-pressed={value === choice}
          className={`flex-1 flex items-center justify-center gap-1.5 py-2 text-sm font-medium transition-all disabled:cursor-not-allowed ${
            value === choice
              ? "bg-primary text-primary-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          {choice ? onIcon : offIcon}
          {choice ? "On" : "Off"}
        </button>
      ))}
    </div>
  );
}
