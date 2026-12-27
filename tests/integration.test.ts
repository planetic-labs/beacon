import { io } from "socket.io-client";
import { chatPreferencesScenarios } from "./chat-preferences-scenarios";
import { chatMediaScenarios } from "./chat-media-scenarios";
import { communityChatScenarios } from "./community-chat-scenarios";
import { attachmentScenarios } from "./attachment-scenarios";
import { chatFeatureScenarios } from "./chat-feature-scenarios";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { v7 } from "uuid";
import { auth } from "../apps/api/src/modules/auth/config";
import { db, pool } from "../apps/api/src/db";
import { getAuthTables } from "better-auth/db";
import * as schema from "../apps/api/src/db/schema";
import { getTableColumns } from "drizzle-orm";
import { recordingFixture } from "./recording-fixtures";
import { pushScenarios } from "./push-scenarios";
import { createApp } from "../apps/api/src/http/server";
import type { HTTPMethods } from "fastify";
const appPromise = createApp({ serveWeb: false });
async function http(request: Request): Promise<Response> {
  const app = await appPromise;
  const url = new URL(request.url);
  const result = await app.inject({ method: request.method as HTTPMethods, url: url.pathname + url.search,
    headers: Object.fromEntries(request.headers),
    payload: ["GET", "HEAD"].includes(request.method) ? undefined : Buffer.from(await request.arrayBuffer()),
  });
  const headers = new Headers();
  for (const [key, values] of Object.entries(result.headers)) {
    if (values !== undefined) for (const value of Array.isArray(values) ? values : [values]) headers.append(key, String(value));
  }
  return new Response([204, 304].includes(result.statusCode) ? null : new Uint8Array(result.rawPayload), { status: result.statusCode, headers });
}
const authPost = http, metadata = http, uploadAvatar = http;
const readMedia = (request: Request, _context: unknown) => http(request);

