import crypto from 'crypto';
import { data, redirect, useActionData, useNavigation, Link } from 'react-router';
import { CreatePassword, isAuthenticated } from '~/lib/Security/Password';
import { isCrossOriginForgery } from '~/lib/Security/requestOrigin';
import db from '~/lib/Database/supabase';
import { sendPasswordResetNotification } from '../fun/email';
import { checkAuthRateLimit } from '../fun/rateLimit.server';
import { validatePasswordStrength } from '../fun/validation';
import { validateResetToken, claimResetToken, clearResetTokenCookie } from '../fun/verification';
import { AuthFooter, AuthHeading, AuthNotice, AuthPasswordField, AuthSubmit, authLinkClass } from '../components/AuthForm';

const fail = (error: string, status: number) => data({ error }, { status });
const SOMETHING_WRONG = 'Something went wrong. Please try again.';
const LINK_EXPIRED = 'This link has expired. Please request a new password reset.';

export const loader = async ({ request }: { request: Request }) => {
  if (await isAuthenticated(request)) return redirect('/');
  if (!(await validateResetToken(request.headers))) return redirect('/auth/reset');
  return null;
};

export const action = async ({ request }: { request: Request }) => {
  try {
    if (isCrossOriginForgery(request)) return fail('Invalid request origin.', 403);

    const limit = await checkAuthRateLimit(request, 'reset_confirm');
    if (!limit.allowed) {
      return fail(limit.error || 'Too many attempts. Please wait a bit and try again.', 429);
    }

    const formData = await request.formData();
    const password = formData.get('password');
    const confirmPassword = formData.get('confirmPassword');
    if (typeof password !== 'string' || typeof confirmPassword !== 'string' || !password || !confirmPassword) {
      return fail('Please fill in all fields.', 400);
    }
    if (!validatePasswordStrength(password).valid) return fail('Please choose a stronger password.', 400);
    if (password !== confirmPassword) return fail("Passwords don't match. Please try again.", 400);

    const token = await validateResetToken(request.headers);
    if (!token) return fail(LINK_EXPIRED, 400);

    const passwordHash = await CreatePassword(password);
    if (!db || !passwordHash) return fail(SOMETHING_WRONG, 500);
    if (!(await claimResetToken(token))) return fail(LINK_EXPIRED, 400);

    // A new c_usr signs out every device. It goes first, so a failure halfway
    // never leaves an intruder signed in beside a new password.
    const { error: signOutError } = await db
      .from('users')
      .update({ c_usr: crypto.randomUUID() })
      .eq('id', token.userId);
    if (signOutError) {
      console.error('Error updating c_usr:', signOutError);
      return fail(SOMETHING_WRONG, 500);
    }

    const { error: passwordError } = await db
      .from('passwords')
      .upsert(
        { id: token.userId, password: passwordHash, updated_at: new Date().toISOString() },
        { onConflict: 'id' },
      );
    if (passwordError) {
      console.error('Error updating password:', passwordError);
      return fail(SOMETHING_WRONG, 500);
    }

    await sendPasswordResetNotification(token.email, request);

    const headers = new Headers();
    clearResetTokenCookie(headers);
    return redirect('/auth/login?passwordReset=true', { headers });
  } catch (error) {
    console.error('Error in reset confirm action:', error);
    return fail(SOMETHING_WRONG, 500);
  }
};

const ResetConfirm = () => {
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === 'submitting';

  return (
    <>
      <AuthHeading title="Choose a new password">Use one you don't use anywhere else.</AuthHeading>

      <form method="post" className="space-y-5">
        {actionData?.error && <AuthNotice tone="error">{actionData.error}</AuthNotice>}

        <AuthPasswordField
          id="password"
          name="password"
          label="New password"
          hint="At least 8 characters, with upper and lower case letters, a number and a symbol."
          required
          autoComplete="new-password"
          minLength={8}
        />
        <AuthPasswordField
          id="confirmPassword"
          name="confirmPassword"
          label="Type it again"
          required
          autoComplete="new-password"
          minLength={8}
        />

        <AuthSubmit pending={isSubmitting} pendingLabel="Saving your password">
          Save password
        </AuthSubmit>
      </form>

      <AuthFooter>
        <Link to="/auth/login" className={authLinkClass}>
          Back to sign in
        </Link>
      </AuthFooter>
    </>
  );
};

export default ResetConfirm;
