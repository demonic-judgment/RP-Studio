import { createHash } from "node:crypto";
import { fileURLToPath, URL } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * 生产构建的两个启动加速点：
 *
 * 1. 在 index.html 里提前声明 PGlite 的按需产物（入口 chunk / wasm / data）。
 *    它们平时要等入口脚本执行、store.init() 才发起请求；preload 后浏览器
 *    解析 HTML 时就开始并行下载，和 React 首屏壳抢时间而不是排在后面。
 *    dev 不启用：dev 下 PGlite 走源码模块，文件名也是另一套。
 *
 * 2. 生成 sw.js：预缓存首屏壳（HTML / 入口 JS / CSS），运行时对 /assets/*
 *    做 cache-first。wasm / data 这类大文件不在 install 里硬拉，而是页面
 *    第一次加载时顺带写进 CacheStorage，后续访问（含离线）都能直接命中。
 */
function earlyAssetsPlugin(): Plugin {
  return {
    name: "rp-early-assets",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const items = Object.values(bundle);
      const htmlItem = bundle["index.html"];
      if (!htmlItem || htmlItem.type !== "asset" || typeof htmlItem.source !== "string") return;

      // PGlite 入口 chunk：按模块 id 认，不靠文件名（产物名会随 hash 变）
      const pgliteChunk = items
        .filter((item) => item.type === "chunk")
        .filter((item) => item.moduleIds.some((id) => id.includes("@electric-sql/pglite")))
        .sort((a, b) => b.code.length - a.code.length)[0];

      // wasm / data 产物：pglite-*.wasm、pglite-*.data、initdb-*.wasm
      const pgliteAssets = items
        .filter((item) => item.type === "asset")
        .map((item) => item.fileName)
        .filter((name) => /(?:^|\/)(?:pglite|initdb)-[^/]+\.(?:wasm|data)$/.test(name))
        .sort();

      const tags: string[] = [];
      if (pgliteChunk) {
        tags.push(`<link rel="modulepreload" crossorigin href="/${pgliteChunk.fileName}">`);
      }
      for (const file of pgliteAssets) {
        // PGlite 内部用默认 fetch() 加载；crossorigin=anonymous 的 fetch 预加载
        // 才会和它命中同一条缓存（credentials 模式都是 same-origin）。
        tags.push(`<link rel="preload" as="fetch" crossorigin="anonymous" href="/${file}">`);
      }
      if (tags.length) {
        htmlItem.source = htmlItem.source.replace("</head>", `  ${tags.join("\n    ")}\n  </head>`);
      }

      // Service Worker 的预缓存清单：首屏壳 + 入口资源
      const entries = items
        .filter((item) => item.type === "chunk" && item.isEntry)
        .map((item) => `/${item.fileName}`);
      const styles = items
        .filter((item) => item.type === "asset" && item.fileName.endsWith(".css"))
        .map((item) => `/${item.fileName}`);
      const precache = Array.from(new Set(["/", "/index.html", "/favicon.svg", ...styles, ...entries]));

      // 数据库预热入口：独立小脚本，放在 main 之前执行，先发起 PGlite 动态 import。
      // 它不 import React / 首屏组件，HTML 解析到就能跑，不用等主入口的依赖图。
      const bootChunk = items.find(
        (item) =>
          item.type === "chunk" &&
          item.isEntry &&
          item.facadeModuleId?.replace(/\\/g, "/").endsWith("/src/db-boot.ts"),
      );
      if (bootChunk) {
        const tag = `<script type="module" crossorigin src="/${bootChunk.fileName}"></script>`;
        const mainScript = /<script type="module" crossorigin src="\/assets\/(?:index|[^"]+-entry)-[^"]+\.js"><\/script>/;
        if (mainScript.test(htmlItem.source)) {
          htmlItem.source = htmlItem.source.replace(mainScript, `${tag}\n    $&`);
        } else {
          htmlItem.source = htmlItem.source.replace("</head>", `    ${tag}\n  </head>`);
        }
      }
      const version = createHash("sha256").update(precache.join("|")).digest("hex").slice(0, 12);
      const sw = buildServiceWorker(version, precache);
      this.emitFile({ type: "asset", fileName: "sw.js", source: sw });
    },
  };
}

