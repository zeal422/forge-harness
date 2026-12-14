/** Raw SQLite row shapes. Column names are snake_case; mappers convert them. */

export interface SessionRow {
  id: string;
  title: string;
  status: string;
  model: string;
  provider_id: string;
  permission_mode: string;
  system_prompt: string | null;
  todos_json: string;
  stats_json: string;
  run_owner: string | null;
  created_at: string;
  updated_at: string;
  message_count?: number;
}

export interface MessageRow {
  id: string;
  session_id: string;
  role: string;
  content: string;
  meta_json: string;
  created_at: string;
}

export interface ToolRow {
  id: string;
  session_id: string;
  message_id: string | null;
  tool: string;
  args_json: string;
  status: string;
  result_json: string | null;
  data_json: string | null;
  duration_ms: number | null;
  created_at: string;
  updated_at: string;
}

export interface ProviderCredentialRow {
  provider_id: string;
  kind: string;
  payload: string;
  created_at: string;
  updated_at: string;
}

export interface PermissionRuleRow {
  id: string;
  tool: string;
  pattern: string;
  effect: string;
  scope: string;
  session_id: string | null;
  created_at: string;
}

export interface SnapshotRow {
  id: string;
  session_id: string;
  message_id: string;
  files_json: string;
  created_at: string;
}
