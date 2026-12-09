import type {
  EnvironmentPeerLink,
  EnvironmentRecord,
  McpAccess,
} from "@t3code-gateway/contracts/schemas";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { AdminShell } from "../../components/admin-shell.tsx";
import { TableToolbar } from "../../components/table-toolbar.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { toastManager } from "../../components/ui/toast.tsx";
import {
  getCurrentUser,
  getGatewayStatus,
  listEnvironmentPeerLinks,
  listEnvironments,
  setEnvironmentPeerLink,
} from "../../lib/gateway-api.ts";
import { cn } from "../../lib/utils.ts";
import {
  CURRENT_USER_QUERY_KEY,
  ENVIRONMENT_PEER_LINKS_QUERY_KEY,
  ENVIRONMENTS_QUERY_KEY,
  GATEWAY_STATUS_QUERY_KEY,
  IS_BROWSER,
} from "../environments/query-keys.ts";
import { MCP_ACCESS_OPTIONS } from "../mcp/mcp-access.ts";

const NOT_LINKED = "none";
type LinkChoice = McpAccess | typeof NOT_LINKED;

const linkItems = [
  { value: NOT_LINKED, label: "—" },
  ...MCP_ACCESS_OPTIONS.map((option) => ({ value: option.access, label: option.title })),
];

const formatDate = (value: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(value),
  );

type Tone = "ok" | "pending" | "error" | "off";

function linkStatus(
  source: EnvironmentRecord,
  target: EnvironmentRecord,
  link: EnvironmentPeerLink,
): { readonly text: string; readonly tone: Tone } {
  if (!source.enabled || !target.enabled) {
    return { text: "Paused while an environment is disabled", tone: "off" };
  }
  if (link.lastFailure !== null) {
    const tried = link.lastAttemptAt === null ? "" : ` (${formatDate(link.lastAttemptAt)})`;
    return { text: `${link.lastFailure}${tried}`, tone: "error" };
  }
  if (link.expiresAt === null) {
    return { text: "Linking…", tone: "pending" };
  }
  const until = `until ${formatDate(link.expiresAt)}`;
  switch (link.peerStatus) {
    case "unreachable":
      return { text: `Linked, not reachable now · ${until}`, tone: "pending" };
    case "expired":
      return { text: "Expired; linking again", tone: "pending" };
    default:
      return { text: `Linked · ${until}`, tone: "ok" };
  }
}

const toneDot: Record<Tone, string> = {
  ok: "bg-success",
  pending: "bg-warning",
  error: "bg-destructive",
  off: "bg-muted-foreground/40",
};

