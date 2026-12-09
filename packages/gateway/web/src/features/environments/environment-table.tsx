import type {
  EnvironmentRecord,
  McpUpstreamCredentialStatus,
} from "@t3code-gateway/contracts/schemas";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { ConfirmDialog } from "../../components/confirm-dialog.tsx";
import { CopyButton } from "../../components/copy-button.tsx";
import { Badge } from "../../components/ui/badge.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { Switch } from "../../components/ui/switch.tsx";
import { toastManager } from "../../components/ui/toast.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../components/ui/tooltip.tsx";
import {
  createT3CodePairing,
  deleteEnvironment,
  updateEnvironment,
} from "../../lib/gateway-api.ts";
import { cn } from "../../lib/utils.ts";
import { mcpAccessTitle } from "../mcp/mcp-access.ts";
import { MCP_UPSTREAM_QUERY_KEY } from "../mcp/query-keys.ts";
import { ENVIRONMENTS_QUERY_KEY } from "./query-keys.ts";
import { t3CodePairingUrl } from "./t3code-catalog.ts";
import { useT3CodeCatalogPopoverStore } from "./t3code-catalog-popover-store.ts";
import { useT3CodeCatalogStore } from "./t3code-catalog-store.ts";

export function EnvironmentTable({
  environments,
  mcpCredentials,
  onEdit,
  onPair,
  onSessions,
  showWebColumn,
}: Readonly<{
  environments: ReadonlyArray<EnvironmentRecord>;
  mcpCredentials: ReadonlyArray<McpUpstreamCredentialStatus>;
  onEdit: (environment: EnvironmentRecord) => void;
  onPair: (environment: EnvironmentRecord) => void;
  onSessions: (environment: EnvironmentRecord) => void;
  showWebColumn: boolean;
}>) {
  if (environments.length === 0) {
    return (
      <div className="rounded-2xl border border-border/60 bg-card p-5 text-sm text-muted-foreground">
        No environments.
      </div>
    );
  }

  return (
    <div className="overflow-x-auto rounded-2xl border border-border/60 bg-card">
      <table
        className={cn(
          "w-full table-fixed text-left text-xs",
          showWebColumn ? "min-w-[1088px]" : "min-w-[976px]",
        )}
      >
        <EnvironmentTableColumns showWebColumn={showWebColumn} />
        <thead className="border-b border-border/60 bg-foreground/[0.025] text-muted-foreground">
          <tr>
            <th className="px-4 py-3 font-medium">Label</th>
            <th className="px-4 py-3 font-medium">Slug</th>
            <th className="px-4 py-3 font-medium">Public URL</th>
            <th className="px-2 py-3 text-center font-medium">Admin token</th>
            <th className="px-2 py-3 text-center font-medium">MCP</th>
            <th className="px-2 py-3 text-center font-medium">Enabled</th>
            {showWebColumn ? <th className="px-2 py-3 text-center font-medium">Web</th> : null}
            <th className="px-4 py-3 font-medium"></th>
          </tr>
        </thead>
        <tbody>
          {environments.map((environment) => (
            <tr
              className="border-b border-border/60 transition-colors last:border-b-0 hover:bg-muted/20"
              key={environment.environmentId}
            >
              <td className="truncate px-4 py-3">{environment.label}</td>
              <td className="truncate px-4 py-3 font-mono text-xs">{environment.slug}</td>
              <td className="px-4 py-3">
                <div className="flex min-w-0 items-center gap-1">
                  <a
                    className="min-w-0 truncate text-primary hover:underline"
                    href={environment.publicUrl}
                    title={environment.publicUrl}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {environment.publicUrl}
                  </a>
                  <CopyButton
                    className="size-5 rounded-sm opacity-55 hover:opacity-100 [&_svg]:size-3"
                    label={`${environment.label} public URL`}
                    value={environment.publicUrl}
                  />
                </div>
              </td>
              <td className="px-2 py-3 text-center">
                <AdminTokenStatusBadge environment={environment} />
              </td>
              <td className="px-2 py-3 text-center">
                <McpSwitch
                  environment={environment}
                  credentials={mcpCredentials.filter(
                    (credential) => credential.environmentId === environment.environmentId,
                  )}
                />
              </td>
              <td className="px-2 py-3 text-center">
                <EnvironmentEnabledSwitch environment={environment} />
              </td>
              {showWebColumn ? (
                <td className="px-2 py-3 text-center">
                  <T3CodeCatalogSwitch environment={environment} />
                </td>
              ) : null}
              <td className="px-4 py-3">
                <div className="flex justify-end gap-2">
                  <Button size="xs" variant="outline" onClick={() => onPair(environment)}>
                    Pair
                  </Button>
                  <Button size="xs" variant="outline" onClick={() => onSessions(environment)}>
                    Sessions
                  </Button>
                  <Button size="xs" variant="outline" onClick={() => onEdit(environment)}>
                    Edit
                  </Button>
                  <DeleteEnvironmentButton environment={environment} />
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const formatDate = (value: string) =>
  new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));

/**
 * Whether agents reach the environment through the relay. The gateway signs in
 * on first use and signs out when this is turned off; a failing sign-in shows
 * next to the switch.
 */
function McpSwitch({
  environment,
  credentials,
}: Readonly<{
  environment: EnvironmentRecord;
  credentials: ReadonlyArray<McpUpstreamCredentialStatus>;
}>) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (mcpEnabled: boolean) =>
      updateEnvironment(environment.environmentId, { mcpEnabled }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ENVIRONMENTS_QUERY_KEY });
      await queryClient.invalidateQueries({ queryKey: MCP_UPSTREAM_QUERY_KEY });
    },
    onError: (cause) => {
      toastManager.add({
        type: "error",
        title: "Update failed",
        description: errorMessage(cause, "Could not update environment."),
      });
    },
  });
  const failures = environment.mcpEnabled
    ? credentials.filter((credential) => credential.lastFailure !== null)
    : [];

  return (
    <span className="inline-flex items-center gap-1.5">
      <Switch
        aria-label={`MCP for ${environment.label}`}
        checked={environment.mcpEnabled}
        disabled={mutation.isPending || !environment.enabled}
        onCheckedChange={(checked) => mutation.mutate(checked)}
      />
      {failures.length === 0 ? null : (
        <Tooltip>
          <TooltipTrigger
            render={<button type="button" aria-label="MCP sign-in failing" />}
            className="size-2 rounded-full bg-destructive"
          />
          <TooltipContent>
            <div className="flex flex-col gap-1">
              {failures.map((credential) => (
                <p key={credential.access}>
                  {mcpAccessTitle(credential.access)}: {credential.lastFailure}
                </p>
              ))}
            </div>
          </TooltipContent>
        </Tooltip>
      )}
    </span>
  );
}

