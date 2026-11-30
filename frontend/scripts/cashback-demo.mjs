import { createServer } from "vite";
import { createCashbackDemo, demoSession } from "./cashback-demo-data.mjs";

// A local-only, in-memory review of the real Profiles UI. These explicit
// overrides prevent saved .env files from pointing the demo at production.
Object.assign(process.env, {
  VITE_API_BASE_URL: "http://127.0.0.1:5173",
  VITE_SUPABASE_URL: "http://cashback-demo.invalid",
  VITE_SUPABASE_ANON_KEY: "local-demo-key",
});
const demo = createCashbackDemo();
const server = await createServer({
  cacheDir: "node_modules/.vite-cashback-demo",
  server: { host: "127.0.0.1", port: 5173, strictPort: true },
  plugins: [{
    name: "local-cashback-demo",
    transformIndexHtml() {
      return [{ tag: "script", injectTo: "head-prepend", children:
        `localStorage.setItem('sb-cashback-demo-auth-token', ${JSON.stringify(JSON.stringify(demoSession()))});
         if (location.pathname === '/') history.replaceState(null, '', '/profiles');` },
      { tag: "div", injectTo: "body", attrs: { style: "position:fixed;bottom:12px;left:12px;z-index:1000;padding:6px 10px;border:1px solid var(--border);border-radius:6px;background:var(--surface);color:var(--muted);font:12px system-ui" }, children: "Demo data · resets on restart" }];
    },
    configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        const path = new URL(req.url, "http://127.0.0.1:5173").pathname;
        if (!path.startsWith("/api/")) return next();
        try {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          const result = await demo.request(req.method, path, raw ? JSON.parse(raw) : {});
          res.statusCode = result.status || 200;
          res.setHeader("Content-Type", "application/json");
          res.end(result.status === 204 ? undefined : JSON.stringify(result.json));
        } catch {
          res.statusCode = 400;
          res.end(JSON.stringify({ detail: "Invalid demo request" }));
        }
      });
    },
  }],
});
await server.listen();
console.log("Cashback design preview: http://127.0.0.1:5173/profiles\nUses synthetic data only. No backend, login, database, or environment files needed.");
