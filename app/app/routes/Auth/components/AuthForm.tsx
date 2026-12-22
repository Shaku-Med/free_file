import { useState, type ComponentProps, type ReactNode } from 'react';
import { AlertCircle, CheckCircle2, Eye, EyeOff, Info } from 'lucide-react';
import { Button } from '~/components/ui/button';
import { Input } from '~/components/ui/input';
import { cn } from '~/lib/utils';

export const authLinkClass =
  'rounded-sm font-medium text-foreground underline decoration-muted-foreground/40 underline-offset-4 transition-colors hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

export function AuthHeading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="mb-7">
      <h1 className="text-2xl font-semibold tracking-tight text-foreground">{title}</h1>
      {children && <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{children}</p>}
    </header>
  );
}

const NOTICE = {
  error: { icon: AlertCircle, box: 'bg-destructive/10', mark: 'text-destructive' },
  success: { icon: CheckCircle2, box: 'bg-muted', mark: 'text-primary' },
  info: { icon: Info, box: 'bg-muted', mark: 'text-muted-foreground' },
} as const;

export function AuthNotice({
  tone,
  className,
  children,
}: {
  tone: keyof typeof NOTICE;
  className?: string;
  children: ReactNode;
}) {
  const { icon: Icon, box, mark } = NOTICE[tone];
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn('flex items-start gap-2.5 rounded-lg px-3.5 py-3 text-sm leading-5 text-foreground', box, className)}
    >
      <Icon className={cn('mt-0.5 size-4 shrink-0', mark)} aria-hidden />
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}

type FieldProps = ComponentProps<typeof Input> & {
  id: string;
  label: string;
  hint?: string;
  /** Sits on the label row, e.g. the forgot password link. */
  aside?: ReactNode;
};

function FieldFrame({ id, label, hint, aside, children }: Pick<FieldProps, 'id' | 'label' | 'hint' | 'aside'> & { children: ReactNode }) {
  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <label htmlFor={id} className="text-sm font-medium text-foreground">
          {label}
        </label>
        {aside}
      </div>
      {children}
      {hint && (
        <p id={`${id}-hint`} className="mt-2 text-xs leading-relaxed text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  );
}

export function AuthField({ label, hint, aside, className, ...input }: FieldProps) {
  return (
    <FieldFrame id={input.id} label={label} hint={hint} aside={aside}>
      <Input {...input} aria-describedby={hint ? `${input.id}-hint` : undefined} className={cn('h-11 w-full', className)} />
    </FieldFrame>
  );
}

export function AuthPasswordField({ label, hint, aside, className, ...input }: Omit<FieldProps, 'type'>) {
  const [visible, setVisible] = useState(false);
  return (
    <FieldFrame id={input.id} label={label} hint={hint} aside={aside}>
      <div className="relative">
        <Input
          {...input}
          type={visible ? 'text' : 'password'}
          aria-describedby={hint ? `${input.id}-hint` : undefined}
          className={cn('h-11 w-full pr-11', className)}
        />
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          className="absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          aria-label={visible ? 'Hide password' : 'Show password'}
        >
          {visible ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
        </button>
      </div>
    </FieldFrame>
  );
}

export function AuthSpinner() {
  return (
    <span
      className="size-4 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none"
      aria-hidden
    />
  );
}

export function AuthSubmit({
  pending,
  pendingLabel,
  disabled,
  children,
}: {
  pending: boolean;
  pendingLabel: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <Button type="submit" className="h-11 w-full" disabled={pending || disabled}>
      {pending ? (
        <>
          <AuthSpinner />
          {pendingLabel}
        </>
      ) : (
        children
      )}
    </Button>
  );
}

export function AuthFooter({ children }: { children: ReactNode }) {
  return <p className="mt-8 text-sm text-muted-foreground">{children}</p>;
}