function AdminTokenStatusBadge({
  environment,
}: Readonly<{
  environment: EnvironmentRecord;
}>) {
  const status = environment.adminTokenStatus;
  let label: string;
  let variant: "default" | "destructive" | "ghost" | "outline" | "secondary";
  let details: ReactNode;

  switch (status["_tag"]) {
    case "Unknown":
      label = "Checking";
      variant = "outline";
      details = "Token expiry has not been checked yet.";
      break;
    case "Healthy":
      label = "Healthy";
      variant = "secondary";
      details = (
        <div className="flex flex-col gap-1">
          <p>Expires: {formatDate(status.expiresAt)}</p>
          <p>
            Last checked:{" "}
            {status.lastCheckedAt === null ? "Not recorded" : formatDate(status.lastCheckedAt)}
          </p>
        </div>
      );
      break;
    case "RotationDue":
      label = "Rotation due";
      variant = "default";
      details = (
        <div className="flex flex-col gap-1">
          <p>Rotation is due before {formatDate(status.expiresAt)}.</p>
          <p>
            Last checked:{" "}
            {status.lastCheckedAt === null ? "Not recorded" : formatDate(status.lastCheckedAt)}
          </p>
        </div>
      );
      break;
    case "Retrying":
      label = "Retrying";
      variant = "outline";
      details = (
        <div className="flex flex-col gap-1">
          <p>Expires: {status.expiresAt === null ? "Unknown" : formatDate(status.expiresAt)}</p>
          <p>Last attempt: {formatDate(status.lastAttemptAt)}</p>
          <p>{status.message}</p>
        </div>
      );
      break;
    case "RepairRequired":
      label = "Re-pair required";
      variant = "destructive";
      details = (
        <div className="flex flex-col gap-1">
          <p>Expires: {status.expiresAt === null ? "Unknown" : formatDate(status.expiresAt)}</p>
          <p>Last attempt: {formatDate(status.lastAttemptAt)}</p>
          <p>{status.message}</p>
        </div>
      );
      break;
    case "Paused":
      label = "Paused";
      variant = "ghost";
      details = (
        <div className="flex flex-col gap-1">
          <p>Maintenance is paused while this environment is disabled.</p>
          <p>Expires: {status.expiresAt === null ? "Unknown" : formatDate(status.expiresAt)}</p>
          <p>
            Last checked:{" "}
            {status.lastCheckedAt === null ? "Not recorded" : formatDate(status.lastCheckedAt)}
          </p>
          {status.lastFailure === null ? null : <p>{status.lastFailure}</p>}
        </div>
      );
      break;
  }

  return (
    <Tooltip>
      <TooltipTrigger render={<Badge render={<button type="button" />} variant={variant} />}>
        {label}
      </TooltipTrigger>
      <TooltipContent>{details}</TooltipContent>
    </Tooltip>
  );
}

