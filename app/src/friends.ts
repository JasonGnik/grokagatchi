import type { Config } from "./model";

export const FRIENDS_ENABLED = false;

export interface FriendsConfig {
  url?: string;
  anon_key?: string;
}

export interface FriendsClient {
  url: string;
  anonKey: string;
}

export function friendsConfig(config: Config): FriendsConfig | null {
  if (!FRIENDS_ENABLED || !config.friends_enabled || !config.friends) return null;
  const url = config.friends.url?.trim();
  const anonKey = config.friends.anon_key?.trim();
  if (!url || !anonKey) return null;
  return { url, anon_key: anonKey };
}

export function createFriendsClient(config: Config): FriendsClient | null {
  const friends = friendsConfig(config);
  if (!friends) return null;
  return { url: friends.url!, anonKey: friends.anon_key! };
}
