import { useState } from 'react';
import {
  data,
  redirect,
  useActionData,
  useNavigation,
  Link,
  useSearchParams,
  useLoaderData,
  type MetaFunction,
} from 'react-router';
import { buildPageMeta } from '~/lib/seo';
import { Button } from '~/components/ui/button';
import { Avatar, AvatarFallback, AvatarImage } from '~/components/ui/avatar';
import { loginUser, appendSessionCookie } from '../fun/auth';
import { isAuthenticated } from '~/lib/Security/Password';
import { getCookie } from '~/lib/Security/Token';
import {
  appendAltAccountsCookie,
  parkCurrentInVault,
  readAltAccountsFromRequest,
  safeServerRedirect,
} from '~/lib/Security/accountVault';
import { PasskeyUserMessage, friendlyPasskeyClientError } from '~/lib/webauthn/userMessages';
import { checkAuthRateLimit, resetAuthRateLimit } from '../fun/rateLimit.server';
import { isCrossOriginForgery } from '~/lib/Security/requestOrigin';
import { issueVerifyContext, appendVerifyContextCookie } from '../fun/verification';
import { getProfilePicUrl } from '~/lib/utils/profilePic';
import { Fingerprint } from 'lucide-react';
import {
  AuthField,
  AuthFooter,
  AuthHeading,
  AuthNotice,
  AuthPasswordField,
  AuthSpinner,
  AuthSubmit,
  authLinkClass,
} from '../components/AuthForm';

export const loader = async ({ request }: { request: Request }) => {
  const url = new URL(request.url);
  const addAccount = url.searchParams.get('addAccount') === '1';
  const is_auth = await isAuthenticated(request);
  if (is_auth && !addAccount) {
    const searchParams = url.searchParams.toString();
    const redirectUrl = searchParams ? `/?${searchParams}` : '/';
    return redirect(redirectUrl);
  }
  const alt = readAltAccountsFromRequest(request.headers);
  const altAccounts = alt.map(({ id, u, pic }) => ({
    id,
    username: u,
    profile_pic: pic ?? null,
  }));
  return data({ addAccount: Boolean(is_auth && addAccount), altAccounts });
};