/** Every pair of environments: the row's environment links the column's at the chosen access. */
export function LinksPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const currentUserQuery = useQuery({
    queryKey: CURRENT_USER_QUERY_KEY,
    queryFn: getCurrentUser,
    enabled: IS_BROWSER,
  });
  const signedIn = IS_BROWSER && currentUserQuery.data != null;
  const gatewayStatusQuery = useQuery({
    queryKey: GATEWAY_STATUS_QUERY_KEY,
    queryFn: getGatewayStatus,
    enabled: signedIn,
  });
  const environmentsQuery = useQuery({
    queryKey: ENVIRONMENTS_QUERY_KEY,
    queryFn: listEnvironments,
    enabled: signedIn,
  });
  const linksQuery = useQuery({
    queryKey: ENVIRONMENT_PEER_LINKS_QUERY_KEY,
    queryFn: listEnvironmentPeerLinks,
    enabled: signedIn,
    refetchInterval: 30_000,
  });

  useEffect(() => {
    if (currentUserQuery.isSuccess && currentUserQuery.data === null) {
      void navigate({ to: "/login" });
    }
  }, [currentUserQuery.data, currentUserQuery.isSuccess, navigate]);

  const mutation = useMutation({
    mutationFn: setEnvironmentPeerLink,
    onSuccess: (next) => {
      queryClient.setQueryData(ENVIRONMENT_PEER_LINKS_QUERY_KEY, next);
    },
    onError: (cause) => {
      toastManager.add({
        type: "error",
        title: "Update failed",
        description: cause instanceof Error ? cause.message : "Could not update the link.",
      });
    },
  });

  if (!signedIn) {
    return (
      <AdminShell t3codeWeb={undefined}>
        <Skeleton className="h-40 w-full" />
      </AdminShell>
    );
  }

  const environments = environmentsQuery.data ?? [];
  const links = linksQuery.data ?? [];
  const linkOf = (source: string, target: string) =>
    links.find(
      (link) => link.sourceEnvironmentId === source && link.targetEnvironmentId === target,
    );

  return (
    <AdminShell t3codeWeb={gatewayStatusQuery.data?.t3codeWeb}>
      <TableToolbar title="Links" />
      <p className="max-w-2xl text-xs text-muted-foreground">
        A row's environment links the column's at its public URL, so its agents read and follow that
        environment's threads at the access chosen. The gateway renews each link before it expires
        and removes it when turned off.
      </p>

      {linksQuery.error ? (
        <p className="text-xs text-destructive-foreground">{linksQuery.error.message}</p>
      ) : null}

      {environmentsQuery.isLoading || linksQuery.isLoading ? (
        <Skeleton className="h-64 w-full rounded-2xl" />
      ) : environments.length < 2 ? (
        <p className="text-sm text-muted-foreground">Add another environment to link them.</p>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-border/60 bg-card">
          <table className="w-full table-fixed border-collapse text-sm">
            <colgroup>
              <col className="w-36" />
              {environments.map((environment) => (
                <col key={environment.environmentId} />
              ))}
            </colgroup>
            <thead>
              <tr className="border-b border-border/60 text-left text-xs text-muted-foreground">
                <th className="sticky left-0 bg-card px-4 py-3 font-medium whitespace-nowrap">
                  From \ To
                </th>
                {environments.map((target) => (
                  <th
                    key={target.environmentId}
                    className={cn("px-1.5 py-3 font-medium", !target.enabled && "opacity-50")}
                  >
                    {target.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {environments.map((source) => (
                <tr
                  key={source.environmentId}
                  className="border-b border-border/60 last:border-b-0"
                >
                  <th
                    scope="row"
                    className={cn(
                      "sticky left-0 bg-card px-4 py-2 text-left font-medium whitespace-nowrap",
                      !source.enabled && "opacity-50",
                    )}
                  >
                    {source.label}
                  </th>
                  {environments.map((target) =>
                    target.environmentId === source.environmentId ? (
                      <td key={target.environmentId} className="px-1.5 py-2" />
                    ) : (
                      <td key={target.environmentId} className="px-1.5 py-2">
                        <LinkCell
                          source={source}
                          target={target}
                          link={linkOf(source.environmentId, target.environmentId)}
                          pending={
                            mutation.isPending &&
                            mutation.variables.sourceEnvironmentId === source.environmentId &&
                            mutation.variables.targetEnvironmentId === target.environmentId
                          }
                          onChange={(access) =>
                            mutation.mutate({
                              sourceEnvironmentId: source.environmentId,
                              targetEnvironmentId: target.environmentId,
                              access,
                            })
                          }
                        />
                      </td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </AdminShell>
  );
}

function LinkCell({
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
  onChange: (access: McpAccess | null) => void;
}>) {
  const value: LinkChoice = link?.access ?? NOT_LINKED;
  const status = link === undefined ? undefined : linkStatus(source, target, link);

  return (
    <div className="min-w-28" title={status?.text}>
      <Select
        items={linkItems}
        value={value}
        disabled={pending}
        onValueChange={(next) => {
          if (next === null || next === value) {
            return;
          }
          onChange(next === NOT_LINKED ? null : next);
        }}
      >
        <SelectTrigger
          aria-label={`${source.label} links ${target.label}`}
          size="xs"
          variant={value === NOT_LINKED ? "ghost" : "default"}
          className={cn(
            "w-full min-w-0",
            value === NOT_LINKED &&
              "[&_[data-slot=select-icon]]:opacity-0 focus-visible:[&_[data-slot=select-icon]]:opacity-100 hover:[&_[data-slot=select-icon]]:opacity-100",
          )}
        >
          {status === undefined ? null : (
            <span className={cn("size-1.5 shrink-0 rounded-full", toneDot[status.tone])} />
          )}
          <SelectValue />
        </SelectTrigger>
        <SelectPopup className="w-72">
          <SelectItem value={NOT_LINKED}>
            <span className="block text-xs font-medium">Not linked</span>
          </SelectItem>
          {MCP_ACCESS_OPTIONS.map((option) => (
            <SelectItem key={option.access} value={option.access}>
              <span className="block text-xs font-medium">{option.title}</span>
              <span className="block text-xs leading-snug text-muted-foreground">
                {option.description}
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}
