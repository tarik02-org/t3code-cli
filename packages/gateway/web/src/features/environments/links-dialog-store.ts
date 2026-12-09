import type { EnvironmentRecord } from "@t3code-gateway/contracts/schemas";
import { create } from "zustand";

interface LinksDialogState {
  readonly open: boolean;
  readonly environment: EnvironmentRecord | null;
  readonly openFor: (environment: EnvironmentRecord) => void;
  readonly setOpen: (open: boolean) => void;
  readonly reset: () => void;
}

export const useLinksDialogStore = create<LinksDialogState>((set) => ({
  open: false,
  environment: null,
  openFor: (environment) => set({ open: true, environment }),
  setOpen: (open) => set({ open }),
  reset: () => set({ open: false, environment: null }),
}));
