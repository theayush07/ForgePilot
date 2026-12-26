import { ArrowRight, MessageSquareText } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { SerializedAgentMessage } from "@/server/runs/service";
import { formatUtcTime } from "./status-helpers";

export function HandoffTimeline({ messages }: { messages: readonly SerializedAgentMessage[] }) {
  return (
    <Card className="border-border/90 bg-card/90">
      <CardHeader className="border-b border-border/70 pb-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <MessageSquareText className="size-4 text-primary" aria-hidden="true" />
            <CardTitle className="text-base">Agent Handoff Timeline</CardTitle>
          </div>
          <Badge variant="outline" className="font-mono text-[10px] text-muted-foreground">
            {messages.length} events
          </Badge>
        </div>
        <CardDescription className="text-xs">
          Persisted `agent_messages` records capturing Coordinator transitions and validated
          outputs.
        </CardDescription>
      </CardHeader>

      <CardContent className="pt-5">
        {messages.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No persisted orchestration messages for this run yet.
          </p>
        ) : (
          <ol className="space-y-3">
            {messages.map((message) => (
              <li
                key={message.id}
                className="rounded-md border border-border/70 bg-background/60 p-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                    <Badge variant="outline" className="font-mono text-[10px]">
                      {message.senderRole}
                    </Badge>
                    {message.recipientRole ? (
                      <>
                        <ArrowRight className="size-3 text-muted-foreground" aria-hidden="true" />
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {message.recipientRole}
                        </Badge>
                      </>
                    ) : null}
                    <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {message.messageType}
                    </span>
                  </div>
                  <time
                    dateTime={message.createdAt}
                    className="font-mono text-[10px] text-muted-foreground"
                  >
                    {formatUtcTime(message.createdAt)}
                  </time>
                </div>
                <p className="mt-2 leading-relaxed text-foreground/90">{message.content}</p>
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}
