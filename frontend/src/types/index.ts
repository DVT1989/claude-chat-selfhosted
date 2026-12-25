export interface User {
  id: string;
  email: string;
  name: string | null;
  role: 'user' | 'admin';
  language: string;
  theme: string;
  avatar: string | null;
  default_model: string | null;
  totp_enabled: boolean;
  /** linked to Microsoft (not admin, SSO on): signs in with Microsoft only, no password or TOTP settings */
  theme_mode: 'light' | 'dark' | 'system';
  accent_color: string;
  /** spelling check in the composer (default on), its language, and the moving background (default on) */
  preferences?: { spellcheck?: boolean; spell_lang?: 'nl' | 'en' | 'auto'; bg_motion?: boolean; archive_after_days?: 0 | 7 | 14 | 30 | 60 | 90; remote_notice?: boolean; own_tools_in_teams?: boolean; prompt_suggestions?: boolean; token_meter?: boolean; render_hosts?: string; cl_col_w?: number | null; tm_col_w?: number | null; tm_side_pin?: boolean | null; cp_w?: number | null } | null;
}

export interface ModelOption {
  id: string;
  label: string;
  description: string;
  category: 'alias' | 'full';
}

export interface ProjectMember { id: string; name: string; avatar: string | null; is_owner: boolean; color?: string | null }

export interface ProjectAgent {
  id: string; name: string; avatar: string | null; color: string | null; description?: string; owner_id: string; owner_name: string;
  in_project: boolean; account_mode: 'user' | 'owner'; fallback: boolean; user_ids: string[];
}
export interface ProjectEvent {
  id: string; user_id: string | null; user_name: string | null; user_avatar: string | null; action: string; target: string | null;
  details: Record<string, unknown>; created_at: string;
}
export type TeamKind = 'fact' | 'werkwijze' | 'klant';
export interface TeamKnowledge {
  my_role: TeamRole; memories: ProjectMemoryItem[]; profiles: TeamProfile[]; docs: TeamDoc[]; profile_max: number;
}
export interface TeamProfile { user_id: string; name: string; avatar: string | null; color: string | null; profile: string }
export interface TeamDoc { id: string; name: string; size: number; status: 'indexed' | 'unreadable'; created_at: string; by: string | null; chars: number; created_by: string | null }
export interface TeamLink { id: string; name: string; type: string; by: string | null; mine: boolean; shared: boolean }
export interface ProjectMemoryItem {
  kind?: TeamKind; id: string; content: string; topic: string; pinned: boolean; added_by: string | null; added_by_name: string | null;
  added_via: string; source_conversation_id: string | null; updated_at: string;
}

export interface Project {
  id: string;
  name: string;
  color: string;
  icon: string;
  instructions: string;
  chat_count: number;
  last_activity: string | null;
  /** shared projects: all members (owner first); a project with more than one member is shared */
  members?: ProjectMember[];
  is_owner?: boolean;
  shared?: boolean;
  owner_id?: string;
  created_at: string;
  updated_at: string;
}

export interface TeamProject { id: string; name: string; restricted: boolean; has_folder: boolean; unread: number; mentions: number }
export interface TeamProjectDetail { id: string; name: string; team_id: string; restricted: boolean; memberIds: string[]; folder: { driveId: string; itemId: string | null; name: string; siteName?: string } | null; chat_count: number }
export interface TeamProjectLink { id: string; name: string; type?: string; source: 'team' | 'own'; enabled: boolean }
export interface TeamProjectLinks { connectors: TeamProjectLink[]; agents: TeamProjectLink[]; available: { connectors: Array<{ id: string; name: string; type?: string }>; agents: Array<{ id: string; name: string }> } }
export type TeamRole = 'owner' | 'admin' | 'member';
export interface Team {
  id: string; name: string; color: string; icon?: string; instructions: string; role: TeamRole; last_activity: string | null;
  members: Array<{ id: string; name: string; avatar: string | null; color?: string | null }>;
  projects: TeamProject[]; unread: number; mentions: number; team_unread: number; team_mentions: number;
}
export interface TeamSite { id: string; name: string; webUrl: string | null }
export interface TeamDrive { id: string; name: string; type: string | null; webUrl: string | null }
export interface TeamFileItem { id: string; driveId: string; name: string; folder: boolean; size: number; mime: string; modified: string | null; modifiedBy: string | null; webUrl: string | null; childCount: number | null; parentId: string | null; eTag?: string | null }
export interface TeamTakeover {
  id: string; projectId: string; by: string; byName: string; convId: string; teamProjectId: string | null; mode: 'operate' | 'watch';
  status: 'running' | 'paused' | 'done' | 'taken_back' | 'failed'; task: string; steps: number; startedAt: number; endedAt: number | null;
  last: { kind: 'sites' | 'drives' | 'list' | 'search' | 'read' | 'edit' | 'open'; label: string; driveId?: string; itemId?: string | null; name?: string; n?: number; at?: number } | null;
  message: string | null; event?: 'start' | 'step' | 'pause' | 'resume' | 'taken_back' | 'done' | 'failed';
}
export interface TeamFilesStatus {
  linked: boolean; tenantName: string | null; account: string | null; write: boolean; linkedBy: string | null; linkedAt: string | null; canManage: boolean;
  login: { status: string; userCode: string; verificationUri: string; expiresAt: number | string; message: string | null } | null;
  startFolder: { driveId: string; itemId: string | null; name: string; siteName?: string } | null;
  takeover: TeamTakeover | null;
}
export interface TeamMember { id: string; name: string; avatar: string | null; color?: string | null; role: TeamRole }
export interface TeamUsageRow { user_id: string; questions: number; tokens: number; share: number }

