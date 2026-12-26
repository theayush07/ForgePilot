import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { getAuth, type AuthSession } from "./index";

/**
 * Verifies the current request's Better Auth session against PostgreSQL.
 * Returns null when unauthenticated or if the session cookie is invalid/expired.
 */
export async function getServerSession(requestHeaders?: Headers): Promise<AuthSession | null> {
  const resolvedHeaders = requestHeaders ?? (await headers());
  const session = await getAuth().api.getSession({
    headers: resolvedHeaders,
  });
  return session ?? null;
}

/**
 * Enforces an authenticated session inside Server Components / Layouts.
 * Redirects unauthenticated requests to /sign-in.
 */
export async function requireServerSession(): Promise<AuthSession> {
  const session = await getServerSession();
  if (!session) {
    redirect("/sign-in");
  }
  return session;
}

/**
 * Enforces an authenticated session inside Next.js API Route Handlers.
 * Returns either `{ session }` or `{ errorResponse: 401 NextResponse }`.
 */
export async function requireApiSession(
  request?: Request,
): Promise<
  | { session: AuthSession; errorResponse: null }
  | { session: null; errorResponse: NextResponse<{ error: string }> }
> {
  const session = await getServerSession(request?.headers);
  if (!session) {
    return {
      session: null,
      errorResponse: NextResponse.json(
        { error: "Authentication required" },
        { status: 401, headers: { "Cache-Control": "no-store" } },
      ),
    };
  }
  return { session, errorResponse: null };
}
