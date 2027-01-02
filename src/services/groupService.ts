import { supabase } from '../supabase';
import type { Match } from '../utils/matching';

/** 방장만 볼 수 있는 전체 내용 */
export interface GroupData {
  id: string;
  groupName: string;
  leaderName: string;
  password: string; // Admin password (e.g. "행복한 사자 4821")
  createdAt: Date;
  isMatched: boolean;
  names: string[];
  matches: Match[];
}

/** 링크를 받은 사람 누구나 볼 수 있는 내용. 비밀번호와 결과는 들어 있지 않다. */
export interface PublicGroup {
  groupName: string;
  leaderName: string;
  isMatched: boolean;
  names: string[];
}

export type RevealResult =
  | { status: 'ok'; receiver: string }
  | { status: 'wrong' | 'locked' | 'not_matched' | 'not_found' };

/** 화면에 그대로 보여 줄 수 있는 오류 */
export class GroupError extends Error {}

const LOCAL_STORAGE_KEY = 'manitto_groups';
const ADMIN_SESSION_PREFIX = 'manitto_admin_';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATUS_MESSAGES: Record<string, string> = {
  wrong: '비밀번호가 일치하지 않습니다.',
  locked: '비밀번호를 여러 번 틀려 잠겼습니다. 1시간 뒤에 다시 시도해 주세요.',
  not_found: '그룹을 찾을 수 없습니다.',
  already_matched: '이미 매칭이 완료된 그룹입니다.',
  duplicate: '이미 동일한 이름의 그룹과 리더가 존재합니다. 다른 이름을 사용해 주세요.',
  invalid: '저장할 수 없는 내용이 있습니다. 입력한 내용을 확인해 주세요.',
};

function statusError(status: string): GroupError {
  return new GroupError(STATUS_MESSAGES[status] ?? '요청을 처리하지 못했습니다. 다시 시도해 주세요.');
}

// 방장 비밀번호는 이 탭에서만 기억한다. 탭을 닫으면 다시 입력해야 한다.
function rememberAdmin(groupId: string, password: string) {
  sessionStorage.setItem(ADMIN_SESSION_PREFIX + groupId, password);
}

function rememberedPassword(groupId: string): string | null {
  return sessionStorage.getItem(ADMIN_SESSION_PREFIX + groupId);
}

// Helper for LocalStorage operations
function getLocalGroups(): GroupData[] {
  const data = localStorage.getItem(LOCAL_STORAGE_KEY);
  if (!data) return [];
  try {
    return JSON.parse(data);
  } catch {
    return [];
  }
}

function saveLocalGroups(groups: GroupData[]) {
  localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(groups));
}

function findLocalGroup(groupId: string): GroupData | null {
  return getLocalGroups().find((g) => g.id === groupId) ?? null;
}

function updateLocalGroup(groupId: string, patch: Partial<GroupData>) {
  const groups = getLocalGroups();
  const index = groups.findIndex((g) => g.id === groupId);
  if (index === -1) throw statusError('not_found');
  groups[index] = { ...groups[index], ...patch };
  saveLocalGroups(groups);
}

/** 서버에 저장된 그룹은 ID가 UUID이고, 브라우저에만 저장된 그룹은 아니다. */
function isCloudGroup(groupId: string): boolean {
  return supabase !== null && UUID_REGEX.test(groupId);
}

async function callRpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  if (!supabase) throw new Error('Supabase is not configured');
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw error;
  return data as T;
}

interface AdminRow {
  id: string;
  group_name: string;
  leader_name: string;
  created_at: string;
  is_matched: boolean;
  names: string[];
  matches: Match[];
}

// 저장된 순서는 추첨 순서라 그대로 보여 주면 누가 누구를 뽑았는지 짐작할 수 있다.
function sortByGiver(matches: Match[]): Match[] {
  return [...matches].sort((a, b) => a.giver.localeCompare(b.giver));
}

function toGroupData(row: AdminRow, password: string): GroupData {
  return {
    id: row.id,
    groupName: row.group_name,
    leaderName: row.leader_name,
    password,
    createdAt: new Date(row.created_at),
    isMatched: row.is_matched,
    names: row.names,
    matches: sortByGiver(row.matches),
  };
}

/**
 * Creates a new group and returns its ID.
 * 서버 저장에 실패하면 오류를 낸다. 브라우저에만 저장하면 참가자가 링크를 열 수 없기 때문이다.
 */
