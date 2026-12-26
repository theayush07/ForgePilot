import { redirect } from "next/navigation";
import { getServerSession } from "@/server/auth/session";

export const dynamic = "force-dynamic";

export default async function AuthLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const session = await getServerSession();
  if (session) {
    redirect("/");
  }

  return (
    <div className="fp-grid-surface flex min-h-screen flex-col items-center justify-center bg-background px-4 py-10">
      {children}
    </div>
  );
}
