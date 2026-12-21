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
  failEditBeforeWrite?: boolean;
  failReadAfterEdit?: boolean;
  failNextIssueRead?: boolean;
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

    const labelEditMatch = new RegExp(`^${repoPrefix}/issues/([0-9]+)/labels$`).exec(url.pathname);
    if (labelEditMatch && req.method === "POST") {
      if (state.failEditBeforeWrite) {
        state.failEditBeforeWrite = false;
        await Deno.writeTextFile(stateFile, JSON.stringify(state));
        return new Response("Simulated pre-write interruption", { status: 500 });
      }
      const num = labelEditMatch[1];
      const found = state.issues[num];
      if (!found) return new Response("Not Found", { status: 404 });
      const body = await req.json() as { remove?: string[]; add?: string[] };
      const existing = Array.isArray(found.labels)
        ? (found.labels as Array<{ name: string }>).map((l) => l.name)
        : [];
      const removeSet = new Set(body.remove ?? []);
      const nextLabels = [...existing.filter((name) => !removeSet.has(name))];
      for (const add of body.add ?? []) {
        if (!nextLabels.includes(add)) nextLabels.push(add);
      }
      found.labels = nextLabels.map((name) => ({ name }));
      state.openIssues = state.openIssues.map((item) =>
        String(item.number) === num ? { ...item, labels: found.labels } : item
      );
      if (state.failReadAfterEdit) {
        state.failReadAfterEdit = false;
        state.failNextIssueRead = true;
      }
      await Deno.writeTextFile(stateFile, JSON.stringify(state));
      return new Response(JSON.stringify(found.labels), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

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
      if (state.failNextIssueRead) {
        state.failNextIssueRead = false;
        await Deno.writeTextFile(stateFile, JSON.stringify(state));
        return new Response("Simulated post-edit readback interruption", { status: 500 });
      }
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
