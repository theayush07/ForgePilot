import type { Metadata } from "next";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { SectionHeader } from "@/components/dashboard/section-header";
import { Button } from "@/components/ui/button";
import { ReviewsHub } from "@/components/workspace/reviews-hub";
import { requireServerSession } from "@/server/auth/session";
import { listBundleReadinessByRun } from "@/server/execution/execution-service";
import { listUserCodeReviews, listUserGeneratedPatches } from "@/server/runs/engineering-service";

export const metadata: Metadata = {
  title: "Code Reviews",
};

export default async function ReviewsPage() {
  const session = await requireServerSession();
  const [reviews, patches] = await Promise.all([
    listUserCodeReviews(session.user.id, 30),
    listUserGeneratedPatches(session.user.id, 50),
  ]);

  const uniqueRunIds = Array.from(new Set(patches.map((patch) => patch.runId)));
  const readinessMap = await listBundleReadinessByRun(session.user.id, uniqueRunIds);
  const initialBundleReadiness = Object.fromEntries(readinessMap.entries());

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Code Reviews & Patch Approvals"
        description="Persisted Reviewer audits plus individual Developer and Tester patch proposals stored in Neon PostgreSQL. Human approvals gate isolated sandbox execution without mutating repository files."
        targetPhase={6}
        statusLabel={`${reviews.length} Audits · ${patches.length} Patches`}
        actions={
          <Button size="sm" asChild>
            <Link href="/workspace">
              Open Workspace
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </Link>
          </Button>
        }
      />
      <ReviewsHub
        initialReviews={reviews}
        initialPatches={patches}
        initialBundleReadiness={initialBundleReadiness}
      />
    </div>
  );
}
