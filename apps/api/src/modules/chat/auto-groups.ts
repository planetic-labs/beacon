import { sql } from "drizzle-orm";
import { HttpError } from "../../lib/http";
import { event, rows, type Tx } from "./service";

function uuidList(ids: string[]) {
  return sql`array[${sql.join(ids.map(id => sql`${id}`), sql`,`)}]::uuid[]`;
}

export async function saveAutoGroups(tx: Tx, groupId: string, chatIds: string[]) {
  const ids = [...new Set(chatIds)];
  const chats = await rows(sql`select id from chat where kind='group' and id=any(${uuidList(ids)})`, tx);
  if (chats.length !== ids.length) throw new HttpError(400, "Выберите существующие групповые чаты");
  await tx.execute(sql`delete from membership_group_auto_chat where group_id=${groupId}`);
  await tx.execute(sql`
    insert into membership_group_auto_chat(group_id,chat_id)
    select ${groupId}, unnest(${uuidList(ids)})
  `);
}

export async function autoGroupsFor(tx: Tx, userIds: string[]) {
  return rows<{ user_id: string; chat_id: string }>(sql`
    select distinct gm.user_id, ac.chat_id
    from group_member gm join membership_group_auto_chat ac using(group_id)
    where gm.user_id=any(${uuidList(userIds)})
  `, tx);
}

export async function reconcileAutoGroups(
  tx: Tx,
  before: Awaited<ReturnType<typeof autoGroupsFor>>,
  after: Awaited<ReturnType<typeof autoGroupsFor>>,
) {
  const key = ({ user_id, chat_id }: (typeof before)[number]) => user_id + ":" + chat_id;
  const keep = new Set(after.map(key));
  const affected = [...new Set([...before, ...after].map(row => row.chat_id))];
  if (!affected.length) return;
  await tx.execute(sql`select id from chat where id=any(${uuidList(affected)}) order by id for update`);

  const changed = new Map<string, Set<string>>();
  function record(chatId: string, userId: string) {
    if (!changed.has(chatId)) changed.set(chatId, new Set());
    changed.get(chatId)!.add(userId);
  }
  for (const { user_id, chat_id } of before) {
    if (keep.has(key({ user_id, chat_id }))) continue;
    const removed = await rows(sql`
      delete from chat_member m using chat c
      where c.id=m.chat_id and m.chat_id=${chat_id} and m.user_id=${user_id}
        and c.owner_id<>m.user_id
      returning m.user_id
    `, tx);
    if (removed.length) record(chat_id, user_id);
  }
  for (const { user_id, chat_id } of after) {
    const added = await rows(sql`
      insert into chat_member(chat_id,user_id) values(${chat_id},${user_id})
      on conflict do nothing returning user_id
    `, tx);
    if (added.length) record(chat_id, user_id);
  }
  for (const [chatId, users] of changed) {
    for (const member of await rows<{ user_id: string }>(sql`
      select user_id from chat_member where chat_id=${chatId}
    `, tx)) users.add(member.user_id);
    await event(tx, chatId, [...users]);
  }
}
