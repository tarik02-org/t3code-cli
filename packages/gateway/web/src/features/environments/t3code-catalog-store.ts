import { create } from "zustand";

import { IS_BROWSER } from "./query-keys.ts";
import type { GatewayEnvironmentAddress, T3CodeInstallKind } from "./t3code-catalog.ts";
import { listT3CodeInstalls, removeT3CodeCatalogEnvironment } from "./t3code-catalog-storage.ts";

const t3CodeClientLabelStorageKey = "t3code-gateway:t3code-client-label";

interface T3CodeCatalogStore {
  readonly installs: ReadonlyMap<string, T3CodeInstallKind>;
  readonly clientLabel: string | null;
  readonly load: (environments: ReadonlyArray<GatewayEnvironmentAddress>) => Promise<void>;
  readonly rememberClientLabel: (clientLabel: string) => void;
  readonly removeEnvironment: (environment: GatewayEnvironmentAddress) => Promise<void>;
}

export const useT3CodeCatalogStore = create<T3CodeCatalogStore>((set) => ({
  installs: new Map(),
  clientLabel: null,
  load: async (environments) => {
    if (!IS_BROWSER) {
      return;
    }

    set({
      clientLabel: window.localStorage.getItem(t3CodeClientLabelStorageKey),
      installs: await listT3CodeInstalls(environments),
    });
  },
  rememberClientLabel: (clientLabel) => {
    window.localStorage.setItem(t3CodeClientLabelStorageKey, clientLabel);
    set({ clientLabel });
  },
  removeEnvironment: async (environment) => {
    await removeT3CodeCatalogEnvironment(environment);
    set((state) => {
      const installs = new Map(state.installs);
      installs.delete(environment.environmentId);
      return { installs };
    });
  },
}));
