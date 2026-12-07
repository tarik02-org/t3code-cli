import type { DomainError } from "@t3code-tools/client/domain/error.ts";
import type { OrchestrationError } from "@t3code-tools/client/orchestration/service.ts";

export type ApplicationError = DomainError | OrchestrationError;
