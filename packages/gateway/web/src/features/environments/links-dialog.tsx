import type {
  EnvironmentPeerLink,
  EnvironmentPeerLinkSetting,
  EnvironmentRecord,
  McpAccess,
} from "@t3code-gateway/contracts/schemas";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog.tsx";
import { Badge } from "../../components/ui/badge.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { Switch } from "../../components/ui/switch.tsx";
import { toastManager } from "../../components/ui/toast.tsx";
import { listEnvironmentPeerLinks, setEnvironmentPeerLink } from "../../lib/gateway-api.ts";
import { cn } from "../../lib/utils.ts";
import { MCP_ACCESS_OPTIONS, mcpAccessTitle } from "../mcp/mcp-access.ts";
import { useLinksDialogStore } from "./links-dialog-store.ts";
import { environmentPeerLinksQueryKey, IS_BROWSER } from "./query-keys.ts";

/** Reading and following threads needs no more; agents acting there need a higher level. */
const DEFAULT_LINK_ACCESS: McpAccess = "read-only";

const formatDate = (value: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(value),
  );

/** Which environments the selected one links, so it reads and follows their threads. */
export function LinksDialog({
  environments,
}: Readonly<{ environments: ReadonlyArray<EnvironmentRecord> }>) {
  const queryClient = useQueryClient();
  const open = useLinksDialogStore((state) => state.open);
  const source = useLinksDialogStore((state) => state.environment);
  const setOpen = useLinksDialogStore((state) => state.setOpen);
  const reset = useLinksDialogStore((state) => state.reset);
  const queryKey = environmentPeerLinksQueryKey(source?.environmentId);

  const linksQuery = useQuery({
    queryKey,
    queryFn: () => {
      if (source === null) {
        throw new Error("Environment is not selected");
      }
      return listEnvironmentPeerLinks(source.environmentId);
    },
    enabled: IS_BROWSER && open && source !== null,
    // The gateway links in the background, so the status catches up on its own.
    refetchInterval: 5_000,
  });

  const mutation = useMutation({
    mutationFn: (input: {
      readonly targetEnvironmentId: string;
      readonly setting: EnvironmentPeerLinkSetting;
    }) => {
      if (source === null) {
        throw new Error("Environment is not selected");
      }
      return setEnvironmentPeerLink({ sourceEnvironmentId: source.environmentId, ...input });
    },
    onSuccess: (links) => {
      queryClient.setQueryData(queryKey, links);
    },
    onError: (cause) => {
      toastManager.add({
        type: "error",
        title: "Update failed",
        description: cause instanceof Error ? cause.message : "Could not update the link.",
      });
    },
  });

  const targets = environments.filter(
    (environment) => environment.environmentId !== source?.environmentId,
  );

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) {
          reset();
        }
      }}
    >
      <DialogPopup className="max-h-[min(40rem,calc(100dvh-2rem))] max-w-2xl">
        <DialogHeader>
          <DialogTitle>Linked environments</DialogTitle>
          <DialogDescription>
            {source?.label ?? "This environment"} links the environments turned on here at their
            public URLs, so it can read and follow their threads. Environments that share a tag are
            linked at the tag's access unless a link is set by hand here. The gateway renews each
            link before it expires and removes it when turned off.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {linksQuery.isLoading ? (
            <LinksSkeleton />
          ) : (
            <div className="relative overflow-hidden rounded-2xl border border-border/60 bg-card text-card-foreground">
              {linksQuery.error ? (
                <p className="px-4 py-3.5 text-xs text-destructive-foreground sm:px-5">
                  {linksQuery.error instanceof Error
                    ? linksQuery.error.message
                    : "Failed to load links"}
                </p>
              ) : null}
              {targets.length === 0 ? (
                <p className="px-4 py-3.5 text-xs text-muted-foreground sm:px-5">
                  No other environments.
                </p>
              ) : null}
              {source === null
                ? null
                : targets.map((target) => (
                    <LinkRow
                      key={target.environmentId}
                      source={source}
                      target={target}
                      link={linksQuery.data?.find(
                        (link) => link.targetEnvironmentId === target.environmentId,
                      )}
                      pending={
                        mutation.isPending &&
                        mutation.variables.targetEnvironmentId === target.environmentId
                      }
                      onChange={(setting) =>
                        mutation.mutate({ targetEnvironmentId: target.environmentId, setting })
                      }
                    />
                  ))}
            </div>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function LinkRow({
  source,
  target,
  link,
  pending,
  onChange,
}: Readonly<{
  source: EnvironmentRecord;
  target: EnvironmentRecord;
  link: EnvironmentPeerLink | undefined;
  pending: boolean;
  onChange: (setting: EnvironmentPeerLinkSetting) => void;
}>) {
  const status = linkStatus(source, target, link);
  const access = link?.access ?? null;
  const tagAccess = link?.tagAccess ?? null;
  const manual = link?.manual === true;
  // Whichever way matches what tags derive hands the pair back to them, so tags keep deciding it.
  const toggle = (checked: boolean) => {
    if (checked) {
      onChange(
        tagAccess === null ? { _tag: "Manual", access: DEFAULT_LINK_ACCESS } : { _tag: "FromTags" },
      );
      return;
    }
    onChange(tagAccess === null ? { _tag: "FromTags" } : { _tag: "Manual", access: null });
  };

  return (
    <div className="border-t border-border/60 px-4 py-3 first:border-t-0 sm:px-5">
      <div className="flex items-center gap-3">
        <Switch
          aria-label={`Link ${target.label}`}
          checked={access !== null}
          disabled={pending}
          onCheckedChange={toggle}
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="truncate text-sm font-medium text-foreground">{target.label}</h3>
            <PairOrigin link={link} />
          </div>
          <p
            className={cn(
              "truncate text-xs",
              status.tone === "error" ? "text-destructive-foreground" : "text-muted-foreground/80",
            )}
            title={status.text}
          >
            {status.text}
          </p>
        </div>
        {manual && link.tags.length > 0 ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={pending}
            title={`Link at what the shared tags give: ${tagAccess === null ? "" : mcpAccessTitle(tagAccess)}`}
            onClick={() => onChange({ _tag: "FromTags" })}
          >
            Use tags
          </Button>
        ) : null}
        {link !== undefined && !manual ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={pending}
            title="Keep this link as it is whatever the tags become"
            onClick={() => onChange({ _tag: "Manual", access })}
          >
            Set by hand
          </Button>
        ) : null}
        {access === null ? null : (
          <select
            aria-label={`Access to ${target.label}`}
            className="h-7 rounded-md border border-input bg-background px-1.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-6"
            disabled={pending}
            value={access}
            onChange={(event) => {
              const option = MCP_ACCESS_OPTIONS.find(
                (candidate) => candidate.access === event.target.value,
              );
              if (option !== undefined) {
                onChange({ _tag: "Manual", access: option.access });
              }
            }}
          >
            {MCP_ACCESS_OPTIONS.map((option) => (
              <option key={option.access} value={option.access} title={option.description}>
                {option.title}
              </option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}

/** Whether tags derive the pair, and which, or it is set by hand. */
function PairOrigin({ link }: Readonly<{ link: EnvironmentPeerLink | undefined }>) {
  if (link === undefined) {
    return null;
  }
  if (link.manual) {
    return (
      <Badge
        variant="secondary"
        title={
          link.tags.length === 0
            ? "Set by hand"
            : `Set by hand; tags ${link.tags.join(", ")} would give ${link.tagAccess === null ? "" : mcpAccessTitle(link.tagAccess)}`
        }
      >
        Set by hand
      </Badge>
    );
  }
  return (
    <Badge variant="outline" title="Linked because both environments carry these tags">
      Tags: {link.tags.join(", ")}
    </Badge>
  );
}

function linkStatus(
  source: EnvironmentRecord,
  target: EnvironmentRecord,
  link: EnvironmentPeerLink | undefined,
): { readonly text: string; readonly tone: "muted" | "error" } {
  if (link === undefined || link.access === null) {
    return { text: "Not linked", tone: "muted" };
  }
  if (!source.enabled || !target.enabled) {
    return { text: "Paused while an environment is disabled", tone: "muted" };
  }
  if (link.lastFailure !== null) {
    const tried = link.lastAttemptAt === null ? "" : ` (${formatDate(link.lastAttemptAt)})`;
    return { text: `${link.lastFailure}${tried}`, tone: "error" };
  }
  if (link.expiresAt === null) {
    return { text: "Linking…", tone: "muted" };
  }
  const until = `until ${formatDate(link.expiresAt)}`;
  switch (link.peerStatus) {
    case "unreachable":
      return { text: `Linked, not reachable now · ${until}`, tone: "muted" };
    case "expired":
      return { text: "Expired; linking again", tone: "muted" };
    default:
      return { text: `Linked · ${until}`, tone: "muted" };
  }
}

function LinksSkeleton() {
  return (
    <div className="relative overflow-hidden rounded-2xl border border-border/60 bg-card">
      {[0, 1, 2].map((row) => (
        <div
          className="flex items-center gap-3 border-t border-border/60 px-4 py-3 first:border-t-0 sm:px-5"
          key={row}
        >
          <Skeleton className="h-4 w-7 rounded-full" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-36 rounded-full" />
            <Skeleton className="h-3 w-56 max-w-full rounded-full" />
          </div>
        </div>
      ))}
    </div>
  );
}