export async function createGroup(
  groupName: string,
  leaderName: string,
  password: string
): Promise<string> {
  const trimmedGroup = groupName.trim();
  const trimmedLeader = leaderName.trim();

  if (supabase) {
    const result = await callRpc<{ status: string; id: string }>('manitto_create_group', {
      p_group_name: trimmedGroup,
      p_leader_name: trimmedLeader,
      p_password: password,
    });
    if (result.status !== 'ok') throw statusError(result.status);
    rememberAdmin(result.id, password);
    return result.id;
  }

  const localGroups = getLocalGroups();
  const isDuplicate = localGroups.some(
    (g) =>
      g.groupName.toLowerCase() === trimmedGroup.toLowerCase() &&
      g.leaderName.toLowerCase() === trimmedLeader.toLowerCase()
  );
  if (isDuplicate) throw statusError('duplicate');

  const generatedId = Math.random().toString(36).substring(2, 11); // Random alphanumeric ID
  localGroups.push({
    id: generatedId,
    groupName: trimmedGroup,
    leaderName: trimmedLeader,
    password,
    createdAt: new Date(),
    isMatched: false,
    names: [],
    matches: [],
  });
  saveLocalGroups(localGroups);
  return generatedId;
}

/** 참가자 화면에 필요한 내용만 불러온다. */
export async function getPublicGroup(groupId: string): Promise<PublicGroup | null> {
  if (isCloudGroup(groupId)) {
    const row = await callRpc<Pick<AdminRow, 'group_name' | 'leader_name' | 'is_matched' | 'names'> | null>(
      'manitto_get_public',
      { p_id: groupId }
    );
    return row
      ? { groupName: row.group_name, leaderName: row.leader_name, isMatched: row.is_matched, names: row.names }
      : null;
  }

  const found = findLocalGroup(groupId);
  return found
    ? { groupName: found.groupName, leaderName: found.leaderName, isMatched: found.isMatched, names: found.names }
    : null;
}

/** 방장 화면의 내용을 불러온다. 이 탭에서 비밀번호를 확인한 적이 없으면 오류를 낸다. */
export async function getGroupForAdmin(groupId: string): Promise<GroupData> {
  if (isCloudGroup(groupId)) {
    const password = rememberedPassword(groupId);
    if (!password) {
      throw new GroupError("'기존 그룹 관리'에서 방장 비밀번호를 입력해 주세요.");
    }
    const result = await callRpc<{ status: string; group: AdminRow }>('manitto_admin_get', {
      p_id: groupId,
      p_password: password,
    });
    if (result.status !== 'ok') throw statusError(result.status);
    return toGroupData(result.group, password);
  }

  const found = findLocalGroup(groupId);
  if (!found) throw statusError('not_found');
  return { ...found, matches: sortByGiver(found.matches) };
}

async function callAdminUpdate(
  name: string,
  groupId: string,
  args: Record<string, unknown>
): Promise<void> {
  const result = await callRpc<{ status: string }>(name, {
    p_id: groupId,
    p_password: rememberedPassword(groupId) ?? '',
    ...args,
  });
  if (result.status !== 'ok') throw statusError(result.status);
}

/**
 * Updates the participant names list of a group.
 */
export async function updateGroupNames(groupId: string, names: string[]): Promise<void> {
  const cleanNames = names.map((n) => n.trim()).filter(Boolean);
  if (isCloudGroup(groupId)) {
    await callAdminUpdate('manitto_admin_set_names', groupId, { p_names: cleanNames });
    return;
  }
  updateLocalGroup(groupId, { names: cleanNames });
}

/**
 * Saves generated Manitto matches and updates isMatched flag.
 */
export async function saveGroupMatches(groupId: string, matches: Match[]): Promise<void> {
  if (isCloudGroup(groupId)) {
    await callAdminUpdate('manitto_admin_save_matches', groupId, { p_matches: matches });
    return;
  }
  updateLocalGroup(groupId, { matches, isMatched: true });
}

/**
 * Admin search for a group. 정보나 비밀번호가 틀리면 null을 돌려준다.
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
    const result = await callRpc<{ status: string; group: AdminRow }>('manitto_admin_find', {
      p_group_name: trimmedGroup,
      p_leader_name: trimmedLeader,
      p_password: trimmedPassword,
    });
    if (result.status === 'ok') {
      rememberAdmin(result.group.id, trimmedPassword);
      return toGroupData(result.group, trimmedPassword);
    }
    if (result.status !== 'wrong') throw statusError(result.status);
  }

  // 예전에 이 브라우저에만 저장된 그룹
  const found = getLocalGroups().find(
    (g) =>
      g.groupName.toLowerCase() === trimmedGroup.toLowerCase() &&
      g.leaderName.toLowerCase() === trimmedLeader.toLowerCase() &&
      g.password.toLowerCase() === trimmedPassword.toLowerCase()
  );
  return found || null;
}

/** 참가자 본인의 결과 하나만 확인한다. 비밀번호는 서버에서 비교한다. */
export async function revealMatch(groupId: string, name: string, code: string): Promise<RevealResult> {
  if (isCloudGroup(groupId)) {
    return callRpc<RevealResult>('manitto_reveal', { p_id: groupId, p_name: name, p_code: code.trim() });
  }

  const group = findLocalGroup(groupId);
  if (!group) return { status: 'not_found' };
  if (!group.isMatched) return { status: 'not_matched' };
  const match = group.matches.find((m) => m.giver.toLowerCase() === name.toLowerCase());
  return match && match.password === code.trim()
    ? { status: 'ok', receiver: match.receiver }
    : { status: 'wrong' };
}
