export type AuthMode = 'passkey' | 'access';

export interface Env {
  DB: D1Database;
  AI: Ai;
  ASSETS: Fetcher;
  AUTH_MODE?: AuthMode;
  APP_NAME?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
}

export interface UserRow {
  id: string;
  email: string | null;
  currency: string;
  timezone: string;
  onboarded_at: string | null;
  created_at: string;
}

export interface PasskeyRow {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: string;
  counter: number;
  device_type: string | null;
  backed_up: number;
  transports_json: string | null;
  created_at: string;
}

export interface AppVariables {
  user: UserRow;
}
