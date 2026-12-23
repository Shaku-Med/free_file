import { useState, useEffect, useRef } from 'react';
import { data, redirect, useActionData, useLoaderData, useNavigation, useSearchParams, Link, type MetaFunction } from 'react-router';
import { buildPageMeta } from '~/lib/seo';
import { isCrossOriginForgery } from '~/lib/Security/requestOrigin';
import {
  getVerificationRecord,
  verifyCode,
  isVerificationCodeExpired,
  deleteVerificationRecord,
  generateResetToken,
  incrementVerificationAttempts,
  readVerifyContext,
  clearVerifyContextCookie,
  appendResetTokenCookie,
  type VerifyFlow,
} from '../fun/verification';
import { resendVerificationCode } from '../fun/auth';
import db from '~/lib/Database/supabase';
import { isAuthenticated } from '~/lib/Security/Password';
import { checkAuthRateLimit, resetAuthRateLimit } from '../fun/rateLimit.server';
import { isValidVerificationCode, constantTimeDelay } from '../fun/validation';
import { Input } from '~/components/ui/input';
import { AuthFooter, AuthHeading, AuthNotice, AuthSubmit, authLinkClass } from '../components/AuthForm';

const MAX_CODE_ATTEMPTS = 5;

/** Anyone can start a reset for any account, so that flow gives one answer whether the account exists or not. */
const codeError = (type: VerifyFlow, error: string, status = 400) =>
  type === 'reset'
    ? data({ error: "That code didn't work. Check it, or ask for a new one." }, { status: 400 })
    : data({ error }, { status });

export const loader = async ({ request }: { request: Request }) => {
  const is_auth = await isAuthenticated(request);
  if (is_auth) {
    return redirect('/');
  }

  // userId/type come from the signed HttpOnly cookie, NOT the URL  the URL
  // ?userId= is ignored so it can't be edited to target another account.
  const ctx = await readVerifyContext(request);
  if (!ctx) {
    return redirect('/auth/login');
  }

  if (ctx.type === 'reset') {
    return data({ email: '', type: ctx.type });
  }

  if (!db) {
    return redirect('/auth/login');
  }

  const { data: user, error: userError } = await db
    .from('users')
    .select('email, is_memories')
    .eq('id', ctx.userId)
    .maybeSingle();

  if (userError || !user || user.is_memories) {
    return redirect('/auth/login');
  }

  return data({ email: maskEmail(user.email), type: ctx.type });
};

function maskEmail(email: unknown): string {
  if (typeof email !== 'string' || !email.includes('@')) return '';
  const [local, domain] = email.split('@');
  const head = local.slice(0, 2);
  return `${head}${'*'.repeat(Math.min(Math.max(local.length - head.length, 1), 5))}@${domain}`;
}

