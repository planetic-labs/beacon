import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { emailSchema } from "@beacon/shared";
import { db } from "../../db";
import { checkOrigin, HttpError } from "../../lib/http";
import { autoGroupsFor, reconcileAutoGroups } from "../chat/auto-groups";
import { rows, writable, type Actor, type Tx } from "../chat/service";
import { mailDelivery } from "../mail";
import { auth } from "./config";

const uuid = z.uuid();
const options = z.object({
  minutes: z.number().int().min(1).max(525600),
  limit: z.number().int().min(1).max(100000).nullable(),
});
type Invite = { id: string; expired: boolean; revoked_at: string | null; use_limit: number | null; used: number };
type Settings = { default_group_id: string; manager_group_id: string | null };
type Challenge = { email: string; digest: string; attempts: number; expired: boolean };

export async function canManageInvites(u: Actor, tx?: Tx) {
  if (u.role === "admin") return true;
  return !!(await rows(sql`
    select 1 from invite_settings s join group_member m on m.group_id=s.manager_group_id
    where m.user_id=${u.id}
  `, tx)).length;
}

export async function manageInvites(u: Actor, method: string, parts: string[], data: unknown) {
  if (method === "GET" && !parts.length) {
    // actor() checked the session and any delegated profile. Read the current
    // grant and list in one snapshot without locking the user's row for writing.
    const [result] = await rows(sql`
      select
        (select row_to_json(s) from invite_settings s where s.id=1) as settings,
        case when u.role='admin' then coalesce((
          select json_agg(json_build_object('id',g.id,'name',g.name) order by g.name)
          from membership_group g
        ),'[]'::json) else '[]'::json end as groups,
        coalesce((select json_agg(i order by i.created_at desc) from (
          select * from invite order by created_at desc limit 200
        ) i),'[]'::json) as invites
      from "user" u where u.id=${u.id} and not u.banned and (
        u.role='admin' or exists (
          select 1 from invite_settings s join group_member m on m.group_id=s.manager_group_id
          where m.user_id=u.id
        )
      )
    `);
    if (!result) throw new HttpError(403, "Нет права управлять приглашениями");
    return result;
  }
  return db.transaction(async tx => {
    const current = await writable(tx, u);
    if (!await canManageInvites({id:u.id,role:current.role}, tx)) throw new HttpError(403, "Нет права управлять приглашениями");
    if (method === "PATCH" && parts[0] === "settings" && parts.length === 1) {
      if (current.role !== "admin") throw new HttpError(403, "Нужны права администратора");
      const input = z.object({defaultGroupId: uuid, managerGroupId: uuid.nullable()}).parse(data);
      for (const id of new Set([input.defaultGroupId, input.managerGroupId])) {
        if (id && !(await rows(sql`select 1 from membership_group where id=${id}`, tx)).length)
          throw new HttpError(400, "Выберите существующую группу");
      }
      await tx.execute(sql`
        insert into invite_settings(id,default_group_id,manager_group_id)
        values(1,${input.defaultGroupId},${input.managerGroupId})
        on conflict(id) do update set default_group_id=excluded.default_group_id,manager_group_id=excluded.manager_group_id
      `);
      return { ok: true };
    }
    if (method === "POST" && !parts.length) {
      const input = options.parse(data);
      if (!(await rows(sql`select 1 from invite_settings where id=1`, tx)).length)
        throw new HttpError(409, "Сначала выберите группу по умолчанию");
      const [invite] = await rows(sql`
        insert into invite(id,created_by,expires_at,use_limit)
        values(${randomUUID()},${u.id},now()+${input.minutes}*interval '1 minute',${input.limit}) returning *
      `, tx);
      return invite;
    }
    if (method === "DELETE" && parts.length === 1) {
      await tx.execute(sql`update invite set revoked_at=coalesce(revoked_at,now()) where id=${uuid.parse(parts[0])}`);
      return { ok: true };
    }
    throw new HttpError(404, "Действие недоступно");
  });
}

export async function finishInviteOnboarding(tx: Tx, userId: string) {
  const [settings] = await rows<Settings>(sql`select * from invite_settings where id=1`, tx);
  if (!settings) throw new HttpError(409, "Группа новых пользователей ещё не настроена");
  const before = await autoGroupsFor(tx, [userId]);
  await tx.execute(sql`
    insert into group_member(group_id,user_id) values(${settings.default_group_id},${userId})
    on conflict do nothing
  `);
  await reconcileAutoGroups(tx, before, await autoGroupsFor(tx, [userId]));
  await tx.execute(sql`update "user" set invite_onboarding_pending=false where id=${userId}`);
}

async function available(tx: Tx, id: string, lock = false) {
  const [invite] = await rows<Invite>(sql`select id, revoked_at, use_limit, used, expires_at<=clock_timestamp() as expired from invite where id=${id} ${lock ? sql`for update` : sql``}`, tx);
  if (!invite) throw new HttpError(404, "Приглашение не найдено");
  if (invite.revoked_at) throw new HttpError(410, "Приглашение отозвано");
  if (invite.expired) throw new HttpError(410, "Срок приглашения истёк");
  if (invite.use_limit !== null && invite.used >= invite.use_limit)
    throw new HttpError(410, "Все места по приглашению заняты");
}

function digest(invite: string, challenge: string, email: string, otp: string) {
  return createHmac("sha256", process.env.BETTER_AUTH_SECRET!)
    .update(JSON.stringify(["beacon-invite", invite, challenge, email, otp])).digest("hex");
}

