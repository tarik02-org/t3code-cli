import type { DomainError } from "@tarik02/t3code-client/domain";
import type { OrchestrationError } from "@tarik02/t3code-client/orchestration";

export type ApplicationError = DomainError | OrchestrationError;