const errorMessage = (cause: unknown, fallback: string) =>
  cause instanceof Error ? cause.message : fallback;

function EnvironmentEnabledSwitch({
  environment,
}: Readonly<{
  environment: EnvironmentRecord;
}>) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (enabled: boolean) => updateEnvironment(environment.environmentId, { enabled }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ENVIRONMENTS_QUERY_KEY });
    },
    onError: (cause) => {
      toastManager.add({
        type: "error",
        title: "Update failed",
        description: errorMessage(cause, "Could not update environment."),
      });
    },
  });

  return (
    <Switch
      checked={environment.enabled}
      disabled={mutation.isPending}
      onCheckedChange={(checked) => mutation.mutate(checked)}
    />
  );
}

function DeleteEnvironmentButton({
  environment,
}: Readonly<{
  environment: EnvironmentRecord;
}>) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => deleteEnvironment(environment.environmentId),
    onSuccess: async () => {
      setConfirmOpen(false);
      toastManager.add({
        type: "success",
        title: "Environment deleted",
        description: environment.label,
      });
      await queryClient.invalidateQueries({ queryKey: ENVIRONMENTS_QUERY_KEY });
    },
    onError: (cause) => {
      toastManager.add({
        type: "error",
        title: "Delete failed",
        description: errorMessage(cause, "Could not delete environment."),
      });
    },
  });

  return (
    <>
      <Button
        size="xs"
        variant="destructive-outline"
        disabled={mutation.isPending}
        onClick={() => setConfirmOpen(true)}
      >
        Delete
      </Button>
      <ConfirmDialog
        destructive
        open={confirmOpen}
        title="Delete environment?"
        description={`Delete ${environment.label} from the gateway? This removes its gateway route and stored token.`}
        confirmLabel="Delete"
        pending={mutation.isPending}
        pendingLabel="Deleting..."
        onOpenChange={setConfirmOpen}
        onConfirm={() => mutation.mutate()}
      />
    </>
  );
}

