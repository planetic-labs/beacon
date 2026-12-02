import { z } from "zod";
import { v7 } from "uuid";
import { sql } from "drizzle-orm";
import { db } from "../../db";
import { adminOnly, HttpError } from "../../lib/http";
import { rows } from "../chat/service";
import type { actor } from "../../lib/http";

type User = Awaited<ReturnType<typeof actor>>;
const name = z.string().trim().min(1).max(80);

export async function manageSystemProfiles(user: User, method: string, path: string[], data: unknown) {
  adminOnly(user);
  if (user.operatorId) throw new HttpError(403, "Откройте личный профиль для управления операторами");
  if (method === "GET" && !path.length) {
    return rows(sql`
      select u.id, u.name, u.image, u.role, u.banned,
        coalesce((select json_agg(json_build_object('id', o.id, 'name', o.name) order by o.name, o.id)
          from system_profile_operator a join "user" o on o.id=a.operator_id
          where a.profile_id=u.id), '[]'::json) as operators
      from system_profile p join "user" u on u.id=p.user_id order by u.name, u.id
    `);
  }
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(917340)`);
    const [admin] = await rows(sql`
      select id from "user" where id=${user.id} and role='admin' and not banned
      and not exists(select 1 from system_profile where user_id=${user.id})
    `, tx);
    if (!admin) throw new HttpError(403, "Нужны права администратора");

    if (method === "POST" && !path.length) {
      const { firstName, lastName } = z.object({ firstName: name, lastName: name }).strict().parse(data);
      const id = v7();
      await tx.execute(sql`
        insert into "user"(id, name, first_name, last_name, email)
        values(${id},${firstName + " " + lastName},${firstName},${lastName},${id + "@system.invalid"})
      `);
      await tx.execute(sql`insert into system_profile(user_id,created_by) values(${id},${user.id})`);
      await tx.execute(sql`insert into system_profile_audit(profile_id,actor_id,action) values(${id},${user.id},'create')`);
      return { id };
    }

    if (path.length !== 3 || path[1] !== "operators" || !["POST", "DELETE"].includes(method))
      throw new HttpError(404, "Операция недоступна");
    const [profileId, , operatorId] = path.map((part, index) => index === 1 ? part : z.uuid().parse(part));
    const [profile] = await rows(sql`select user_id from system_profile where user_id=${profileId}`, tx);
    if (!profile) throw new HttpError(404, "Системный профиль не найден");

    if (method === "POST") {
      const [operator] = await rows(sql`
        select id from "user" where id=${operatorId} and not banned
        and not exists(select 1 from system_profile where user_id=${operatorId})
      `, tx);
      if (!operator) throw new HttpError(400, "Выберите активного пользователя");
    }
    const changed = method === "POST"
      ? await rows(sql`
          insert into system_profile_operator(profile_id,operator_id,granted_by)
          values(${profileId},${operatorId},${user.id}) on conflict do nothing returning operator_id
        `, tx)
      : await rows(sql`
          delete from system_profile_operator where profile_id=${profileId} and operator_id=${operatorId}
          returning operator_id
        `, tx);
    if (changed.length) await tx.execute(sql`
      insert into system_profile_audit(profile_id,actor_id,operator_id,action)
      values(${profileId},${user.id},${operatorId},${method === "POST" ? "grant" : "revoke"})
    `);
    if (changed.length && method === "DELETE") await tx.execute(sql`
      select pg_notify('beacon_events', ${JSON.stringify({kind:"system-profile.revoked", profileId, operatorId})})
    `);
    return { ok: true };
  });
}