export const action = async ({ request }: { request: Request }) => {
  try {
    if (isCrossOriginForgery(request)) {
      return data({ error: 'Invalid request origin.' }, { status: 403 });
    }
    const formData = await request.formData();
    const identifier = formData.get('identifier') as string;
    const password = formData.get('password') as string;
    const addAccount = formData.get('addAccount') === '1';

    const normalizedIdentifier = identifier?.toLowerCase() || '';

    // Per-IP cap first (stops password spraying across many accounts), then
    // the tighter per-identifier cap.
    const ipLimit = await checkAuthRateLimit(request, 'login_ip');
    if (!ipLimit.allowed) {
      return data({ error: ipLimit.error || 'Too many attempts. Please wait a bit and try again.' }, { status: 429 });
    }
    const rateLimitCheck = await checkAuthRateLimit(request, 'login', normalizedIdentifier);
    if (!rateLimitCheck.allowed) {
      return data({ error: rateLimitCheck.error || 'Too many attempts. Please wait a bit and try again.' }, { status: 429 });
    }

    const oldToken = addAccount ? getCookie('c_user', request.headers) : null;
    const oldUser =
      addAccount && oldToken ? await isAuthenticated(request, ['id', 'username', 'profile_pic']) : null;

    const result = await loginUser({ identifier, password }, request);

    if (!result.success) {
      if (result.needsVerification && result.userId) {
        const ctxToken = await issueVerifyContext(result.userId, 'signup');
        if (!ctxToken) {
          return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
        }
        const headers = new Headers();
        appendVerifyContextCookie(headers, ctxToken);
        return redirect('/auth/verify?type=signup', { headers });
      }
      return data({ error: result.error || 'Incorrect username or password. Please try again.' }, { status: 401 });
    }

    if (!result.token || !result.userId) {
      return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
    }

    await resetAuthRateLimit(request, 'login', identifier.toLowerCase());

    const url = new URL(request.url);
    const redirectTo = safeServerRedirect(request, url.searchParams.get('redirect'));

    let vault = readAltAccountsFromRequest(request.headers);
    // Drop any stale parked session for the account that just logged in.
    const hadStaleEntry = vault.some((a) => a.id === result.userId);
    vault = vault.filter((a) => a.id !== result.userId);
    if (addAccount && oldToken && oldUser) {
      vault = parkCurrentInVault(vault, oldToken, {
        id: oldUser.id,
        username: oldUser.username,
        profile_pic: oldUser.profile_pic,
      }, result.userId);
    }

    const headers = new Headers();
    appendSessionCookie(headers, result.token);
    if ((addAccount && oldToken && oldUser) || hadStaleEntry) {
      appendAltAccountsCookie(headers, vault);
    }

    return redirect(redirectTo, { headers });
  } catch (error) {
    console.error('Error in login action:', error);
    return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
};

export const meta: MetaFunction = () =>
  buildPageMeta({
    title: 'Sign In to your account | Memories',
    description: 'Sign in to your Memories account to view your feed, upload content, and get to your saved videos and profile.',
    canonicalPath: '/auth/login',
    noindex: true,
  });

function safeClientRedirect(path: string | null): string {
  // Must be a same-origin absolute path. Reject protocol-relative ("//host")
  // and backslash tricks ("/\\host") that browsers normalize to off-site URLs.
  if (!path || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return '/';
  return path.length > 500 ? '/' : path;
}

const Login = () => {
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const [searchParams] = useSearchParams();
  const loaderData = useLoaderData<typeof loader>();
  const { addAccount, altAccounts } = loaderData;
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [passkeyPending, setPasskeyPending] = useState(false);
  const [switchPending, setSwitchPending] = useState<string | null>(null);
  const [identifierValue, setIdentifierValue] = useState('');
  const [passwordPromptFor, setPasswordPromptFor] = useState<string | null>(null);
  const isSubmitting = navigation.state === 'submitting';
  const redirectAfterLogin = safeClientRedirect(searchParams.get('redirect'));
  const justVerified = searchParams.get('verified') === 'true';
  const justResetPassword = searchParams.get('passwordReset') === 'true';
  const addAccountParam = searchParams.get('addAccount') === '1';

  // Prefill the username and focus the password field.
  const promptPasswordFor = (username: string) => {
    setIdentifierValue(username);
    setPasswordPromptFor(username);
    setPasskeyError(null);
    requestAnimationFrame(() => {
      (document.getElementById('password') as HTMLInputElement | null)?.focus();
    });
  };

  // Authenticated visitors get the token switch; otherwise (401/403) fall back to password login.
  const switchToAccount = async (acc: { id: string; username: string }) => {
    setSwitchPending(acc.id);
    setPasskeyError(null);
    setPasswordPromptFor(null);
    try {
      const res = await fetch('/api/auth/switch-account', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ userId: acc.id }),
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          promptPasswordFor(acc.username);
          return;
        }
        const payload = await res.json().catch(() => ({}));
        setPasskeyError(
          typeof payload?.error === 'string' ? payload.error : 'Could not switch account.'
        );
        return;
      }
      window.location.assign(redirectAfterLogin);
    } catch {
      setPasskeyError('Could not switch account.');
    } finally {
      setSwitchPending(null);
    }
  };

  const signInWithPasskey = async () => {
    setPasskeyError(null);
    setPasskeyPending(true);
    try {
      const { startAuthentication } = await import('@simplewebauthn/browser');
      const optRes = await fetch('/api/webauthn/login-options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: '{}',
      });
      const optPayload = await optRes.json().catch(() => ({}));
      if (!optRes.ok) {
        setPasskeyError(
          typeof optPayload?.error === 'string' ? optPayload.error : PasskeyUserMessage.loginStartFailed
        );
        return;
      }
      const { flowId, options } = optPayload;
      if (!flowId || !options) {
        setPasskeyError(PasskeyUserMessage.loginStartFailed);
        return;
      }
      const assertion = await startAuthentication({ optionsJSON: options });
      const verifyRes = await fetch('/api/webauthn/login-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          flowId,
          response: assertion,
          redirect: redirectAfterLogin,
          addAccount: addAccountParam,
        }),
      });
      const verifyPayload = await verifyRes.json().catch(() => ({}));
      if (!verifyRes.ok) {
        setPasskeyError(
          typeof verifyPayload?.error === 'string' ? verifyPayload.error : PasskeyUserMessage.loginDidNotWork
        );
        return;
      }
      const next = safeClientRedirect(verifyPayload?.redirect ?? redirectAfterLogin);
      window.location.assign(next);
    } catch (e) {
      setPasskeyError(friendlyPasskeyClientError(e));
    } finally {
      setPasskeyPending(false);
    }
  };

  return (
    <>
      <AuthHeading title={addAccount ? 'Add another account' : 'Sign in'}>
        {addAccount
          ? 'Use a different username or email. You stay signed in here and can switch back any time.'
          : 'Welcome back. Pick up where you left off.'}
      </AuthHeading>

      {justVerified && (
        <AuthNotice tone="success" className="mb-6">
          Your email is verified. You can sign in now.
        </AuthNotice>
      )}
      {justResetPassword && (
        <AuthNotice tone="success" className="mb-6">
          Your password is updated. Sign in with the new one.
        </AuthNotice>
      )}

      {!addAccount && altAccounts.length > 0 && (
        <section className="mb-7" aria-labelledby="saved-accounts">
          <h2 id="saved-accounts" className="mb-2 text-sm font-medium text-foreground">
            Accounts on this device
          </h2>
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
            {altAccounts.map((acc) => (
              <li key={acc.id}>
                <button
                  type="button"
                  className="flex min-h-14 w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
                  disabled={!!switchPending}
                  onClick={() => void switchToAccount(acc)}
                >
                  <Avatar className="size-9 shrink-0">
                    <AvatarImage src={getProfilePicUrl(acc.profile_pic ?? undefined)} alt="" />
                    <AvatarFallback className="bg-muted text-sm font-medium text-foreground">
                      {acc.username.charAt(0).toUpperCase()}
                    </AvatarFallback>
                  </Avatar>
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{acc.username}</span>
                  {switchPending === acc.id && <AuthSpinner />}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <form method="post" className="space-y-5">
        {addAccount && <input type="hidden" name="addAccount" value="1" />}
        {passwordPromptFor && (
          <AuthNotice tone="info">
            Enter the password for <span className="font-medium">{passwordPromptFor}</span> to sign back in.
          </AuthNotice>
        )}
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
          value={identifierValue}
          onChange={(e) => setIdentifierValue(e.target.value)}
        />
        <AuthPasswordField
          id="password"
          name="password"
          label="Password"
          required
          autoComplete="current-password"
          aside={
            <Link
              to="/auth/reset"
              className="rounded-sm text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Forgot password?
            </Link>
          }
        />

        <AuthSubmit pending={isSubmitting} pendingLabel={addAccount ? 'Adding account' : 'Signing in'}>
          {addAccount ? 'Add account' : 'Sign in'}
        </AuthSubmit>
      </form>

      <Button
        type="button"
        variant="outline"
        className="mt-3 h-11 w-full"
        disabled={isSubmitting || passkeyPending}
        onClick={() => void signInWithPasskey()}
      >
        {passkeyPending ? <AuthSpinner /> : <Fingerprint />}
        {passkeyPending ? 'Waiting for your passkey' : 'Use a passkey'}
      </Button>

      {passkeyError && (
        <AuthNotice tone="error" className="mt-3">
          {passkeyError}
        </AuthNotice>
      )}

      <AuthFooter>
        New to Memories?{' '}
        <Link to="/auth/signup" className={authLinkClass}>
          Create an account
        </Link>
      </AuthFooter>
    </>
  );
}

export default Login;
