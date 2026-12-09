import type { McpAccess } from "@t3code-gateway/contracts/schemas";

import {
  Select,
  SelectItem,
  SelectItemText,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select.tsx";
import { MCP_ACCESS_OPTIONS } from "./mcp-access.ts";

const accessItems = MCP_ACCESS_OPTIONS.map((option) => ({
  value: option.access,
  label: option.title,
}));

/** A compact access picker: the trigger shows the level, the list explains each one. */
export function McpAccessSelect({
  value,
  onChange,
  disabled,
  label,
  className,
}: Readonly<{
  value: McpAccess;
  onChange: (access: McpAccess) => void;
  disabled?: boolean;
  label: string;
  className?: string;
}>) {
  return (
    <Select
      items={accessItems}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null && next !== value) {
          onChange(next);
        }
      }}
    >
      <SelectTrigger aria-label={label} size="xs" className={className}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup align="end" className="w-72">
        {MCP_ACCESS_OPTIONS.map((option) => (
          <SelectItem key={option.access} value={option.access}>
            <SelectItemText className="block text-xs font-medium">{option.title}</SelectItemText>
            <span className="block text-xs leading-snug text-muted-foreground">
              {option.description}
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
