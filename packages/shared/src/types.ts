export type JobStatus =
  | "PENDING"
  | "PROCESSING"
  | "AWAITING_CONFIRMATION"
  | "COMPLETED"
  | "FAILED";

export type QuestionStatus = "PENDING" | "ANSWERED" | "AUTO_RESOLVED";

export type AgentChoiceType = "suggested" | "misc" | "pickExisting" | "custom" | "confirm" | "cancel";

export interface AgentChoice {
  type: AgentChoiceType;
  label: string;
  path?: string;
  folderId?: string;
}
