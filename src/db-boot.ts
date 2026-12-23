import { initDb } from "./lib/db";

// 独立小入口：HTML 解析到就和 main.tsx 并行请求。它不依赖 React / 首屏组件树，
// 先把 PGlite 的动态 import 发出去；main.tsx / store.init 再调 initDb 会复用同一个 ready Promise。
// 失败不在这里处理：App 的 initError 会通过同一 Promise 拿到原因并展示。
void initDb().catch(() => undefined);
