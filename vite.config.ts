import { defineConfig, type Plugin } from "vite";
import { fileURLToPath } from "node:url";

/** Which page each dev script's `--mode` puts at the root. */
const ENTRY_BY_MODE: Record<string, string> = {
    src2: "/sandbox.html",
    src3: "/sandbox3.html",
    bench: "/bench.html",
};

/**
 * Serves one game's page at the root for the dev script that asked for it.
 *
 * Every game has its own html entry, so `/sandbox.html` was always a valid URL for src2 — but the
 * root went on serving index.html, which is the old tank game, and opening the right page once is
 * not the same as the server only having one. A refresh back to `/`, a tab the browser restored, or
 * a dev server that was already up when the script ran all land on the wrong game, which looks
 * exactly like the one you wanted having broken.
 *
 * So the script names the game it is for and that page becomes `/`. The html file keeps its name
 * because Vite needs a document per entry; nothing has to type it.
 */
function entryAtRoot(mode: string): Plugin {
    const entry = ENTRY_BY_MODE[mode];
    return {
        name: "entry-at-root",
        apply: "serve",
        configureServer(server) {
            if (!entry) return;
            // Added from the hook body rather than a returned callback, so it runs *before* Vite's
            // own html middleware has a chance to resolve `/` to index.html
            server.middlewares.use((request, _response, next) => {
                if (request.url === "/") request.url = entry;
                next();
            });
        },
    };
}

export default defineConfig(({ mode }) => ({
    plugins: [entryAtRoot(mode)],
    resolve: {
        alias: {
            // Independent games in one repo; no source folder imports from another.
            "@": fileURLToPath(new URL("./src", import.meta.url)),
            "@2": fileURLToPath(new URL("./src2", import.meta.url)),
            "@3": fileURLToPath(new URL("./src3", import.meta.url)),
        },
    },
    build: {
        rollupOptions: {
            input: {
                main: fileURLToPath(new URL("./index.html", import.meta.url)),
                sandbox: fileURLToPath(new URL("./sandbox.html", import.meta.url)),
                sandbox3: fileURLToPath(new URL("./sandbox3.html", import.meta.url)),
                // The game with no GPU, for measuring — see src2/bench/main.ts
                bench: fileURLToPath(new URL("./bench.html", import.meta.url)),
                bench3: fileURLToPath(new URL("./bench3.html", import.meta.url)),
            },
        },
    },
}));
