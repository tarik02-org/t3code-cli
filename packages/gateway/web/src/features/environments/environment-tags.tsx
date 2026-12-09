import type {
  EnvironmentRecord,
  EnvironmentTag,
  McpAccess,
} from "@t3code-gateway/contracts/schemas";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../components/ui/badge.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover.tsx";
import { toastManager } from "../../components/ui/toast.tsx";
import { setEnvironmentTagAccess, setEnvironmentTags } from "../../lib/gateway-api.ts";
import { MCP_ACCESS_OPTIONS, mcpAccessTitle } from "../mcp/mcp-access.ts";
import { ENVIRONMENT_TAGS_QUERY_KEY } from "./query-keys.ts";

const errorMessage = (cause: unknown, fallback: string) =>
  cause instanceof Error ? cause.message : fallback;

const onError = (cause: unknown) => {
  toastManager.add({
    type: "error",
    title: "Update failed",
    description: errorMessage(cause, "Could not update tags."),
  });
};

/**
 * An environment's tags, and a popover to change them and each tag's access. Environments sharing a
 * tag are linked to each other at that access.
 */
export function EnvironmentTagsCell({
  environment,
  tags,
}: Readonly<{
  environment: EnvironmentRecord;
  tags: ReadonlyArray<EnvironmentTag>;
}>) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const own = tags.filter((tag) => tag.environmentIds.includes(environment.environmentId));
  const ownNames = own.map((tag) => tag.name);
  const suggestions = tags.filter((tag) => !ownNames.includes(tag.name));
  const listId = `environment-tags-${environment.environmentId}`;

  const tagsMutation = useMutation({
    mutationFn: (next: ReadonlyArray<string>) =>
      setEnvironmentTags({ environmentId: environment.environmentId, tags: next }),
    onSuccess: (next) => {
      queryClient.setQueryData(ENVIRONMENT_TAGS_QUERY_KEY, next);
      setDraft("");
    },
    onError,
  });
  const accessMutation = useMutation({
    mutationFn: (input: { readonly name: string; readonly access: McpAccess }) =>
      setEnvironmentTagAccess(input),
    onSuccess: (next) => {
      queryClient.setQueryData(ENVIRONMENT_TAGS_QUERY_KEY, next);
    },
    onError,
  });
  const pending = tagsMutation.isPending || accessMutation.isPending;

  const addDraft = () => {
    const name = draft.trim();
    if (name.length > 0 && !ownNames.includes(name)) {
      tagsMutation.mutate([...ownNames, name]);
    }
  };

  return (
    <Popover>
      <PopoverTrigger
        aria-label={`Tags of ${environment.label}`}
        className="flex min-h-6 w-full min-w-0 flex-wrap items-center gap-1 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {own.length === 0 ? (
          <span className="text-muted-foreground/70">Add tags</span>
        ) : (
          own.map((tag) => (
            <Badge key={tag.name} variant="outline" title={mcpAccessTitle(tag.access)}>
              {tag.name}
            </Badge>
          ))
        )}
      </PopoverTrigger>
      <PopoverPopup className="w-80" side="bottom" align="start">
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">
            Environments that share a tag are linked to each other at its access. A tag's access
            applies wherever it is used.
          </p>
          {own.length === 0 ? null : (
            <ul className="flex flex-col gap-1.5">
              {own.map((tag) => (
                <li className="flex items-center gap-2" key={tag.name}>
                  <span className="min-w-0 flex-1 truncate text-xs font-medium">{tag.name}</span>
                  <select
                    aria-label={`Access of tag ${tag.name}`}
                    className="h-6 rounded-md border border-input bg-background px-1.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    disabled={pending}
                    value={tag.access}
                    onChange={(event) => {
                      const option = MCP_ACCESS_OPTIONS.find(
                        (candidate) => candidate.access === event.target.value,
                      );
                      if (option !== undefined) {
                        accessMutation.mutate({ name: tag.name, access: option.access });
                      }
                    }}
                  >
                    {MCP_ACCESS_OPTIONS.map((option) => (
                      <option key={option.access} value={option.access} title={option.description}>
                        {option.title}
                      </option>
                    ))}
                  </select>
                  <Button
                    aria-label={`Remove tag ${tag.name}`}
                    size="xs"
                    variant="ghost"
                    disabled={pending}
                    onClick={() =>
                      tagsMutation.mutate(ownNames.filter((name) => name !== tag.name))
                    }
                  >
                    <XIcon />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              addDraft();
            }}
          >
            <Input
              aria-label="New tag"
              list={listId}
              maxLength={64}
              placeholder="Tag"
              size="sm"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <datalist id={listId}>
              {suggestions.map((tag) => (
                <option key={tag.name} value={tag.name} />
              ))}
            </datalist>
            <Button size="sm" type="submit" disabled={pending || draft.trim().length === 0}>
              Add
            </Button>
          </form>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
