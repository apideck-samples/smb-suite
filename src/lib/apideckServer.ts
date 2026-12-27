import { randomUUID } from "crypto";
import type { NextRequest } from "next/server";

// Server-only Apideck helpers.
//
// The demo runs in two modes. With APIDECK_API_KEY + APIDECK_APP_ID set, the
// catch-all /api/apideck/* route calls the real Apideck unified API
// (unify.apideck.com). Without them, the route serves the bundled mock data.
//
// These demos are public and have no login, so the server API key must never do
// what a visitor asks for. The rules:
//
//   1. The API key is used for one call only: create a Vault session for a
//      consumer ID that this server chose at random for this visitor.
//   2. Every other live call sends the visitor's own Vault session token.
//      Apideck verifies it and limits the call to the consumer in the token.
//   3. The x-apideck-consumer-id header and ?consumer_id= are display values.
//      They never select a consumer upstream.
//   4. A visitor without a session gets the mock data.
//
// In your own product, take the consumer ID from your signed-in user.
//
// Never import this file from a "use client" component.

const APIDECK_BASE = "https://unify.apideck.com";

/** Holds the visitor's Vault session token. session.tsx writes the same cookie. */
export const SESSION_COOKIE = "apideck-demo-session";
const CONSUMER_COOKIE = "apideck-demo-consumer";
const CONSUMER_PATTERN = /^demo-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// APIs that accept a Vault session token. Other APIs (webhook, proxy, ecosystem)
// need the server key, so they are mock-only here.
const SESSION_APIS = new Set([
  "accounting",
  "ats",
  "connector",
  "crm",
  "ecommerce",
  "file-storage",
  "hris",
  "issue-tracking",
  "vault",
]);

const FORWARDED_HEADERS = ["x-apideck-service-id", "idempotency-key", "x-apideck-metadata"];

type ApideckEnv = { apiKey: string; appId: string };

function getApideckEnv(): ApideckEnv | null {
  const apiKey = process.env.APIDECK_API_KEY;
  const appId = process.env.APIDECK_APP_ID;
  return apiKey && appId ? { apiKey, appId } : null;
}

export function hasApideckCreds(): boolean {
  return getApideckEnv() !== null;
}

type VisitorSession = { jwt: string; consumerId: string };

/** Reads the visitor's session. This does not verify the token: Apideck does. */
function readSession(req: NextRequest): VisitorSession | null {
  const jwt = req.cookies.get(SESSION_COOKIE)?.value;
  const parts = jwt?.split(".") ?? [];
  if (!jwt || parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const consumerId = claims.consumer_id ?? claims.consumerId;
    if (typeof consumerId !== "string" || !consumerId) return null;
    if (typeof claims.exp === "number" && claims.exp * 1000 < Date.now() + 30_000) return null;
    return { jwt, consumerId };
  } catch {
    return null;
  }
}

/** True when liveApideck() will send this visitor's data calls to Apideck. */
export function hasLiveSession(req: NextRequest): boolean {
  return hasApideckCreds() && req.cookies.get("apideck-mode")?.value !== "mock" && readSession(req) !== null;
}

