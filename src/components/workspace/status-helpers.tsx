export function formatDurationMs(durationMs: number | null | undefined): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs)) {
    return "—";
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  return `${(durationMs / 1000).toFixed(2)}s`;
}

export function formatTokenCount(count: number | null | undefined): string {
  if (typeof count !== "number" || !Number.isFinite(count)) {
    return "Unavailable";
  }
  return new Intl.NumberFormat("en-US").format(count);
}

const UTC_DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
  year: "numeric",
});

const UTC_TIME_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const UTC_DATETIME_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function toValidDate(value: string | Date | null | undefined): Date | null {
  if (!value) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatUtcDate(value: string | Date | null | undefined): string {
  const date = toValidDate(value);
  return date ? UTC_DATE_FORMATTER.format(date) : "—";
}

export function formatUtcTime(value: string | Date | null | undefined): string {
  const date = toValidDate(value);
  return date ? `${UTC_TIME_FORMATTER.format(date)} UTC` : "—";
}

export function formatUtcDateTime(value: string | Date | null | undefined): string {
  const date = toValidDate(value);
  return date ? `${UTC_DATETIME_FORMATTER.format(date)} UTC` : "—";
}

export function formatTestExecutionStatusLabel(status: string): string {
  return status === "timed_out" ? "timed out" : status;
}

export function getExecutionStatusBadgeClass(status: string): string {
  switch (status) {
    case "completed":
    case "passed":
      return "border-emerald-500/35 bg-emerald-500/10 text-emerald-300";
    case "running":
    case "pending":
    case "awaiting_approval":
      return "border-sky-500/35 bg-sky-500/10 text-sky-300";
    case "timed_out":
      return "border-amber-500/45 bg-amber-500/10 text-amber-300";
    case "failed":
    case "cancelled":
    case "error":
      return "border-destructive/45 bg-destructive/10 text-destructive";
    default:
      return "border-border bg-secondary text-muted-foreground";
  }
}

export function getPriorityBadgeClass(priority: string): string {
  switch (priority) {
    case "critical":
      return "border-destructive/45 bg-destructive/10 text-destructive";
    case "high":
      return "border-amber-500/35 bg-amber-500/10 text-amber-300";
    case "medium":
      return "border-primary/35 bg-primary/10 text-primary";
    default:
      return "border-border bg-secondary text-muted-foreground";
  }
}

export function getApprovalStatusBadgeClass(status: string): string {
  switch (status) {
    case "approved":
    case "applied":
      return "border-emerald-500/35 bg-emerald-500/10 text-emerald-300";
    case "rejected":
      return "border-destructive/45 bg-destructive/10 text-destructive";
    case "pending":
    default:
      return "border-amber-500/35 bg-amber-500/10 text-amber-300";
  }
}

export function getSeverityBadgeClass(severity: string): string {
  switch (severity) {
    case "critical":
      return "border-destructive/50 bg-destructive/15 text-destructive";
    case "high":
      return "border-amber-500/45 bg-amber-500/15 text-amber-300";
    case "medium":
      return "border-yellow-500/35 bg-yellow-500/10 text-yellow-200";
    case "low":
      return "border-sky-500/35 bg-sky-500/10 text-sky-300";
    default:
      return "border-border bg-secondary text-muted-foreground";
  }
}

export function getVerdictBadgeClass(verdict: string): string {
  switch (verdict) {
    case "approved":
      return "border-emerald-500/35 bg-emerald-500/10 text-emerald-300";
    case "changes_requested":
      return "border-amber-500/35 bg-amber-500/10 text-amber-300";
    case "blocked":
      return "border-destructive/45 bg-destructive/10 text-destructive";
    default:
      return "border-border bg-secondary text-muted-foreground";
  }
}