async function rate(key: string, max: number, windowMs: number) {
  const bucket = Math.floor(Date.now() / windowMs) * windowMs;
  const [result] = await rows<{count: number}>(sql`
    insert into rate_limit(key,count,last_request) values(${"invite:" + key},1,${bucket})
    on conflict(key) do update set
      count=case when rate_limit.last_request=excluded.last_request then rate_limit.count+1 else 1 end,
      last_request=excluded.last_request
    returning count
  `);
  if (result.count > max) throw new HttpError(429, "Слишком много попыток. Попробуйте позже");
}

export async function registerInvite(request: Request, ip: string) {
  const json = (body: object, status = 200) =>
    Response.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  try {
    checkOrigin(request);
    const id = uuid.parse(new URL(request.url).pathname.split("/").at(-1)).toLowerCase();
    if (request.method === "GET") {
      await db.transaction(tx => available(tx, id));
      return json({ ok: true });
    }
    await rate("requests:" + ip, 60, 600000);
    const input = z.discriminatedUnion("action", [
      z.object({action: z.literal("send"), email: emailSchema, challenge: uuid, consents: z.tuple([z.literal(true), z.literal(true), z.literal(true)])}),
      z.object({action: z.literal("verify"), challenge: uuid, otp: z.string().regex(/^\d{6}$/)}),
    ]).parse(await request.json());
    const challenge = input.challenge.toLowerCase();
    if (input.action === "send") {
      await rate("mail:" + ip, 30, 600000);
      await rate("recipient:" + digest("", "", input.email, ""), 5, 600000);
      const otp = String(randomInt(1000000)).padStart(6, "0");
      await db.transaction(async tx => {
        await available(tx, id, true);
        const [previous] = await rows<{email: string; cooling_down: boolean}>(sql`
          select email,sent_at>clock_timestamp()-interval '30 seconds' as cooling_down from invite_challenge where id=${challenge} and invite_id=${id}
        `, tx);
        if (previous?.email === input.email && previous.cooling_down)
          throw new HttpError(429, "Подождите 30 секунд перед повторной отправкой");
        if ((await rows(sql`select 1 from "user" where email=${input.email}`, tx)).length)
          throw new HttpError(409, "Этот email уже зарегистрирован. Войдите обычным способом");
        await tx.execute(sql`delete from invite_challenge where expires_at<=now()`);
        const changed = await rows(sql`
          insert into invite_challenge(id,invite_id,email,digest,expires_at)
          values(${challenge},${id},${input.email},${digest(id,challenge,input.email,otp)},now()+interval '10 minutes')
          on conflict(id) do update set email=excluded.email,digest=excluded.digest,
            sent_at=now(),expires_at=excluded.expires_at,attempts=0
          where invite_challenge.invite_id=excluded.invite_id returning id
        `, tx);
        if (!changed.length) throw new HttpError(400, "Откройте приглашение заново");
      });
      try {
        await mailDelivery.send({to:input.email,subject:"Код регистрации в Beacon",
          text:`Код регистрации: ${otp}. Действует 10 минут.`,html:`<p>Код регистрации: <strong>${otp}</strong>. Действует 10 минут.</p>`});
      } catch {
        await db.execute(sql`delete from invite_challenge where id=${challenge} and digest=${digest(id,challenge,input.email,otp)}`);
        throw new HttpError(503, "Не удалось отправить письмо. Попробуйте ещё раз");
      }
      return json({ ok: true });
    }
    const result = await db.transaction(async tx => {
      await available(tx, id, true);
      const [pending] = await rows<Challenge>(sql`
        select email,digest,attempts,expires_at<=clock_timestamp() as expired
        from invite_challenge where id=${challenge} and invite_id=${id} for update
      `, tx);
      if (!pending || pending.expired || pending.attempts >= 5)
        return null;
      const expected = digest(id,challenge,pending.email,input.otp);
      if (!timingSafeEqual(Buffer.from(expected,"hex"),Buffer.from(pending.digest,"hex"))) {
        await tx.execute(sql`update invite_challenge set attempts=attempts+1 where id=${challenge}`);
        return null;
      }
      const account = await rows(sql`
        insert into "user"(name,email,email_verified,invite_onboarding_pending)
        values('',${pending.email},true,true) on conflict(email) do nothing returning id
      `, tx);
      if (!account.length) throw new HttpError(409, "Этот email уже зарегистрирован. Войдите обычным способом");
      await tx.execute(sql`update invite set used=used+1 where id=${id}`);
      await tx.execute(sql`delete from invite_challenge where id=${challenge}`);
      return pending.email;
    });
    if (!result) throw new HttpError(400, "Код неверный или истёк. Проверьте код или запросите новый");
    try {
      const otp = await auth.api.createVerificationOTP({body:{email:result,type:"sign-in"}});
      const response = await auth.api.signInEmailOTP({body:{email:result,otp},headers:request.headers,asResponse:true});
      if (response.ok && response.headers.getSetCookie().length) {
        const headers = new Headers(json({ok:true,signedIn:true}).headers);
        for (const cookie of response.headers.getSetCookie()) headers.append("Set-Cookie",cookie);
        return new Response(JSON.stringify({ok:true,signedIn:true}),{headers});
      }
    } catch { /* The completed registration can use regular sign-in. */ }
    return json({ok:true,signedIn:false});
  } catch (error) {
    if (error instanceof HttpError) return json({error:error.message},error.status);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return json({error:"Проверьте введённые данные"},400);
    console.error("ERROR invite request failed");
    return json({error:"Не удалось обработать приглашение"},500);
  }
}
