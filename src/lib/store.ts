import { create } from "zustand";
import type {
  AppSettings,
  Character,
  CharacterDraft,
  DrawerId,
  ImageProfile,
  ImageRunState,
  ImageWidgetGeometry,
  Message,
  MessageImage,
  MessageMeta,
  MessageVariant,
  ModelConfig,
  ModelProfile,
  ProfileSnapshot,
  Session,
  Space,
  SpaceDraft,
} from "./types";
import * as repo from "./repo";
import { assembleContext, ensureImageDirectiveBlock, interpolate, upgradeImageDirective } from "./context";
import {
  buildProfileMessages,
  countRounds,
  extractProfileText,
  isProfileDue,
  messagesSinceRound,
  pickProfile,
  profileModelConfig,
  profileText,
  transcriptOf,
} from "./profile";
import { chatCompletion } from "./llm";
import { runScript } from "./script";
import { runWorkflow, type WorkflowRunEvent } from "./workflow";
import {
  DEFAULT_SETTINGS,
  activeImageProfile,
  normalizeSettings,
  paramModel,
  reasoningPassbackEnabled,
  resolveModelConfig,
} from "./settings";
import { assembleImagePrompt, extractImagePrompt } from "./image-prompt";
import { requestImage, storeImageLocally } from "./image-gen";
import { initDb } from "./db";
import { applyTheme } from "./theme";
import { nowIso, timestampTitle, uid } from "./utils";
import { SEED_SPACES } from "../data/seed";

export interface Toast {
  id: string;
  title: string;
  description?: string;
  variant: "default" | "success" | "error";
}

export interface StreamState {
  running: boolean;
  sessionId: string | null;
  buffer: string;
  /**
   * 正在流出的推理文本。和 `buffer` 分开存：
   * 正文要进气泡、推理只进活动流，混在一起会把思考当成台词。
   */
  reasoning: string;
  logs: { nodeTitle: string; message: string; level: string }[];
  startedAt: number | null;
  mode: "chat" | "workflow";
}

interface Store {
  ready: boolean;
  initError: string | null;
  /** 空间：共享舞台，编排 / 工作流 / 脚本 / 底图库都挂在这里 */
  spaces: Space[];
  /** 全部子角色（扁平存放），按 spaceId 过滤 */
  characters: Character[];
  sessions: Session[];
  messages: Message[];
  /** 当前会话的全部生成图，按 createdAt 升序；同一 messageId 下就是「第二维」 */
  images: MessageImage[];
  /** 当前会话的档案各版原文，按 round 升序；空 = 还没整理过，用角色设定原文 */
  profiles: ProfileSnapshot[];
  /** 后台整理档案的运行态：和 stream 分开，聊天不用等它 */
  profileRun: { running: boolean; sessionId: string | null; error: string | null };
  /** 画面组件正在看哪一张：messageId 是第一维，imageId 是第二维里的某一版 */
  imageView: { messageId: string; imageId: string } | null;
  /** 生图运行态，和聊天的 stream 分开 —— 画图时聊天照常能发 */
  imageRun: ImageRunState;
  settings: AppSettings;
  activeSpaceId: string | null;
  activeCharacterId: string | null;
  activeSessionId: string | null;
  drawer: DrawerId;
  workflowOpen: boolean;
  stream: StreamState;
  toasts: Toast[];
  busy: boolean;

  init: () => Promise<void>;
  /**
   * `persist: false` 只改内存，用于拖拽滑杆这类高频更新 ——
   * 背景图是几百 KB 的 data URL，每动一格就整行写 jsonb 会把拖动卡成幻灯片。
   * `immediate: true` 用于明确动作（保存模型档案、切开关），立刻落库不排队。
   */
  setSettings: (
    patch: Partial<AppSettings>,
    options?: { persist?: boolean; immediate?: boolean },
  ) => Promise<void>;
  /** 按 id 覆盖保存（不存在则追加） */
  saveModel: (profile: ModelProfile) => Promise<void>;
  removeModel: (id: string) => Promise<void>;
  setActiveModel: (id: string) => Promise<void>;
  /** 实时绘制场景总开关：关掉即停止解析 / 生图 / 悬浮画面 */
  setImageEnabled: (enabled: boolean) => Promise<void>;
  saveImageModel: (profile: ImageProfile) => Promise<void>;
  removeImageModel: (id: string) => Promise<void>;
  setActiveImageModel: (id: string) => Promise<void>;
  /**
   * 画一张。`messageId` 决定绑到哪条气泡（缺省跟随当前查看的那组）；
   * 同一组再画一次是追加版本，旧图不删。
   */
  generateImage: (opts?: { messageId?: string; prompt?: string; baseImageId?: string }) => Promise<void>;
  focusImage: (messageId: string, imageId: string) => void;
  removeImage: (id: string) => Promise<void>;
  /** 悬浮画面组件的位置 / 尺寸，拖动时用 persist:false，松手再落库 */
  setImageWidget: (geometry: ImageWidgetGeometry, options?: { persist?: boolean }) => Promise<void>;
  openDrawer: (id: DrawerId) => void;
  setWorkflowOpen: (open: boolean) => void;

  selectSpace: (id: string) => Promise<void>;
  selectCharacter: (id: string) => Promise<void>;
  selectSession: (id: string) => Promise<void>;
  newSession: (characterId?: string) => Promise<void>;
  renameSession: (id: string, title: string) => Promise<void>;
  pinSession: (id: string, pinned: boolean) => Promise<void>;
  removeSession: (id: string) => Promise<void>;

  createSpace: () => Promise<void>;
  saveSpace: (draft: SpaceDraft & { id: string }) => Promise<void>;
  removeSpace: (id: string) => Promise<void>;

  createCharacter: () => Promise<void>;
  saveCharacter: (draft: CharacterDraft & { id: string }) => Promise<void>;
  removeCharacter: (id: string) => Promise<void>;

  send: (text: string) => Promise<void>;
  regenerate: (messageId: string) => Promise<void>;
  /** 在同一条消息的历史版本之间切换（0 为最早一版） */
  switchVariant: (messageId: string, index: number) => Promise<void>;
  /** 以这条消息为终点，把当前会话复制成一个新会话，之后在这里继续聊 */
  branchConversation: (messageId: string) => Promise<void>;
  editMessage: (messageId: string, content: string) => Promise<void>;
  removeMessage: (messageId: string) => Promise<void>;
  stop: () => void;

  /**
   * 整理角色档案：把上次整理之后的对话合并进当前档案，存成新的一版。
   * 自动触发（回复落库后踩到间隔）与手动（空间设置里的「立即整理」）共用这一条。
   */
  runProfile: (options?: { manual?: boolean }) => Promise<void>;

  exportData: () => Promise<repo.BackupFile>;
  importData: (data: repo.BackupFile | repo.LegacyBackupFile) => Promise<void>;
  clearAll: () => Promise<void>;

  toast: (t: Omit<Toast, "id">) => void;
  dismissToast: (id: string) => void;
  refreshStats: () => Promise<{
    spaces: number;
    characters: number;
    sessions: number;
    messages: number;
  }>;
}

let abortController: AbortController | null = null;
let initStarted = false;
/** 切会话的序号：切走之后旧会话的异步查询回来就不要写回 */
let sessionSelectSeq = 0;

/**
 * 设置持久化防抖：设置抽屉里改称呼、编辑提示词时每个键入都会调 setSettings，
 * 而 settings 是一整行 jsonb（有时还带着几百 KB 的背景 data URL）。
 * 把短时间内的连续修改合并成一次写库；明确动作传 `immediate` 立即落盘。
 */
const SETTINGS_PERSIST_DELAY = 120;
type SettingsWaiter = { resolve: () => void; reject: (reason: unknown) => void };
let settingsPersistTimer: ReturnType<typeof setTimeout> | null = null;
let settingsPending: AppSettings | null = null;
let settingsWaiters: SettingsWaiter[] = [];
let settingsSaveChain: Promise<void> = Promise.resolve();

