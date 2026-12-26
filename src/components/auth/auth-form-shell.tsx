import type { ReactNode } from "react";
import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

interface AuthFormShellProps {
  title: string;
  description: string;
  footerPrompt: string;
  footerLinkLabel: string;
  footerHref: string;
  children: ReactNode;
}

export function AuthFormShell({
  title,
  description,
  footerPrompt,
  footerLinkLabel,
  footerHref,
  children,
}: AuthFormShellProps) {
  return (
    <Card className="w-full max-w-md border-border/90 bg-card/95 shadow-2xl">
      <CardHeader className="space-y-3 border-b border-border/70 pb-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5 text-sm font-semibold tracking-tight text-foreground">
            <span className="flex size-7 items-center justify-center rounded-md border border-primary/40 bg-primary/15 text-primary">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="size-4"
                aria-hidden="true"
              >
                <path d="M4 17 10 11 4 5" />
                <path d="M12 19h8" />
                <path d="M14 7h6" />
                <path d="M17 4v6" />
              </svg>
            </span>
            <span>ForgePilot</span>
          </div>
          <span className="rounded border border-border bg-background/60 px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
            Workspace Auth
          </span>
        </div>
        <div className="space-y-1">
          <CardTitle className="text-xl tracking-tight">{title}</CardTitle>
          <CardDescription className="text-xs leading-relaxed">{description}</CardDescription>
        </div>
      </CardHeader>

      <CardContent className="space-y-5 pt-5">
        {children}
        <p className="border-t border-border/60 pt-4 text-center text-xs text-muted-foreground">
          {footerPrompt}{" "}
          <Link href={footerHref} className="font-medium text-primary hover:underline">
            {footerLinkLabel}
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
