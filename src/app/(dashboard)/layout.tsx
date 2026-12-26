import { AppShell } from "@/components/layout/app-shell";
import { getEnvironmentReadiness } from "@/lib/env";
import { requireServerSession } from "@/server/auth/session";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const session = await requireServerSession();
  const readiness = getEnvironmentReadiness();

  return (
    <AppShell
      readiness={readiness}
      user={{
        id: session.user.id,
        name: session.user.name,
        email: session.user.email,
      }}
    >
      {children}
    </AppShell>
  );
}