function flushPendingSettings(): Promise<void> {
  if (settingsPersistTimer !== null) {
    clearTimeout(settingsPersistTimer);
    settingsPersistTimer = null;
  }
  const value = settingsPending;
  settingsPending = null;
  const waiters = settingsWaiters;
  settingsWaiters = [];
  if (value === null) {
    waiters.forEach((waiter) => waiter.resolve());
    return settingsSaveChain;
  }
  const task = settingsSaveChain
    .catch(() => undefined)
    .then(async () => {
      try {
        await repo.saveSetting("app", value);
        waiters.forEach((waiter) => waiter.resolve());
      } catch (err) {
        waiters.forEach((waiter) => waiter.reject(err));
        throw err;
      }
    });
  settingsSaveChain = task.catch(() => undefined);
  return task;
}

/** 供页面隐藏 / 导出前把防抖窗口里的设置补写进库 */
export function flushSettingsNow(): Promise<void> {
  return flushPendingSettings().catch(() => undefined);
}

function scheduleSettingsPersist(settings: AppSettings): Promise<void> {
  settingsPending = settings;
  if (settingsPersistTimer !== null) clearTimeout(settingsPersistTimer);
  settingsPersistTimer = setTimeout(() => {
    settingsPersistTimer = null;
    void flushPendingSettings().catch(() => undefined);
  }, SETTINGS_PERSIST_DELAY);
  return new Promise<void>((resolve, reject) => {
    settingsWaiters.push({ resolve, reject });
  });
}

/** 老版本正文里残留的生图 JSON：只需要成功清洗一次，之后启动不再扫表 */
const LEGACY_JSON_CLEAN_KEY = "rp.legacyJsonClean.v1";

/**
 * 给还没有「生图 JSON 预设」的空间补一条（老数据 / 导入的备份）。
 * 只在图生图开启时调用：关着的时候补进去也看不到，没必要写库。
 */
async function withImageDirective(spaces: Space[]): Promise<Space[] | null> {
  const next: Space[] = new Array(spaces.length);
  let changed = false;
  // 需要升级的空间各自写库，不再一条一条串行等往返
  await Promise.all(
    spaces.map(async (space, index) => {
      const blocks = space.contextBlocks ?? [];
      const hasBlock = blocks.some((block) => block.kind === "image");
      // 已有预设的空间：按现行文案升级（比例收回 1:1、清掉旧视图措辞），用户自己改过的内容不动
      const contextBlocks = hasBlock
        ? blocks.map((block) => {
            if (block.kind !== "image") return block;
            const content = upgradeImageDirective(block.content);
            return content === block.content ? block : { ...block, content };
          })
        : ensureImageDirectiveBlock(blocks);
      if (contextBlocks.every((block, i) => block === blocks[i])) {
        next[index] = space;
        return;
      }
      changed = true;
      next[index] = await repo.updateSpace(space.id, { contextBlocks });
    }),
  );
  return changed ? next : null;
}

/**
 * 一次性清洗老数据：早先只把生图 JSON 从渲染里藏起来，正文里还留着整段 JSON，
 * 于是每轮装配上下文都会把它重新喂给模型（费 token，还教模型复读模板）。
 * 只处理「确实解析出提示词」的消息，且只捞带 `{` 的行；成功清洗过就记一笔，
 * 之后每次启动不再扫 messages 表（导入备份时强制再跑一遍）。
 */
async function stripLegacyImageJson(force = false): Promise<void> {
  if (!force) {
    try {
      if (localStorage.getItem(LEGACY_JSON_CLEAN_KEY) === "1") return;
    } catch {
      /* 隐私模式下 localStorage 不可用，按未清洗处理 */
    }
  }
  const suspects = await repo.listJsonSuspectMessages();
  for (const message of suspects) {
    if (message.role !== "assistant") continue;
    const extracted = extractImagePrompt(message.content);
    if (!extracted.prompt) continue;

    let meta: MessageMeta = { ...message.meta, imagePrompt: message.meta.imagePrompt || extracted.prompt };
    if (meta.variants?.length) {
      meta = {
        ...meta,
        variants: meta.variants.map((variant) => {
          if (!variant.content.includes("{")) return variant;
          const each = extractImagePrompt(variant.content);
          if (!each.prompt) return variant;
          return {
            ...variant,
            content: each.text,
            imagePrompt: variant.imagePrompt || each.prompt,
          };
        }),
      };
    }
    await repo.updateMessage(message.id, { content: extracted.text, meta });
  }
  try {
    localStorage.setItem(LEGACY_JSON_CLEAN_KEY, "1");
  } catch {
    /* 不能持久化就每次启动重新检查，结果仍是对的 */
  }
}

const emptyStream: StreamState = {
  running: false,
  sessionId: null,
  buffer: "",
  reasoning: "",
  logs: [],
  startedAt: null,
  mode: "chat",
};

const emptyImageRun: ImageRunState = {
  running: false,
  sessionId: null,
  messageId: null,
  startedAt: null,
  error: null,
};

const emptyProfileRun = { running: false, sessionId: null, error: null } as const;

type ImageTask = { messageId?: string; prompt?: string; baseImageId?: string };

/**
 * 画图比聊天慢一个数量级，连着聊几句就会撞上上一次还没画完。
 * 这里排队而不是丢弃：同时起几张图会把接口打到限流，画面也会一起跳。
 */
const imageQueue: ImageTask[] = [];
const IMAGE_QUEUE_LIMIT = 4;

function clearImageQueue() {
  imageQueue.length = 0;
}

function drainImageQueue() {
  const next = imageQueue.shift();
  if (!next) return;
  // 等这一轮状态落定再起下一张，否则会读到上一张的 running
  setTimeout(() => void useStore.getState().generateImage(next), 0);
}

/**
 * 把一维数组折成二维视图：第一维是气泡（messageId），第二维是这组的多次生图。
 * 顺序沿用 createdAt 升序，和数据库里读出来的顺序一致。
 */
export function groupImages(images: MessageImage[]): { messageId: string; images: MessageImage[] }[] {
  const groups: { messageId: string; images: MessageImage[] }[] = [];
  const index = new Map<string, number>();
  for (const image of images) {
    const at = index.get(image.messageId);
    if (at === undefined) {
      index.set(image.messageId, groups.length);
      groups.push({ messageId: image.messageId, images: [image] });
    } else {
      groups[at].images.push(image);
    }
  }
  return groups;
}

/** 从后往前找第一个满足条件的元素：比 `[...list].reverse().find()` 少一次整数组复制 */
function lastMatch<T>(list: readonly T[], test: (item: T) => boolean): T | undefined {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (test(list[i])) return list[i];
  }
  return undefined;
}

const LAST_CHARACTER_KEY = "rp.lastCharacter";

/**
 * 新建会话；角色配了「初始消息」时，把开场白作为它的第一条消息写入。
 * 这样开场白会进入历史，可被历史切片块取到，也能像普通消息一样复制 / 编辑 / 删除。
 */
async function createSessionFor(character: Character, userName: string) {
  const session = await repo.createSession({
    spaceId: character.spaceId,
    characterId: character.id,
    // 用创建时间当默认名字：空会话在列表里也能一眼分开，且之后不会被首条消息改名
    title: timestampTitle(),
  });
  const greeting = character.greeting?.trim();
  if (greeting) {
    await repo.appendMessage({
      sessionId: session.id,
      role: "assistant",
      content: interpolate(greeting, { char: character.name, user: userName }),
      meta: { greeting: true },
    });
  }
  return session;
}

/**
 * 分支会话的标题：从原会话标题派生，不再叠加「分支 · 分支 ·」，
 * 太长时截断 —— 抽屉里本来就一行放不下。
 */
function branchTitle(title?: string) {
  const base = (title ?? "").trim().replace(/^分支 · /, "") || "新会话";
  const text = `分支 · ${base}`;
  return text.length > 42 ? `${text.slice(0, 42)}…` : text;
}

