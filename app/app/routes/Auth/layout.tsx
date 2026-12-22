import { data, Outlet, redirect } from 'react-router'
import { isAuthenticated } from '~/lib/Security/Password';
import { useLoaderData } from 'react-router';
import { getAllKeys } from '~/lib/Security/unsharedkeyEncryption/Combined/Verification/TokenKeys';
import SetToken from '~/lib/Security/unsharedkeyEncryption/Combined/Verification/SetToken';
import Logo from '~/components/Navbar/Logo/Logo';

export const loader = async ({ request }: { request: Request }) => {
  const is_auth = await isAuthenticated(request);
  const url = new URL(request.url);
  const addAccount = url.searchParams.get('addAccount') === '1';
  const isLoginRoute = url.pathname.endsWith('/login');
  if (is_auth && !addAccount) {
    const searchParams = url.searchParams.toString();
    const redirectUrl = searchParams ? `/?${searchParams}` : '/';
    return redirect(redirectUrl);
  }
  if (is_auth && addAccount && !isLoginRoute) {
    const searchParams = url.searchParams.toString();
    const redirectUrl = searchParams ? `/?${searchParams}` : '/';
    return redirect(redirectUrl);
  }

  const keys = await getAllKeys(['temp_token']);
  if(!keys) {
    return data({ error: true }, { status: 500 });
  }

  const tempToken = await SetToken(request.headers, {
    expiresIn: '1h',
    algorithm: 'HS512'
  }, ['temp_token']);

  if(!tempToken) {
    return data({ error: true }, { status: 500 });
  }

  return data({ error: false }, { status: 200 });
}

const layout = () => {
  const data = useLoaderData<typeof loader>();

  if (data?.error) {
    return (
      <div className="mx-auto flex min-h-[60dvh] w-full max-w-sm flex-col justify-center px-1 py-10">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">We'll be right back</h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          Something's not working right now. Please try again in a moment.
        </p>
      </div>
    );
  }

  return (
    <div className="@container">
      <div className="flex min-h-[calc(100dvh-6rem)] items-start justify-center py-8 @3xl:items-center">
        <div className="grid w-full max-w-sm overflow-hidden @3xl:max-w-5xl @3xl:grid-cols-2 @3xl:rounded-2xl @3xl:border @3xl:border-border @3xl:bg-background">
          <aside className="relative hidden min-h-[36rem] overflow-hidden bg-muted @3xl:block">
            <Logo bare className="absolute -right-24 -top-28 h-auto w-[90%] text-primary" />
            <div className="absolute inset-x-0 bottom-0 p-10">
              <p className="text-4xl leading-[1.1] font-semibold tracking-tight text-foreground">
                Your moments,
                <br />
                kept close.
              </p>
              <p className="mt-4 max-w-xs text-base leading-relaxed text-muted-foreground">
                Upload your photos and videos, share what you love, and come back to them whenever you want.
              </p>
            </div>
          </aside>

          <div className="flex flex-col justify-center px-1 @3xl:px-12 @3xl:py-12">
            <Outlet />
          </div>
        </div>
      </div>
    </div>
  );
};

export default layout
