import { auth } from "../modules/auth/config";
import { db } from "../db";
import { systemProfile, user } from "../db/schema";
import { and, eq, notExists, sql } from "drizzle-orm";
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export const systemProfileHeader = "x-beacon-system-profile";

export async function actor(headers: Headers) {
  const s = await auth.api.getSession({ headers });
  if (!s) throw new HttpError(401, "Войдите в приложение");
  const [u] = await db.select().from(user).where(and(
    eq(user.id, s.user.id),
    notExists(db.select({ id: systemProfile.userId }).from(systemProfile)
      .where(eq(systemProfile.userId, user.id))),
  ));
  if (!u || u.banned) throw new HttpError(401, "Доступ приостановлен");
  const profileId = headers.get(systemProfileHeader);
  if (!profileId) return { ...u, operatorId: undefined };
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(profileId))
    throw new HttpError(401, "Системный профиль недоступен");
  const [profile] = await db.select().from(user).where(and(
    eq(user.id, profileId),
    eq(user.banned, false),
    sql`exists(select 1 from system_profile_operator where profile_id=${user.id} and operator_id=${u.id})`,
  ));
  if (!profile) throw new HttpError(401, "Системный профиль недоступен");
  return { ...profile, operatorId: u.id };
}
export function adminOnly(u: { role: string }) {
  if (u.role !== "admin")
    throw new HttpError(403, "Нужны права администратора");
}
export function checkOrigin(request: Request) {
  if (
    request.method !== "GET" &&
    request.headers.get("origin") !== new URL(process.env.APP_URL!).origin
  )
    throw new HttpError(403, "Недопустимый источник запроса");
}
