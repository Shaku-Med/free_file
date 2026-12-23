import { data, redirect, useActionData, useNavigation, Link, type MetaFunction } from 'react-router';
import { buildPageMeta } from '~/lib/seo';
import { isCrossOriginForgery } from '~/lib/Security/requestOrigin';
import { isAuthenticated } from '~/lib/Security/Password';
import db from '~/lib/Database/supabase';
import crypto from 'crypto';
import { generateVerificationCode, hashVerificationCode, saveVerificationCode, issueVerifyContext, appendVerifyContextCookie } from '../fun/verification';
import { sendVerificationEmail } from '../fun/email';
import { checkAuthRateLimit } from '../fun/rateLimit.server';
import { normalizeIdentifier, sanitizeString, isValidEmail, constantTimeDelay } from '../fun/validation';
import { AuthField, AuthFooter, AuthHeading, AuthNotice, AuthSubmit, authLinkClass } from '../components/AuthForm';

async function redirectToVerifyReset(userId: string): Promise<Response> {
  const token = await issueVerifyContext(userId, 'reset');
  const headers = new Headers();
  if (token) appendVerifyContextCookie(headers, token);
  return redirect('/auth/verify?type=reset', { headers });
}

export const loader = async ({ request }: { request: Request }) => {
  const is_auth = await isAuthenticated(request);
  if (is_auth) {
    return redirect('/');
  }
  return data(null);
};

export const action = async ({ request }: { request: Request }) => {
  try {
    if (isCrossOriginForgery(request)) {
      return data({ error: 'Invalid request origin.' }, { status: 403 });
    }
    const formData = await request.formData();
    const identifier = formData.get('identifier') as string;

    if (!identifier || !identifier.trim()) {
      return data({ error: 'Please enter your username or email.' }, { status: 400 });
    }

    const sanitized = sanitizeString(identifier, 320);
    const normalized = normalizeIdentifier(sanitized);

    if (normalized.length < 3) {
      return data({ error: 'Please enter a valid username or email.' }, { status: 400 });
    }

    // Per-IP cap first, so one host can't spray reset mail across many accounts
    // (the per-identifier limit below only rations a single target).
    const ipLimit = await checkAuthRateLimit(request, 'reset_ip');
    if (!ipLimit.allowed) {
      return data({ error: ipLimit.error || 'Too many attempts. Please wait a bit and try again.' }, { status: 429 });
    }

    const rateLimitCheck = await checkAuthRateLimit(request, 'reset', normalized);
    if (!rateLimitCheck.allowed) {
      return data({ error: rateLimitCheck.error || 'Too many attempts. Please wait a bit and try again.' }, { status: 429 });
    }

    if (!db) {
      return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
    }

    const isEmail = normalized.includes('@');
    let user = null;

    if (isEmail) {
      if (!isValidEmail(normalized)) {
        return data({ error: 'Please enter a valid email address.' }, { status: 400 });
      }
      const { data: userData, error } = await db
        .from('users')
        .select('id, email, is_memories')
        .eq('email', normalized)
        .maybeSingle();
      if (!error && userData && !userData.is_memories) user = userData;
    } else {
      const { data: userData, error } = await db
        .from('users')
        .select('id, email, is_memories')
        .eq('username', normalized)
        .maybeSingle();
      if (!error && userData && !userData.is_memories) user = userData;
    }

    if (!user) {
      // Enumeration-safe: issue a context for a non-resolvable id so the
      // verify page renders identically to the real path.
      await constantTimeDelay();
      return redirectToVerifyReset(crypto.randomUUID());
    }

    const code = generateVerificationCode();
    const codeHash = await hashVerificationCode(code);

    if (!codeHash) {
      return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
    }

    const saved = await saveVerificationCode(user.id, codeHash, 1);
    if (!saved) {
      return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
    }

    // Not awaited: the wait for the mail server would tell a real account from a
    // made up one. Failures are logged, and the next page can send a new code.
    void sendVerificationEmail(user.email, code, 'reset');

    // Deliberately NOT clearing the reset counter here. Sending the mail IS the
    // rationed action — resetting on success made the 3/hour cap unreachable and
    // allowed unlimited password-reset emails to any victim's inbox.
    return redirectToVerifyReset(user.id);
  } catch (error) {
    console.error('Error in reset action:', error);
    return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
};

export const meta: MetaFunction = () =>
  buildPageMeta({
    title: 'Reset your password | Memories',
    description: 'Reset your Memories account password to regain access to your account and content.',
    canonicalPath: '/auth/reset',
    noindex: true,
  });

const Reset = () => {
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === 'submitting';

  return (
    <>
      <AuthHeading title="Reset your password">
        Tell us your username or email and we'll send a 6-digit code to the address on your account.
      </AuthHeading>

      <form method="post" className="space-y-5">
        {actionData && 'error' in actionData && <AuthNotice tone="error">{actionData.error}</AuthNotice>}

        <AuthField
          id="identifier"
          name="identifier"
          type="text"
          label="Username or email"
          required
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
        />

        <AuthSubmit pending={isSubmitting} pendingLabel="Sending your code">
          Send code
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

export default Reset;
