// Local HTTP GitHub REST fixture server for installed Director CLI pagination and staleness tests.
// Usage: deno run --allow-net=127.0.0.1 --allow-read --allow-write <this-file> <state.json> <port.txt> <log.jsonl>

const [stateFile, portFile, logFile] = Deno.args;

interface ServerState {
  repo: string;
  issues: Record<string, Record<string, unknown>>;
  openIssues: Record<string, unknown>[];
  blockers: Record<string, Record<string, unknown>[]>;
  pullPages: unknown[][];
  failPullPage?: number;
  failPullBody?: string;
  incompletePullPages?: boolean;
}

const server = Deno.serve(
  {
    hostname: "127.0.0.1",
    port: 0,
    onListen({ port }) {
      Deno.writeTextFileSync(portFile, String(port));
    },
  },
  async (req) => {
    const url = new URL(req.url);
    const state = JSON.parse(await Deno.readTextFile(stateFile)) as ServerState;
    const page = Number(url.searchParams.get("page") ?? "1");
    await Deno.writeTextFile(
      logFile,
      JSON.stringify({ method: req.method, path: url.pathname, query: url.search, page }) + "\n",
      { append: true },
    );
    const base = `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`;
    const repoPrefix = `/repos/${state.repo}`;

    if (url.pathname === `${repoPrefix}/pulls`) {
      if (state.failPullPage === page) {
        return new Response(state.failPullBody ?? "INTERNAL_ERROR", {
          status: 500,
          headers: { "content-type": "text/plain" },
        });
      }
      const pages = state.pullPages;
      const items = pages[page - 1] ?? [];
      const headers = new Headers({ "content-type": "application/json" });
      if (page < pages.length) {
        const next = new URL(url.pathname + url.search, base);
        next.searchParams.set("page", String(page + 1));
        headers.set("link", `<${next.toString()}>; rel="next"`);
      }
      return new Response(JSON.stringify(items), { status: 200, headers });
    }

    if (url.pathname === `${repoPrefix}/issues`) {
      return new Response(JSON.stringify(state.openIssues), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    const blockerMatch = new RegExp(`^${repoPrefix}/issues/([0-9]+)/dependencies/blocked_by$`).exec(
      url.pathname,
    );
    if (blockerMatch) {
      return new Response(JSON.stringify(state.blockers[blockerMatch[1]] ?? []), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    const issueMatch = new RegExp(`^${repoPrefix}/issues/([0-9]+)$`).exec(url.pathname);
    if (issueMatch) {
      const found = state.issues[issueMatch[1]];
      if (!found) return new Response("Not Found", { status: 404 });
      return new Response(JSON.stringify(found), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    return new Response(`Unhandled route: ${url.pathname}`, { status: 404 });
  },
);

Deno.addSignalListener("SIGTERM", () => {
  server.shutdown();
});
