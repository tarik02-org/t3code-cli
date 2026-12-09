import { Toast } from "@base-ui/react/toast";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  InfoIcon,
  LoaderCircleIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils.ts";

interface GatewayToastData {}

const toastManager = Toast.createToastManager<GatewayToastData>();

const TOAST_ICONS = {
  error: CircleAlertIcon,
  info: InfoIcon,
  loading: LoaderCircleIcon,
  success: CircleCheckIcon,
  warning: TriangleAlertIcon,
} as const;

function toastIcon(type: string | undefined) {
  return type !== undefined && type in TOAST_ICONS
    ? TOAST_ICONS[type as keyof typeof TOAST_ICONS]
    : null;
}

function ToastProvider({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <Toast.Provider toastManager={toastManager}>
      {children}
      <Toasts />
    </Toast.Provider>
  );
}

function Toasts() {
  const { toasts } = Toast.useToastManager<GatewayToastData>();

  return (
    <Toast.Portal data-slot="toast-portal">
      <Toast.Viewport
        className="fixed top-(--toast-inset) right-(--toast-inset) z-100 flex w-[calc(100%-var(--toast-inset)*2)] max-w-90 flex-col gap-3 outline-none [--toast-inset:--spacing(4)] sm:[--toast-inset:--spacing(8)]"
        data-slot="toast-viewport"
      >
        {toasts.map((toast) => {
          const Icon = toastIcon(toast.type);

          return (
            <Toast.Root
              className="dropdown-glass relative select-none rounded-lg text-popover-foreground shadow-xl shadow-black/25 [transition:transform_.5s_cubic-bezier(.22,1,.36,1),opacity_.5s] data-ending-style:translate-x-[calc(100%+var(--toast-inset))] data-ending-style:opacity-0 data-starting-style:translate-x-[calc(100%+var(--toast-inset))]"
              data-slot="toast-root"
              key={toast.id}
              toast={toast}
            >
              <div className="absolute -top-1.5 -right-1.5 z-20">
                <button
                  aria-label="Dismiss notification"
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border/60 bg-popover/92 text-muted-foreground shadow-sm outline-none backdrop-blur-sm transition-[color,background-color,box-shadow] hover:bg-popover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
                  data-slot="toast-close"
                  onClick={() => toastManager.close(toast.id)}
                  type="button"
                >
                  <XIcon className="size-3" strokeWidth={2.25} />
                </button>
              </div>
              <Toast.Content className="flex min-w-0 flex-col gap-0.5 py-3 pr-6 pl-3.5 text-sm">
                <div className="flex min-w-0 gap-2">
                  {Icon ? (
                    <div
                      className="[&>svg]:h-lh [&>svg]:w-4 [&_svg]:pointer-events-none [&_svg]:shrink-0"
                      data-slot="toast-icon"
                    >
                      <Icon
                        className={cn(
                          toast.type === "error" && "text-destructive",
                          toast.type === "info" && "text-info",
                          toast.type === "success" && "text-success",
                          toast.type === "warning" && "text-warning",
                          toast.type === "loading" && "animate-spin opacity-80",
                        )}
                      />
                    </div>
                  ) : null}
                  <Toast.Title
                    className="min-w-0 wrap-break-word font-medium"
                    data-slot="toast-title"
                  />
                </div>
                <Toast.Description
                  className="min-w-0 select-text wrap-break-word text-muted-foreground"
                  data-slot="toast-description"
                />
              </Toast.Content>
            </Toast.Root>
          );
        })}
      </Toast.Viewport>
    </Toast.Portal>
  );
}

export { ToastProvider, toastManager };
