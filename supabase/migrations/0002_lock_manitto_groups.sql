-- 2단계: 새 코드가 배포되고 잘 되는지 확인한 "뒤에" 실행한다.
-- 먼저 실행하면 예전 앱이 그룹을 저장하거나 불러오지 못한다.
--
-- 브라우저가 표를 직접 읽고 쓰는 길을 막는다. 저장된 그룹은 지우거나 바꾸지 않는다.

begin;
alter table public.manitto_groups enable row level security;
revoke all on table public.manitto_groups from public, anon, authenticated;
commit;

-- 둘 다 false면 정상이다.
select has_table_privilege('anon', 'public.manitto_groups', 'select') as anon_read,
       has_table_privilege('anon', 'public.manitto_groups', 'update') as anon_write;

-- 되돌리기 (예전 코드로 돌아갈 때만. 비밀번호와 결과가 다시 공개된다):
--   grant select, insert, update on table public.manitto_groups to anon, authenticated;
--   alter table public.manitto_groups disable row level security;