export const useStore = create<Store>((set, get) => ({
  ready: false,
  initError: null,
  spaces: [],
  characters: [],
  sessions: [],
  messages: [],
  profiles: [],
  images: [],
  imageView: null,
  imageRun: emptyImageRun,
  profileRun: emptyProfileRun,
  settings: DEFAULT_SETTINGS,
  activeSpaceId: null,
  activeCharacterId: null,
  activeSessionId: null,
  drawer: null,
  workflowOpen: false,
  stream: emptyStream,
  toasts: [],
  busy: false,

  init: async () => {
    if (initStarted) return;
    initStarted = true;
    try {
      await initDb();
      // 尽量申请持久化存储，降低浏览器清理 IndexedDB 的概率
      void navigator.storage?.persist?.();
      // 三组启动查询互不依赖，一起发：启动时 PGlite 每次往返都要等一轮
      const [saved, initialSpaces, initialCharacters] = await Promise.all([
        repo.loadSettings() as Promise<{ app?: Partial<AppSettings> }>,
        repo.listSpaces(),
        repo.listCharacters(),
      ]);
      const settings: AppSettings = normalizeSettings(saved.app ?? {});

      let spaces = initialSpaces;
      let characters = initialCharacters;
      if (spaces.length === 0) {
        for (const seed of SEED_SPACES) {
          const created = await repo.createSpace(seed.space, seed.characters[0]);
          for (const extra of seed.characters.slice(1)) {
            await repo.createCharacter(created.space.id, extra);
          }
        }
        [spaces, characters] = await Promise.all([repo.listSpaces(), repo.listCharacters()]);
      }
      // 上次就开着图生图：把缺预设的老空间一并补齐
      const upgraded = settings.imageEnabled ? await withImageDirective(spaces) : null;
      if (upgraded) spaces = upgraded;
      // 老消息正文里的生图 JSON 清一次；清洗成功后记标记，之后启动不再扫表
      await stripLegacyImageJson().catch(() => undefined);

      const lastId = localStorage.getItem(LAST_CHARACTER_KEY);
      const active =
        characters.find((c) => c.id === lastId) ??
        characters.find((c) => c.spaceId === spaces[0]?.id) ??
        characters[0] ??
        null;

      set({ settings, spaces, characters, ready: true });
      applyTheme(settings.theme, settings.accent);

      if (active) await get().selectCharacter(active.id);
    } catch (err) {
      set({
        ready: true,
        initError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  setSettings: async (patch, options) => {
    const prev = get().settings;
    const settings = { ...prev, ...patch };
    set({ settings });
    // 只有主题 / 强调色真的变了才重刷 CSS 变量：
    // 在设置里打一个字也走这里，整页样式失效一次不划算
    if (settings.theme !== prev.theme || settings.accent !== prev.accent) {
      applyTheme(settings.theme, settings.accent);
    }
    if (options?.persist === false) return;
    if (options?.immediate) {
      settingsPending = settings;
      await flushPendingSettings();
      return;
    }
    await scheduleSettingsPersist(settings);
  },

  saveModel: async (profile) => {
    const settings = get().settings;
    const exists = settings.models.some((m) => m.id === profile.id);
    const models = exists
      ? settings.models.map((m) => (m.id === profile.id ? { ...profile } : m))
      : [...settings.models, { ...profile }];
    await get().setSettings(
      {
        models,
        activeModelId: models.some((m) => m.id === settings.activeModelId)
          ? settings.activeModelId
          : profile.id,
      },
      { immediate: true },
    );
  },

  removeModel: async (id) => {
    const settings = get().settings;
    if (settings.models.length <= 1) return;
    const models = settings.models.filter((m) => m.id !== id);
    await get().setSettings(
      {
        models,
        activeModelId: settings.activeModelId === id ? models[0].id : settings.activeModelId,
      },
      { immediate: true },
    );
  },

  setActiveModel: async (id) => {
    const settings = get().settings;
    if (!settings.models.some((m) => m.id === id)) return;
    await get().setSettings({ activeModelId: id }, { immediate: true });
  },

  setImageEnabled: async (enabled) => {
    await get().setSettings({ imageEnabled: enabled }, { immediate: true });
    if (enabled) {
      // 老空间里没有这条预设：打开开关时补进去，
      // 空间设置的「上下文」里就能直接看到并修改，而不是只靠装配时兜底。
      const spaces = await withImageDirective(get().spaces);
      if (spaces) set({ spaces });
    } else {
      // 关掉开关时把上一次的失败提示一起清掉，别留着红字挂在空组件上
      clearImageQueue();
      set({ imageRun: emptyImageRun });
    }
  },

  saveImageModel: async (profile) => {
    const settings = get().settings;
    const exists = settings.imageModels.some((m) => m.id === profile.id);
    const imageModels = exists
      ? settings.imageModels.map((m) => (m.id === profile.id ? { ...profile } : m))
      : [...settings.imageModels, { ...profile }];
    await get().setSettings(
      {
        imageModels,
        activeImageModelId: imageModels.some((m) => m.id === settings.activeImageModelId)
          ? settings.activeImageModelId
          : profile.id,
      },
      { immediate: true },
    );
  },

  removeImageModel: async (id) => {
    const settings = get().settings;
    if (settings.imageModels.length <= 1) return;
    const imageModels = settings.imageModels.filter((m) => m.id !== id);
    await get().setSettings(
      {
        imageModels,
        activeImageModelId:
          settings.activeImageModelId === id ? imageModels[0].id : settings.activeImageModelId,
      },
      { immediate: true },
    );
  },

  setActiveImageModel: async (id) => {
    const settings = get().settings;
    if (!settings.imageModels.some((m) => m.id === id)) return;
    await get().setSettings({ activeImageModelId: id }, { immediate: true });
  },

  setImageWidget: async (geometry, options) => {
    await get().setSettings(
      { imageWidget: geometry },
      options?.persist === false ? { persist: false } : { persist: true, immediate: true },
    );
  },

  focusImage: (messageId, imageId) => {
    if (!get().images.some((img) => img.id === imageId)) return;
    set({ imageView: { messageId, imageId } });
  },

  removeImage: async (id) => {
    await repo.deleteImage(id);
    const state = get();
    const images = state.images.filter((img) => img.id !== id);
    const view = state.imageView;
    if (view && view.imageId === id) {
      const group = groupImages(images).find((g) => g.messageId === view.messageId);
      const next = group?.images[group.images.length - 1] ?? images[images.length - 1];
      set({
        images,
        imageView: next ? { messageId: next.messageId, imageId: next.id } : null,
      });
      return;
    }
    set({ images });
  },

  generateImage: async (opts) => {
    const state = get();
    const startedAt = performance.now();
    const { activeSessionId, activeSpaceId, activeCharacterId, settings } = state;
    if (!activeSessionId || !activeCharacterId) {
      drainImageQueue();
      return;
    }
    // 排队而不是丢弃：等这一张画完接着画下一张，底图才不会错位
    if (state.imageRun.running) {
      if (imageQueue.length < IMAGE_QUEUE_LIMIT) imageQueue.push(opts ?? {});
      return;
    }
    const character = state.characters.find((c) => c.id === activeCharacterId);
    const space = state.spaces.find((s) => s.id === (character?.spaceId ?? activeSpaceId));
    if (!character || !space) {
      drainImageQueue();
      return;
    }

    const images = state.images;
    // 第一维：这一张画给哪条气泡。显式指定 > 正在看的那组 > 最新一张图 > 最后一条角色回复
    // （不再为了拿「最新一组」把全部图片分组：这一步每轮生图前都要跑）
    const messageId =
      opts?.messageId ||
      state.imageView?.messageId ||
      images[images.length - 1]?.messageId ||
      lastMatch(state.messages, (m) => m.role === "assistant")?.id ||
      "";
    if (!messageId) {
      get().toast({
        title: "还没有可以绑定的回复",
        description: "先聊一句：画面会跟着角色的每条回复变化",
        variant: "default",
      });
      drainImageQueue();
      return;
    }

    // 提示词：显式传入 > 这一组最后一张的原文 > 会话里最新一张 > 最后一条角色回复的 meta
    const group = images.filter((img) => img.messageId === messageId);
    const rawPrompt =
      opts?.prompt?.trim() ||
      lastMatch(group, (img) => Boolean(img.rawPrompt.trim()))?.rawPrompt ||
      lastMatch(images, (img) => Boolean(img.rawPrompt.trim()))?.rawPrompt ||
      lastMatch(state.messages, (m) => m.role === "assistant" && Boolean(m.meta.imagePrompt))?.meta
        .imagePrompt ||
      "";
    if (!rawPrompt) {
      get().toast({
        title: "没有可用的生图提示词",
        description: "等回复里带上「生图提示词」，或检查空间的上下文编排",
        variant: "error",
      });
      drainImageQueue();
      return;
    }

    /**
     * 底图不随对话滚动：所有图都以**当前角色选中的那张底图**为参考重新画，
     * 画面变化只来自提示词。之前是「上一张 → 下一张」的链式演化，问题在于每轮都会
     * 继承上一张的构图与画风偏差，于是同一角色越画越偏、还回不去；固定底图后每个气泡
     * 都是同一张脸 + 不同的那一幕，重新生图的多个版本也因此天然处在同一起点。
     *
     * 只取一张：给模型多张参考时它反而会在几个朝向之间折中，脸与身材更容易跑偏。
     * 底图库在空间里，角色只用自己选的那张（`character.activeSeed`），
     * 为空才退回空间底图库的第一张。`opts.baseImageId` 只作为显式覆盖保留（目前没有 UI 入口）。
     */
    const baseRecord = opts?.baseImageId ? images.find((img) => img.id === opts.baseImageId) : undefined;
    const pickedSeed =
      character.activeSeed || space.imageSeeds.find((src) => Boolean(src)) || "";
    const baseImages = baseRecord ? [baseRecord.url] : pickedSeed ? [pickedSeed] : [];

    const profile = activeImageProfile(settings);
    if (profile.mode === "edit" && baseImages.length === 0) {
      get().toast({
        title: "缺少角色底图",
        description: "图生图要一张角色面部大图：去空间设置里上传，再到角色里选一张；或把生图档案切成文生图",
        variant: "error",
      });
      drainImageQueue();
      return;
    }

    const assembled = assembleImagePrompt({
      blocks: settings.imagePromptBlocks,
      characterName: character.name,
      userName: settings.userName,
      prompt: rawPrompt,
    });

    set({
      imageRun: {
        running: true,
        sessionId: activeSessionId,
        messageId,
        startedAt: Date.now(),
        error: null,
      },
    });

    try {
      if (import.meta.env.DEV) {
        // 组装阶段（解析提示词 → 拼装 → 取底图）应该是个位数毫秒；
        // 明显变大说明又有人在请求前加了同步活或者 await
        console.debug(`[生图] 组装完成 ${Math.round(performance.now() - startedAt)}ms`);
      }
      const result = await requestImage({
        config: profile,
        prompt: assembled.text,
        baseImages,
      });
      const stored = await storeImageLocally(result.url);
      const saved = await repo.appendImage({
        sessionId: activeSessionId,
        characterId: activeCharacterId,
        messageId,
        prompt: assembled.text,
        rawPrompt,
        baseImageId: baseRecord?.id ?? null,
        url: stored,
        model: result.model || profile.name,
      });
      // 中途切了会话：图照样落库，但别并进另一个会话的内存列表
      if (get().activeSessionId === activeSessionId) {
        set((s) => ({
          images: [...s.images, saved],
          imageView: { messageId, imageId: saved.id },
          imageRun: emptyImageRun,
        }));
      } else {
        set({ imageRun: emptyImageRun });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ imageRun: { ...emptyImageRun, error: message } });
      get().toast({ title: "生图失败", description: message, variant: "error" });
    }
    drainImageQueue();
  },

  openDrawer: (id) => set({ drawer: id }),
  setWorkflowOpen: (open) => set({ workflowOpen: open }),

  selectSpace: async (id) => {
    const space = get().spaces.find((s) => s.id === id);
    if (!space) return;
    const kids = get().characters.filter((c) => c.spaceId === id);
    if (!kids.length) return;
    // 已经停在这个空间：别动当前会话，交给 selectCharacter 判断
    const keep = kids.find((c) => c.id === get().activeCharacterId);
    await get().selectCharacter(keep?.id ?? kids[0].id);
  },

  selectCharacter: async (id) => {
    const character = get().characters.find((c) => c.id === id) ?? null;
    if (!character) return;
    localStorage.setItem(LAST_CHARACTER_KEY, id);

    // 已经停在这个角色上：只刷新会话列表，别动当前会话。
    // 左栏的「编辑空间」和重复点同一个角色都会走到这里，用户只想改配置 / 看看，
    // 把 activeSessionId 清空再自动选 sessions[0] 等于替他换了对话。
    const currentSessionId = get().activeSessionId;
    if (get().activeCharacterId === id && currentSessionId) {
      const kept = await repo.listSessions(id);
      set({ sessions: kept });
      if (kept.some((s) => s.id === currentSessionId)) return;
      // 这个会话已经不在了（被删掉）：往下走正常流程，重新挑一个
    }

    clearImageQueue();
    // 切角色时作废仍在途的旧会话加载，别让旧会话的查询结果落进新角色
    sessionSelectSeq += 1;
    set({
      activeSpaceId: character.spaceId,
      activeCharacterId: id,
      activeSessionId: null,
      messages: [],
      profiles: [],
      images: [],
      imageView: null,
      imageRun: emptyImageRun,
      profileRun: emptyProfileRun,
    });

    let sessions = await repo.listSessions(id);
    if (sessions.length === 0) {
      await createSessionFor(character, get().settings.userName);
      sessions = await repo.listSessions(id);
    }
    set({ sessions });
    if (sessions[0]) {
      await get().selectSession(sessions[0].id);
    }
  },

  selectSession: async (id) => {
    const seq = ++sessionSelectSeq;
    // 换会话就丢掉排队中的生图：它们绑的是上一个会话的气泡
    clearImageQueue();
    const [messages, images, profiles] = await Promise.all([
      repo.listMessages(id),
      repo.listImages(id),
      repo.listProfiles(id),
    ]);
    // 加载途中又点了别的会话 / 角色：这批结果已经过期，直接丢掉
    if (seq !== sessionSelectSeq) return;
    const last = images[images.length - 1];
    // 数据齐了再一起切：避免「标题先换、消息还是旧会话」的中间态，
    // 也让消息列表按新会话的整体长度初始化窗口
    set({
      activeSessionId: id,
      messages,
      profiles,
      images,
      imageView: last ? { messageId: last.messageId, imageId: last.id } : null,
      imageRun: emptyImageRun,
      profileRun: emptyProfileRun,
    });
  },

  newSession: async (characterId) => {
    const charId = characterId ?? get().activeCharacterId;
    if (!charId) return;
    const character = get().characters.find((c) => c.id === charId);
    if (!character) return;
    sessionSelectSeq += 1;
    const session = await createSessionFor(character, get().settings.userName);
    clearImageQueue();
    const [sessions, messages] = await Promise.all([
      repo.listSessions(charId),
      repo.listMessages(session.id),
    ]);
    set({
      sessions,
      activeSpaceId: character.spaceId,
      activeCharacterId: charId,
      activeSessionId: session.id,
      messages,
      // 新会话从第 0 版（角色设定原文）开始，档案跟着这一段对话重新长
      profiles: [],
      images: [],
      imageView: null,
      imageRun: emptyImageRun,
      profileRun: emptyProfileRun,
      drawer: null,
    });
  },

  renameSession: async (id, title) => {
    await repo.updateSession(id, { title: title.trim() || "未命名会话" });
    const characterId = get().activeCharacterId;
    if (characterId) set({ sessions: await repo.listSessions(characterId) });
  },

  pinSession: async (id, pinned) => {
    await repo.updateSession(id, { pinned });
    const characterId = get().activeCharacterId;
    if (characterId) set({ sessions: await repo.listSessions(characterId) });
  },

  removeSession: async (id) => {
    await repo.deleteSession(id);
    const characterId = get().activeCharacterId;
    if (!characterId) return;
    const character = get().characters.find((c) => c.id === characterId);
    const before = await repo.listSessions(characterId);
    if (before.length === 0 && character) {
      await createSessionFor(character, get().settings.userName);
    }
    const sessions = await repo.listSessions(characterId);
    set({ sessions });
    if (get().activeSessionId === id && sessions[0]) {
      await get().selectSession(sessions[0].id);
    }
  },

  createSpace: async () => {
    const { space, character } = await repo.createSpace({ name: "未命名空间", avatar: "🎭" });
    set({
      spaces: await repo.listSpaces(),
      characters: await repo.listCharacters(),
      activeSpaceId: space.id,
      activeCharacterId: character.id,
      drawer: "space",
    });
    await get().selectCharacter(character.id);
  },

  saveSpace: async (draft) => {
    const space = await repo.updateSpace(draft.id, draft);
    const characters = await repo.listCharacters();
    set({
      spaces: (await repo.listSpaces()).map((s) => (s.id === space.id ? space : s)),
      characters,
    });
    get().toast({ title: "空间已保存", variant: "success" });
  },

  removeSpace: async (id) => {
    const wasActive = get().activeSpaceId === id;
    await repo.deleteSpace(id);
    let spaces = await repo.listSpaces();
    if (spaces.length === 0) {
      const seed = SEED_SPACES[0];
      await repo.createSpace(seed.space, seed.characters[0]);
      spaces = await repo.listSpaces();
    }
    const characters = await repo.listCharacters();
    if (!wasActive) {
      set({ spaces, characters });
      return;
    }
    const next = characters.find((c) => c.spaceId === spaces[0]?.id) ?? characters[0];
    sessionSelectSeq += 1;
    set({
      spaces,
      characters,
      activeSpaceId: next?.spaceId ?? null,
      activeCharacterId: next?.id ?? null,
      activeSessionId: null,
      sessions: [],
      messages: [],
      profiles: [],
      images: [],
      imageView: null,
      imageRun: emptyImageRun,
      profileRun: emptyProfileRun,
    });
    if (next) await get().selectCharacter(next.id);
    get().toast({ title: "空间已删除", variant: "default" });
  },

  createCharacter: async () => {
    const spaceId = get().activeSpaceId;
    if (!spaceId) return;
    const existing = get().characters.filter((c) => c.spaceId === spaceId);
    const character = await repo.createCharacter(spaceId, {
      name: `新角色 ${existing.length + 1}`,
      avatar: "🎭",
      // 新角色默认沿用空间底图库的第一张，省得进图生图才发现没底图
      activeSeed: get().spaces.find((s) => s.id === spaceId)?.imageSeeds.find(Boolean) ?? "",
    });
    set({ characters: await repo.listCharacters(), drawer: "character" });
    await get().selectCharacter(character.id);
  },

  saveCharacter: async (draft) => {
    const character = await repo.updateCharacter(draft.id, draft);
    set({
      characters: (await repo.listCharacters()).map((c) => (c.id === character.id ? character : c)),
    });
    get().toast({ title: "角色已保存", variant: "success" });
  },

  removeCharacter: async (id) => {
    const target = get().characters.find((c) => c.id === id);
    if (!target) return;
    const siblings = get().characters.filter((c) => c.spaceId === target.spaceId);
    // 空间不能没有角色：没有角色就没有会话，左栏会变成一个点不动的空壳
    if (siblings.length <= 1) {
      get().toast({
        title: "至少保留一个角色",
        description: "空间里没有角色就没有会话可聊，先新建一个再删",
        variant: "error",
      });
      return;
    }
    const wasActive = get().activeCharacterId === id;
    await repo.deleteCharacter(id);
    const characters = await repo.listCharacters();
    if (!wasActive) {
      set({ characters });
    } else {
      const next = characters.find((c) => c.spaceId === target.spaceId) ?? characters[0];
      set({ characters });
      if (next) await get().selectCharacter(next.id);
    }
    get().toast({ title: "角色已删除", variant: "default" });
  },

  switchVariant: async (messageId, index) => {
    const message = get().messages.find((m) => m.id === messageId);
    const variants = message?.meta.variants;
    if (!message || !variants || variants.length < 2) return;
    const next = Math.min(Math.max(0, index), variants.length - 1);
    if (next === (message.meta.variantIndex ?? variants.length - 1)) return;

    const content = variants[next].content;
    const status = variants[next].status ?? "done";
    // 切到正常版本时顺手清掉上一条的错误文案，失败版自己带着「请求失败：…」正文；
    // 生图提示词跟着版本一起切，否则画面会一直对着上一次的文案画；
    // 推理文本同理：老版本没有推理时要清空，不能挂着上一版的思考不放
    const meta = {
      ...message.meta,
      variantIndex: next,
      error: undefined,
      imagePrompt: variants[next].imagePrompt,
      reasoning: variants[next].reasoning,
      reasoningMs: variants[next].reasoningMs,
    };
    await repo.updateMessage(messageId, { content, status, meta });
    set({
      messages: get().messages.map((m) =>
        m.id === messageId ? { ...m, content, status, meta } : m,
      ),
    });
  },

  branchConversation: async (messageId) => {
    const state = get();
    const { activeSessionId, activeSpaceId, activeCharacterId } = state;
    if (!activeSessionId || !activeSpaceId || !activeCharacterId || state.stream.running) return;

    const all = await repo.listMessages(activeSessionId);
    const index = all.findIndex((m) => m.id === messageId);
    if (index < 0) return;

    const source = state.sessions.find((s) => s.id === activeSessionId);
    // 只带走到这条消息为止的部分：后面的内容留在原会话里
    const sliced = all.slice(0, index + 1);
    const session = await repo.branchSession({
      spaceId: activeSpaceId,
      characterId: activeCharacterId,
      title: branchTitle(source?.title),
      messages: sliced,
    });
    // 档案也跟着分支：分支点之前的版本一起带过去，之后各自演化
    await repo.copyProfiles(activeSessionId, session.id, countRounds(sliced));

    sessionSelectSeq += 1;
    const [sessions, newMessages, profiles] = await Promise.all([
      repo.listSessions(activeCharacterId),
      repo.listMessages(session.id),
      repo.listProfiles(session.id),
    ]);
    set({
      sessions,
      activeSessionId: session.id,
      messages: newMessages,
      profiles,
      drawer: null,
    });
    get().toast({
      title: "已创建分支对话",
      description: "从这里接着聊，原会话不会受影响",
      variant: "success",
    });
  },

  send: async (text) => {
    const state = get();
    const content = text.trim();
    if (!content || !state.activeCharacterId || state.stream.running) return;

    let sessionId = state.activeSessionId;
    const characterId = state.activeCharacterId;
    if (!sessionId) {
      const character = state.characters.find((c) => c.id === characterId);
      const session = character
        ? await createSessionFor(character, state.settings.userName)
        : null;
      if (!session) return;
      sessionId = session.id;
      clearImageQueue();
      sessionSelectSeq += 1;
      const [sessions, messages] = await Promise.all([
        repo.listSessions(characterId),
        repo.listMessages(sessionId),
      ]);
      set({
        activeSessionId: sessionId,
        sessions,
        messages,
        profiles: [],
        images: [],
        imageView: null,
        imageRun: emptyImageRun,
      });
    }

    const userMessage = await repo.appendMessage({ sessionId, role: "user", content });
    const messages = [...get().messages, userMessage];
    set({ messages });

    await get().regenerate(userMessage.id);
  },

  regenerate: async (messageId) => {
    const state = get();
    const { activeSessionId, activeCharacterId } = state;
    if (!activeSessionId || !activeCharacterId || state.stream.running) return;
    const character = state.characters.find((c) => c.id === activeCharacterId);
    const space = state.spaces.find((s) => s.id === character?.spaceId);
    if (!character || !space) return;

    // 内存里的消息已经是最新状态（所有写操作都会同步内存）：
    // 不再为了找一个下标把整张 messages 表重读一遍；找不到时再回退查库
    let messages = state.messages;
    let index = messages.findIndex((m) => m.id === messageId);
    if (index < 0) {
      messages = await repo.listMessages(activeSessionId);
      index = messages.findIndex((m) => m.id === messageId);
      if (index < 0) return;
    }

    // 生成目标：从这条消息开始重新生成，因此先截断它之后（含自身若是 assistant）的内容
    const target = messages[index];
    let history: Message[];
    let input: string;
    /**
     * 重新生成 assistant 回答时沿用原消息的 id / 时间，并把已有版本带走。
     * 这样新回答是「另一版」而不是「另一条消息」，气泡底下才能来回切。
     */
    let carry: { id: string; createdAt: string; variants: MessageVariant[] } | null = null;
    /** 截断后应当留在内存里的消息：本地切片即可，不再整表重读 */
    let keptMessages: Message[];

    if (target.role === "user") {
      history = messages.slice(0, index);
      input = target.content;
      const later = messages[index + 1];
      if (later) {
        await repo.truncateAfter(activeSessionId, target.id);
      }
      keptMessages = messages.slice(0, index + 1);
    } else {
      const prevUser = [...messages.slice(0, index)].reverse().find((m) => m.role === "user");
      if (!prevUser) return;
      const prevIndex = messages.findIndex((m) => m.id === prevUser.id);
      history = messages.slice(0, prevIndex);
      input = prevUser.content;
      carry = {
        id: target.id,
        createdAt: target.createdAt,
        variants: target.meta.variants?.length
          ? target.meta.variants
          : [
              {
                content: target.content,
                createdAt: target.createdAt,
                status: target.status,
                imagePrompt: target.meta.imagePrompt,
                // 这一版的推理也要成为「第 1 版」，否则切回去时思考过程凭空消失
                reasoning: target.meta.reasoning,
                reasoningMs: target.meta.reasoningMs,
              },
            ],
      };
      // 连自身一起删掉，生成完再用同一个 id 写回
      await repo.deleteMessagesFrom(activeSessionId, target.id);
      keptMessages = messages.slice(0, index);
    }

    set({ messages: keptMessages });

    /**
     * 截断 / 重生成之后的图片对齐：
     * - 被截掉的气泡，它名下的图也从内存里摘掉（库里由 pruneImages 收尾）；
     * - 正在重新生成的那条会沿用原 id 写回，它的图（第二维）先留着，等写回后才算有效。
     */
    const kept = new Set(get().messages.map((m) => m.id));
    if (carry) kept.add(carry.id);
    const keptImages = get().images.filter((img) => kept.has(img.messageId));
    const view = get().imageView;
    const viewStillThere = view ? keptImages.some((img) => img.id === view.imageId) : false;
    const lastImage = keptImages[keptImages.length - 1];
    set({
      images: keptImages,
      imageView: viewStillThere
        ? view
        : lastImage
          ? { messageId: lastImage.messageId, imageId: lastImage.id }
          : null,
    });
    if (!carry) void repo.pruneImages(activeSessionId);

    /**
     * 档案跟着聊天记录一起回退。
     * 被重做的那一轮当时整理出来的版本已经过期（它合并的是旧回复 / 旧提问），
     * 所以截到「上一轮」为止：重新生成这一轮、它再聊完时自然会整理出新的一版。
     */
    const roundsLeft = countRounds(get().messages);
    const keepRound = Math.max(0, roundsLeft - 1);
    await repo.trimProfiles(activeSessionId, keepRound);
    // 版本表同样按内存里的副本过滤：刚删掉的那些不用再把整张 profiles 读回来
    const profiles = get().profiles.filter((item) => item.round <= keepRound);
    set({ profiles });

    // 注入哪一版由「已经聊完几轮」决定：回头看旧消息、重新生成，都拿到当时那一版
    const rounds = countRounds(history);
    const snapshot = pickProfile(profiles, rounds);

    // 模型档案在这里就取出来：装配时要按它的「思维链回传」开关决定历史里带不带推理原文
    const model = resolveModelConfig(state.settings);
    const modelName = paramModel(model.params);

    const assembled = assembleContext({
      space,
      character: { ...character, profile: snapshot?.content ?? "" },
      history,
      input,
      userName: state.settings.userName,
      imageEnabled: state.settings.imageEnabled,
      echoReasoning: reasoningPassbackEnabled(model),
    });

    // 空间前置脚本：可改写装配后的消息栈
    let outbound = assembled.messages;
    if (space.script.trim()) {
      const scripted = await runScript(
        space.script,
        {
          messages: assembled.messages,
          input,
          vars: { char: character.name, user: state.settings.userName, input },
          character: {
            name: character.name,
            systemPrompt: character.systemPrompt,
          },
          history: assembled.messages
            .filter((m) => m.role !== "system")
            .map((m) => `${m.role}: ${m.content}`)
            .join("\n"),
        },
        state.settings.scriptTimeoutMs,
      );
      if (!scripted.ok) {
        get().toast({
          title: "前置脚本执行失败，已忽略",
          description: scripted.error,
          variant: "error",
        });
      } else if (scripted.messages?.length) {
        outbound = scripted.messages;
      }
    }

    abortController = new AbortController();
    const startedAt = Date.now();
    const mode: StreamState["mode"] = space.workflow?.enabled ? "workflow" : "chat";

    /**
     * 推理文本单独累积：`set` 是异步的，finish 需要的是这一轮最终的结果。
     * `reasoningMs` 只算「从第一个推理字到正文开始流出」这一段，
     * 用它写成「思考 X 秒」；整轮耗时另有 `durationMs`。
     */
    let reasoning = "";
    let reasoningStartedAt = 0;
    let reasoningEndedAt = 0;
    const reasoningByNode = new Map<string, string>();
    const noteReasoning = (full: string, nodeKey?: string) => {
      if (!full) return;
      if (!reasoningStartedAt) reasoningStartedAt = Date.now();
      reasoning = nodeKey === undefined ? full : [...reasoningByNode.values()].join("\n\n");
    };
    // 正文开始流出：思考阶段到此为止（只在第一次正文增量时记一次）
    const noteReply = () => {
      if (reasoningStartedAt && !reasoningEndedAt) reasoningEndedAt = Date.now();
    };

    set({
      stream: {
        running: true,
        sessionId: activeSessionId,
        buffer: "",
        reasoning: "",
        logs: [],
        startedAt,
        mode,
      },
    });

    /**
     * 流式增量按帧合并：网关可能一秒吐几十个 chunk，store 每个都通知一次所有选择器、
     * React 每个都排一次渲染很浪费。攒到下一帧再写，打字机本来就是按帧揭示的。
     */
    let latestBuffer = "";
    let bufferedBuffer: string | null = null;
    let bufferedReasoning: string | null = null;
    let streamFrame = 0;
    let streamLive = true;

    const flushStreamFrame = () => {
      streamFrame = 0;
      if (!streamLive || (bufferedBuffer === null && bufferedReasoning === null)) return;
      const patch: Partial<StreamState> = {};
      if (bufferedBuffer !== null) {
        patch.buffer = bufferedBuffer;
        bufferedBuffer = null;
      }
      if (bufferedReasoning !== null) {
        patch.reasoning = bufferedReasoning;
        bufferedReasoning = null;
      }
      set((s) => (s.stream.running ? { stream: { ...s.stream, ...patch } } : {}));
    };

    const scheduleStreamFrame = () => {
      if (streamFrame || !streamLive) return;
      streamFrame = requestAnimationFrame(flushStreamFrame);
    };

    const closeStreamFrames = () => {
      streamLive = false;
      if (streamFrame) {
        cancelAnimationFrame(streamFrame);
        streamFrame = 0;
      }
      bufferedBuffer = null;
      bufferedReasoning = null;
    };

    /**
     * 流式途中就抓生图 JSON：提示词一旦完整闭合就把图放出去，
     * 不等整条回复写完 —— 模型后半段还要打的字，跟画图并行跑。
     *
     * 代价是图可能比消息行先落库（新回复这一刻还没有 id）：
     * 所以整轮流式先占定一个 id，`finish` 写回时复用它，
     * 早画出来的图挂在这个 id 上，等消息落库后自然对得上。
     */
    const earlyMessageId = carry?.id ?? uid();
    let earlyPrompt = "";
    let probedLength = 0;
    const maybeEarlyGenerate = (full: string) => {
      if (earlyPrompt || !state.settings.imageEnabled) return;
      // 廉价门槛：没有闭合的 `}` / 围栏就说明 JSON 还没打完，别做全量扫描
      if (full.length < 24 || (!full.includes("}") && !full.includes("```"))) return;
      // 每个 chunk 都解析一次太贵：攒够一小段再看
      if (full.length - probedLength < 16) return;
      probedLength = full.length;
      const probed = extractImagePrompt(full);
      if (!probed.prompt) return;
      earlyPrompt = probed.prompt;
      // 不 await：画图在后台跑，正文继续往下流
      void get().generateImage({ messageId: earlyMessageId, prompt: probed.prompt });
    };

    const finish = async (content: string, status: Message["status"], meta: Message["meta"]) => {
      closeStreamFrames();
      const reasoningText = reasoning.trim();
      const reasoningMs = reasoningStartedAt
        ? Math.max(0, (reasoningEndedAt || Date.now()) - reasoningStartedAt)
        : 0;
      // 只有推理、没有正文也值得留下：思考阶段被停止时，用户至少能看到想到哪一步了
      if (!content && status !== "error" && !reasoningText) {
        set({ stream: emptyStream });
        return;
      }
      /**
       * 生图 JSON 只取一次，正文落库时就把 JSON 摘掉：
       * 提示词进 `meta.imagePrompt` 供画面组件用，`content` 只留台词。
       * 不能只「渲染时隐藏」——那样下一轮装配上下文时整段 JSON 又会喂回模型，
       * 白白占 token，还会让模型学会复读模板。
       */
      const extracted = extractImagePrompt(content);
      const text = status === "error" ? content : extracted.text;
      // 整条回复只有生图 JSON、又抽不出提示词：存下来只是一条空气泡，直接丢掉
      if (!text && !extracted.prompt && status !== "error" && !reasoningText) {
        set({ stream: emptyStream });
        return;
      }
      const nextMeta: Message["meta"] = { ...meta };
      if (extracted.prompt) nextMeta.imagePrompt = extracted.prompt;
      if (reasoningText) {
        nextMeta.reasoning = reasoningText;
        if (reasoningMs) nextMeta.reasoningMs = reasoningMs;
      }
      // 重新生成：新回答作为最新一版追加，历史版本原样保留（同样只存摘干净的正文）
      // 推理文本跟着版本走：切回这一版时，活动流要显示当时那段思考
      const variants = carry
        ? [
            ...carry.variants,
            {
              content: text,
              createdAt: nowIso(),
              status,
              imagePrompt: extracted.prompt,
              ...(reasoningText
                ? { reasoning: reasoningText, reasoningMs: reasoningMs || undefined }
                : {}),
            },
          ]
        : undefined;
      const saved = await repo.appendMessage({
        sessionId: activeSessionId,
        role: "assistant",
        content: text,
        status,
        // 流式途中已经提前生过图的话，消息必须落在那个 id 上，否则图就成了孤儿
        id: carry?.id ?? earlyMessageId,
        createdAt: carry?.createdAt,
        meta: variants ? { ...nextMeta, variants, variantIndex: variants.length - 1 } : nextMeta,
      });
      // 直接把写入结果并进内存，不再整表重读一遍：
      // 长会话里每次回复都 select 全量消息 + 反序列化 meta，纯属白干
      const prev = get().messages;
      const messages = prev.some((m) => m.id === saved.id)
        ? prev.map((m) => (m.id === saved.id ? saved : m))
        : [...prev, saved];
      set({ messages, stream: emptyStream });
      // 先把生图放出去，再刷新会话列表：listSessions 在 PGlite 上要一次查询往返，
      // 挡在生图前面会把「回复结束 → 开始画」的空档硬生生拉长一截。
      // 流式途中已经按同一段提示词开过画的话，这里不再重复下单。
      if (extracted.prompt && extracted.prompt !== earlyPrompt && status !== "error" && get().settings.imageEnabled) {
        // 不 await：图在后台画，聊天不用等
        void get().generateImage({ messageId: saved.id, prompt: extracted.prompt });
      }
      // 重新生成时先删后插，消息行直到这一刻才存在：孤儿图在这里清才安全
      if (carry) void repo.pruneImages(activeSessionId);
      // 会话列表在后台刷新：别让一次 listSessions 往返挡住落定后的收尾
      // 或档案整理；角色已切走时不要把旧角色的会话列表写回来。
      void repo
        .listSessions(activeCharacterId)
        .then((nextSessions) => {
          if (get().activeCharacterId === activeCharacterId) set({ sessions: nextSessions });
        })
        .catch(() => undefined);
      // 踩到整理间隔就整理一版档案：不 await —— 回复已经上屏，别让用户等这一步。
      // 只认 done：中途停下的那半轮不算聊完，别拿它去合并档案
      if (status === "done") void get().runProfile();
    };

    try {
      if (mode === "workflow") {
        const result = await runWorkflow({
          workflow: space.workflow,
          character: {
            name: character.name,
            systemPrompt: character.systemPrompt,
          },
          initialMessages: outbound,
          input,
          userName: state.settings.userName,
          model,
          signal: abortController.signal,
          scriptTimeoutMs: state.settings.scriptTimeoutMs,
          onEvent: (event: WorkflowRunEvent) => {
            if (event.kind === "delta") {
              noteReply();
              latestBuffer = event.message;
              bufferedBuffer = event.message;
              scheduleStreamFrame();
              maybeEarlyGenerate(event.message);
            } else if (event.kind === "reasoning") {
              // 每个模型节点各自一段：后一个节点的推理接在前一段后面，不互相覆盖
              const key = event.nodeId ?? event.nodeTitle ?? "llm";
              reasoningByNode.set(key, event.message);
              noteReasoning(event.message, key);
              bufferedReasoning = reasoning;
              scheduleStreamFrame();
            } else if (event.kind === "log" || event.kind === "error") {
              set((s) => ({
                stream: {
                  ...s.stream,
                  logs: [
                    ...s.stream.logs,
                    {
                      nodeTitle: event.nodeTitle ?? event.message,
                      message: event.message,
                      level: event.level ?? "info",
                    },
                  ],
                },
              }));
            }
          },
        });

        if (result.errors.length) {
          get().toast({ title: "工作流有节点失败", description: result.errors[0], variant: "error" });
        } else if (!result.text && !abortController?.signal.aborted) {
          get().toast({
            title: "工作流没有产生输出",
            description: "检查「输出」节点是否连通，或在编排器里试运行排查。",
            variant: "error",
          });
        }
        const aborted = abortController?.signal.aborted;
        await finish(
          result.text,
          aborted ? "stopped" : result.errors.length && !result.text ? "error" : "done",
          {
            model: modelName,
            durationMs: Date.now() - startedAt,
            viaWorkflow: true,
            logs: result.logs.map((l) => `[${l.nodeTitle}] ${l.message}`),
            error: result.errors[0],
          },
        );
      } else {
        const response = await chatCompletion({
          config: model,
          messages: outbound,
          signal: abortController.signal,
          onDelta: (_delta, full) => {
            noteReply();
            latestBuffer = full;
            bufferedBuffer = full;
            scheduleStreamFrame();
            maybeEarlyGenerate(full);
          },
          onReasoning: (_delta, full) => {
            noteReasoning(full);
            bufferedReasoning = reasoning;
            scheduleStreamFrame();
          },
        });
        await finish(response.content, response.aborted ? "stopped" : "done", {
          model: modelName,
          durationMs: Date.now() - startedAt,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (abortController?.signal.aborted) {
        const partial = latestBuffer;
        await finish(partial, "stopped", { model: modelName, durationMs: Date.now() - startedAt });
      } else {
        await finish(`请求失败：${message}`, "error", {
          model: modelName,
          durationMs: Date.now() - startedAt,
          error: message,
        });
        get().toast({ title: "生成失败", description: message, variant: "error" });
      }
    } finally {
      closeStreamFrames();
      abortController = null;
      set((s) => (s.stream.running ? { stream: emptyStream } : {}));
    }
  },

  editMessage: async (messageId, content) => {
    const state = get();
    const sessionId = state.activeSessionId;
    if (!sessionId) return;
    const target = state.messages.find((m) => m.id === messageId);

    // 角色的回复就地改文案，不重跑模型——改的是已经生成出来的那段话。
    // 当前版本要一起改：meta.variants 里存着正文快照，只改 content 的话，
    // 切到别的版本再切回来，编辑就被旧快照盖掉了。
    if (target?.role === "assistant") {
      // 手改的原文同样要摘掉生图 JSON：否则用户从旧消息里把这行粘回来，
      // 下一轮上下文又把它带上。只在真的抽到提示词时才覆盖，避免把已有提示词冲成空。
      const extracted = extractImagePrompt(content);
      const text = extracted.text;
      const meta: MessageMeta = { ...target.meta, edited: true };
      if (extracted.prompt) meta.imagePrompt = extracted.prompt;
      if (meta.variants?.length) {
        const index = meta.variantIndex ?? meta.variants.length - 1;
        meta.variants = meta.variants.map((variant, i) =>
          i === index ? { ...variant, content: text } : variant,
        );
      }
      await repo.updateMessage(messageId, { content: text, meta });
      // 就地替换这一条，不为一次改名把整段历史重新读一遍
      set({ messages: state.messages.map((m) => (m.id === messageId ? { ...m, content: text, meta } : m)) });
      return;
    }

    await repo.updateMessage(messageId, { content, meta: { edited: true } });
    await repo.truncateAfter(sessionId, messageId);
    // 本地截断并改文案，省掉一次整表重读；随后 regenerate 直接从内存里取目标
    const editedIndex = state.messages.findIndex((m) => m.id === messageId);
    if (editedIndex >= 0) {
      set({
        messages: state.messages.slice(0, editedIndex + 1).map((m) =>
          m.id === messageId ? { ...m, content, meta: { edited: true } } : m,
        ),
      });
    } else {
      set({ messages: await repo.listMessages(sessionId) });
    }
    await get().regenerate(messageId);
  },

  removeMessage: async (messageId) => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    await repo.deleteMessage(messageId);
    // 删掉的气泡，名下的图一起清：否则图库里会留下一堆没有落点的图
    await repo.pruneImages(sessionId);
    const messages = await repo.listMessages(sessionId);
    // 删了消息，尾巴上的档案版本跟着作废：它合并的是已经不在的内容
    await repo.trimProfiles(sessionId, Math.max(0, countRounds(messages) - 1));
    const profiles = await repo.listProfiles(sessionId);
    const images = get().images.filter((img) => messages.some((m) => m.id === img.messageId));
    const view = get().imageView;
    const stillThere = view && images.some((img) => img.id === view.imageId);
    const last = images[images.length - 1];
    set({
      messages,
      profiles,
      images,
      imageView: stillThere ? view : last ? { messageId: last.messageId, imageId: last.id } : null,
    });
  },

  stop: () => {
    abortController?.abort();
    set((s) => ({ stream: { ...s.stream, running: false } }));
  },

  runProfile: async (options) => {
    const state = get();
    const sessionId = state.activeSessionId;
    if (!sessionId || state.profileRun.running) return;
    const character = state.characters.find((c) => c.id === state.activeCharacterId);
    const space = state.spaces.find((s) => s.id === character?.spaceId);
    if (!character || !space) return;

    const config = space.profile;
    const rounds = countRounds(state.messages);
    // 自动触发要同时满足：开关开着、轮数正好踩在间隔上、这一轮还没整理过
    if (!options?.manual) {
      if (!config.enabled || !isProfileDue(rounds, config.every)) return;
      const latest = state.profiles[state.profiles.length - 1];
      if (latest && latest.round >= rounds) return;
    }
    if (rounds <= 0) return;

    // 当前那一版（没有就用角色设定原文）既是合并的起点，也决定了只喂「上次之后」的对话
    const current = pickProfile(state.profiles, rounds);
    const currentText = profileText(character, current);
    const transcript = transcriptOf(
      messagesSinceRound(state.messages, current?.round ?? 0),
      character.name,
      state.settings.userName,
    );

    const outgoing = buildProfileMessages({
      spacePrompt: space.systemPrompt,
      characterName: character.name,
      userName: state.settings.userName,
      currentText,
      transcript,
      instruction: config.instruction,
    });
    const model = profileModelConfig(resolveModelConfig(state.settings));

    set({ profileRun: { running: true, sessionId, error: null } });
    try {
      const response = await chatCompletion({ config: model, messages: outgoing });
      const content = extractProfileText(response.content);
      if (!content) throw new Error("回复里没有取到「角色档案」，这一版先跳过");
      const saved = await repo.appendProfile({ sessionId, round: rounds, content });
      if (get().activeSessionId === sessionId) {
        set((s) => ({
          // 同一轮重复整理时覆盖而不是叠两版
          profiles: [...s.profiles.filter((item) => item.round !== saved.round), saved].sort(
            (a, b) => a.round - b.round,
          ),
          profileRun: emptyProfileRun,
        }));
      } else {
        set({ profileRun: emptyProfileRun });
      }
      get().toast({
        title: `角色档案已更新 · 到第 ${rounds} 轮`,
        description: "随后每轮都按这一版注入；回看更早的消息时仍用当时那一版",
        variant: "success",
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ profileRun: { running: false, sessionId: null, error: message } });
      get().toast({ title: "角色档案整理失败", description: message, variant: "error" });
    }
  },

  exportData: async () => {
    // 防抖窗口里的设置先落库，导出的才是当前看到的这一份
    await flushPendingSettings().catch(() => undefined);
    return repo.exportAll();
  },

  importData: async (data) => {
    // 先让前面还在排队的设置写完成，否则会在导入覆盖之后又写回旧值
    await flushPendingSettings().catch(() => undefined);
    await repo.importAll(data);
    let spaces = await repo.listSpaces();
    const characters = await repo.listCharacters();
    // 备份里的老空间没有生图 JSON 预设，开着图生图就补上
    if (get().settings.imageEnabled) {
      spaces = (await withImageDirective(spaces)) ?? spaces;
    }
    // 备份里的正文可能还带着生图 JSON，导入后强制就地清一遍
    await stripLegacyImageJson(true).catch(() => undefined);
    sessionSelectSeq += 1;
    set({
      spaces,
      characters,
      sessions: [],
      messages: [],
      profiles: [],
      images: [],
      imageView: null,
      imageRun: emptyImageRun,
      profileRun: emptyProfileRun,
      activeSpaceId: null,
      activeCharacterId: null,
      activeSessionId: null,
    });
    const saved = (await repo.loadSettings()) as { app?: Partial<AppSettings> };
    if (saved.app) {
      const settings: AppSettings = normalizeSettings(saved.app);
      set({ settings });
      applyTheme(settings.theme, settings.accent);
    }
    const first = characters.find((c) => c.spaceId === spaces[0]?.id) ?? characters[0];
    if (first) await get().selectCharacter(first.id);
    get().toast({ title: "数据已导入", variant: "success" });
  },

  clearAll: async () => {
    await flushPendingSettings().catch(() => undefined);
    await repo.clearAllData();
    for (const seed of SEED_SPACES) {
      const created = await repo.createSpace(seed.space, seed.characters[0]);
      for (const extra of seed.characters.slice(1)) {
        await repo.createCharacter(created.space.id, extra);
      }
    }
    const spaces = await repo.listSpaces();
    const characters = await repo.listCharacters();
    sessionSelectSeq += 1;
    set({
      spaces,
      characters,
      sessions: [],
      messages: [],
      profiles: [],
      images: [],
      imageView: null,
      imageRun: emptyImageRun,
      profileRun: emptyProfileRun,
      activeSpaceId: null,
      activeCharacterId: null,
      activeSessionId: null,
    });
    const first = characters.find((c) => c.spaceId === spaces[0]?.id) ?? characters[0];
    if (first) await get().selectCharacter(first.id);
    get().toast({ title: "所有数据已重置", variant: "default" });
  },

  toast: (t) => {
    const id = uid("toast");
    set((s) => ({ toasts: [...s.toasts, { id, ...t }] }));
    setTimeout(() => get().dismissToast(id), 3600);
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  refreshStats: () => repo.dbStats(),
}));

/* ------------------------------- 便捷选择器 ------------------------------- */

export function activeSpace(): Space | null {
  const { spaces, activeSpaceId } = useStore.getState();
  return spaces.find((s) => s.id === activeSpaceId) ?? null;
}

export function activeCharacter(): Character | null {
  const { characters, activeCharacterId } = useStore.getState();
  return characters.find((c) => c.id === activeCharacterId) ?? null;
}

export function charactersOfSpace(characters: Character[], spaceId: string | null): Character[] {
  if (!spaceId) return [];
  return characters.filter((c) => c.spaceId === spaceId);
}

export function currentModel(): ModelConfig {
  return resolveModelConfig(useStore.getState().settings);
}

export const streamingMessageId = "streaming-placeholder";
export const isStreaming = (s: StreamState, sessionId: string | null) =>
  s.running && sessionId != null && s.sessionId === sessionId;
export const nowString = nowIso;
