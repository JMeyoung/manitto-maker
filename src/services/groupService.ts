import { supabase } from '../supabase';
import type { Match } from '../utils/matching';

/** What anyone with the group link may see. */
export interface PublicGroup {
  id: string;
  groupName: string;
  leaderName: string;
  isMatched: boolean;
  names: string[];
}

/** What the leader sees after entering the admin password. */
export interface GroupData extends PublicGroup {
  matches: Match[];
}

interface LocalGroup extends GroupData {
  password: string; // Admin password (e.g. "행복한 사자 1234")
  createdAt: Date;
}

const LOCAL_STORAGE_KEY = 'manitto_groups';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Helper for LocalStorage operations
function getLocalGroups(): LocalGroup[] {
  const data = localStorage.getItem(LOCAL_STORAGE_KEY);
  if (!data) return [];
  try {
    return JSON.parse(data);
  } catch {
    return [];
  }
}

function saveLocalGroups(groups: LocalGroup[]) {
  localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(groups));
}

/** The admin password entered in this tab, so a refresh keeps the leader signed in. */
export function getAdminPassword(groupId: string): string {
  return sessionStorage.getItem(`manitto_admin_${groupId}`) || '';
}

function rememberAdminPassword(groupId: string, password: string) {
  sessionStorage.setItem(`manitto_admin_${groupId}`, password);
}

// Server groups have UUIDs; groups kept in this browser have short IDs.
const isRemote = (groupId: string) => !!supabase && UUID_REGEX.test(groupId);

async function callServer<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase!.rpc(fn, args);
  if (error) {
    console.error(`Supabase ${fn} error:`, error);
    // P0001 = message raised on purpose by our own database functions
    throw new Error(
      error.code === 'P0001' ? error.message : '서버 요청에 실패했습니다. 잠시 후 다시 시도해 주세요.'
    );
  }
  return data as T;
}

/**
 * Checks if a group with the same groupName and leaderName already exists.
 */
export async function checkGroupDuplicate(
  groupName: string,
  leaderName: string
): Promise<boolean> {
  const trimmedGroup = groupName.trim();
  const trimmedLeader = leaderName.trim();

  if (supabase) {
    return callServer<boolean>('manitto_group_exists', {
      p_group_name: trimmedGroup,
      p_leader_name: trimmedLeader,
    });
  }

  return getLocalGroups().some(
    (g) =>
      g.groupName.toLowerCase() === trimmedGroup.toLowerCase() &&
      g.leaderName.toLowerCase() === trimmedLeader.toLowerCase()
  );
}

/**
 * Creates a new group and returns its ID.
 */
export async function createGroup(
  groupName: string,
  leaderName: string,
  password: string
): Promise<string> {
  const trimmedGroup = groupName.trim();
  const trimmedLeader = leaderName.trim();
  let id: string;

  if (supabase) {
    id = await callServer<string>('manitto_create_group', {
      p_group_name: trimmedGroup,
      p_leader_name: trimmedLeader,
      p_password: password,
    });
  } else {
    id = Math.random().toString(36).substring(2, 11); // Random alphanumeric ID
    saveLocalGroups([
      ...getLocalGroups(),
      {
        id,
        groupName: trimmedGroup,
        leaderName: trimmedLeader,
        password,
        createdAt: new Date(),
        isMatched: false,
        names: [],
        matches: [],
      },
    ]);
  }

  rememberAdminPassword(id, password);
  return id;
}

/**
 * Fetches the participant-facing part of a group.
 */
export async function getPublicGroup(groupId: string): Promise<PublicGroup | null> {
  if (isRemote(groupId)) {
    return callServer<PublicGroup | null>('manitto_public_group', { p_id: groupId });
  }
  return getLocalGroups().find((g) => g.id === groupId) || null;
}

/**
 * Fetches a group for its leader. Null when the leader has not signed in in this tab.
 */
export async function getAdminGroup(groupId: string): Promise<GroupData | null> {
  const password = getAdminPassword(groupId);
  if (!password) return null;

  const group = isRemote(groupId)
    ? await callServer<GroupData | null>('manitto_admin_group', {
        p_id: groupId,
        p_password: password,
      })
    : getLocalGroups().find((g) => g.id === groupId && g.password === password);
  if (!group) return null;

  // Stored in draw order, which must not show while results are hidden.
  return {
    ...group,
    matches: [...group.matches].sort((a, b) => a.giver.localeCompare(b.giver)),
  };
}

/**
 * Returns the receiver for a participant, or null if the code is wrong.
 */
export async function revealMatch(
  groupId: string,
  giver: string,
  password: string
): Promise<string | null> {
  if (isRemote(groupId)) {
    return callServer<string | null>('manitto_reveal', {
      p_id: groupId,
      p_giver: giver,
      p_password: password,
    });
  }
  const match = getLocalGroups()
    .find((g) => g.id === groupId)
    ?.matches.find((m) => m.giver === giver && m.password === password);
  return match?.receiver ?? null;
}

async function updateUnmatchedGroup(
  groupId: string,
  fn: string,
  args: Record<string, unknown>,
  changes: Partial<LocalGroup>
): Promise<void> {
  let saved: boolean;
  if (isRemote(groupId)) {
    saved = await callServer<boolean>(fn, {
      p_id: groupId,
      p_password: getAdminPassword(groupId),
      ...args,
    });
  } else {
    const localGroups = getLocalGroups();
    const group = localGroups.find((g) => g.id === groupId && !g.isMatched);
    if (group) {
      Object.assign(group, changes);
      saveLocalGroups(localGroups);
    }
    saved = !!group;
  }
  if (!saved) throw new Error('저장하지 못했습니다. 이미 매칭이 끝난 그룹인지 확인해 주세요.');
}

/**
 * Updates the participant names list of a group.
 */
export async function updateGroupNames(groupId: string, names: string[]): Promise<void> {
  const cleanNames = names.map((n) => n.trim()).filter(Boolean);
  await updateUnmatchedGroup(groupId, 'manitto_update_names', { p_names: cleanNames }, { names: cleanNames });
}

/**
 * Saves generated Manitto matches and updates isMatched flag.
 */
export async function saveGroupMatches(groupId: string, matches: Match[]): Promise<void> {
  await updateUnmatchedGroup(groupId, 'manitto_save_matches', { p_matches: matches }, { matches, isMatched: true });
}

/**
 * Admin search for a group.
 */
export async function findGroupForAdmin(
  groupName: string,
  leaderName: string,
  adminPassword: string
): Promise<GroupData | null> {
  const trimmedGroup = groupName.trim();
  const trimmedLeader = leaderName.trim();
  const trimmedPassword = adminPassword.trim();

  if (supabase) {
    const group = await callServer<GroupData | null>('manitto_find_group', {
      p_group_name: trimmedGroup,
      p_leader_name: trimmedLeader,
      p_password: trimmedPassword,
    });
    if (group) {
      rememberAdminPassword(group.id, trimmedPassword);
      return group;
    }
  }

  // Groups kept in this browser
  const found = getLocalGroups().find(
    (g) =>
      g.groupName.toLowerCase() === trimmedGroup.toLowerCase() &&
      g.leaderName.toLowerCase() === trimmedLeader.toLowerCase() &&
      g.password.toLowerCase() === trimmedPassword.toLowerCase()
  );
  if (found) rememberAdminPassword(found.id, found.password);
  return found || null;
}
