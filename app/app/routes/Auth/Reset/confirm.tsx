import { data, redirect, useActionData, useLoaderData, useNavigation, Link } from 'react-router';
import { CreatePassword } from '~/lib/Security/Password';
import db from '~/lib/Database/supabase';
import { isAuthenticated } from '~/lib/Security/Password';
import { sendPasswordResetNotification } from '../fun/email';
import { validatePasswordStrength, constantTimeDelay } from '../fun/validation';
import { validateResetToken, markResetTokenAsUsed } from '../fun/verification';
import crypto from 'crypto';
import { AuthFooter, AuthHeading, AuthNotice, AuthPasswordField, AuthSubmit, authLinkClass } from '../components/AuthForm';

export const loader = async ({ request }: { request: Request }) => {
  const is_auth = await isAuthenticated(request);
  if (is_auth) {
    return redirect('/');
  }

  const url = new URL(request.url);
  const token = url.searchParams.get('token');

  if (!token) {
    return redirect('/auth/reset');
  }

  const tokenData = await validateResetToken(token, request.headers);
  if (!tokenData) {
    return redirect('/auth/reset');
  }

  return data({ userId: tokenData.userId, email: tokenData.email, token });
};

export const action = async ({ request }: { request: Request }) => {
  try {
    const formData = await request.formData();
    const password = formData.get('password') as string;
    const confirmPassword = formData.get('confirmPassword') as string;
    const token = formData.get('token') as string;

    if (!password || !confirmPassword || !token) {
      return data({ error: 'Please fill in all fields.' }, { status: 400 });
    }

    const tokenData = await validateResetToken(token, request.headers);
    if (!tokenData) {
      await constantTimeDelay();
      return data({ error: 'This link has expired. Please request a new password reset.' }, { status: 400 });
    }

    if (!db) {
      return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
    }

    const { data: user, error: userError } = await db
      .from('users')
      .select('is_memories')
      .eq('id', tokenData.userId)
      .maybeSingle();

    if (userError || !user) {
      return data({ error: 'Something went wrong. Please try again.' }, { status: 400 });
    }

    if (user.is_memories) {
      return data({ error: 'Something went wrong. Please try again.' }, { status: 400 });
    }

    const passwordValidation = validatePasswordStrength(password);
    if (!passwordValidation.valid) {
      return data({ error: 'Please choose a stronger password.' }, { status: 400 });
    }

    if (password !== confirmPassword) {
      await constantTimeDelay();
      return data({ error: 'Passwords don\'t match. Please try again.' }, { status: 400 });
    }

    if (!db) {
      return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
    }

    const passwordHash = await CreatePassword(password);
    if (!passwordHash) {
      return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
    }

    const { error } = await db
      .from('passwords')
      .upsert({
        id: tokenData.userId,
        password: passwordHash,
        updated_at: new Date().toISOString()
      }, {
        onConflict: 'id'
      });

    if (error) {
      console.error('Error updating password:', error);
      return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
    }

    const newC_usr = crypto.randomUUID();
    const { error: cUserError } = await db
      .from('users')
      .update({ c_usr: newC_usr })
      .eq('id', tokenData.userId);

    if (cUserError) {
      console.error('Error updating c_usr:', cUserError);
      return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
    }

    const { data: userData } = await db
      .from('users')
      .select('email')
      .eq('id', tokenData.userId)
      .maybeSingle();

    await markResetTokenAsUsed(tokenData.userId);

    if (userData?.email) {
      await sendPasswordResetNotification(userData.email, request);
    }

    return redirect('/auth/login?passwordReset=true');
  } catch (error) {
    console.error('Error in reset confirm action:', error);
    return data({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
};

const ResetConfirm = () => {
  const loaderData = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === 'submitting';

  return (
    <>
      <AuthHeading title="Choose a new password">Use one you don't use anywhere else.</AuthHeading>

      <form method="post" className="space-y-5">
        <input type="hidden" name="token" value={loaderData.token} />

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