const base = process.env.APP_URL!;
const emails = [
  `admin-${v7()}@example.com`,
  `one-${v7()}@example.com`,
  `two-${v7()}@example.com`,
];
let sentCode = "";
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (String(input) === "https://api.resend.com/emails") {
    sentCode = JSON.parse(String(init?.body)).text.match(/\d{6}/)[0];
    return Response.json({ id: v7() });
  }
  return realFetch(input, init);
};
process.env.RESEND_API_KEY = "test-only";
process.env.EMAIL_FROM = "test@example.com";
const ids = [v7(), v7(), v7()];
let requestNumber = 1;
async function authReq(path: string, body: unknown, cookie?: string) {
  return http(
    new Request(`${base}/api/auth/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: base,
        "x-forwarded-for": `192.0.2.${requestNumber++}`,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}
async function login(email: string) {
  sentCode = "";
  const sent = await authReq("email-otp/send-verification-otp", {
    email,
    type: "sign-in",
  });
  assert.equal(sent.status, 200, await sent.text());
  assert.match(sentCode, /^\d{6}$/);
  const r = await authReq("sign-in/email-otp", { email, otp: sentCode });
  assert.equal(r.status, 200, await r.clone().text());
  const cookies = r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  assert.ok(cookies);
  return cookies;
}
async function call(
  path: string,
  method = "GET",
  body?: unknown,
  cookie?: string,
) {
  const req = new Request(`${base}/api/v1/${path}`, {
    method,
    headers: {
      origin: base,
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return http(req);
}
after(async () => {
  globalThis.fetch = realFetch;
  await (await appPromise).close();
  await pool.end();
});

test("Better Auth schema matches the pinned plugins", () => {
  const tables = getAuthTables(auth.options);
  for (const [name, table] of Object.entries(tables)) {
    const model = table.modelName ?? name;
    const target = (schema as any)[model];
    assert.ok(target, `Missing model ${model}`);
    const columns = getTableColumns(target);
    for (const field of Object.keys(table.fields))
      assert.ok(field in columns, `Missing ${model}.${field}`);
  }
});

test("closed registration, chat invariants, access control, blocking and OIDC", async () => {
  assert.equal(
    process.env.APP_ENV,
    "test",
    "Integration suite requires a disposable test deployment",
  );
  await db.execute(
    sql`truncate "user",membership_group,oauth_client,verification,rate_limit,outbox,jwks cascade`,
  );
  for (let i = 0; i < ids.length; i++)
    await db.execute(
      sql`insert into "user"(id,name,first_name,last_name,email,role) values(${ids[i]},${"Test " + i},'Test',${String(i)},${emails[i]},${i === 0 ? "admin" : "user"})`,
    );
  const missing = await http(new Request(`${base}/api/not-a-route`, { headers: { accept: "text/html" } }));
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get("content-type")!, /application\/json/);
  const deniedOrigin = await http(new Request(`${base}/api/v1/me`, { method: "PATCH", headers: { origin: "https://unrelated.example.com", "content-type": "application/json" }, body: "{}" }));
  assert.equal(deniedOrigin.status, 403);
  const oversized = await http(new Request(`${base}/api/v1/me`, { method: "PATCH", headers: { origin: base, "content-type": "application/json" }, body: "x".repeat(6 * 1024 * 1024 + 1) }));
  assert.equal(oversized.status, 413);
  const cookie = await login(emails[0]),
    one = await login(`  ${emails[1].toUpperCase()}  `),
    two = await login(emails[2]);
  assert.equal((await call("me", "GET", undefined, cookie)).status, 200);
  const people = await (await call("users", "GET", undefined, one)).json();
  assert.ok(people.every((p: any) => !("email" in p) && !("role" in p)));
  const keyOptions = await http(new Request(`${base}/api/auth/passkey/generate-register-options?name=Android`, { headers: { cookie: one } }));
  assert.equal(keyOptions.status, 200);
  const keyRegistration = await keyOptions.json();
  assert.equal(keyRegistration.user.name, emails[1]);
  assert.equal(keyRegistration.user.displayName, emails[1]);
  const keyId = v7();
  await db.execute(sql`insert into passkey(id,name,public_key,user_id,credential_id,counter,device_type,backed_up)
    values(${keyId},'Android','test-fixture',${ids[1]},${v7()},0,'singleDevice',false)`);
  const renamed = await authReq("passkey/update-passkey", { id: keyId, name: "Samsung" }, one);
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).passkey.name, "Samsung");
  const forbiddenRename = await authReq("passkey/update-passkey", { id: keyId, name: "Other account" }, two);
  assert.ok([401, 403].includes(forbiddenRename.status));
  const emptyRename = await authReq("passkey/update-passkey", { id: keyId, name: " " }, one);
  assert.equal(emptyRename.status, 400);
  const unknown = `unknown-${v7()}@example.com`;
  sentCode = "";
  assert.equal(
    (
      await authReq("email-otp/send-verification-otp", {
        email: unknown,
        type: "sign-in",
      })
    ).status,
    200,
  );
  assert.equal(sentCode, "");
  assert.equal(
    (await db.execute(sql`select id from "user" where email=${unknown}`))
      .rowCount,
    0,
  );
  assert.notEqual(
    (
      await authPost(
        new Request(`${base}/api/auth/admin/remove-user`, {
          method: "POST",
          headers: { origin: base, cookie, "content-type": "application/json" },
          body: JSON.stringify({ userId: ids[1] }),
        }),
      )
    ).status,
    200,
  );
  const direct = await Promise.all(
    Array.from({ length: 5 }, async () => {
      const r = await call(
        "chats",
        "POST",
        { kind: "direct", userIds: [ids[2]] },
        one,
      );
      assert.equal(r.status, 200, await r.clone().text());
      return (await r.json()).id;
    }),
  );
  assert.equal(new Set(direct).size, 1);
  const chatId = direct[0];
  assert.equal(
    (await call(`chats/${chatId}/messages`, "GET", undefined, cookie)).status,
    403,
    "admin cannot read other direct chats",
  );
  const retryId = v7();
  const sent = await Promise.all(
    Array.from({ length: 5 }, () =>
      call(
        `chats/${chatId}/messages`,
        "POST",
        { clientMessageId: retryId, text: "Hello" },
        one,
      ),
    ),
  );
  assert.ok(sent.every((r) => r.status === 200));
  const m = (await sent[0].json()).id;
  assert.equal(
    (
      await db.execute(
        sql`select id from message where client_message_id=${retryId}`,
      )
    ).rowCount,
    1,
  );
  assert.equal(
    (await call(`messages/${m}`, "PATCH", { text: "Not mine" }, two)).status,
    403,
  );
  assert.equal(
    (await call(`messages/${m}`, "PATCH", { text: "Edited" }, one)).status,
    200,
  );
  for (const emoji of ["❤️", "👍"])
    assert.equal(
      (await call(`messages/${m}/reaction`, "PATCH", { emoji }, two)).status,
      200,
    );
  const rs = await db.execute(
    sql`select * from reaction where message_id=${m} and user_id=${ids[2]}`,
  );
  assert.equal(rs.rowCount, 1);
  assert.equal(rs.rows[0].emoji, "👍");
  const groupResult = await call(
    "chats",
    "POST",
    { kind: "group", title: "Test group", userIds: [ids[2]] },
    one,
  );
  assert.equal(groupResult.status, 200);
  const group = (await groupResult.json()).id;
  assert.equal(
    (await call(`chats/${group}`, "PATCH", { title: "Managed" }, cookie))
      .status,
    200,
  );
  assert.equal(
    (await call(`chats/${group}/messages`, "GET", undefined, cookie)).status,
    403,
    "management does not grant reading",
  );
  assert.equal(
    (
      await call(
        `chats/${group}/messages`,
        "POST",
        { text: "Forward", clientMessageId: v7(), forwardId: m },
        two,
      )
    ).status,
    200,
  );
  assert.equal(
    (await call(`chats/${group}`, "PATCH", { leave: true }, one)).status,
    409,
  );
  assert.equal(
    (await call(`chats/${group}`, "PATCH", { remove: ids[2] }, one)).status,
    200,
  );
  assert.equal(
    (await call(`chats/${group}/messages`, "GET", undefined, two)).status,
    403,
  );
  assert.equal(
    (await call(`chats/${group}`, "PATCH", { add: ids[2] }, one)).status,
    200,
  );
  const restored = await (
    await call(`chats/${group}/messages`, "GET", undefined, two)
  ).json();
  assert.equal(restored.messages[0].content.text, "Edited");
  assert.ok(restored.messages[0].forwardedFrom);
  const badReply = await call(
    `chats/${group}/messages`,
    "POST",
    { text: "Invalid", clientMessageId: v7(), replyToId: m },
    one,
  );
  assert.equal(badReply.status, 400);
  // A permitted client receives the stable subject and explicit profile/group claims.
  const g = v7();
  await db.execute(
    sql`insert into membership_group(id,code,name) values(${g},${"test_" + v7()},'Test membership')`,
  );
  await db.execute(
    sql`insert into group_member(group_id,user_id) values(${g},${ids[1]})`,
  );
  const client = await auth.api.adminCreateOAuthClient({
    headers: new Headers({ cookie }),
    body: {
      redirect_uris: ["https://client.example.com/callback"],
      scope: "openid profile email groups",
      skip_consent: true,
      require_pkce: true,
      client_secret_expires_at: 0,
    },
  });
  const meta = await metadata(
    new Request(`${base}/.well-known/openid-configuration`),
  );
  assert.equal(meta.status, 200);
  const discovery = await meta.json();
  assert.ok(discovery.authorization_endpoint);
  const verifier = randomBytes(32).toString("base64url"),
    challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: "https://client.example.com/callback",
    response_type: "code",
    scope: "openid profile email groups",
    state: "test-state",
    nonce: "test-nonce",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const authorize = await http(
    new Request(`${discovery.authorization_endpoint}?${q}`, {
      headers: { cookie: one, accept: "text/html" },
    }),
  );
  assert.ok(
    [302, 303].includes(authorize.status),
    await authorize.clone().text(),
  );
  const location = authorize.headers.get("location")!;
  assert.ok(
    location.startsWith("https://client.example.com/callback"),
    location,
  );
  const authCode = new URL(location).searchParams.get("code");
  assert.ok(authCode);
  const token = await http(
    new Request(discovery.token_endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: "https://client.example.com/callback",
        code_verifier: verifier,
      }),
    }),
  );
  assert.equal(token.status, 200, await token.clone().text());
  const tokens = await token.json();
  assert.ok(tokens.id_token);
  const info = await http(
    new Request(discovery.userinfo_endpoint, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    }),
  );
  assert.equal(info.status, 200, await info.clone().text());
  const identity = await info.json();
  assert.equal(identity.sub, ids[1]);
  assert.equal(identity.given_name, "Test");
  assert.equal(identity.email, emails[1]);
  assert.equal(identity.groups.length, 1);
  assert.equal(identity.role, "user");
  // A user without a Beacon session must return to the OIDC client after OTP login.
  const freshQuery = new URLSearchParams(q);
  freshQuery.set("state", "fresh-login-state");
  const needsLogin = await http(new Request(`${discovery.authorization_endpoint}?${freshQuery}`, {
    headers: { accept: "text/html" },
  }));
  const loginLocation = new URL(needsLogin.headers.get("location")!, base);
  assert.equal(loginLocation.origin, new URL(base).origin);
  assert.equal(loginLocation.pathname, "/");
  const oauth_query = loginLocation.search.slice(1);
  await authReq("email-otp/send-verification-otp", { email: emails[1], type: "sign-in", oauth_query });
  const resumed = await authReq("sign-in/email-otp", { email: emails[1], otp: sentCode, oauth_query });
  assert.equal(resumed.status, 200);
  const continued = await resumed.json();
  assert.equal(continued.redirect, true);
  const destination = new URL(continued.url);
  assert.equal(destination.origin, "https://client.example.com");
  assert.equal(destination.searchParams.get("state"), "fresh-login-state");
  assert.ok(destination.searchParams.get("code"));
  // Cursor pagination must preserve timestamp precision and never skip or duplicate rows.
  await db.execute(
    sql`insert into message(chat_id,author_id,client_message_id,content) select ${chatId},${ids[1]},uuidv7(),jsonb_build_object('text','history-'||n) from generate_series(1,65) n`,
  );
  const page1 = await (
    await call(`chats/${chatId}/messages`, "GET", undefined, one)
  ).json();
  assert.equal(page1.messages.length, 50);
  assert.equal(page1.hasMore, true);
  const cursor = page1.messages[0];
  const page2 = await (
    await call(
      `chats/${chatId}/messages?beforeId=${cursor.id}&beforeAt=${encodeURIComponent(cursor.createdAt)}`,
      "GET",
      undefined,
      one,
    )
  ).json();
  assert.equal(page2.messages.length, 16);
  assert.equal(page2.hasMore, false);
  assert.equal(
    new Set([...page1.messages, ...page2.messages].map((m) => m.id)).size,
    66,
  );
  const after = await (
    await call(
      `chats/${chatId}/messages?afterId=${page2.messages.at(-1).id}&afterAt=${encodeURIComponent(page2.messages.at(-1).createdAt)}`,
      "GET",
      undefined,
      one,
    )
  ).json();
  assert.equal(after.messages.length, 50);
  assert.equal(after.hasMore, false);
  // Device snapshots retain separate read/unread windows, including old edits and tombstones.
  const offlineChat = (await (await call("chats", "POST", {kind:"group",title:"Offline fixture",userIds:[ids[2]]}, one)).json()).id;
  await db.execute(sql`insert into message(chat_id,author_id,client_message_id,content,created_at)
    select ${offlineChat},${ids[2]},uuidv7(),jsonb_build_object('text','offline-'||n),'2020-01-01'::timestamptz+n*interval '1 second' from generate_series(1,1300) n`);
  await db.execute(sql`update chat_member set last_read_at='2020-01-01'::timestamptz+interval '150 seconds' where chat_id=${offlineChat} and user_id=${ids[1]}`);
  const snapshot = await (await call(`chats/${offlineChat}/offline`,"GET",undefined,one)).json();
  assert.equal(snapshot.messages.length,1100);
  assert.equal(snapshot.messages[0].content.text,"offline-51");
  assert.equal(snapshot.messages[99].content.text,"offline-150");
  assert.equal(snapshot.messages[100].content.text,"offline-301");
  assert.equal(snapshot.hasMoreRead,true);assert.equal(snapshot.hasMoreUnread,true);
  assert.equal(snapshot.unreadStartId,snapshot.messages[100].id);
  const unreadChats=await (await call("chats","GET",undefined,one)).json();
  assert.equal(unreadChats.find((chat:any)=>chat.id===offlineChat).lastUnreadMessageId,snapshot.messages.at(-1).id);
  assert.equal((await call(`chats/${offlineChat}/offline`,"GET",undefined,cookie)).status,403);
  await db.execute(sql`update message set content='{"text":"edited offline"}'::jsonb,edited_at=now() where id=${snapshot.messages[0].id}`);
  await db.execute(sql`update message set type='deleted',content='{}'::jsonb,deleted_at=now() where id=${snapshot.messages[1].id}`);
  const updatedSnapshot=await (await call(`chats/${offlineChat}/offline`,"GET",undefined,one)).json();
  assert.equal(updatedSnapshot.messages[0].content.text,"edited offline");
  assert.equal(updatedSnapshot.messages[1].type,"deleted");
  await db.execute(sql`update chat_member set last_read_at='2020-01-01'::timestamptz+interval '1250 seconds' where chat_id=${offlineChat} and user_id=${ids[1]}`);
  const afterRead=await (await call(`chats/${offlineChat}/offline`,"GET",undefined,one)).json();
  assert.equal(afterRead.messages.length,150);assert.equal(afterRead.messages[0].content.text,"offline-1151");assert.equal(afterRead.hasMoreUnread,false);
  // Avatar bytes remain on the local storage backend and require authentication.
  const sharp = createRequire(new URL("../apps/api/package.json", import.meta.url))("sharp") as typeof import("../apps/api/node_modules/sharp").default;
  const png = await sharp({ create: { width: 1, height: 1, channels: 4, background: "transparent" } }).png().toBuffer();
  const form = new FormData();
  form.set("file", new File([png], "avatar.png", { type: "image/png" }));
  const uploaded = await uploadAvatar(
    new Request(`${base}/api/avatar`, {
      method: "POST",
      headers: { origin: base, cookie: one },
      body: form,
    }),
  );
  assert.equal(uploaded.status, 200, await uploaded.clone().text());
  const url = (await uploaded.json()).url;
  const fileId = url.split("/").at(-1);
  const media = await readMedia(
    new Request(`${base}${url}`, { headers: { cookie: two } }),
    { params: Promise.resolve({ id: fileId }) },
  );
  assert.equal(media.status, 200);
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), png);
  assert.equal(
    (
      await readMedia(new Request(`${base}${url}`), {
        params: Promise.resolve({ id: fileId }),
      })
    ).status,
    404,
  );
  const forbidden = new FormData();
  forbidden.set("file", new File([png], "avatar.png"));
  forbidden.set("userId", ids[0]);
  assert.equal(
    (
      await uploadAvatar(
        new Request(`${base}/api/avatar`, {
          method: "POST",
          headers: { origin: base, cookie: one },
          body: forbidden,
        }),
      )
    ).status,
    403,
  );
  // Photos are private to current chat members, and forwarding grants access in the destination.
  const photoClientId = v7();
  async function uploadPhoto(cookieValue: string, bytes = png) {
    const data = new FormData();
    data.set("file", new File([bytes], "photo.png", { type: "image/png" }));
    data.set("chatId", chatId); data.set("clientMessageId", photoClientId);
    return http(new Request(`${base}/api/photos`, { method: "POST", headers: { origin: base, cookie: cookieValue }, body: data }));
  }
  assert.equal((await uploadPhoto(cookie)).status, 403);
  assert.equal((await uploadPhoto(one, Buffer.from("not an image"))).status, 400);
  const photoResponse = await uploadPhoto(one);
  assert.equal(photoResponse.status, 200, await photoResponse.clone().text());
  const photoMessageId = (await photoResponse.json()).id;
  const photoChats = await call("chats", "GET", undefined, one);
  assert.equal(photoChats.status, 200, await photoChats.clone().text());
  const photoChat = (await photoChats.json()).find((c: { id: string; preview: string }) => c.id === chatId);
  assert.equal(photoChat.preview, "Фото");
  const replay = await uploadPhoto(one);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).id, photoMessageId);
  const photoHistory = await (await call(`chats/${chatId}/messages`, "GET", undefined, one)).json();
  const photoMessage = photoHistory.messages.find((m: { id: string; type: string; content: { fileIds: string[] } }) => m.id === photoMessageId);
  assert.equal(photoMessage.type, "photo");
  const photoUrl = `${base}/media/${photoMessage.content.fileIds[0]}`;
  assert.equal((await http(new Request(photoUrl, { headers: { cookie } }))).status, 404);
  const photoFile = await http(new Request(photoUrl, { headers: { cookie: two } }));
  assert.equal(photoFile.status, 200);
  assert.deepEqual(Buffer.from(await photoFile.arrayBuffer()), png);
  const forwardedPhoto = await call(`chats/${group}/messages`, "POST", { clientMessageId: v7(), text: "", forwardId: photoMessageId }, one);
  assert.equal(forwardedPhoto.status, 200, await forwardedPhoto.clone().text());
  assert.equal((await call(`messages/${photoMessageId}`, "PATCH", { text: "Подпись" }, one)).status, 200);
  assert.equal((await http(new Request(photoUrl, { headers: { cookie: two } }))).status, 200);
  const albumClientId = v7();
  async function uploadAlbum(count: number, invalidLast = false, clientId = albumClientId) {
    const data = new FormData();
    data.set("chatId", chatId); data.set("clientMessageId", clientId); data.set("text", "Альбом");
    for (let i = 0; i < count; i++) data.append("file", new File([invalidLast && i === count - 1 ? Buffer.from("invalid") : png], `photo-${i}.png`));
    return http(new Request(`${base}/api/photos`, { method: "POST", headers: { origin: base, cookie: one }, body: data }));
  }
  const fileCountBefore = Number((await db.execute(sql`select count(*) as n from media_file`)).rows[0].n);
  assert.equal((await uploadAlbum(11)).status, 400);
  assert.equal((await uploadAlbum(2, true)).status, 400);
  assert.equal(Number((await db.execute(sql`select count(*) as n from media_file`)).rows[0].n), fileCountBefore);
  const albumResponse = await uploadAlbum(3);
  assert.equal(albumResponse.status, 200, await albumResponse.clone().text());
  const albumId = (await albumResponse.json()).id;
  const albumReplay = await uploadAlbum(3);
  assert.equal((await albumReplay.json()).id, albumId);
  assert.equal(Number((await db.execute(sql`select count(*) as n from media_file`)).rows[0].n), fileCountBefore + 3);
  const albumHistory = await (await call(`chats/${chatId}/messages`, "GET", undefined, one)).json();
  const album = albumHistory.messages.find((m: { id: string; content: { fileIds: string[]; text: string } }) => m.id === albumId);
  assert.equal(album.content.fileIds.length, 3);
  assert.equal(album.content.text, "Альбом");
  for (const id of album.content.fileIds) {
    assert.equal((await http(new Request(`${base}/media/${id}`, { headers: { cookie: two } }))).status, 200);
    assert.equal((await http(new Request(`${base}/media/${id}`, { headers: { cookie } }))).status, 404);
  }
  assert.equal((await call(`messages/${albumId}`, "PATCH", { text: "Новая подпись", fileIds: [v7()] }, one)).status, 200);
  const albumForward = await call(`chats/${group}/messages`, "POST", { clientMessageId: v7(), text: "", forwardId: albumId }, one);
  assert.equal(albumForward.status, 200);
  const forwardedHistory = await (await call(`chats/${group}/messages`, "GET", undefined, one)).json();
  const forwardedId = (await albumForward.json()).id;
  const forwardedAlbum = forwardedHistory.messages.find((m: { id: string; content: { fileIds: string[]; text: string } }) => m.id === forwardedId);
  assert.deepEqual(forwardedAlbum.content.fileIds, album.content.fileIds);
  // Check the persisted source retains every attachment when editing its caption.
  const persisted = (await db.execute(sql`select content from message where id=${albumId}`)).rows[0].content as { fileIds: string[] };
  assert.deepEqual(persisted.fileIds, album.content.fileIds);
  // Single-photo messages saved before albums remain readable.
  await db.execute(sql`update message set content=jsonb_build_object('text','','fileId',${photoMessage.content.fileIds[0]}::text) where id=${photoMessageId}`);
  assert.equal((await http(new Request(photoUrl, { headers: { cookie: two } }))).status, 200);
  const largeAlbum = new FormData();
  largeAlbum.set("chatId", chatId); largeAlbum.set("clientMessageId", v7());
  const largePng = Buffer.concat([png, Buffer.alloc(3200 * 1024)]);
  for (let i = 0; i < 2; i++) largeAlbum.append("file", new File([largePng], `large-${i}.png`));
  const largeResponse = await http(new Request(`${base}/api/photos`, { method: "POST", headers: { origin: base, cookie: one }, body: largeAlbum }));
  assert.equal(largeResponse.status, 200, "albums can exceed the default 6 MB request limit");
  async function stickerRequest(path = "", method = "GET", body?: unknown, session = cookie) {
    return http(new Request(`${base}/api/stickers${path}`, { method, headers: { origin: base, cookie: session, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
  }
  const ownCreated = await stickerRequest("", "POST", { name: "Личный набор", ownerId:ids[0] }, one);
  assert.equal(ownCreated.status,200);
  const ownPackId=(await ownCreated.json()).id;
  const ownCatalog=await(await stickerRequest("?scope=mine","GET",undefined,one)).json();
  assert.equal(ownCatalog.find((pack:{id:string})=>pack.id===ownPackId).ownerId,ids[1],"owner cannot be forged");
  assert.equal((await stickerRequest("?scope=all","GET",undefined,one)).status,403);
  assert.equal((await stickerRequest(`/${ownPackId}`,"PATCH",{name:"Чужой"},two)).status,403);
  assert.equal((await stickerRequest(`/${ownPackId}`,"DELETE",undefined,two)).status,403);
  assert.equal((await stickerRequest(`/${ownPackId}`,"PATCH",{active:false},one)).status,200);
  assert.equal((await(await stickerRequest("?scope=mine","GET",undefined,one)).json()).find((pack:{id:string})=>pack.id===ownPackId).active,false);
  assert.equal((await(await stickerRequest("?scope=mine","GET",undefined,cookie)).json()).some((pack:{id:string})=>pack.id===ownPackId),false,"administrator personal settings only show own packs");
  assert.equal((await(await stickerRequest("?scope=all","GET",undefined,cookie)).json()).some((pack:{id:string})=>pack.id===ownPackId),true);
  assert.equal((await stickerRequest(`/${ownPackId}`,"DELETE",undefined,one)).status,200);
  assert.equal((await stickerRequest(`/${ownPackId}`,"PATCH",{active:true},one)).status,404);
  const createdPack = await stickerRequest("", "POST", { name: "Тестовый набор" });
  assert.equal(createdPack.status, 200, await createdPack.clone().text());
  const packId = (await createdPack.json()).id;
  async function stickerUpload(session: string, bytes = png) {
    const data = new FormData();
    data.append("file", new File([bytes], "hello.png", { type: "image/png" }));
    data.append("file", new File([png], "goodbye.png", { type: "image/png" }));
    return http(new Request(`${base}/api/stickers/${packId}`, { method: "POST", headers: { origin: base, cookie: session }, body: data }));
  }
  assert.equal((await stickerUpload(one)).status, 403);
  assert.equal((await stickerUpload(cookie, Buffer.from("bad"))).status, 400);
  const stickerSource = await sharp(randomBytes(1024 * 768 * 4), { raw: { width: 1024, height: 768, channels: 4 } }).png().toBuffer();
  const stickerUploaded = await stickerUpload(cookie, stickerSource);
  assert.equal(stickerUploaded.status, 200, await stickerUploaded.clone().text());
  const packsResponse = await stickerRequest("", "GET", undefined, one);
  assert.equal(packsResponse.status, 200);
  const pack = (await packsResponse.json()).find((p: { id: string; stickers: { id: string; fileId: string; label: string }[] }) => p.id === packId);
  assert.equal(pack.stickers.length, 2);
  const sticker = pack.stickers[0];
  const processedResponse = await http(new Request(`${base}/media/${sticker.fileId}`, { headers: { cookie: two } }));
  assert.equal(processedResponse.headers.get("content-type"), "image/webp");
  const processedBytes = Buffer.from(await processedResponse.arrayBuffer());
  const processedMetadata = await sharp(processedBytes).metadata();
  assert.equal(processedMetadata.width, 512);
  assert.equal(processedMetadata.height, 384);
  assert.equal(processedMetadata.hasAlpha, true);
  assert.ok(processedBytes.length < stickerSource.length);

  const stickerClientId = v7();
  const stickerSent = await call(`chats/${chatId}/messages`, "POST", { clientMessageId: stickerClientId, stickerId: sticker.id, text: "Forged label" }, one);
  assert.equal(stickerSent.status, 200, await stickerSent.clone().text());
  const stickerMessageId = (await stickerSent.json()).id;
  const stickerHistory = await (await call(`chats/${chatId}/messages`, "GET", undefined, two)).json();
  const stickerMessage = stickerHistory.messages.find((m: { id: string; type: string; content: { text: string; fileId: string } }) => m.id === stickerMessageId);
  assert.equal(stickerMessage.type, "sticker");
  assert.equal(stickerMessage.content.text, sticker.label);
  assert.equal(stickerMessage.content.fileId, sticker.fileId);
  const stickerChats = await call("chats", "GET", undefined, one);
  assert.equal(stickerChats.status, 200);
  assert.equal((await stickerChats.json()).find((c: { id: string; preview: string }) => c.id === chatId).preview, `Стикер: ${sticker.label}`);
  assert.equal((await call(`messages/${stickerMessageId}`, "PATCH", { text: "Changed" }, one)).status, 400);
  assert.equal((await call(`messages/${stickerMessageId}/reaction`, "PATCH", { emoji: "❤️" }, two)).status, 200);
  assert.equal((await stickerRequest(`/${packId}`, "PATCH", { active: false }, one)).status, 403);
  assert.equal((await stickerRequest(`/${packId}`, "PATCH", { active: false })).status, 200);
  assert.equal((await (await stickerRequest("", "GET", undefined, one)).json()).some((p: { id: string }) => p.id === packId), false);
  assert.equal((await (await stickerRequest("?scope=all")).json()).find((p: { id: string; active: boolean }) => p.id === packId).active, false);
  assert.equal((await call(`chats/${chatId}/messages`, "POST", { clientMessageId: v7(), stickerId: sticker.id, text: "" }, one)).status, 400);
  const stickerReplay = await call(`chats/${chatId}/messages`, "POST", { clientMessageId: stickerClientId, stickerId: sticker.id, text: "" }, one);
  assert.equal((await stickerReplay.json()).id, stickerMessageId);
  const stickerForwarded = await call(`chats/${group}/messages`, "POST", { clientMessageId: v7(), forwardId: stickerMessageId, text: "" }, one);
  assert.equal(stickerForwarded.status, 200);
  assert.equal((await http(new Request(`${base}/media/${sticker.fileId}`, { headers: { cookie: two } }))).status, 200);
  assert.equal((await http(new Request(`${base}/media/${sticker.fileId}`))).status, 404);
  assert.equal((await stickerRequest(`/${packId}`, "PATCH", { active: true })).status, 200);
  assert.equal((await stickerRequest(`/${packId}`, "PATCH", { name: "Forbidden" }, one)).status, 403);
  assert.equal((await stickerRequest(`/${packId}`, "PATCH", { name: "  " })).status, 400);
  assert.equal((await stickerRequest(`/${packId}`, "PATCH", { name: "  Новое название  " })).status, 200);
  const renamedPack = (await (await stickerRequest("", "GET", undefined, one)).json()).find((p: { id: string; name: string; stickers: unknown[] }) => p.id === packId);
  assert.equal(renamedPack.name, "Новое название");
  assert.equal(renamedPack.stickers.length, 2);
  const metadataPath = `/${packId}/stickers/${sticker.id}`;
  const metadataEdit = { label: "Машущий кот", emojis: ["👋", "👨‍👩‍👧‍👦", "❤️", "❤"], keywords: [" Привет ", "ПРИВЕТ", "здравствуй"] };
  const beforeMetadata = await stickerRequest("", "GET", undefined, one);
  const oldEtag = beforeMetadata.headers.get("etag")!;
  assert.ok(oldEtag);
  assert.equal((await http(new Request(`${base}/api/stickers`, { headers: { cookie: one, "if-none-match": oldEtag } }))).status, 304);
  assert.equal((await stickerRequest(metadataPath, "PATCH", metadataEdit, one)).status, 403);
  assert.equal((await stickerRequest(metadataPath, "PATCH", { ...metadataEdit, emojis: ["not emoji"] })).status, 400);
  assert.equal((await stickerRequest(metadataPath, "PATCH", { ...metadataEdit, keywords: Array(33).fill("word") })).status, 400);
  assert.equal((await stickerRequest(metadataPath, "PATCH", metadataEdit)).status, 200);
  const updatedCatalog = await http(new Request(`${base}/api/stickers`, { headers: { cookie: one, "if-none-match": oldEtag } }));
  assert.equal(updatedCatalog.status, 200);
  assert.notEqual(updatedCatalog.headers.get("etag"), oldEtag);
  const updatedSticker = (await updatedCatalog.json()).find((p: { id: string; stickers: { id: string; label: string; emojis: string[]; keywords: string[] }[] }) => p.id === packId).stickers.find((s: { id: string }) => s.id === sticker.id);
  assert.equal(updatedSticker.label, "Машущий кот");
  assert.deepEqual(updatedSticker.emojis, ["👋", "👨‍👩‍👧‍👦", "❤️"]);
  assert.deepEqual(updatedSticker.keywords, ["привет", "здравствуй"]);
  const oldContent = (await db.execute(sql`select content from message where id=${stickerMessageId}`)).rows[0].content as { text: string };
  assert.equal(oldContent.text, sticker.label, "metadata edits must not rewrite historical messages");
  const deletePath = `/${packId}/stickers/${sticker.id}`;
  assert.equal((await stickerRequest(deletePath, "DELETE", undefined, one)).status, 403);
  assert.equal((await stickerRequest(`/${v7()}/stickers/${sticker.id}`, "DELETE")).status, 404);
  assert.equal((await stickerRequest(deletePath, "DELETE")).status, 200);
  assert.equal((await stickerRequest(deletePath, "DELETE")).status, 404);
  for (const session of [cookie, one]) {
    const remaining = (await (await stickerRequest("", "GET", undefined, session)).json()).find((p: { id: string; stickers: { id: string }[] }) => p.id === packId);
    assert.equal(remaining.stickers.length, 1);
    assert.equal(remaining.stickers.some((s: { id: string }) => s.id === sticker.id), false);
  }
  assert.equal((await call(`chats/${chatId}/messages`, "POST", { clientMessageId: v7(), stickerId: sticker.id, text: "" }, one)).status, 400);
  assert.equal((await http(new Request(`${base}/media/${sticker.fileId}`, { headers: { cookie: two } }))).status, 200);
  const afterDeleteForward = await call(`chats/${group}/messages`, "POST", { clientMessageId: v7(), forwardId: stickerMessageId, text: "" }, one);
  assert.equal(afterDeleteForward.status, 200);
  assert.equal((await http(new Request(`${base}/media/${sticker.fileId}`))).status, 404);
  const replayDeleted = await call(`chats/${chatId}/messages`, "POST", { clientMessageId: stickerClientId, stickerId: sticker.id, text: "" }, one);
  assert.equal((await replayDeleted.json()).id, stickerMessageId);
  // Owners can upload, edit and delete an entire pack; historic media survives.
  const userPack=(await(await stickerRequest("","POST",{name:"Мои стикеры"},one)).json()).id;
  const ownUpload=new FormData();ownUpload.append("file",new File([png],"own.png",{type:"image/png"}));
  assert.equal((await http(new Request(`${base}/api/stickers/${userPack}`,{method:"POST",headers:{origin:base,cookie:one},body:ownUpload}))).status,200);
  let managed=(await(await stickerRequest("?scope=mine","GET",undefined,one)).json()).find((p:{id:string})=>p.id===userPack);
  const userSticker=managed.stickers[0];
  assert.equal((await stickerRequest(`/${userPack}/stickers/${userSticker.id}`,"PATCH",{label:"Мой",emojis:["🙂"],keywords:["свой"]},one)).status,200);
  assert.equal((await stickerRequest(`/${userPack}/stickers/${userSticker.id}`,"DELETE",undefined,two)).status,403);
  const sentOwn=await call(`chats/${chatId}/messages`,"POST",{clientMessageId:v7(),stickerId:userSticker.id,text:""},two);assert.equal(sentOwn.status,200);
  assert.equal((await stickerRequest(`/${userPack}`,"PATCH",{active:false},one)).status,200);
  assert.equal((await(await stickerRequest("","GET",undefined,two)).json()).some((p:{id:string})=>p.id===userPack),false);
  assert.equal((await stickerRequest(`/${userPack}`,"PATCH",{active:true},cookie)).status,200,"admin can manage another owner's pack");
  assert.equal((await stickerRequest(`/${userPack}`,"DELETE",undefined,one)).status,200);
  assert.equal((await(await stickerRequest("?scope=mine","GET",undefined,one)).json()).some((p:{id:string})=>p.id===userPack),false);
  assert.equal((await call(`chats/${chatId}/messages`,"POST",{clientMessageId:v7(),stickerId:userSticker.id,text:""},two)).status,400);
  assert.equal((await http(new Request(`${base}/media/${userSticker.fileId}`,{headers:{cookie:two}}))).status,200,"deleting packs preserves messages");
  for (const kind of ["audio", "circle"] as const) {
    const bytes = await recordingFixture(kind);
    const clientId = v7();
    async function uploadRecording(session: string, payload = bytes) {
      const form = new FormData(); form.set("chatId", chatId); form.set("kind", kind); form.set("clientMessageId", clientId); form.set("file", new File([payload], "recording.webm"));
      return http(new Request(`${base}/api/recordings`, { method: "POST", headers: { origin: base, cookie: session }, body: form }));
    }
    assert.equal((await uploadRecording(cookie)).status, 403);
    assert.equal((await uploadRecording(one, Buffer.from("invalid"))).status, 400);
    const uploaded = await uploadRecording(one);
    assert.equal(uploaded.status, 200, await uploaded.clone().text());
    const recordingId = (await uploaded.json()).id;
    assert.equal((await (await uploadRecording(one)).json()).id, recordingId);
    const recordingHistory = await (await call(`chats/${chatId}/messages`, "GET", undefined, two)).json();
    const message = recordingHistory.messages.find((m: { id: string; type: string; content: { fileId: string; duration: number } }) => m.id === recordingId);
    assert.equal(message.type, kind); assert.ok(message.content.duration > 0);
    const mediaUrl = `${base}/media/${message.content.fileId}`;
    assert.equal((await http(new Request(mediaUrl, { headers: { cookie } }))).status, 404);
    const range = await http(new Request(mediaUrl, { headers: { cookie: two, range: "bytes=0-31" } }));
    assert.equal(range.status, 206); assert.equal((await range.arrayBuffer()).byteLength, 32);
    assert.match(range.headers.get("content-range")!, /^bytes 0-31\//);
    assert.equal(range.headers.get("content-type"), kind === "audio" ? "audio/mp4" : "video/mp4");
    assert.equal((await http(new Request(mediaUrl, { headers: { cookie: two, range: "bytes=999999999-" } }))).status, 416);
    assert.equal((await call(`messages/${recordingId}`, "PATCH", { text: "forged" }, one)).status, 400);
    assert.equal((await call(`messages/${recordingId}/reaction`, "PATCH", { emoji: "❤️" }, two)).status, 200);
    const forwarded = await call(`chats/${group}/messages`, "POST", { clientMessageId: v7(), text: "", forwardId: recordingId }, one);
    assert.equal(forwarded.status, 200);
    assert.equal((await call("chats", "GET", undefined, one)).status, 200);
  }
  await chatFeatureScenarios(ids,[cookie,one,two],chatId,group,call);
  await attachmentScenarios(http,call,[cookie,one,two],chatId,group);
  await communityChatScenarios(ids,[cookie,one,two],chatId,group,call);
  await chatMediaScenarios(http,call,ids,[cookie,one,two]);
  await chatPreferencesScenarios(ids,[cookie,one,two],call);
  await pushScenarios(ids,[cookie,one,two],chatId,group,call);
  const autoChat = v7(), manualChat = v7();
  await db.execute(sql`
    insert into chat(id,kind,title,owner_id) values
      (${autoChat},'group','Automatic chat',${ids[0]}),
      (${manualChat},'group','Manual chat',${ids[0]})
  `);
  await db.execute(sql`
    insert into chat_member(chat_id,user_id) values
      (${autoChat},${ids[0]}),(${manualChat},${ids[0]}),(${manualChat},${ids[2]})
  `);
  const checked = async (path: string, method: string, body?: unknown) => {
    const response = await call(path, method, body, cookie);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  await checked("admin/groups", "POST", {name: "Student", code: "auto_student", autoChatIds: [autoChat]});
  await checked("admin/groups", "POST", {name: "Warrior", code: "auto_warrior", autoChatIds: [autoChat]});
  type RoleGroup = { id: string; name: string; code: string; autoChatIds: string[] };
  const roleGroups = await checked("admin/groups", "GET") as RoleGroup[];
  const student = roleGroups.find(role => role.code === "auto_student")!;
  const warrior = roleGroups.find(role => role.code === "auto_warrior")!;
  assert.deepEqual(student.autoChatIds, [autoChat]);
  const assign = (role: RoleGroup, assigned: boolean, autoChatIds?: string[]) =>
    checked(`admin/groups/${role.id}`, "PATCH", {
      name: role.name, userIds: assigned ? [ids[2]] : [], autoChatIds,
    });
  const inChat = async (chatId: string) => (await db.execute(sql`
    select 1 from chat_member where chat_id=${chatId} and user_id=${ids[2]}
  `)).rowCount === 1;

  await checked(`chats/${autoChat}`, "PATCH", {add: ids[2]});
  await assign(student, true);
  await assign(warrior, true);
  await assign(student, false);
  assert.equal(await inChat(autoChat), true);
  await assign(warrior, false);
  assert.equal(await inChat(autoChat), false);
  await assign(student, true);
  assert.equal(await inChat(autoChat), true);
  await checked(`chats/${autoChat}`, "PATCH", {remove: ids[2]});
  await assign(student, true, [autoChat, manualChat]);
  assert.equal(await inChat(autoChat), false);
  await assign(warrior, true);
  assert.equal(await inChat(autoChat), true);
  await assign(student, true, [autoChat]);
  await assign(warrior, false);
  await assign(student, false);
  assert.equal(await inChat(autoChat), false);
  assert.equal(await inChat(manualChat), true);

  // Invite registration uses the existing mail adapter and creates a real login session.
  const inviteGroup = student.id;
  await checked("admin/invites/settings", "PATCH", {defaultGroupId: inviteGroup, managerGroupId: warrior.id});
  const denied = await call("admin/invites", "GET", undefined, two);
  assert.equal(denied.status, 403);
  await assign(warrior, true);
  assert.equal((await call("admin/invites", "GET", undefined, two)).status, 200);
  assert.equal((await call("admin/invites/settings", "PATCH", {defaultGroupId: warrior.id, managerGroupId: null}, two)).status, 403);
  const delegated = await call("admin/invites", "POST", {minutes: 10, limit: 1}, two);
  assert.equal(delegated.status, 200, await delegated.clone().text());
  const invite = await delegated.json();
  await assign(warrior, false);
  assert.equal((await call("admin/invites", "GET", undefined, two)).status, 403);
  const inviteUrl = `${base}/api/invites/${invite.id}`;
  const inviteRequest = (body?: object, url = inviteUrl) => http(new Request(url, {
    method: body ? "POST" : "GET",
    headers: body ? {"content-type": "application/json", origin: base} : {},
    body: body ? JSON.stringify(body) : undefined,
  }));
  assert.equal((await inviteRequest()).status, 200);
  const inviteChallenge = v7(), firstEmail = `typo-${v7()}@example.com`, newEmail = `invite-${v7()}@example.com`;
  const sendInviteCode = async (email: string) => {
    const response = await inviteRequest({action:"send",email,challenge:inviteChallenge,consents:[true,true,true]});
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(sentCode, /^\d{6}$/);
    return sentCode;
  };
  await sendInviteCode(firstEmail);
  const otp = await sendInviteCode(newEmail);
  assert.equal((await db.execute(sql`select id from "user" where email in (${firstEmail},${newEmail})`)).rowCount, 0);
  const wrong = otp === "000000" ? "000001" : "000000";
  assert.equal((await inviteRequest({action:"verify",challenge:inviteChallenge,otp:wrong})).status, 400);
  const verify = {action:"verify",challenge:inviteChallenge,otp};
  const confirmations = await Promise.all([inviteRequest(verify),inviteRequest(verify)]);
  assert.deepEqual(confirmations.map(response => response.status).sort(),[200,410]);
  const confirmed = confirmations.find(response => response.ok)!;
  assert.equal((await confirmed.json()).signedIn, true);
  const invitedCookie = confirmed.headers.getSetCookie().map(value=>value.split(";")[0]).join("; ");
  assert.ok(invitedCookie);
  const invited = await (await call("me","GET",undefined,invitedCookie)).json();
  assert.equal(invited.email,newEmail);
  assert.equal(invited.firstName,"");
  assert.deepEqual(invited.groups,[]);
  assert.equal((await call("me","PATCH",{firstName:"Новый",lastName:"Участник"},invitedCookie)).status,200);
  const invitedAfter = await (await call("me","GET",undefined,invitedCookie)).json();
  assert.deepEqual(invitedAfter.groups.map((group:{id:string})=>group.id),[inviteGroup]);
  assert.equal((await db.execute(sql`select 1 from chat_member where chat_id=${autoChat} and user_id=${invited.id}`)).rowCount,1);
  await assign(student,false);
  assert.equal((await call("me","PATCH",{firstName:"Новый",lastName:"Профиль"},invitedCookie)).status,200);
  assert.deepEqual((await (await call("me","GET",undefined,invitedCookie)).json()).groups,[]);
  const unlimited = await checked("admin/invites","POST",{minutes:4320,limit:null});
  await checked(`admin/invites/${unlimited.id}`,"DELETE");
  assert.equal((await inviteRequest(undefined,`${base}/api/invites/${unlimited.id}`)).status,410);
  const expired = await checked("admin/invites","POST",{minutes:1,limit:10});
  await db.execute(sql`update invite set expires_at=now()-interval '1 second' where id=${expired.id}`);
  assert.equal((await inviteRequest(undefined,`${base}/api/invites/${expired.id}`)).status,410);

  const block = await call(
    `admin/users/${ids[2]}`,
    "PATCH",
    {
      firstName: "Test",
      lastName: "2",
      email: emails[2],
      role: "user",
      banned: true,
    },
    cookie,
  );
  assert.equal(block.status, 200, await block.clone().text());
  assert.equal((await call("me", "GET", undefined, two)).status, 401);
  assert.equal((await db.execute(sql`select id from push_subscription where user_id=${ids[2]}`)).rowCount,0);
  const last = await call(
    `admin/users/${ids[0]}`,
    "PATCH",
    {
      firstName: "Test",
      lastName: "0",
      email: emails[0],
      role: "user",
      banned: false,
    },
    cookie,
  );
  assert.equal(last.status, 409);
});

test("system profiles use delegated identity, with private drafts and independent revocation", async t => {
  assert.equal(process.env.APP_ENV, "test");
  const people = await Promise.all(["admin", "user", "user"].map(async role => {
    const id = v7(), email = `profile-test-${id}@example.com`;
    await db.execute(sql`insert into "user"(id,name,first_name,last_name,email,role)
      values(${id},'Profile Operator','Profile','Operator',${email},${role})`);
    return { id, email };
  }));
  const [admin, first, second] = people;
  const adminCookie = await login(admin.email), firstCookie = await login(first.email), secondCookie = await login(second.email);
  // Reading either admin page must not queue behind an unrelated account write.
  const blocker = await pool.connect();
  try {
    await blocker.query("begin");
    await blocker.query('select id from "user" where id=$1 for update', [admin.id]);
    const timer = setTimeout(() => void blocker.query("rollback"), 3000);
    try {
      for (const path of ["admin/system-profiles", "admin/invites"]) {
        const start = performance.now();
        const result = await call(path, "GET", undefined, adminCookie);
        const elapsed = Math.round(performance.now() - start);
        assert.equal(result.status, 200);
        assert.match(result.headers.get("server-timing") ?? "", /^auth;dur=\d+, data;dur=\d+$/);
        assert.ok(elapsed < 2000, `${path} waited ${elapsed} ms for a user row lock`);
      }
    } finally { clearTimeout(timer); }
  } finally {
    await blocker.query("rollback");
    blocker.release();
  }
  const created = await call("admin/system-profiles", "POST", { firstName:"System", lastName:"Profile" }, adminCookie);
  assert.equal(created.status, 200, await created.clone().text());
  const { id } = await created.json();
  function delegated(path:string,cookie:string,method="GET",body?:unknown) {
    return http(new Request(`${base}/api/v1/${path}`,{
      method, headers:{cookie,origin:base,"content-type":"application/json","x-beacon-system-profile":id},
      ...(body ? {body:JSON.stringify(body)} : {}),
    }));
  }
  assert.equal((await delegated("me",firstCookie)).status,401);
  for (const operator of [first, second]) {
    const response = await call(`admin/system-profiles/${id}/operators/${operator.id}`,"POST",{},adminCookie);
    assert.equal(response.status,200,await response.text());
  }
  assert.equal((await (await call("system-profiles","GET",undefined,firstCookie)).json())[0].id,id);
  assert.equal((await (await call("me","GET",undefined,firstCookie)).json()).id,first.id);
  const profile = await (await delegated("me",firstCookie)).json();
  assert.equal(profile.id,id);
  assert.equal(profile.operatorId,first.id);
  assert.equal(profile.role,"user");
  assert.equal((await delegated("admin/system-profiles",firstCookie)).status,403);
  const socketUrl = process.env.TEST_SOCKET_URL;
  const sockets = socketUrl ? [firstCookie,secondCookie,firstCookie].map((cookie,index) => io(socketUrl,{
    autoConnect:false,reconnection:false,transports:["websocket"],extraHeaders:{cookie,origin:base},
    auth:index < 2 ? {systemProfile:id} : {},
  })) : [];
  t.after(() => { for (const socket of sockets) socket.disconnect(); });
  await Promise.all(sockets.map(socket=>new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error("Realtime connection timed out")),5000);
    socket.once("connect",()=>{clearTimeout(timer);resolve();});
    socket.once("connect_error",error=>{clearTimeout(timer);reject(error);});
    socket.connect();
  })));

  const saved = await delegated("chats/saved",firstCookie,"POST",{});
  assert.equal(saved.status,200,await saved.clone().text());
  const { id: chatId } = await saved.json();
  const draft = await delegated(`chats/${chatId}/draft`,firstCookie,"PATCH",{ text:"Private draft", mentions:[], revision:0 });
  assert.equal(draft.status,200,await draft.clone().text());
  assert.equal((await (await delegated("drafts",firstCookie)).json())[0].draft.text,"Private draft");
  assert.deepEqual(await (await delegated("drafts",secondCookie)).json(),[]);
  const sent = await delegated(`chats/${chatId}/messages`,firstCookie,"POST",{text:"Public author",clientMessageId:v7()});
  assert.equal(sent.status,200,await sent.clone().text());
  const {id: messageId} = await sent.json();
  const [audit] = (await db.execute(sql`select m.author_id,a.actor_id from message m
    join system_profile_audit a on a.profile_id=m.author_id and a.action=${"message.send:"+messageId}
    where m.id=${messageId}`)).rows;
  assert.equal(audit.author_id,id);
  assert.equal(audit.actor_id,first.id);
  const disconnected=sockets[0]&&new Promise<string>(resolve=>sockets[0].once("disconnect",resolve));
  assert.equal((await call(`admin/system-profiles/${id}/operators/${first.id}`,"DELETE",undefined,adminCookie)).status,200);
  if(disconnected) {
    const reason=await Promise.race([disconnected, new Promise(resolve=>setTimeout(resolve,3000,"timed out"))]);
    assert.equal(reason,"io server disconnect");
    assert.equal(sockets[1].connected,true);
    assert.equal(sockets[2].connected,true);
  }
  assert.equal((await delegated("me",firstCookie)).status,401);
  assert.equal((await delegated("me",secondCookie)).status,200);
  assert.equal((await (await call("me","GET",undefined,firstCookie)).json()).id,first.id);
});
