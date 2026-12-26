import type { Metadata } from "next";
import { TooltipProvider } from "@/components/ui/tooltip";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "ForgePilot — Multi-Agent AI Software Engineering Platform",
    template: "%s · ForgePilot",
  },
  description:
    "Collaborative multi-agent engineering workspace for planning, architecture, code generation, security review, and isolated test execution.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen font-sans">
        <TooltipProvider delayDuration={150}>{children}</TooltipProvider>
      </body>
    </html>
  );
}