function cookie(name: string, value: string, maxAge: number, httpOnly: boolean): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${name}=${value}; Path=/; SameSite=Lax; Max-Age=${maxAge}${httpOnly ? "; HttpOnly" : ""}${secure}`;
}

function json(data: unknown, status: number, source: string, cookies: string[] = []): Response {
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "x-apideck-source": source,
  });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(JSON.stringify(data), { status, headers });
}

const text = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 200) : undefined);

function sameOrigin(uri: unknown, origin: string): string | undefined {
  try {
    return typeof uri === "string" && new URL(uri).origin === origin ? uri : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Creates a Vault session for this visitor, or returns the one they have.
 * Only display fields are read from `input`.
 */
export async function createDemoSession(req: NextRequest, input: unknown = {}): Promise<Response> {
  const env = getApideckEnv();
  if (!env) throw new Error("Apideck credentials not configured");

  const current = readSession(req);
  if (current) {
    const data = { session_uri: `https://vault.apideck.com/session/${current.jwt}`, session_token: current.jwt };
    return json({ status_code: 200, status: "OK", data }, 200, "live");
  }

  const known = req.cookies.get(CONSUMER_COOKIE)?.value;
  const consumerId = known && CONSUMER_PATTERN.test(known) ? known : `demo-${randomUUID()}`;
  const body = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const metadata = (body.consumer_metadata ?? {}) as Record<string, unknown>;
  const origin = new URL(req.url).origin;

  const res = await fetch(`${APIDECK_BASE}/vault/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.apiKey}`,
      "x-apideck-app-id": env.appId,
      "x-apideck-consumer-id": consumerId,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      consumer_metadata: {
        account_name: text(metadata.account_name),
        user_name: text(metadata.user_name),
        email: text(metadata.email),
      },
      redirect_uri: sameOrigin(body.redirect_uri, origin) ?? origin,
    }),
    cache: "no-store",
  });
  const data = (await res.json().catch(() => ({}))) as {
    data?: { session_uri?: string; session_token?: string };
  };
  const jwt = data.data?.session_token ?? data.data?.session_uri?.split("/session/")[1];
  const cookies =
    res.ok && jwt
      ? [cookie(SESSION_COOKIE, jwt, 60 * 60, false), cookie(CONSUMER_COOKIE, consumerId, 60 * 60 * 24 * 30, true)]
      : [];
  return json(data, res.status, "live", cookies);
}

/**
 * Serves a request from the live API, or returns null when the caller must serve
 * mock data: no credentials, "Mock" selected in the UI toggle, no session, or an
 * API that does not accept a session token.
 *
 * It reads the request body only when it returns a response. A route that has
 * read the body already must pass it as `rawBody`.
 */
export async function liveApideck(
  req: NextRequest,
  path: string[],
  rawBody?: ArrayBuffer | string | null,
): Promise<Response | null> {
  const env = getApideckEnv();
  if (!env || req.cookies.get("apideck-mode")?.value === "mock") return null;

  try {
    if (req.method === "POST" && path.join("/") === "vault/sessions") {
      const raw = rawBody ?? (await req.arrayBuffer());
      const str = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      let input: unknown = {};
      try {
        input = str ? JSON.parse(str) : {};
      } catch {
        // Every field is optional, so an unreadable body is the same as no body.
      }
      return await createDemoSession(req, input);
    }

    const session = readSession(req);
    if (!session || !SESSION_APIS.has(path[0])) return null;

    const url = new URL(`${APIDECK_BASE}/${path.join("/")}${new URL(req.url).search}`);
    // "." and ".." segments must not move the call to an API outside the list.
    if (url.origin !== APIDECK_BASE || !SESSION_APIS.has(url.pathname.split("/")[1])) return null;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${session.jwt}`,
      "x-apideck-auth-type": "JWT",
      "x-apideck-app-id": env.appId,
      "x-apideck-consumer-id": session.consumerId,
      "Content-Type": req.headers.get("content-type") || "application/json",
    };
    for (const name of FORWARDED_HEADERS) {
      const value = req.headers.get(name);
      if (value) headers[name] = value;
    }

    const res = await fetch(url, {
      method: req.method,
      headers,
      body: req.method === "GET" ? undefined : (rawBody ?? (await req.arrayBuffer())),
      cache: "no-store",
    });
    // Pass the bytes through, because a download is a file and not JSON. A file
    // must download, not render: its content comes from the connected account.
    const contentType = res.headers.get("content-type") ?? "application/json";
    return new Response(res.status === 204 ? null : await res.arrayBuffer(), {
      status: res.status,
      headers: {
        "Content-Type": contentType,
        ...(contentType.includes("json") ? {} : { "Content-Disposition": "attachment" }),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "x-apideck-source": "live",
      },
    });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return json({ status_code: 502, status: "Bad Gateway", detail }, 502, "live-error");
  }
}
