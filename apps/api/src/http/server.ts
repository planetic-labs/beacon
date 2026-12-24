import { registerInvite } from "../modules/auth/invites";
import { actor, checkOrigin, HttpError, systemProfileHeader } from "../lib/http";
import { db } from "../db";
import { systemProfileAudit } from "../db/schema";
import { materialsRoutes } from "./controllers/materials";
import {integrationUploadRoutes} from './controllers/integration-upload';
import {apiDocumentation} from './api-docs';
import { storageRoutes } from "./controllers/storage";
import { Readable } from "node:stream";
import { attachmentRoutes } from "./controllers/attachment";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import staticFiles from "@fastify/static";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { fromNodeHeaders } from "better-auth/node";
import { GET as v1, POST as v1Post, PATCH as v1Patch, DELETE as v1Delete } from "./controllers/v1";
import { GET as authGet, POST as authPost } from "./controllers/auth";
import { GET as pushGet, POST as pushPost, PATCH as pushPatch, DELETE as pushDelete } from "./controllers/push";
import { handler as stickers } from "./controllers/stickers";
import { POST as transcription } from "./controllers/transcription";
import { POST as recording } from "./controllers/recording";
import { POST as photo } from "./controllers/photo";
import { POST as avatar } from "./controllers/avatar";
import { GET as media } from "./controllers/media";
import { GET as health } from "./controllers/health";
import { GET as openid } from "./controllers/openid";
import { GET as oauthMetadata } from "./controllers/oauth-metadata";

type Handler = (request: Request) => Promise<Response> | Response;
const webRoot = fileURLToPath(new URL("../../../web/", import.meta.url));