function buildServiceWorker(version: string, precache: string[]): string {
  return `// 构建时自动生成，不要手改（生成逻辑见 vite.config.ts 的 earlyAssetsPlugin）
const VERSION = ${JSON.stringify(version)};
const CACHE = \`rp-studio-\${VERSION}\`;
const PRECACHE = ${JSON.stringify(precache, null, 2)};

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .catch(() => undefined),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("rp-studio-") && key !== CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

/** 写缓存但不阻塞响应；失败（配额 / 隐私模式）静默忽略 */
function cacheResponse(request, response) {
  if (!response || !response.ok) return Promise.resolve();
  const copy = response.clone();
  return caches
    .open(CACHE)
    .then((cache) => cache.put(request, copy))
    .catch(() => undefined);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // 页面导航：网络优先，拿不到就用缓存的壳（离线 / 弱网兜底）
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          void cacheResponse("/index.html", response);
          return response;
        })
        .catch(async () => (await caches.match("/index.html")) || Response.error()),
    );
    return;
  }

  // 带 hash 的静态产物：cache-first，首次命中网络后顺手写进 CacheStorage。
  // PGlite 的 wasm / data 也走这条：首访由 preload 提前拉，之后从缓存秒出。
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          void cacheResponse(request, response);
          return response;
        });
      }),
    );
  }
});
`;
}

export default defineConfig({
  plugins: [react(), tailwindcss(), earlyAssetsPlugin()],
  resolve: {
    // 与 shadcn/ui CLI 的 "@/*" 别名保持一致
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  // PGlite 通过 new URL('...wasm', import.meta.url) 加载 WASM 资源，
  // 交给 Vite 处理，不走预构建，避免资源路径错乱。
  optimizeDeps: {
    exclude: ["@electric-sql/pglite"],
    // 只出现在按需 chunk 里的依赖先预构建好，避免首次打开抽屉时
    // Vite 才发现新依赖、触发一次整页 reload。
    include: ["marked", "dompurify"],
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 4096,
    // 入口静态依赖（react / vendor / 共享组件等）要 preload，浏览器解析 HTML
    // 时就开始并行拉取，别再等入口 JS 下载解析完才发现依赖形成瀑布。
    // 关掉 polyfill 即可：目标浏览器原生支持 modulepreload。
    // PGlite 是动态 import，不在入口静态依赖里，不会被这里带进首屏。
    modulePreload: { polyfill: false },
    rollupOptions: {
      // 除 HTML 主入口外单独编译数据库预热入口（见 src/db-boot.ts）
      input: {
        index: fileURLToPath(new URL("./index.html", import.meta.url)),
        "db-boot": fileURLToPath(new URL("./src/db-boot.ts", import.meta.url)),
      },
      output: {
        /**
         * 把长期不变的依赖拆成独立 chunk：
         * 改业务代码时这些文件的 hash 不变，用户只用重新下载几百字节的入口。
         * PGlite 已经是动态 import（见 lib/db.ts），这里再兜一层，保证它单独成块。
         */
        manualChunks(id: string) {
          // 动态 import 的预加载助手不能被塞进 PGlite 那一块：
          // 入口静态引用了这个助手，助手一旦落在 pglite chunk 里，
          // 整个 488KB 就退回成首屏同步加载。单独放一块，入口只引这小文件。
          // 注意它不在 node_modules 里（Vite 的虚拟模块），要放在下面的判断之前。
          if (id.includes("preload-helper")) return "preload";
          if (!id.includes("node_modules")) return;
          // PGlite 交给 Vite 自己切成动态 chunk，别被下面的 vendor 兜底捞走：
          // 一旦进了任何被静态引用的 chunk，488KB 就跟着首屏一起下来了。
          if (id.includes("@electric-sql/pglite")) return;
          
          if (id.includes("react-dom") || id.includes("scheduler") || id.includes("/react/")) {
            return "react";
          }
          if (id.includes("motion") || id.includes("framer-motion")) return "motion";
          if (id.includes("marked") || id.includes("dompurify")) return "markdown";
          return "vendor";
        },
      },
    },
  },
  server: {
    port: 5173,
    host: true,
    // dev 冷启动时后台先把首屏用到的模块编译好，浏览器请求到时直接命中缓存。
    warmup: {
      clientFiles: [
        "./src/main.tsx",
        "./src/App.tsx",
        "./src/components/chat/ChatView.tsx",
        "./src/components/chat/MessageList.tsx",
        "./src/components/chat/MessageItem.tsx",
        "./src/components/chat/Composer.tsx",
        "./src/components/drawers/Sidebar.tsx",
        "./src/components/drawers/LeftPanel.tsx",
        "./src/lib/store.ts",
        "./src/lib/repo.ts",
      ],
    },
  },
});
