import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";
import { useEffect } from "react";

import { AdminShell } from "../../components/admin-shell.tsx";
import { TableToolbar } from "../../components/table-toolbar.tsx";
import { Button } from "../../components/ui/button.tsx";
import {
  getCurrentUser,
  getGatewayStatus,
  listEnvironments,
  listEnvironmentTags,
  listMcpUpstreamCredentials,
} from "../../lib/gateway-api.ts";
import { MCP_UPSTREAM_QUERY_KEY } from "../mcp/query-keys.ts";
import { AddEnvironmentDialog } from "./add-environment-dialog.tsx";
import { useAddEnvironmentDialogStore } from "./add-environment-store.ts";
import { EditEnvironmentDialog } from "./edit-environment-dialog.tsx";
import { useEditEnvironmentDialogStore } from "./edit-environment-store.ts";
import { EnvironmentTable, EnvironmentTableSkeleton } from "./environment-table.tsx";
import { LinksDialog } from "./links-dialog.tsx";
import { useLinksDialogStore } from "./links-dialog-store.ts";
import { PairingDialog } from "./pairing-dialog.tsx";
import { usePairingDialogStore } from "./pairing-dialog-store.ts";
import {
  CURRENT_USER_QUERY_KEY,
  ENVIRONMENT_TAGS_QUERY_KEY,
  ENVIRONMENTS_QUERY_KEY,
  GATEWAY_STATUS_QUERY_KEY,
  IS_BROWSER,
} from "./query-keys.ts";
import { SessionsDialog } from "./sessions-dialog.tsx";
import { useSessionsDialogStore } from "./sessions-dialog-store.ts";
import { useT3CodeCatalogStore } from "./t3code-catalog-store.ts";

export function EnvironmentPage() {
  const navigate = useNavigate();
  const openAddDialog = useAddEnvironmentDialogStore((state) => state.setOpen);
  const openEditDialog = useEditEnvironmentDialogStore((state) => state.openFor);
  const openPairingDialog = usePairingDialogStore((state) => state.openFor);
  const openSessionsDialog = useSessionsDialogStore((state) => state.openFor);
  const openLinksDialog = useLinksDialogStore((state) => state.openFor);
  const loadT3CodeCatalog = useT3CodeCatalogStore((state) => state.load);

  const currentUserQuery = useQuery({
    queryKey: CURRENT_USER_QUERY_KEY,
    queryFn: getCurrentUser,
    enabled: IS_BROWSER,
  });

  const environmentsQuery = useQuery({
    queryKey: ENVIRONMENTS_QUERY_KEY,
    queryFn: listEnvironments,
    enabled: IS_BROWSER && currentUserQuery.data != null,
    refetchInterval: 60_000,
  });

  const tagsQuery = useQuery({
    queryKey: ENVIRONMENT_TAGS_QUERY_KEY,
    queryFn: listEnvironmentTags,
    enabled: IS_BROWSER && currentUserQuery.data != null,
  });

  const mcpCredentialsQuery = useQuery({
    queryKey: MCP_UPSTREAM_QUERY_KEY,
    queryFn: listMcpUpstreamCredentials,
    enabled: IS_BROWSER && currentUserQuery.data != null,
    refetchInterval: 60_000,
  });

  const gatewayStatusQuery = useQuery({
    queryKey: GATEWAY_STATUS_QUERY_KEY,
    queryFn: getGatewayStatus,
    enabled: IS_BROWSER && currentUserQuery.data != null,
  });

  useEffect(() => {
    if (currentUserQuery.isSuccess && currentUserQuery.data === null) {
      void navigate({ to: "/login" });
    }
  }, [currentUserQuery.data, currentUserQuery.isSuccess, navigate]);

  useEffect(() => {
    if (
      currentUserQuery.data !== null &&
      currentUserQuery.data !== undefined &&
      gatewayStatusQuery.data?.t3codeWeb.available === true
    ) {
      void loadT3CodeCatalog();
    }
  }, [currentUserQuery.data, gatewayStatusQuery.data?.t3codeWeb.available, loadT3CodeCatalog]);

  if (
    !IS_BROWSER ||
    currentUserQuery.isLoading ||
    currentUserQuery.data === null ||
    currentUserQuery.data === undefined
  ) {
    return (
      <AdminShell t3codeWeb={undefined}>
        <EnvironmentTableSkeleton showWebColumn={false} />
      </AdminShell>
    );
  }

  return (
    <AdminShell t3codeWeb={gatewayStatusQuery.data?.t3codeWeb}>
      <TableToolbar title="Environments">
        <Button size="xs" type="button" onClick={() => openAddDialog(true)}>
          <PlusIcon data-icon="inline-start" />
          Add environment
        </Button>
      </TableToolbar>
      {environmentsQuery.error ? (
        <p className="text-xs text-destructive-foreground">
          {environmentsQuery.error instanceof Error
            ? environmentsQuery.error.message
            : "Failed to load environments"}
        </p>
      ) : null}

      {environmentsQuery.isLoading ? (
        <EnvironmentTableSkeleton
          showWebColumn={gatewayStatusQuery.data?.t3codeWeb.available === true}
        />
      ) : (
        <EnvironmentTable
          environments={environmentsQuery.data ?? []}
          mcpCredentials={mcpCredentialsQuery.data ?? []}
          onEdit={openEditDialog}
          onLinks={openLinksDialog}
          onSessions={openSessionsDialog}
          onPair={openPairingDialog}
          showWebColumn={gatewayStatusQuery.data?.t3codeWeb.available === true}
          tags={tagsQuery.data ?? []}
        />
      )}

      <AddEnvironmentDialog />
      <EditEnvironmentDialog />
      <PairingDialog />
      <SessionsDialog />
      <LinksDialog environments={environmentsQuery.data ?? []} />
    </AdminShell>
  );
}
