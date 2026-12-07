import type { DomainError } from "@t3code-tools/client/domain";
import type { OrchestrationError } from "@t3code-tools/client/orchestration";

export type ApplicationError = DomainError | OrchestrationError;
