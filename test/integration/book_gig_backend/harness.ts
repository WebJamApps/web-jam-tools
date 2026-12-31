// test/integration/book_gig_backend/harness.ts — an isolated, real web-jam-back for /book-gig:
// a throwaway Mongo container, a built web-jam-back checkout whose nodemailer is replaced by a
// recording fake (nothing is ever mailed), and a local proxy in front of it that can refuse the
// delivery route. Every venue, address and secret here is made up for the run.

import { fromFileUrl } from "@std/path";

const HERE = new URL(".", import.meta.url);
const LOADER = fromFileUrl(new URL("mail_loader.mjs", HERE));

export interface ProxyRecord {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  status: number;
  reply?: Record<string, unknown>;
}

export interface Backend {
  /** The proxy the CLI talks to. */
  url: string;
  /** The backend itself, for in-process calls that skip the proxy. */
  directUrl: string;
  token: string;
  mailLog: string;
  records: ProxyRecord[];
  /** When set, POST /outreach/batch is answered by the proxy and never reaches the backend. */
  blockDelivery: boolean;
  /** Simulate a server response contract before it ships, without modifying stored approvals. */
  overrideRead?: (path: string, reply: unknown) => Response | undefined;
  mongo(script: string): Promise<string>;
  deliveries(): Promise<Record<string, unknown>[]>;
  stop(): Promise<void>;
}

async function run(cmd: string, args: string[], stdin?: string): Promise<string> {
  const child = new Deno.Command(cmd, {
    args,
    stdin: stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (stdin !== undefined) {
    const w = child.stdin.getWriter();
    await w.write(new TextEncoder().encode(stdin));
    await w.close();
  }
  const out = await child.output();
  const text = new TextDecoder().decode(out.stdout);
  if (!out.success) {
    throw new Error(
      `${cmd} ${args[0]} failed: ${new TextDecoder().decode(out.stderr).slice(-2000)}`,
    );
  }
  return text.trim();
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

/** An HS256 token in the shape web-jam-back's jwt-simple decodes. */
async function serviceToken(sub: string, secret: string): Promise<string> {
  const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const signing = `${enc({ typ: "JWT", alg: "HS256" })}.${
    enc({ sub, iat: Math.floor(Date.now() / 1000) })
  }`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signing)),
  );
  return `${signing}.${b64url(sig)}`;
}

function freePort(): number {
  const l = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (l.addr as Deno.NetAddr).port;
  l.close();
  return port;
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 60000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * Starts Mongo and the backend, seeds them with `seedScript` (mongosh, run against the test
 * database, with `USER_ID` defined), and returns the proxy the CLI is pointed at.
 */
export async function startBackend(backendDir: string, seedScript: string): Promise<Backend> {
  const work = await Deno.makeTempDir({ prefix: "book-gig-it-" });
  const mailLog = `${work}/mail.jsonl`;
  const container = await run("docker", [
    "run",
    "-d",
    "--rm",
    "-p",
    "127.0.0.1::27017",
    "mongo:7",
  ]);
  // A failure before the backend is handed back must not leave the container or server running.
  let server: Deno.ChildProcess | undefined;
  try {
    const mongoPort = (await run("docker", ["port", container, "27017/tcp"])).split(":").pop()!;
    const db = "book-gig-it-test";
    const mongo = (script: string) =>
      run("docker", ["exec", container, "mongosh", "--quiet", db, "--eval", script]);
    await waitFor(async () => (await mongo("db.runCommand({ ping: 1 }).ok")) === "1", "Mongo");

    const userId = "6600000000000000000000aa";
    // The seed is larger than one command-line argument may be, so it runs from a file.
    const seedFile = `${work}/seed.js`;
    await Deno.writeTextFile(
      seedFile,
      `
      db.users.insertOne({
        _id: ObjectId("${userId}"), name: "Integration Approver", email: "approver@example.invalid",
        userType: "Developer", privileges: ["outreach:create", "outreach:approve", "template:edit", "venue:edit"],
      });
      const USER_ID = "${userId}";
      ${seedScript}
    `,
    );
    await run("docker", ["cp", seedFile, `${container}:/seed.js`]);
    await run("docker", ["exec", container, "mongosh", "--quiet", db, "/seed.js"]);

    const secret = crypto.randomUUID();
    const port = freePort();
    server = new Deno.Command("node", {
      args: ["--import", LOADER, "build/src/index.js"],
      cwd: backendDir,
      clearEnv: true,
      env: {
        PATH: Deno.env.get("PATH") ?? "",
        HOME: work,
        NODE_ENV: "development",
        PORT: String(port),
        MONGO_DB_URI: `mongodb://127.0.0.1:${mongoPort}/${db}`,
        HashString: secret,
        AUTH_ROLES: "{}",
        GMAIL_USER: "booking-sender@example.invalid",
        GMAIL_APP_PASSWORD: "not-a-real-password",
        FAKE_MAIL_LOG: mailLog,
      },
      stdout: "null",
      stderr: "null",
    }).spawn();
    const directUrl = `http://127.0.0.1:${port}`;
    const token = await serviceToken(userId, secret);
    // Any HTTP reply means the backend is listening.
    await waitFor(async () => {
      await (await fetch(`${directUrl}/outreach/approval/venue-set/none`)).body?.cancel();
      return true;
    }, "web-jam-back");

    const records: ProxyRecord[] = [];
    const backend: Backend = {
      url: "",
      directUrl,
      token,
      mailLog,
      records,
      blockDelivery: false,
      mongo,
      async deliveries() {
        const text = await Deno.readTextFile(mailLog).catch(() => "");
        return text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      },
      async stop() {
        await proxy.shutdown();
        try {
          server!.kill("SIGTERM");
        } catch { /* already gone */ }
        await server!.status;
        await run("docker", ["stop", container]).catch(() => "");
        await Deno.remove(work, { recursive: true }).catch(() => {});
      },
    };
    const proxy = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
      const url = new URL(req.url);
      const raw = req.method === "GET" ? "" : await req.text();
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined;
      if (backend.blockDelivery && req.method === "POST" && url.pathname === "/outreach/batch") {
        records.push({ method: req.method, path: url.pathname, body, status: 503 });
        return Response.json({ message: "delivery intercepted by the integration test" }, {
          status: 503,
        });
      }
      const res = await fetch(`${directUrl}${url.pathname}${url.search}`, {
        method: req.method,
        headers: req.headers,
        body: raw || undefined,
      });
      const text = await res.text();
      let reply: Record<string, unknown> | undefined;
      try {
        reply = JSON.parse(text);
      } catch { /* an HTML report or plain text */ }
      const override = req.method === "GET" && res.ok
        ? backend.overrideRead?.(url.pathname, reply)
        : undefined;
      records.push({
        method: req.method,
        path: url.pathname,
        body,
        status: override?.status ?? res.status,
        reply,
      });
      if (override) return override;
      return new Response(text, { status: res.status, headers: res.headers });
    });
    backend.url = `http://127.0.0.1:${proxy.addr.port}`;
    return backend;
  } catch (err) {
    try {
      server?.kill("SIGTERM");
    } catch { /* already gone */ }
    await run("docker", ["stop", container]).catch(() => "");
    await Deno.remove(work, { recursive: true }).catch(() => {});
    throw err;
  }
}