export function EnvironmentTableSkeleton({ showWebColumn }: Readonly<{ showWebColumn: boolean }>) {
  return (
    <div className="overflow-hidden rounded-2xl border border-border/60 bg-card">
      <table
        className={cn(
          "w-full table-fixed text-left text-xs",
          showWebColumn ? "min-w-[1088px]" : "min-w-[976px]",
        )}
      >
        <EnvironmentTableColumns showWebColumn={showWebColumn} />
        <thead className="border-b border-border/60 bg-foreground/[0.025] text-muted-foreground">
          <tr>
            <th className="px-4 py-3 font-medium">Label</th>
            <th className="px-4 py-3 font-medium">Slug</th>
            <th className="px-4 py-3 font-medium">Public URL</th>
            <th className="px-2 py-3 text-center font-medium">Admin token</th>
            <th className="px-2 py-3 text-center font-medium">MCP</th>
            <th className="px-2 py-3 text-center font-medium">Enabled</th>
            {showWebColumn ? <th className="px-2 py-3 text-center font-medium">Web</th> : null}
            <th className="px-4 py-3 font-medium"></th>
          </tr>
        </thead>
        <tbody>
          {[0, 1, 2].map((row) => (
            <tr className="border-b border-border/60 last:border-b-0" key={row}>
              <td className="px-4 py-3">
                <Skeleton className="h-4 w-32 rounded-full" />
              </td>
              <td className="px-4 py-3">
                <Skeleton className="h-4 w-24 rounded-full" />
              </td>
              <td className="px-4 py-3">
                <Skeleton className="h-4 w-64 max-w-full rounded-full" />
              </td>
              <td className="px-2 py-3">
                <Skeleton className="mx-auto h-5 w-20 rounded-full" />
              </td>
              <td className="px-2 py-3">
                <Skeleton className="mx-auto h-5 w-16 rounded-full" />
              </td>
              <td className="px-2 py-3">
                <Skeleton className="mx-auto h-5 w-9 rounded-full" />
              </td>
              {showWebColumn ? (
                <td className="px-2 py-3">
                  <Skeleton className="mx-auto h-5 w-9 rounded-full" />
                </td>
              ) : null}
              <td className="px-4 py-3">
                <div className="flex justify-end gap-2">
                  <Skeleton className="h-6 w-10 rounded-md" />
                  <Skeleton className="h-6 w-16 rounded-md" />
                  <Skeleton className="h-6 w-10 rounded-md" />
                  <Skeleton className="h-6 w-12 rounded-md" />
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function EnvironmentTableColumns({ showWebColumn }: Readonly<{ showWebColumn: boolean }>) {
  return (
    <colgroup>
      <col className="w-[12%]" />
      <col className="w-[12%]" />
      <col />
      <col className="w-30" />
      <col className="w-26" />
      <col className="w-18" />
      {showWebColumn ? <col className="w-28" /> : null}
      <col className="w-[17.5rem]" />
    </colgroup>
  );
}

function T3CodeCatalogSwitch({
  environment,
}: Readonly<{
  environment: EnvironmentRecord;
}>) {
  const installs = useT3CodeCatalogStore((state) => state.installs);
  const clientLabel = useT3CodeCatalogStore((state) => state.clientLabel);
  const rememberClientLabel = useT3CodeCatalogStore((state) => state.rememberClientLabel);
  const removeEnvironment = useT3CodeCatalogStore((state) => state.removeEnvironment);
  const openEnvironmentId = useT3CodeCatalogPopoverStore((state) => state.openEnvironmentId);
  const editingClientLabel = useT3CodeCatalogPopoverStore((state) => state.editingClientLabel);
  const clientLabelInput = useT3CodeCatalogPopoverStore((state) => state.clientLabelInput);
  const openFor = useT3CodeCatalogPopoverStore((state) => state.openFor);
  const close = useT3CodeCatalogPopoverStore((state) => state.close);
  const editClientLabel = useT3CodeCatalogPopoverStore((state) => state.editClientLabel);
  const useRememberedClientLabel = useT3CodeCatalogPopoverStore(
    (state) => state.useRememberedClientLabel,
  );
  const setClientLabelInput = useT3CodeCatalogPopoverStore((state) => state.setClientLabelInput);
  const open = openEnvironmentId === environment.environmentId;
  const installKind = installs.get(environment.environmentId);
  // T3 Code pairs on its own page, so its DPoP key, which never leaves it, holds the session.
  const installMutation = useMutation({
    mutationFn: async (nextClientLabel: string) => {
      const pairing = await createT3CodePairing(environment.environmentId, {
        clientLabel: nextClientLabel,
      });
      window.location.assign(t3CodePairingUrl(window.location.origin, pairing));
    },
    onError: (cause) => {
      toastManager.add({
        type: "error",
        title: "Add to web failed",
        description: errorMessage(cause, "Could not add environment to web."),
      });
    },
  });
  const removeMutation = useMutation({
    mutationFn: () => removeEnvironment(environment),
    onSuccess: () => {
      toastManager.add({
        type: "success",
        title: "Removed from web",
        description: environment.label,
      });
    },
    onError: (cause) => {
      toastManager.add({
        type: "error",
        title: "Remove from web failed",
        description: errorMessage(cause, "Could not remove environment from web."),
      });
    },
  });
  const isPending = installMutation.isPending || removeMutation.isPending;

  if (installKind !== undefined) {
    return (
      <div className="flex items-center justify-center gap-2">
        <Switch
          aria-label={`Remove ${environment.label} from web`}
          checked
          disabled={isPending}
          onCheckedChange={(checked) => {
            if (!checked) {
              removeMutation.mutate();
            }
          }}
        />
        {installKind === "renewable" ? (
          <Tooltip>
            <TooltipTrigger render={<Badge render={<span />} variant="secondary" />}>
              Renews
            </TooltipTrigger>
            <TooltipContent>T3 Code renews this session itself.</TooltipContent>
          </Tooltip>
        ) : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Badge
                  render={
                    <button
                      type="button"
                      disabled={isPending}
                      onClick={() => installMutation.mutate(clientLabel ?? "")}
                    />
                  }
                  variant="destructive"
                />
              }
            >
              Expires
            </TooltipTrigger>
            <TooltipContent>
              Added with a token T3 Code cannot renew, so the environment drops out when it expires.
              Click to pair again with a session T3 Code renews.
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    );
  }

  const rememberAndInstall = (nextClientLabel: string) => {
    rememberClientLabel(nextClientLabel);
    installMutation.mutate(nextClientLabel);
    close();
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) {
          openFor({ environmentId: environment.environmentId, clientLabel });
          return;
        }
        close();
      }}
    >
      <PopoverTrigger
        render={
          <Switch
            aria-label={`Add ${environment.label} to web`}
            checked={false}
            disabled={isPending}
          />
        }
      />
      <PopoverPopup className="w-72" side="bottom" align="end">
        {clientLabel !== null && !editingClientLabel ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <p className="text-xs font-medium">Client label</p>
              <p className="min-h-4 truncate text-xs text-muted-foreground">
                {clientLabel.length > 0 ? clientLabel : "No label"}
              </p>
            </div>
            <div className="flex justify-end gap-2">
              <Button size="xs" variant="outline" onClick={editClientLabel}>
                Change
              </Button>
              <Button size="xs" onClick={() => rememberAndInstall(clientLabel)}>
                Add
              </Button>
            </div>
          </div>
        ) : (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              rememberAndInstall(clientLabelInput);
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label>Client label</Label>
              <Input
                nativeInput
                value={clientLabelInput}
                placeholder={environment.label}
                onChange={(event) => setClientLabelInput(event.target.value)}
              />
            </div>
            <div className="flex justify-end gap-2">
              {clientLabel !== null ? (
                <Button size="xs" variant="outline" onClick={useRememberedClientLabel}>
                  Back
                </Button>
              ) : null}
              <Button size="xs" type="submit">
                Add
              </Button>
            </div>
          </form>
        )}
      </PopoverPopup>
    </Popover>
  );
}