export const action = async ({ request }: { request: Request }) => {
  try {
    if (isCrossOriginForgery(request)) {
      return data({ error: 'Invalid request origin.' }, { status: 403 });
    }
    const formData = await request.formData();
    const code = formData.get('code') as string;
    const actionType = formData.get('actionType') as string;

    // Trust ONLY the signed cookie for identity. Form/URL userId is ignored.
    const ctx = await readVerifyContext(request);
    if (!ctx) {
      return data({ error: 'Your session expired. Please start again.' }, { status: 401 });
    }
    const { userId, type } = ctx;

    if (actionType === 'resend') {
      const rateLimitCheck = await checkAuthRateLimit(request, 'resend', userId);
      if (!rateLimitCheck.allowed) {
        return data({ error: rateLimitCheck.error || 'Too many attempts. Please wait a bit and try again.' }, { status: 429 });
      }

      const sending = resendVerificationCode(userId, type);
      if (type !== 'reset') {
        const result = await sending;
        if (!result.success) {
          return data({ error: result.error || 'Something went wrong. Please try again.' }, { status: 400 });
        }
      }

      // Deliberately NOT resetting the resend limit here. A *successful* resend
      // is the thing being rationed — clearing the counter on success made the
      // 3/hour cap unreachable, allowing unlimited verification emails to a
      // victim's inbox (and unlimited spend/reputation damage on our sender).
      return data({ success: true, message: 'A new code has been sent to your email.' });
    }

    if (!code || !isValidVerificationCode(code)) {
      await constantTimeDelay();
      return data({ error: 'Please enter the 6-digit code from your email.' }, { status: 400 });
    }

    const rateLimitCheck = await checkAuthRateLimit(request, 'verify', userId);
    if (!rateLimitCheck.allowed) {
      return data({ error: rateLimitCheck.error || 'Too many attempts. Please wait a bit and try again.' }, { status: 429 });
    }

    if (!db) {
      return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
    }

    const { data: user } = await db
      .from('users')
      .select('is_memories')
      .eq('id', userId)
      .maybeSingle();

    if (user?.is_memories) {
      return data({ error: 'Something went wrong. Please try again.' }, { status: 400 });
    }

    // No record (incl. the enumeration-safe sentinel id) → generic expired.
    const record = await getVerificationRecord(userId);
    if (!record) {
      return codeError(type, 'Your code has expired. Please request a new one.');
    }

    if (isVerificationCodeExpired(record.expires_at)) {
      await deleteVerificationRecord(userId);
      return codeError(type, 'Your code has expired. Please request a new one.');
    }

    // Hard per-code attempt cap. Burns the code after MAX_CODE_ATTEMPTS wrong
    // guesses, killing targeted brute-force regardless of rate-limit timing.
    if (typeof record.attempts === 'number' && record.attempts >= MAX_CODE_ATTEMPTS) {
      await deleteVerificationRecord(userId);
      return codeError(type, 'Too many incorrect attempts. Please request a new code.', 429);
    }

    const isValid = await verifyCode(code, record.code_hash);

    await constantTimeDelay(50);

    if (!isValid) {
      const attempts = await incrementVerificationAttempts(userId);
      if (attempts !== null && attempts >= MAX_CODE_ATTEMPTS) {
        await deleteVerificationRecord(userId);
        return codeError(type, 'Too many incorrect attempts. Please request a new code.', 429);
      }
      return codeError(type, "That code doesn't look right. Please check and try again.");
    }

    await resetAuthRateLimit(request, 'verify', userId);
    await deleteVerificationRecord(userId);

    if (type === 'signup') {
      const { error } = await db
        .from('users')
        .update({ verified: true, unverified_expire: null })
        .eq('id', userId);

      if (error) {
        return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
      }

      const headers = new Headers();
      clearVerifyContextCookie(headers);
      return redirect('/auth/login?verified=true', { headers });
    }

    if (type === 'reset') {
      const resetToken = await generateResetToken(userId, request.headers);
      if (!resetToken) {
        return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
      }
      const headers = new Headers();
      clearVerifyContextCookie(headers);
      appendResetTokenCookie(headers, resetToken);
      return redirect('/auth/reset/confirm', { headers });
    }

    const headers = new Headers();
    clearVerifyContextCookie(headers);
    return redirect('/auth/login?verified=true', { headers });
  } catch (error) {
    console.error('Error in verify action:', error);
    return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
};

export const meta: MetaFunction = () =>
  buildPageMeta({
    title: 'Verify your email | Memories',
    description: 'Verify your email address to complete your Memories account setup and start using your profile.',
    canonicalPath: '/auth/verify',
    noindex: true,
  });

const Verify = () => {
  const loaderData = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const [code, setCode] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);
  const resendFormRef = useRef<HTMLFormElement>(null);
  const isSubmitting = navigation.state === 'submitting';

  useEffect(() => {
    if (resendCooldown > 0) {
      const timer = setTimeout(() => setResendCooldown(resendCooldown - 1), 1000);
      return () => clearTimeout(timer);
    }
  }, [resendCooldown]);

  const handleResend = () => {
    if (resendCooldown > 0) return;
    setResendCooldown(60);
    resendFormRef.current?.submit();
  };

  const handleCodeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value.replace(/\D/g, '').slice(0, 6);
    setCode(value);
  };

  const maskedEmail = loaderData.email || "your email address";

  return (
    <>
      <AuthHeading title="Check your email">
        {loaderData.type === 'reset' ? (
          'If that account exists, we sent a 6-digit code to its email address.'
        ) : (
          <>
            We sent a 6-digit code to <span className="font-medium break-words text-foreground">{maskedEmail}</span>.
          </>
        )}
      </AuthHeading>

      <form method="post" className="space-y-5">
        {actionData && 'error' in actionData && <AuthNotice tone="error">{actionData.error}</AuthNotice>}
        {actionData && 'message' in actionData && <AuthNotice tone="success">{actionData.message}</AuthNotice>}

        <div>
          <label htmlFor="code" className="mb-2 block text-sm font-medium text-foreground">
            Verification code
          </label>
          <Input
            id="code"
            name="code"
            type="text"
            inputMode="numeric"
            required
            value={code}
            onChange={handleCodeChange}
            maxLength={6}
            className="h-14 w-full px-4 text-2xl font-medium tracking-[0.35em] tabular-nums md:text-2xl"
            autoComplete="one-time-code"
            autoFocus
          />
        </div>

        <AuthSubmit pending={isSubmitting} pendingLabel="Checking your code" disabled={code.length !== 6}>
          Verify
        </AuthSubmit>
      </form>

      <form ref={resendFormRef} method="post" className="hidden">
        <input type="hidden" name="actionType" value="resend" />
      </form>

      <p className="mt-5 text-sm text-muted-foreground">
        Didn't get it?{' '}
        <button
          type="button"
          onClick={handleResend}
          disabled={resendCooldown > 0 || isSubmitting}
          className={`${authLinkClass} tabular-nums disabled:cursor-not-allowed disabled:text-muted-foreground disabled:no-underline`}
        >
          {resendCooldown > 0 ? `Send again in ${resendCooldown}s` : 'Send a new code'}
        </button>
      </p>

      <AuthFooter>
        <Link to="/auth/login" className={authLinkClass}>
          Back to sign in
        </Link>
      </AuthFooter>
    </>
  );
};

export default Verify;
