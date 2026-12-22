import { data, redirect, useActionData, useNavigation, Link, type MetaFunction } from 'react-router';
import { buildPageMeta } from '~/lib/seo';
import { isCrossOriginForgery } from '~/lib/Security/requestOrigin';
import { createUser } from '../fun/auth';
import { isAuthenticated } from '~/lib/Security/Password';
import { checkAuthRateLimit, resetAuthRateLimit } from '../fun/rateLimit.server';
import { issueVerifyContext, appendVerifyContextCookie } from '../fun/verification';
import {
  AuthField,
  AuthFooter,
  AuthHeading,
  AuthNotice,
  AuthPasswordField,
  AuthSubmit,
  authLinkClass,
} from '../components/AuthForm';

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
    const username = formData.get('username') as string;
    const email = formData.get('email') as string;
    const password = formData.get('password') as string;
    const dob = formData.get('dob') as string;

    const normalizedEmail = email?.toLowerCase() || '';

    // Per-IP cap first: the per-email limit below can't stop one host from
    // registering endlessly with fresh addresses.
    const ipLimit = await checkAuthRateLimit(request, 'signup_ip');
    if (!ipLimit.allowed) {
      return data({ error: ipLimit.error || 'Too many attempts. Please wait a bit and try again.' }, { status: 429 });
    }

    const rateLimitCheck = await checkAuthRateLimit(request, 'signup', normalizedEmail);
    if (!rateLimitCheck.allowed) {
      return data({ error: rateLimitCheck.error || 'Too many attempts. Please wait a bit and try again.' }, { status: 429 });
    }

    const result = await createUser({ username, email, password, dob });

    if (!result.success) {
      return data({ error: result.error || 'Something went wrong. Please try again.' }, { status: 400 });
    }

    // Only the per-email counter is cleared on success (that address now has an
    // account and can't re-register). The per-IP counter deliberately survives,
    // otherwise a successful signup would reset the bulk-registration guard.
    await resetAuthRateLimit(request, 'signup', normalizedEmail);

    const ctxToken = await issueVerifyContext(result.userId!, 'signup');
    if (!ctxToken) {
      return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
    }
    const headers = new Headers();
    appendVerifyContextCookie(headers, ctxToken);
    return redirect('/auth/verify?type=signup', { headers });
  } catch (error) {
    console.error('Error in signup action:', error);
    return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
};

export const meta: MetaFunction = () =>
  buildPageMeta({
    title: 'Create your free account | Memories',
    description: 'Create your Memories account to upload photos and videos, build a gallery, and discover content from other creators.',
    canonicalPath: '/auth/signup',
    noindex: true,
  });

const Signup = () => {
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === 'submitting';

  return (
    <>
      <AuthHeading title="Create your account">
        Already have one?{' '}
        <Link to="/auth/login" className={authLinkClass}>
          Sign in
        </Link>
      </AuthHeading>

      <form method="post" className="space-y-5">
        {actionData?.error && <AuthNotice tone="error">{actionData.error}</AuthNotice>}

        <AuthField
          id="username"
          name="username"
          type="text"
          label="Username"
          hint="3 to 30 characters. Letters, numbers, dashes and underscores."
          required
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
        />
        <AuthField id="email" name="email" type="email" label="Email" required autoComplete="email" />
        <AuthField
          id="dob"
          name="dob"
          type="date"
          label="Date of birth"
          hint="You need to be 18 or older to join."
          required
          max={new Date(new Date().setFullYear(new Date().getFullYear() - 18)).toISOString().split('T')[0]}
        />
        <AuthPasswordField
          id="password"
          name="password"
          label="Password"
          hint="At least 8 characters, with upper and lower case letters, a number and a symbol."
          required
          autoComplete="new-password"
          minLength={8}
        />

        <AuthSubmit pending={isSubmitting} pendingLabel="Creating your account">
          Create account
        </AuthSubmit>
      </form>
    </>
  );
};

export default Signup;