export interface Conversation {
  id: string;
  /** project of the team this chat belongs to (null = the team itself) and when Claude answers in a team chat */
  team_project_id?: string | null;
  claude_mode?: 'mention' | 'always' | null;
  /** project this chat belongs to (shared working dir and instructions), null for a loose chat */
  project_id?: string | null;
  /** maker of the chat (differs from the viewer in a shared project) */
  user_id?: string;
  /** unread messages from other members (shared projects) */
  unread?: number;
  /** server: the last assistant/agent/task answer is newer than last_read_at (list endpoint only) */
  is_unread?: boolean;
  unread_messages?: number;
  /** unread chat of a shared project (counted on the Teams icon) */
  unread_team?: boolean;
  /** direct chat with an agent: every run in this conversation uses that agent */
  agent_id?: string | null;
  title: string;
  model: string;
  status: 'active' | 'archived' | 'deleted';
  /** 'auto' = automatic task or Telegram/WhatsApp (tab Automatisch); source for the icon */
  list_kind?: 'auto' | 'chat';
  /** automatic conversation that waits for the user (open question card or failed run) */
  action_needed?: boolean;
  action_kind?: 'question' | 'error' | null;
  source?: 'task' | 'telegram' | 'whatsapp' | null;
  archived_at?: string | null;
  token_count: number;
  updated_at: string;
  created_at: string;
  /** Last user/assistant message as a one-line preview (list endpoint only) */
  last_message?: { role: 'user' | 'assistant'; preview: string } | null;
  /** own avatar instead of the initials: an emoji, or an image served by /conversations/:id/avatar.img (v = version) */
  avatar?: ConvAvatarSetting | null;
}

export type ConvAvatarSetting = { type: 'emoji'; value: string } | { type: 'image'; v: string };

export interface Message {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  token_count: number;
  created_at: string;
  attachments?: Attachment[];
  metadata?: Record<string, unknown>;
  /** who sent this question (shared projects) */
  user_id?: string | null;
  user_name?: string | null;
  user_avatar?: string | null;
  /** client only: React key that survives the swap of a sent (temp) message for the saved one */
  clientKey?: string;
}

export interface Connector {
  id: string;
  name: string;
  type: 'git' | 'ssh' | 'sftp' | 'ftp' | 'smb' | 'python' | 'sudo' | 'github' | 'focustrack' | 'google-search-console' | 'ninjaone' | 'gripp' | 'icloud' | 'gmail' | 'imap' | 'outlook' | 'agenthub' | 'm365app' | 'm365' | 'api' | 'gdap';
  config: Record<string, unknown>;
  notes?: string | null;
  is_active: boolean;
  test_status: 'ok' | 'error' | null;
  test_message: string | null;
  last_tested_at: string | null;
  created_at: string;
}

export interface ConversationDetail extends Conversation {
  messages: Message[];
  /** older messages exist on the server (only the last page was loaded) */
  has_more?: boolean;
  connectors: Pick<Connector, 'id' | 'name' | 'type'>[];
}

export interface Attachment {
  id: string;
  conversation_id: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  /** video: 'processing' while the files service converts it; 'purged' when cleaned up */
  status?: 'ready' | 'processing' | 'failed' | 'purged';
  duration_s?: number | null;
  width?: number | null;
  height?: number | null;
  has_poster?: boolean;
  purged_at?: string | null;
  created_at: string;
}

export interface AuditLog {
  id: string;
  user_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  ip_address: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  email?: string | null;
}

export interface AdminSession {
  id: string;
  user_id: string;
  ip_address: string | null;
  user_agent: string | null;
  expires_at: string;
  created_at: string;
}