export async function createApp(options: { dev?: boolean; serveWeb?: boolean } = {}) {
  const app = Fastify({
    logger: false,
    bodyLimit: 6 * 1024 * 1024,
    routerOptions: { maxParamLength: 2048 },
  });
  // Preserve JSON, OAuth form bodies and multipart bytes for Fetch API controllers.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
  app.setErrorHandler((error, _request, reply) => {
    const status = (error as { statusCode?: number }).statusCode;
    if (!status || status >= 500) console.error("ERROR HTTP request failed");
    reply.code(status && status >= 400 && status < 500 ? status : 500)
      .header("Cache-Control", "no-store").send({ error: status === 413 ? "Слишком большой запрос" : "Не удалось выполнить запрос" });
  });
  app.addHook("onRequest", async (request, reply) => {
    const url = new URL(request.url, process.env.APP_URL!);
    if (["GET", "HEAD"].includes(request.method) &&
        /^\/(media\/[^/]+|api\/storage\/content\/[^/]+|api\/(?:materials\/[^/]+|storage\/[^/]+\/card)\/(?:cover|content))$/.test(url.pathname)) {
      const profile = url.searchParams.get("systemProfile");
      if (profile !== null) request.headers[systemProfileHeader] ??= profile;
    }
    if (!request.headers[systemProfileHeader]) return;
    if (/^\/api\/(?:auth|push\/subscriptions|integrations)(?:\/|$)/.test(url.pathname))
      return reply.code(403).send({ error: "Откройте личный профиль" });
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
    const headers = fromNodeHeaders(request.headers);
    try {
      checkOrigin(new Request(url, { method: request.method, headers }));
      const profile = await actor(headers);
      if (profile.operatorId) await db.insert(systemProfileAudit).values({
        profileId: profile.id, actorId: profile.operatorId,
        action: `request:${request.method}:${request.routeOptions.url ?? url.pathname.split("/").slice(1, 3).join("/")}`,
      });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return reply.code(error.status).send({ error: error.message });
    }
  });
  app.addHook("onSend", async (request, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Robots-Tag", "noindex, nofollow, noarchive");
    if (request.url.startsWith("/invite/")) reply.header("Referrer-Policy", "no-referrer");
    if (!request.url.startsWith("/assets/")) reply.header("Cache-Control", "no-store");
  });
  await apiDocumentation(app);
  function bridge(handler: Handler) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      // Keep the configured issuer stable; never derive it from an untrusted Host.
      const url = new URL(process.env.APP_URL!);
      const incoming = new URL(request.raw.url!, "http://request.invalid");
      url.pathname = incoming.pathname; url.search = incoming.search;
      const init: RequestInit = { method: request.method, headers: fromNodeHeaders(request.headers) };
      if (request.method !== "GET" && request.method !== "HEAD" && request.body !== undefined)
        init.body = new Uint8Array(request.body as Buffer).buffer;
      const cancellation=handler===transcription?new AbortController():undefined;
      const disconnected=()=>{if(!reply.raw.writableEnded)cancellation?.abort();};
      if(cancellation){init.signal=cancellation.signal;reply.raw.once("close",disconnected);}
      let response:Response;
      try{response=await handler(new Request(url,init));}finally{if(cancellation)reply.raw.off("close",disconnected);}

      reply.code(response.status);
      response.headers.forEach((value, key) => { if (key !== "set-cookie") reply.header(key, value); });
      const cookies = response.headers.getSetCookie();
      if (cookies.length) reply.header("set-cookie", cookies);
      return reply.send(response.body ? Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>) : null);
    };
  }
  app.route({
    method: ["GET", "POST"], url: "/api/invites/:id", bodyLimit: 4096,
    handler: (request, reply) => bridge(input => registerInvite(input, request.ip))(request, reply),
  });
  app.get("/api/health", bridge(() => health()));
  for (const [method, handler] of [["GET", authGet], ["POST", authPost]] as const)
    app.route({ method, url: "/api/auth/*", handler: bridge(handler) });
  for (const [method, handler] of [["GET", v1], ["POST", v1Post], ["PATCH", v1Patch], ["DELETE", v1Delete]] as const)
    app.route({ method, url: "/api/v1/*", handler: bridge(request => handler(request,
      new URL(request.url).pathname.slice("/api/v1/".length).split("/").map(decodeURIComponent),
    )) });
  for (const [method, handler] of [["GET", pushGet], ["POST", pushPost], ["PATCH", pushPatch], ["DELETE", pushDelete]] as const) {
    const run = bridge(request => handler(request,
      new URL(request.url).pathname.slice("/api/push".length).split("/").filter(Boolean).map(decodeURIComponent),
    ));
    app.route({ method, url: "/api/push", handler: run });
    app.route({ method, url: "/api/push/*", handler: run });
  }
  await app.register(attachmentRoutes);
  await app.register(storageRoutes);
  await app.register(integrationUploadRoutes);
  await app.register(materialsRoutes);
  app.post("/api/avatar", bridge(avatar));
  for (const method of ["GET", "POST", "PATCH"] as const) {
    app.route({ method, url: "/api/stickers", bodyLimit: 101 * 1024 * 1024, handler: bridge(stickers) });
    app.route({ method, url: "/api/stickers/:id", bodyLimit: 101 * 1024 * 1024, handler: bridge(stickers) });
  }
  app.delete("/api/stickers/:id", bridge(stickers));
  app.delete("/api/stickers/:id/stickers/:stickerId", bridge(stickers));
  app.patch("/api/stickers/:id/stickers/:stickerId", bridge(stickers));
  app.post("/api/transcriptions", { bodyLimit: 26 * 1024 * 1024 }, bridge(transcription));
  app.post("/api/recordings", { bodyLimit: 26 * 1024 * 1024 }, bridge(recording));
  app.post("/api/photos", { bodyLimit: 51 * 1024 * 1024 }, bridge(photo));
  app.get("/media/:id", bridge(request => media(request,
    decodeURIComponent(new URL(request.url).pathname.slice("/media/".length)),
  )));
  app.get("/.well-known/openid-configuration", bridge(openid));
  app.get("/.well-known/oauth-authorization-server", bridge(oauthMetadata));

  let index: () => Promise<string>;
  if (options.serveWeb === false) index = async () => "";
  else if (options.dev) {
    const [{ createServer }, { default: middie }] = await Promise.all([import("vite"), import("@fastify/middie")]);
    const origin = new URL(process.env.APP_URL!);
    const vite = await createServer({
      root: webRoot, configFile: `${webRoot}vite.config.ts`, appType: "custom",
      server: { middlewareMode: true, cors: false, allowedHosts: [origin.hostname],
        hmr: { server: app.server, path: "/__vite_hmr", clientPort: Number(origin.port) || (origin.protocol === "https:" ? 443 : 80) } },
    });
    await app.register(middie);
    app.use(vite.middlewares);
    index = async () => vite.transformIndexHtml("/", await readFile(`${webRoot}index.html`, "utf8"));
    app.addHook("onClose", async () => { await vite.close(); });
  } else {
    await app.register(staticFiles, {
      root: `${webRoot}dist`, wildcard: false,
      setHeaders(response, filename) {
        if (filename.includes("/assets/")) response.header("Cache-Control", "public, max-age=31536000, immutable");
      },
    });
    index = async () => readFile(`${webRoot}dist/index.html`, "utf8");
  }
  app.setNotFoundHandler(async (request, reply) => {
    const path = new URL(request.url, "http://request.invalid").pathname;
    const reserved = ["/api", "/media", "/.well-known", "/socket.io", "/assets", "/src", "/@fs", "/@vite", "/node_modules"]
      .some(prefix => path === prefix || path.startsWith(`${prefix}/`));
    if (options.serveWeb !== false && request.method === "GET" && !reserved &&
      (path === "/" || request.headers.accept?.includes("text/html")))
      return reply.type("text/html; charset=utf-8").send(await index());
    return reply.code(404).send({ error: "Не найдено" });
  });
  return app;
}
