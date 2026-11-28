/**
 * pt.ts — TeleBox 插件：NexusPHP PT 站点助手
 *
 * 基于 NexusPHP API v1（站点版本 >= 1.9.0）
 * 文档：https://s.apifox.cn/43608c09-bab0-4e2e-9a56-77ffa629c8e0/llms.txt
 *
 * 安装（任选其一）：
 *   1. 私聊 bot 发送本 .ts 文件，然后回复该文件发 `tpm i`（TeleBox 会安装到 plugins/）
 *   2. 把本文件放到 TeleBox 的 plugins/ 目录后重启
 *   3. 托管到 GitHub 后：`tpm source add <仓库>` 再 `tpm i pt`
 *
 * 需要：站点 NexusPHP >= 1.9.0 且已开放 API，个人设置里生成 API 令牌
 *
 * 命令：
 *   pt                          帮助
 *   pt cfg                      查看配置
 *   pt cfg url <站点地址>        设置站点根地址
 *   pt cfg token <令牌>          设置 API 令牌（Bearer）
 *   pt cfg test                 测试连通性
 *   pt me                       我的账号详情
 *   pt s <关键词> [选项]         搜索种子
 *   pt d <id>                   种子详情
 *   pt dl <id>                  下载 .torrent 并发回聊天
 *   pt c <id>                   种子评论
 *   pt bm <id> / pt unbm <id>   收藏 / 取消收藏
 *   pt bml [页码]               收藏列表
 *   pt sec                      站点分区列表
 *   pt up <标题> -t <分类ID>     发布种子（回复 .torrent 文件）
 *
 * 搜索选项：
 *   -p N        页码（默认 1）
 *   -n N        每页条数（默认 8，最大 20）
 *   -c ID       分类 ID（见 pt sec）
 *   -sort 字段  排序字段：id|size|seeders|leechers|comments|times_completed
 *               加 - 前缀表示倒序，如 -sort -seeders
 *   简写        -seeders / -size / -id … 等价于 -sort 该字段（倒序）
 *   -dead N     0 全部 / 1 活种 / 2 死种（默认取配置）
 *   -bm N       1 仅收藏 / 2 仅未收藏
 *   -sec 名称   访问特别分区，如 -sec special
 */

import { Plugin, type PanelSettingField, type PanelSettingsAdapter } from "@utils/pluginBase";
import { Api } from "teleproto";
import { getGlobalClient } from "@utils/runtimeManager";
import { getPrefixes } from "@utils/pluginManager";
import { createDirectoryInAssets, createDirectoryInTemp } from "@utils/pathHelpers";
import { htmlEscape as esc } from "@utils/htmlEscape";
import axios, { type AxiosInstance } from "axios";
import * as fs from "fs";
import * as path from "path";

const prefixes = getPrefixes();
const mainPrefix = prefixes[0] || ".";
const PLUGIN_NAME = "pt";
const MAX_ITEMS = 20;
const MAX_TEXT = 3600;
const SORTS = ["id", "size", "seeders", "leechers", "comments", "times_completed"];

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

/** 单个站点 */
interface PtSite {
  /** 别名，命令里用它指站点（chd:218），必须唯一 */
  name: string;
  baseUrl: string;
  token: string;
  /** 关掉后 .pt me 聚合时跳过，但站点配置保留 */
  enabled: boolean;
}

interface PtConfig {
  sites: PtSite[];
  /** 不写 -site / 别名前缀时用哪个站 */
  defaultSite: string;
  perPage: number;
  deadFilter: number;
}

const DEFAULT_CONFIG: PtConfig = {
  sites: [],
  defaultSite: "",
  perPage: 8,
  deadFilter: 1,
};

/** 别名只允许字母数字下划线连字符，避免和命令、flag 打架 */
const SITE_NAME_RE = /^[a-zA-Z0-9_-]{1,24}$/;

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function trimBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

class ConfigStore {
  private readonly file = path.join(createDirectoryInAssets(PLUGIN_NAME), "pt_config.json");
  private data: PtConfig = this.load();

  private load(): PtConfig {
    try {
      if (!fs.existsSync(this.file)) return { ...DEFAULT_CONFIG, sites: [] };
      const raw = JSON.parse(fs.readFileSync(this.file, "utf-8"));

      // 兼容老版本扁平配置：baseUrl/token 直接升级成 sites[0]
      let sites: PtSite[] = [];
      if (Array.isArray(raw.sites)) {
        sites = raw.sites
          .filter((s: any) => s && typeof s.baseUrl === "string" && s.baseUrl.trim())
          .map((s: any) => ({
            name: String(s.name ?? "").trim(),
            baseUrl: trimBase(String(s.baseUrl)),
            token: typeof s.token === "string" ? s.token.trim() : "",
            enabled: s.enabled !== false,
          }))
          .filter((s: PtSite) => SITE_NAME_RE.test(s.name));
      } else if (typeof raw.baseUrl === "string" && raw.baseUrl.trim()) {
        sites = [
          {
            name: guessSiteName(raw.baseUrl) || "default",
            baseUrl: trimBase(raw.baseUrl),
            token: typeof raw.token === "string" ? raw.token.trim() : "",
            enabled: true,
          },
        ];
      }

      const defaultSite =
        typeof raw.defaultSite === "string" && sites.some((s) => s.name === raw.defaultSite)
          ? raw.defaultSite
          : sites[0]?.name ?? "";

      return {
        sites,
        defaultSite,
        perPage: clamp(Number(raw.perPage) || DEFAULT_CONFIG.perPage, 1, MAX_ITEMS),
        deadFilter: [0, 1, 2].includes(Number(raw.deadFilter)) ? Number(raw.deadFilter) : 1,
      };
    } catch (e) {
      console.error("[pt] 配置读取失败:", e);
      return { ...DEFAULT_CONFIG, sites: [] };
    }
  }

  get(): PtConfig {
    return this.data;
  }

  /** 只改全局项（perPage/deadFilter/defaultSite） */
  save(patch: Partial<Omit<PtConfig, "sites">>): void {
    this.data = { ...this.data, ...patch };
    this.flush();
  }

  /** 整表覆盖站点列表，顺带修正 defaultSite 失效的情况 */
  saveSites(sites: PtSite[]): void {
    this.data.sites = sites;
    if (!sites.some((s) => s.name === this.data.defaultSite)) {
      this.data.defaultSite = sites[0]?.name ?? "";
    }
    this.flush();
  }

  private flush(): void {
    try {
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), "utf-8");
    } catch (e) {
      console.error("[pt] 配置保存失败:", e);
    }
  }

  get ready(): boolean {
    return this.data.sites.some((s) => s.token);
  }

  find(name: string): PtSite | undefined {
    const n = String(name ?? "").trim().toLowerCase();
    return this.data.sites.find((s) => s.name.toLowerCase() === n);
  }

  /** 实际生效的站点：显式指定优先，否则用默认站 */
  pick(name?: string): PtSite | undefined {
    if (name) {
      const hit = this.find(name);
      if (!hit) throw new PtApiError(`没有名为 <code>${esc(name)}</code> 的站点，用 ${mainPrefix}pt site ls 查看`);
      return hit;
    }
    return this.find(this.data.defaultSite) ?? this.data.sites[0];
  }
}

/** 从域名猜别名：pt.hellohk.me → hellohk */
function guessSiteName(url: string): string {
  try {
    const host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname;
    const parts = host.split(".").filter(Boolean);
    // 去掉 www / pt / tracker 这类前缀，取倒数第二段
    const skip = new Set(["www", "pt", "tracker", "bt", "api"]);
    const cand = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
    if (cand && !skip.has(cand.toLowerCase())) return cand;
    return parts[0] ?? "";
  } catch {
    return "";
  }
}

const cfg = new ConfigStore();

/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */

/** 手工拼 query，避免 axios 把 filter[title] 的方括号转义成非法形式 */
function qs(params: Record<string, string | number | undefined | null>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    parts.push(`${k}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join("&")}` : "";
}

function clip(s: string, n: number): string {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 剥掉站点返回里的 HTML 片段（share_ratio 等字段会带 <font color=...>） */
function stripTags(v: unknown): string {
  return String(v ?? "").replace(/<[^>]*>/g, "").trim();
}

/** 按行裁剪到 Telegram 单条消息长度内 */
function limitText(lines: string[], max = MAX_TEXT): string {
  let out = "";
  for (const line of lines) {
    if (out.length + line.length + 1 > max) {
      out += "\n…（内容过长已截断）";
      break;
    }
    out += (out ? "\n" : "") + line;
  }
  return out;
}

/** NexusPHP sp_state → 促销文案（promotion_info 缺失时的兜底） */
const PROMO_MAP: Record<number, string> = {
  2: "🆓 免费",
  3: "2x 上传",
  4: "🆓 免费 + 2x",
  5: "50% 下载",
  6: "50% 下载 + 2x",
  7: "30% 下载",
};

function promoTag(t: any): string {
  const info = t?.promotion_info;
  if (info && info.text) {
    const text = String(info.text);
    // 普通种子不打促销标记，否则每条都挂个【Normal】纯噪音
    if (/^normal$/i.test(text)) return "";
    const up = Number(info.up_multiplier) || 1;
    const down = Number(info.down_multiplier);
    const extra: string[] = [];
    // 站点的 text 本身可能已含倍数（"2X"），避免拼成 "2X 2x"
    if (up > 1 && !new RegExp(`${up}\\s*[xX]`).test(text)) extra.push(`${up}x`);
    if (down === 0 && !/免费|free/i.test(text)) extra.push("免费");
    else if (down > 0 && down < 1) extra.push(`${Math.round(down * 100)}%`);
    return `【${esc(text)}${extra.length ? " " + extra.join(" ") : ""}】`;
  }
  const state = num(t?.sp_state_real ?? t?.sp_state ?? 1);
  return PROMO_MAP[state] ? `【${PROMO_MAP[state]}】` : "";
}

/* ------------------------------------------------------------------ */
/* API 客户端                                                          */
/* ------------------------------------------------------------------ */

class PtApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "PtApiError";
  }
}

class PtApi {
  private readonly http: AxiosInstance;

  constructor(private readonly baseUrl: string, private readonly token: string) {
    this.http = axios.create({
      baseURL: trimBase(baseUrl),
      timeout: 20000,
      maxRedirects: 3,
      // 注意：不设置 Content-Type，FormData 请求交给 axios 自动加 boundary
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "TeleBox-NexusPHP-Plugin/1.0",
      },
      validateStatus: () => true,
    });
  }

  private describe(status: number, body: any): string {
    const msg = body && typeof body === "object" ? body.msg : undefined;
    if (status === 401) return "认证失败（401）：令牌无效或已过期";
    if (status === 403) return "无权限（403）：该令牌缺少对应权限或等级不足";
    if (status === 404) return "种子/资源不存在（404）：检查 ID 是否正确，或站点未开启 API";
    if (status === 422) return `参数错误（422）${msg ? `：${msg}` : ""}`;
    if (status === 429) return "请求过于频繁（429），稍后再试";
    if (msg) return `${msg}（HTTP ${status}）`;
    return `HTTP ${status}`;
  }

  private unwrap(body: any, status: number): { data: any; meta: any; links: any } {
    if (status < 200 || status >= 300) throw new PtApiError(this.describe(status, body), status);
    if (!body || typeof body !== "object") {
      throw new PtApiError("站点返回了非 JSON 数据，检查地址是否正确（是否少了 /api 或指向了首页）");
    }
    if (body.ret !== 0) {
      throw new PtApiError(body.msg ? String(body.msg) : `接口返回 ret=${body.ret}`, status);
    }
    const payload = body.data ?? {};
    return { data: payload.data, meta: payload.meta, links: payload.links };
  }

  async get(pathname: string, params: Record<string, string | number | undefined> = {}): Promise<any> {
    let res;
    try {
      res = await this.http.get(`${pathname}${qs(params)}`);
    } catch (e: any) {
      throw new PtApiError(this.networkError(e));
    }
    return this.unwrap(res.data, res.status);
  }

  /** multipart 表单 POST（收藏等） */
  async postForm(pathname: string, form: Record<string, string | number>): Promise<any> {
    const fd = new FormData();
    for (const [k, v] of Object.entries(form)) fd.append(k, String(v));
    let res;
    try {
      res = await this.http.post(pathname, fd);
    } catch (e: any) {
      throw new PtApiError(this.networkError(e));
    }
    return this.unwrap(res.data, res.status);
  }

  /** 发布种子：multipart + 二进制文件 */
  async upload(pathname: string, form: Record<string, string | number>, fileName: string, buf: Buffer): Promise<any> {
    const fd = new FormData();
    for (const [k, v] of Object.entries(form)) fd.append(k, String(v));
    fd.append("file", new Blob([new Uint8Array(buf)]), fileName);
    let res;
    try {
      res = await this.http.post(pathname, fd, { timeout: 120000 });
    } catch (e: any) {
      throw new PtApiError(this.networkError(e));
    }
    return this.unwrap(res.data, res.status);
  }

  /** 下载二进制（.torrent） */
  async download(url: string): Promise<Buffer> {
    const base = trimBase(this.baseUrl);
    const absolute = /^https?:\/\//i.test(url) ? url : `${base}${url.startsWith("/") ? "" : "/"}${url}`;
    try {
      const res = await axios.get(absolute, {
        responseType: "arraybuffer",
        timeout: 30000,
        maxRedirects: 5,
        headers: {
          Authorization: `Bearer ${this.token}`,
          "User-Agent": "TeleBox-NexusPHP-Plugin/1.0",
          Accept: "*/*",
        },
        validateStatus: () => true,
      });
      if (res.status < 200 || res.status >= 300) throw new PtApiError(`下载失败（HTTP ${res.status}）`, res.status);
      const buf = Buffer.from(res.data);
      if (!buf.length) throw new PtApiError("下载到的文件为空");
      // bencode 的 torrent 必以 'd' 开头；否则多半是登录页/错误页
      if (buf[0] !== 0x64) {
        const head = buf.subarray(0, 300).toString("utf-8");
        if (/<html|<!doctype/i.test(head)) {
          throw new PtApiError("下载链接返回了网页而不是种子，可能 download_url 已过期或需要登录");
        }
        throw new PtApiError("返回内容不是合法的 .torrent 文件");
      }
      return buf;
    } catch (e: any) {
      if (e instanceof PtApiError) throw e;
      throw new PtApiError(this.networkError(e));
    }
  }

  private networkError(e: any): string {
    const s = String(e?.message || e);
    if (s.includes("ENOTFOUND") || s.includes("getaddrinfo")) return "域名解析失败，检查站点地址与网络";
    if (s.includes("ECONNREFUSED")) return "连接被拒绝，站点可能未启动或端口不对";
    if (s.includes("timeout") || s.includes("TIMEOUT")) return "请求超时，站点响应过慢";
    if (s.includes("CERT") || s.includes("certificate")) return "HTTPS 证书错误，确认站点证书有效";
    return s;
  }
}

function api(site?: PtSite): PtApi {
  const s = site ?? cfg.pick();
  if (!s) {
    throw new PtApiError(`尚未添加站点，先执行 <code>${mainPrefix}pt site add &lt;别名&gt; &lt;地址&gt; &lt;令牌&gt;</code>`);
  }
  if (!s.token) {
    throw new PtApiError(`站点 <code>${esc(s.name)}</code> 还没配令牌，先执行 <code>${mainPrefix}pt site token ${esc(s.name)} &lt;令牌&gt;</code>`);
  }
  return new PtApi(s.baseUrl, s.token);
}

/* ------------------------------------------------------------------ */
/* 参数解析                                                            */
/* ------------------------------------------------------------------ */

interface Parsed {
  sub: string;
  words: string[];
  flags: Record<string, string>;
}

/** 需要取下一个 token 作值的选项 */
const VALUE_FLAGS = new Set([
  "p", "page", "c", "cat", "n", "num", "dead", "bm", "sec", "site",
  // 发布相关
  "t", "type", "d", "descr", "sub", "small", "tags",
  "source", "medium", "codec", "audio", "audiocodec", "standard", "processing", "team",
]);

/**
 * 解析站点与种子 ID。
 * 支持 `chd:218` 复合写法（推荐，复制翻页命令不会丢上下文）和 `-site chd`。
 */
function resolveSiteId(
  words: string[],
  flags: Record<string, string>
): { site: PtSite | undefined; id: number | null; raw: string } {
  const raw = words.join(" ").trim();
  let siteName = flags.site ? String(flags.site) : "";
  let idText = raw;

  // chd:218 / chd：218
  const m = raw.match(/^([a-zA-Z0-9_-]{1,24})\s*[:：]\s*(.+)$/);
  if (m) {
    siteName = m[1];
    idText = m[2];
  }

  const site = siteName ? cfg.pick(siteName) : cfg.pick();
  return { site, id: extractId(idText), raw: idText };
}

function parseCommand(text: string): Parsed {
  const tokens = (text || "").trim().split(/\s+/).filter(Boolean);
  const body = tokens.slice(1);
  const sub = (body.shift() || "").toLowerCase();
  const words: string[] = [];
  const flags: Record<string, string> = {};

  for (let i = 0; i < body.length; i++) {
    const tok = body[i];
    if (tok.length > 1 && tok.startsWith("-") && !/^-\d/.test(tok)) {
      const key = tok.replace(/^-+/, "").toLowerCase();
      const next = body[i + 1];

      if (key === "sort" || key === "sorts") {
        // -sort -seeders / -sort seeders 都要能吃
        if (next !== undefined) {
          flags.sort = next.replace(/^-+/, "");
          flags.sortDesc = next.startsWith("-") ? "1" : "0";
          i++;
        }
        continue;
      }
      if (SORTS.includes(key)) {
        // 简写：-seeders 等价 -sort -seeders
        flags.sort = key;
        flags.sortDesc = "1";
        continue;
      }
      if (VALUE_FLAGS.has(key) && next !== undefined) {
        flags[key] = next;
        i++;
        continue;
      }
      flags[key] = "1";
      continue;
    }
    words.push(tok);
  }
  return { sub, words, flags };
}

function pickNum(flags: Record<string, string>, keys: string[], fallback: number, min: number, max: number): number {
  for (const k of keys) {
    if (flags[k] !== undefined) {
      const n = Number(flags[k]);
      if (Number.isFinite(n)) return clamp(Math.trunc(n), min, max);
    }
  }
  return fallback;
}

/** 从任意文本里抠种子 ID：/detail/123、id=123、#123、纯数字 */
function extractId(text: string): number | null {
  const patterns = [/detail\/(\d+)/i, /[?&]id=(\d+)/i, /#(\d{1,9})\b/, /\b(\d{1,9})\b/];
  for (const re of patterns) {
    const m = String(text).match(re);
    if (m) {
      const n = Number(m[1]);
      if (n > 0) return n;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */

function renderList(items: any[], meta: any, head: string, pageCmd: string, note = ""): string {
  const lines: string[] = [head];
  if (note) lines.push(`<i>${note}</i>`);
  items.forEach((t, i) => {
    lines.push("");
    lines.push(`<b>${i + 1}. ${esc(clip(String(t.name ?? ""), 90))}</b> ${promoTag(t)}${num(t.hr) === 1 ? " ⚠️HR" : ""}`);
    if (t.small_descr) lines.push(`     ${esc(clip(String(t.small_descr), 60))}`);
    lines.push(
      `     ${esc(String(t.size_human ?? ""))} · 🌱${num(t.seeders)} · 💧${num(t.leechers)} · ✅${num(
        t.times_completed
      )} · 🆔 <code>${num(t.id)}</code>`
    );
  });

  if (meta) {
    const cur = num(meta.current_page);
    const last = num(meta.last_page);
    lines.push("");
    lines.push(`📄 第 ${cur}/${last} 页 · 站点共 ${num(meta.total)} 条${note ? " · 已过滤死种" : ""}`);
    if (cur < last) lines.push(`➡️ 下一页：<code>${pageCmd} -p ${cur + 1}</code>`);
    if (cur > 1) lines.push(`⬅️ 上一页：<code>${pageCmd} -p ${cur - 1}</code>`);
  }
  return limitText(lines);
}

function renderDetail(t: any, siteName?: string): string {
  const lines: string[] = [];
  const pref = siteName ? `${siteName}:` : "";
  lines.push(`🎬 <b>${esc(clip(String(t.name ?? ""), 120))}</b> ${promoTag(t)}`);
  if (t.small_descr) lines.push(`<i>${esc(clip(String(t.small_descr), 160))}</i>`);
  lines.push("");
  const cat = t.category_info?.name ?? t.category ?? "-";
  lines.push(`🆔 <code>${pref}${num(t.id)}</code> · 📁 ${esc(String(cat))} · 💾 ${esc(String(t.size_human ?? "-"))}`);
  lines.push(`🌱 做种 ${num(t.seeders)} · 💧 下载 ${num(t.leechers)} · ✅ 完成 ${num(t.times_completed)}`);
  if (t.added_human) lines.push(`🕒 发布于 ${esc(String(t.added_human))}`);
  if (t.user?.username) lines.push(`👤 发布者 ${esc(String(t.user.username))}`);
  if (num(t.hr) === 1) lines.push("⚠️ <b>H&amp;R 种子</b>，注意保种要求");
  // pos_state 真实取值（NexusPHP Torrent 常量）：
  //   normal=普通 · sticky=一级置顶 · r_sticky=二级置顶
  const POS_LABEL: Record<string, string> = { sticky: "一级置顶", r_sticky: "二级置顶" };
  if (t.pos_state && String(t.pos_state) !== "normal") {
    const ps = String(t.pos_state);
    lines.push(`📌 ${esc(POS_LABEL[ps] ?? ps)}`);
  }
  // pick_type：normal / hot / recommended / classic
  const PICK_LABEL: Record<string, string> = { hot: "热门", recommended: "推荐", classic: "经典" };
  if (t.pick_type && String(t.pick_type) !== "normal") {
    const pk = String(t.pick_type);
    lines.push(`⭐ 标记：${esc(PICK_LABEL[pk] ?? pk)}`);
  }
  if (Array.isArray(t.tags) && t.tags.length) {
    const names = t.tags.map((x: any) => String(x?.name ?? x)).filter(Boolean).slice(0, 12);
    if (names.length) lines.push(`🏷️ ${esc(names.join(" / "))}`);
  }
  if (t.has_bookmarked !== undefined) lines.push(t.has_bookmarked ? "⭐ 已收藏" : "☆ 未收藏");
  if (t.hash) lines.push(`#️⃣ <code>${esc(clip(String(t.hash), 64))}</code>`);
  lines.push("");
  lines.push(
    `💡 <code>${mainPrefix}pt dl ${pref}${num(t.id)}</code> 下载 · <code>${mainPrefix}pt c ${pref}${num(
      t.id
    )}</code> 评论 · <code>${mainPrefix}pt bm ${pref}${num(t.id)}</code> 收藏`
  );
  return limitText(lines);
}

function renderProfile(u: any): string {
  const lines: string[] = [`👤 <b>${esc(String(u.username ?? "未知用户"))}</b>（${esc(String(u.class_text ?? "-"))}）`];
  lines.push("");
  lines.push(`📤 上传：${esc(String(u.uploaded_text ?? "-"))}`);
  lines.push(`📥 下载：${esc(String(u.downloaded_text ?? "-"))}`);
  // share_ratio 可能带 <font color=...> 包裹，直接塞进 HTML 消息会解析失败
  lines.push(`⚖️ 分享率：${esc(stripTags(u.share_ratio) || "-")}`);
  lines.push(`💎 魔力值：${esc(String(u.bonus_human ?? u.bonus ?? "-"))}`);
  if (u.seed_points_human !== undefined) lines.push(`🌱 做种积分：${esc(String(u.seed_points_human))}`);
  if (u.seed_bonus_per_hour_human) lines.push(`⏱️ 时魔：${esc(String(u.seed_bonus_per_hour_human))}`);
  if (u.seedtime_text) lines.push(`🕒 做种时长：${esc(String(u.seedtime_text))}`);
  if (u.leechtime_text) lines.push(`⏳ 下载时长：${esc(String(u.leechtime_text))}`);
  if (u.last_access_human) lines.push(`📅 最后访问：${esc(String(u.last_access_human))}`);
  // 做种/下载中数量：不同版本字段位置不同，取到才显示，绝不编造
  const sl = u.seeding_leeching_data;
  const seedingN = sl?.seeding ?? sl?.seeding_count ?? u.seeding;
  const leechingN = sl?.leeching ?? sl?.leeching_count ?? u.leeching;
  if (seedingN !== null && seedingN !== undefined) {
    lines.push(`📊 当前做种 ${esc(String(seedingN))} / 下载中 ${esc(String(leechingN ?? "-"))}`);
  }
  return limitText(lines);
}

/* ------------------------------------------------------------------ */
/* 命令实现                                                            */
/* ------------------------------------------------------------------ */

async function safeEdit(msg: Api.Message, text: string): Promise<void> {
  try {
    await msg.edit({ text, parseMode: "html", linkPreview: false });
  } catch {
    try {
      await msg.client?.sendMessage(msg.peerId, { message: text, parseMode: "html", linkPreview: false });
    } catch (e) {
      console.error("[pt] 消息发送失败:", e);
    }
  }
}

const HELP = () => `🧭 <b>NexusPHP PT 助手</b>

<b>站点管理</b>
• <code>${mainPrefix}pt site add &lt;别名&gt; &lt;地址&gt; &lt;令牌&gt;</code>
• <code>${mainPrefix}pt site ls</code> 站点列表
• <code>${mainPrefix}pt site rm &lt;别名&gt;</code> 删除
• <code>${mainPrefix}pt site default &lt;别名&gt;</code> 设为默认
• <code>${mainPrefix}pt site test [别名]</code> 测试连通性
• <code>${mainPrefix}pt site on|off &lt;别名&gt;</code> 启用/禁用

<b>查询</b>
• <code>${mainPrefix}pt me</code> 我的账号（多站时自动聚合）
• <code>${mainPrefix}pt s &lt;关键词&gt;</code> 搜索种子
• <code>${mainPrefix}pt d &lt;id&gt;</code> 种子详情
• <code>${mainPrefix}pt c &lt;id&gt;</code> 种子评论
• <code>${mainPrefix}pt sec</code> 分区与分类 ID

<b>下载与收藏</b>
• <code>${mainPrefix}pt dl &lt;id&gt;</code> 下载种子文件
• <code>${mainPrefix}pt bm &lt;id&gt;</code> 收藏 · <code>${mainPrefix}pt unbm &lt;id&gt;</code> 取消
• <code>${mainPrefix}pt bml</code> 收藏列表
• <code>${mainPrefix}pt up &lt;标题&gt; -t &lt;分类ID&gt;</code> 发布种子（回复 .torrent 文件）

<b>多站</b>
• <code>${mainPrefix}pt d chd:218</code> 指定站点（推荐，复制不走丢）
• <code>${mainPrefix}pt s 沙丘 -site chd</code> 也可用 -site

<b>搜索选项</b>
• <code>-p 2</code> 页码 · <code>-n 10</code> 每页条数
• <code>-c 401</code> 分类 ID
• <code>-sort -seeders</code> 按做种数倒序（也可简写 <code>-seeders</code>）
• <code>-dead 0</code> 含死种 · <code>-bm 1</code> 仅收藏
• <code>-sec special</code> 访问特别分区

<b>发布选项</b>
• <code>-d 简介</code> 描述 · <code>-sub 副标题</code>
• <code>-source/-medium/-codec/-audio/-team</code> 二级分类
• <code>-tags a,b</code> 标签 ID · <code>-anon</code> 匿名

<b>全局设置</b>
• <code>${mainPrefix}pt cfg perpage 10</code> 每页条数
• <code>${mainPrefix}pt cfg dead 0|1|2</code> 死种过滤

<b>示例</b>
<code>${mainPrefix}pt site add hellohk https://pt.hellohk.me token</code>
<code>${mainPrefix}pt s 沙丘 -sort -seeders -n 5</code>
<code>${mainPrefix}pt d 12345</code> · <code>${mainPrefix}pt d chd:12345</code>`;

/** 并发测试一组站点，返回可读结果行 */
async function testSites(sites: PtSite[]): Promise<string[]> {
  const rows = await Promise.all(
    sites.map(async (s) => {
      const t0 = Date.now();
      try {
        const { data } = await api(s).get("/api/v1/sections");
        const cost = Date.now() - t0;
        const count = Array.isArray(data) ? data.length : 0;
        return `✅ <b>${esc(s.name)}</b> · ${cost}ms · ${count} 个分区`;
      } catch (e: any) {
        const m = e instanceof PtApiError ? e.message : e?.message || String(e);
        return `❌ <b>${esc(s.name)}</b> · ${esc(clip(stripTags(m), 140))}`;
      }
    })
  );
  return rows;
}

async function handleSite(msg: Api.Message, words: string[], flags: Record<string, string>): Promise<void> {
  const action = (words[0] || "").toLowerCase();
  const rest = words.slice(1);
  const c = cfg.get();

  // 列表
  if (!action || action === "ls" || action === "list") {
    if (!c.sites.length) {
      await safeEdit(
        msg,
        `📭 还没有添加站点\n\n添加：<code>${mainPrefix}pt site add &lt;别名&gt; &lt;地址&gt; &lt;令牌&gt;</code>\n` +
          `例如：<code>${mainPrefix}pt site add hellohk https://pt.hellohk.me your_token</code>`
      );
      return;
    }
    const lines = [`🏠 <b>站点列表</b>（${c.sites.length} 个）`];
    for (const s of c.sites) {
      const isDefault = s.name === c.defaultSite;
      const marks = [isDefault ? "默认" : "", s.enabled ? "" : "已禁用"].filter(Boolean).join(" ");
      lines.push("");
      lines.push(`${isDefault ? "⭐" : "•"} <b>${esc(s.name)}</b>${marks ? ` · ${marks}` : ""}`);
      lines.push(`  🌐 ${esc(s.baseUrl)}`);
      lines.push(`  🔑 ${s.token ? esc(`${s.token.slice(0, 4)}…${s.token.slice(-4)}`) : "未设置"}`);
    }
    lines.push("");
    lines.push(`💡 <code>${mainPrefix}pt site test</code> 测试全部 · <code>${mainPrefix}pt site rm &lt;别名&gt;</code> 删除`);
    await safeEdit(msg, limitText(lines));
    return;
  }

  // 添加
  if (action === "add") {
    const [name, url, ...tokenParts] = rest;
    if (!name || !url) {
      await safeEdit(
        msg,
        `❌ 用法：<code>${mainPrefix}pt site add &lt;别名&gt; &lt;地址&gt; &lt;令牌&gt;</code>\n\n` +
          `别名用来在命令里指站点，例如 <code>chd:218</code>，只能字母数字下划线连字符`
      );
      return;
    }
    if (!SITE_NAME_RE.test(name)) {
      await safeEdit(msg, "❌ 别名只能包含字母、数字、下划线、连字符，长度 1-24");
      return;
    }
    if (cfg.find(name)) {
      await safeEdit(msg, `❌ 别名 <b>${esc(name)}</b> 已存在。改令牌用 <code>${mainPrefix}pt site token ${esc(name)} &lt;令牌&gt;</code>`);
      return;
    }
    if (!/^https?:\/\//i.test(url)) {
      await safeEdit(msg, "❌ 地址必须以 http:// 或 https:// 开头");
      return;
    }
    const token = tokenParts.join(" ").trim();
    const sites = [...c.sites, { name, baseUrl: trimBase(url), token, enabled: true }];
    cfg.saveSites(sites);
    if (!c.defaultSite) cfg.save({ defaultSite: name });

    const lines = [`✅ 已添加站点 <b>${esc(name)}</b>`, `🌐 ${esc(trimBase(url))}`];
    if (token) {
      const site = cfg.find(name)!;
      const rows = await testSites([site]);
      const isDefault = cfg.get().defaultSite === name;
      lines.push("", ...rows);
      lines.push("", isDefault ? "⭐ 已设为默认站" : `💡 设为默认：<code>${mainPrefix}pt site default ${esc(name)}</code>`);
    } else {
      lines.push("", `⚠️ 没给令牌，补上：<code>${mainPrefix}pt site token ${esc(name)} &lt;令牌&gt;</code>`);
    }
    await safeEdit(msg, limitText(lines));
    return;
  }

  // 删除
  if (action === "rm" || action === "del" || action === "remove") {
    const name = rest[0];
    if (!name) {
      await safeEdit(msg, `❌ 用法：<code>${mainPrefix}pt site rm &lt;别名&gt;</code>`);
      return;
    }
    if (!cfg.find(name)) {
      await safeEdit(msg, `❌ 没有名为 <b>${esc(name)}</b> 的站点`);
      return;
    }
    cfg.saveSites(c.sites.filter((s) => s.name.toLowerCase() !== name.toLowerCase()));
    await safeEdit(msg, `🗑️ 已删除站点 <b>${esc(name)}</b>${cfg.get().defaultSite ? `\n默认站现在是 <b>${esc(cfg.get().defaultSite)}</b>` : ""}`);
    return;
  }

  // 改令牌
  if (action === "token" || action === "key") {
    const [name, ...tokenParts] = rest;
    const token = tokenParts.join(" ").trim();
    if (!name || !token) {
      await safeEdit(msg, `❌ 用法：<code>${mainPrefix}pt site token &lt;别名&gt; &lt;令牌&gt;</code>`);
      return;
    }
    const hit = cfg.find(name);
    if (!hit) {
      await safeEdit(msg, `❌ 没有名为 <b>${esc(name)}</b> 的站点`);
      return;
    }
    cfg.saveSites(c.sites.map((s) => (s.name === hit.name ? { ...s, token } : s)));
    await safeEdit(msg, `✅ <b>${esc(hit.name)}</b> 令牌已更新（${esc(token.slice(0, 4))}…）\n\n验证：<code>${mainPrefix}pt site test ${esc(hit.name)}</code>`);
    return;
  }

  // 改地址
  if (action === "url") {
    const [name, url] = rest;
    if (!name || !url) {
      await safeEdit(msg, `❌ 用法：<code>${mainPrefix}pt site url &lt;别名&gt; &lt;地址&gt;</code>`);
      return;
    }
    const hit = cfg.find(name);
    if (!hit) {
      await safeEdit(msg, `❌ 没有名为 <b>${esc(name)}</b> 的站点`);
      return;
    }
    if (!/^https?:\/\//i.test(url)) {
      await safeEdit(msg, "❌ 地址必须以 http:// 或 https:// 开头");
      return;
    }
    cfg.saveSites(c.sites.map((s) => (s.name === hit.name ? { ...s, baseUrl: trimBase(url) } : s)));
    await safeEdit(msg, `✅ <b>${esc(hit.name)}</b> 地址已改为 ${esc(trimBase(url))}`);
    return;
  }

  // 设默认
  if (action === "default" || action === "use") {
    const name = rest[0];
    if (!name) {
      await safeEdit(msg, `❌ 用法：<code>${mainPrefix}pt site default &lt;别名&gt;</code>\n当前默认：<b>${esc(c.defaultSite || "无")}</b>`);
      return;
    }
    const hit = cfg.find(name);
    if (!hit) {
      await safeEdit(msg, `❌ 没有名为 <b>${esc(name)}</b> 的站点`);
      return;
    }
    cfg.save({ defaultSite: hit.name });
    await safeEdit(msg, `⭐ 默认站已设为 <b>${esc(hit.name)}</b>\n\n不带 <code>-site</code> 的命令都会走这个站`);
    return;
  }

  // 启用/禁用
  if (action === "on" || action === "off" || action === "enable" || action === "disable") {
    const name = rest[0];
    const enable = action === "on" || action === "enable";
    if (!name) {
      await safeEdit(msg, `❌ 用法：<code>${mainPrefix}pt site ${enable ? "on" : "off"} &lt;别名&gt;</code>`);
      return;
    }
    const hit = cfg.find(name);
    if (!hit) {
      await safeEdit(msg, `❌ 没有名为 <b>${esc(name)}</b> 的站点`);
      return;
    }
    cfg.saveSites(c.sites.map((s) => (s.name === hit.name ? { ...s, enabled: enable } : s)));
    await safeEdit(msg, `${enable ? "▶️" : "⏸️"} <b>${esc(hit.name)}</b> 已${enable ? "启用" : "禁用"}`);
    return;
  }

  // 测试
  if (action === "test") {
    const name = rest[0];
    const targets = name ? [cfg.pick(name)!] : c.sites;
    if (!targets.length) {
      await safeEdit(msg, "📭 还没有添加站点");
      return;
    }
    await safeEdit(msg, `🔍 正在测试 ${targets.length} 个站点…`);
    const rows = await testSites(targets);
    await safeEdit(msg, ["🔍 <b>连通性测试</b>", "", ...rows].join("\n"));
    return;
  }

  await safeEdit(
    msg,
    `❌ 未知操作：<b>${esc(action)}</b>\n\n` +
      `可用：<code>add</code> <code>ls</code> <code>rm</code> <code>token</code> <code>url</code> <code>default</code> <code>on</code> <code>off</code> <code>test</code>`
  );
}

async function handleConfig(msg: Api.Message, words: string[], flags: Record<string, string>): Promise<void> {
  const key = (words[0] || "").toLowerCase();
  const value = words.slice(1).join(" ").trim();
  const c = cfg.get();

  if (!key) {
    const lines = [`⚙️ <b>PT 配置</b>`, ""];
    lines.push(`🏠 站点数：${c.sites.length}`);
    if (c.sites.length) {
      const def = cfg.find(c.defaultSite);
      lines.push(`⭐ 默认站：${def ? `<b>${esc(def.name)}</b>` : "未设置"}`);
      for (const s of c.sites) {
        const marks = [s.name === c.defaultSite ? "⭐" : "", s.enabled ? "" : "⏸️"].filter(Boolean).join("");
        lines.push(`  ${marks}<b>${esc(s.name)}</b> · ${esc(s.baseUrl)}`);
      }
    }
    lines.push("");
    lines.push(`📄 每页：${c.perPage} · 💀 死种过滤：${c.deadFilter}`);
    lines.push("");
    lines.push(`管理站点：<code>${mainPrefix}pt site ls</code>`);
    lines.push(`全局项：<code>${mainPrefix}pt cfg perpage 10</code> · <code>${mainPrefix}pt cfg dead 0</code>`);
    await safeEdit(msg, limitText(lines));
    return;
  }

  if (key === "perpage" || key === "per_page" || key === "n") {
    const n = clamp(Math.trunc(Number(value)) || 0, 1, MAX_ITEMS);
    if (!value || !n) {
      await safeEdit(msg, `❌ 用法：<code>${mainPrefix}pt cfg perpage 10</code>（1-${MAX_ITEMS}）`);
      return;
    }
    cfg.save({ perPage: n });
    await safeEdit(msg, `✅ 每页条数已设为 ${n}`);
    return;
  }

  if (key === "dead") {
    const d = Number(value);
    if (![0, 1, 2].includes(d)) {
      await safeEdit(msg, `❌ 用法：<code>${mainPrefix}pt cfg dead 0|1|2</code>\n0 全部 · 1 仅活种 · 2 仅死种`);
      return;
    }
    cfg.save({ deadFilter: d });
    await safeEdit(msg, `✅ 死种过滤已设为 ${d}`);
    return;
  }

  if (key === "test") {
    const targets = c.sites;
    if (!targets.length) {
      await safeEdit(msg, "📭 还没有添加站点");
      return;
    }
    await safeEdit(msg, `🔍 正在测试 ${targets.length} 个站点…`);
    const rows = await testSites(targets);
    await safeEdit(msg, ["🔍 <b>连通性测试</b>", "", ...rows].join("\n"));
    return;
  }

  // 老配置命令做兼容，转给 site
  if (key === "url" || key === "token") {
    if (c.sites.length === 1) {
      const s = c.sites[0];
      if (key === "url") return handleSite(msg, ["url", s.name, value], flags);
      return handleSite(msg, ["token", s.name, value], flags);
    }
    await safeEdit(
      msg,
      `❌ 多站模式下请指明站点：\n<code>${mainPrefix}pt site ${key} &lt;别名&gt; &lt;值&gt;</code>\n\n` +
        `用 <code>${mainPrefix}pt site ls</code> 查看别名`
    );
    return;
  }

  await safeEdit(
    msg,
    `❌ 未知配置项：<b>${esc(key)}</b>\n\n可用：<code>perpage</code> <code>dead</code> <code>test</code>\n站点管理用 <code>${mainPrefix}pt site</code>`
  );
}

async function handleSearch(msg: Api.Message, words: string[], flags: Record<string, string>): Promise<void> {
  const keyword = words.join(" ").trim();
  const page = pickNum(flags, ["p", "page"], 1, 1, 9999);
  const perPage = pickNum(flags, ["n", "num"], cfg.get().perPage, 1, MAX_ITEMS);
  const dead = pickNum(flags, ["dead"], cfg.get().deadFilter, 0, 2);
  const bookmark = flags.bm !== undefined ? pickNum(flags, ["bm"], 0, 1, 2) : undefined;
  const category = flags.c ?? flags.cat;
  const section = flags.sec ? String(flags.sec).replace(/[^\w-]/g, "") : "";

  let sorts = "-id";
  if (flags.sort) {
    const field = SORTS.includes(flags.sort) ? flags.sort : "id";
    sorts = flags.sortDesc === "1" ? `-${field}` : field;
  }

  const params: Record<string, string | number | undefined> = {
    per_page: perPage,
    page,
    sorts,
    "filter[title]": keyword || undefined,
    "filter[category]": category,
    "filter[bookmark]": bookmark,
    include_fields: "has_bookmarked",
  };

  const pathname = section ? `/api/v1/torrents/${section}` : "/api/v1/torrents";
  const site = flags.site ? cfg.pick(String(flags.site)) : cfg.pick();
  const { data, meta } = await api(site).get(pathname, params);
  const raw = Array.isArray(data) ? data : [];
  let items = raw;
  let note = "";

  // 死种过滤在本地做：NexusPHP 各版本对 filter[visible] 语义不一致
  // （文档写“死种过滤”，源码里过滤的是审核可见性），不能依赖服务端
  if (dead !== 0) {
    items = raw.filter((t: any) => (dead === 1 ? num(t.seeders) > 0 : num(t.seeders) === 0));
    // 整页被过滤空但站点确实有结果：别报“没找到”，直接展示并说明
    if (!items.length && raw.length) {
      items = raw;
      note = dead === 1 ? "本页全是死种，已全部列出" : "本页没有死种，已列出全部";
    } else if (items.length < raw.length) {
      // 过滤发生在本地，meta.total 是过滤前的，不说明会显得“条数对不上”
      note = `已隐藏本页 ${raw.length - items.length} 条死种`;
    }
  }

  if (!items.length) {
    await safeEdit(
      msg,
      `🔍 没有找到${keyword ? `「${esc(keyword)}」` : ""}相关的种子\n\n` +
        `试试：去掉 <code>-c</code> 分类限制、<code>-dead 0</code> 包含死种，或换个关键词`
    );
    return;
  }

  const multi = cfg.get().sites.length > 1;
  const head = `🔍 <b>${keyword ? esc(clip(keyword, 40)) : "最新种子"}</b>${
    category ? ` · 分类 ${esc(String(category))}` : ""
  }${section ? ` · 分区 ${esc(section)}` : ""}${multi && site ? ` · 🏠 ${esc(site.name)}` : ""}`;

  // 翻页命令要带上当前所有筛选条件，否则翻到第 2 页筛选就丢了
  const keep: string[] = [];
  if (keyword) keep.push(keyword);
  if (category) keep.push(`-c ${category}`);
  if (dead !== cfg.get().deadFilter) keep.push(`-dead ${dead}`);
  if (perPage !== cfg.get().perPage) keep.push(`-n ${perPage}`);
  if (bookmark !== undefined) keep.push(`-bm ${bookmark}`);
  if (section) keep.push(`-sec ${section}`);
  // 单站时不必在翻页命令里挂 -site，避免命令变长
  if (flags.site && site && multi) keep.push(`-site ${site.name}`);
  if (flags.sort) keep.push(flags.sortDesc === "1" ? `-sort -${flags.sort}` : `-sort ${flags.sort}`);
  const pageCmd = `${mainPrefix}pt s ${keep.join(" ")}`.replace(/\s+/g, " ").trim();

  await safeEdit(msg, renderList(items, meta, head, pageCmd, note));
}

/** 回复消息里取 ID（沿用老行为：回复含链接的消息也能识别） */
async function resolveIdFromReply(msg: Api.Message): Promise<number | null> {
  if (!msg.isReply) return null;
  try {
    const replied: any = await msg.getReplyMessage?.();
    const text = replied?.message || replied?.text || "";
    if (text) return extractId(String(text));
  } catch {
    /* 忽略：回复消息可能已被删除 */
  }
  return null;
}

async function handleDetail(msg: Api.Message, words: string[], flags: Record<string, string>): Promise<void> {
  const r = resolveSiteId(words, flags);
  const id = r.id ?? (await resolveIdFromReply(msg));
  if (!id) {
    await safeEdit(msg, `❌ 请提供种子 ID，例如 <code>${mainPrefix}pt d 12345</code> 或 <code>${mainPrefix}pt d chd:12345</code>`);
    return;
  }
  const { data } = await api(r.site).get(`/api/v1/detail/${id}`, {
    includes: "user,tags",
    "include_fields[torrent]": "download_url,has_bookmarked,has_thanked,has_claimed",
  });
  if (!data || typeof data !== "object") {
    await safeEdit(msg, `❌ 未找到 ID 为 ${id} 的种子`);
    return;
  }
  const multi = cfg.get().sites.length > 1;
  const siteTag = multi && r.site ? `🏠 ${esc(r.site.name)}\n` : "";
  await safeEdit(msg, siteTag + renderDetail(data, multi ? r.site?.name : undefined));
}

async function handleDownload(msg: Api.Message, words: string[], flags: Record<string, string>): Promise<void> {
  const r = resolveSiteId(words, flags);
  const id = r.id ?? (await resolveIdFromReply(msg));
  if (!id) {
    await safeEdit(msg, `❌ 请提供种子 ID，例如 <code>${mainPrefix}pt dl 12345</code>`);
    return;
  }
  const pt = api(r.site);
  const { data } = await pt.get(`/api/v1/detail/${id}`, { "include_fields[torrent]": "download_url" });
  const url = data?.download_url;
  if (!url) {
    await safeEdit(msg, "❌ 站点没有返回下载链接（可能未开启 download_url 字段，或该种子不允许下载）");
    return;
  }

  const buf = await pt.download(String(url));
  const dir = createDirectoryInTemp(PLUGIN_NAME);
  const rawName = String(data?.filename || `${id}.torrent`);
  const safeName = rawName.replace(/[\\/:*?"<>|]/g, "_");
  const file = path.join(dir, safeName.toLowerCase().endsWith(".torrent") ? safeName : `${safeName}.torrent`);
  fs.writeFileSync(file, buf);

  try {
    const client: any = await getGlobalClient();
    await client.sendFile(msg.peerId, {
      file,
      caption: `🎬 ${data?.name ? clip(String(data.name), 180) : `#${id}`}`,
      replyTo: msg.id,
      forceDocument: true,
    });
    await msg.delete({ revoke: true }).catch(() => undefined);
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 清理失败不影响主流程 */
    }
  }
}

async function handleComments(msg: Api.Message, words: string[], flags: Record<string, string>): Promise<void> {
  const r = resolveSiteId(words, flags);
  const id = r.id ?? (await resolveIdFromReply(msg));
  if (!id) {
    await safeEdit(msg, `❌ 请提供种子 ID，例如 <code>${mainPrefix}pt c 12345</code>`);
    return;
  }
  const { data } = await api(r.site).get("/api/v1/comments", { torrent_id: id });
  const items = Array.isArray(data) ? data : [];
  if (!items.length) {
    await safeEdit(msg, `💬 种子 #${id} 还没有评论`);
    return;
  }
  const lines: string[] = [`💬 <b>种子 #${id} 的评论</b>（${items.length} 条）`];
  for (const c of items.slice(0, 8)) {
    const who = c.create_user?.username ?? "匿名";
    const when = c.created_at ? String(c.created_at) : "";
    // 去掉 bbcode 标签，避免刷屏
    const text = String(c.text ?? "").replace(/\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim();
    lines.push("");
    lines.push(`👤 <b>${esc(String(who))}</b>${when ? ` · ${esc(when)}` : ""}`);
    lines.push(esc(clip(text, 260)));
  }
  if (items.length > 8) lines.push(`\n…还有 ${items.length - 8} 条未显示`);
  await safeEdit(msg, limitText(lines));
}

async function handleBookmark(
  msg: Api.Message,
  words: string[],
  flags: Record<string, string>,
  remove: boolean
): Promise<void> {
  const r = resolveSiteId(words, flags);
  const id = r.id ?? (await resolveIdFromReply(msg));
  if (!id) {
    await safeEdit(msg, `❌ 请提供种子 ID，例如 <code>${mainPrefix}pt ${remove ? "unbm" : "bm"} 12345</code>`);
    return;
  }
  await api(r.site).postForm(remove ? "/api/v1/bookmarks/delete" : "/api/v1/bookmarks", { torrent_id: id });
  const tag = r.site && cfg.get().sites.length > 1 ? `（${esc(r.site.name)}）` : "";
  await safeEdit(msg, remove ? `✅ 已取消收藏 #${id}${tag}` : `⭐ 已收藏 #${id}${tag}`);
}

async function handleBookmarkList(msg: Api.Message, words: string[], flags: Record<string, string>): Promise<void> {
  const shorthand = words[0] && /^\d+$/.test(words[0]) ? Number(words[0]) : null;
  const page = shorthand ?? pickNum(flags, ["p", "page"], 1, 1, 9999);
  const site = flags.site ? cfg.pick(String(flags.site)) : cfg.pick();
  const { data, meta } = await api(site).get("/api/v1/torrents", {
    per_page: cfg.get().perPage,
    page,
    sorts: "-id",
    "filter[bookmark]": 1,
    include_fields: "has_bookmarked",
  });
  const items = Array.isArray(data) ? data : [];
  if (!items.length) {
    await safeEdit(msg, "⭐ 收藏夹是空的");
    return;
  }
  const siteCmd = site && cfg.get().sites.length > 1 ? ` -site ${site.name}` : "";
  await safeEdit(msg, renderList(items, meta, "⭐ <b>我的收藏</b>", `${mainPrefix}pt bml${siteCmd}`));
}

async function handleSections(msg: Api.Message, flags: Record<string, string>): Promise<void> {
  const site = flags.site ? cfg.pick(String(flags.site)) : cfg.pick();
  const { data } = await api(site).get("/api/v1/sections");
  const list = Array.isArray(data) ? data : [];
  if (!list.length) {
    await safeEdit(msg, "📁 站点没有返回分区信息");
    return;
  }
  const multi = cfg.get().sites.length > 1;
  const lines: string[] = [`📁 <b>站点分区</b>${multi && site ? ` · 🏠 ${esc(site.name)}` : ""}`];
  const firstCat = list[0]?.categories?.[0]?.id;
  for (const s of list) {
    const cats = Array.isArray(s.categories)
      ? s.categories.map((c: any) => `<code>${c.id}</code> ${esc(String(c.name))}`).join(" · ")
      : "";
    lines.push("");
    lines.push(`<b>${esc(String(s.display_name || s.name || "-"))}</b> · <code>${esc(String(s.name ?? ""))}</code>`);
    if (cats) lines.push(cats);
    // 真实站点会有 tags（如 官方/中字），发布时 -tags 要用这些 ID
    if (Array.isArray(s.tags) && s.tags.length) {
      lines.push(`🏷️ ${s.tags.map((t: any) => `<code>${t.id}</code> ${esc(String(t.name ?? ""))}`).join(" · ")}`);
    }
  }
  lines.push("");
  const secName = list[0]?.name ? String(list[0].name) : "";
  lines.push(
    `💡 搜索：<code>${mainPrefix}pt s 关键词 -c ${firstCat ?? 401}</code>` +
      (secName ? ` · 按分区：<code>${mainPrefix}pt s 关键词 -sec ${esc(secName)}</code>` : "")
  );
  await safeEdit(msg, limitText(lines));
}

/** 把 "1.20 TB" / "200.00 GB" 这类文本还原成字节，用于跨站求和 */
function parseSizeText(v: unknown): number {
  const s = stripTags(v).trim();
  if (!s) return 0;
  const m = s.match(/^([\d.,]+)\s*([KMGTPE]?i?B)?/i);
  if (!m) return 0;
  const n = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(n)) return 0;
  const unit = (m[2] || "B").toUpperCase().replace("IB", "B");
  const mul: Record<string, number> = {
    B: 1,
    KB: 1024,
    MB: 1024 ** 2,
    GB: 1024 ** 3,
    TB: 1024 ** 4,
    PB: 1024 ** 5,
    EB: 1024 ** 6,
  };
  return n * (mul[unit] ?? 1);
}

/** 字节 → 人类可读；0 返回空串，调用方据此决定是否显示该行 */
function humanSize(bytes: number): string {
  if (!bytes || bytes < 1) return "";
  const units = ["B", "KB", "MB", "GB", "TB", "PB", "EB"];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

/** 单站渲染时用的原始字节数，聚合时用来求和 */
function profileNumbers(u: any): { up: number; down: number; seeding: number; leeching: number } {
  const sl = u?.seeding_leeching_data;
  const seeding = Number(sl?.seeding_count ?? sl?.seeding ?? u?.seeding);
  const leeching = Number(sl?.leeching_count ?? sl?.leeching ?? u?.leeching);
  return {
    up: Number(u?.uploaded) || parseSizeText(u?.uploaded_text),
    down: Number(u?.downloaded) || parseSizeText(u?.downloaded_text),
    seeding: Number.isFinite(seeding) ? seeding : 0,
    leeching: Number.isFinite(leeching) ? leeching : 0,
  };
}

interface SiteProfileResult {
  site: PtSite;
  user?: any;
  error?: string;
  cost: number;
}

async function handleProfile(msg: Api.Message): Promise<void> {
  const all = cfg.get().sites;
  if (!all.length) {
    throw new PtApiError(`还没添加站点，先执行 <code>${mainPrefix}pt site add &lt;别名&gt; &lt;地址&gt; &lt;令牌&gt;</code>`);
  }

  // 只有一个站：保持原来的单站输出，不为多站功能打扰单站用户
  if (all.length === 1) {
    const { data } = await api(all[0]).get("/api/v1/profile", { "include_fields[user]": "seeding_leeching_data" });
    if (!data || typeof data !== "object") {
      await safeEdit(msg, "❌ 站点没有返回用户信息");
      return;
    }
    await safeEdit(msg, renderProfile(data));
    return;
  }

  const targets = all.filter((s) => s.enabled);
  if (!targets.length) {
    await safeEdit(msg, "❌ 所有站点都被禁用了，用 `.pt site on <别名>` 打开");
    return;
  }

  await safeEdit(msg, `⏳ 正在聚合 ${targets.length} 个站点…`);

  // 并发拉取，单站失败不能拖累其他站
  const results: SiteProfileResult[] = await Promise.all(
    targets.map(async (site): Promise<SiteProfileResult> => {
      const t0 = Date.now();
      try {
        const { data } = await api(site).get("/api/v1/profile", {
          "include_fields[user]": "seeding_leeching_data",
        });
        if (!data || typeof data !== "object") return { site, error: "没有返回用户信息", cost: Date.now() - t0 };
        return { site, user: data, cost: Date.now() - t0 };
      } catch (e: any) {
        return { site, error: e instanceof PtApiError ? e.message : e?.message || String(e), cost: Date.now() - t0 };
      }
    })
  );

  const ok = results.filter((r) => r.user);
  const failed = results.filter((r) => r.error);

  if (!ok.length) {
    const lines = ["❌ <b>全部站点都失败了</b>", ""];
    for (const f of failed) lines.push(`• <b>${esc(f.site.name)}</b>：${esc(clip(f.error || "", 160))}`);
    await safeEdit(msg, limitText(lines));
    return;
  }

  let up = 0;
  let down = 0;
  let seeding = 0;
  let leeching = 0;
  for (const r of ok) {
    const n = profileNumbers(r.user);
    up += n.up;
    down += n.down;
    seeding += n.seeding;
    leeching += n.leeching;
  }

  const lines: string[] = [`👤 <b>聚合 ${ok.length} 站</b>${failed.length ? `（${failed.length} 站失败）` : ""}`];
  lines.push("");
  const upText = humanSize(up) || "0 B";
  const downText = humanSize(down) || "0 B";
  lines.push(`📤 上传 ${upText}　📥 下载 ${downText}`);
  // 分享率必须用 Σ上传/Σ下载，各站平均值没有意义
  const ratio = down > 0 ? (up / down).toFixed(2) : up > 0 ? "∞" : "0.00";
  lines.push(`⚖️ 综合分享率 ${ratio}　🌱 做种 ${seeding} / 下载中 ${leeching}`);

  // 站点多时压成一行一站，否则两行，避免撞 3600 字符上限
  const compact = ok.length > 5;
  for (const r of ok) {
    const u = r.user;
    const n = profileNumbers(u);
    lines.push("");
    lines.push(`<b>${esc(r.site.name)}</b> · ${esc(String(u.username ?? "-"))}`);
    // 魔力值是各站独立货币，绝不能相加，只分站显示
    const bonus = stripTags(u.bonus_human ?? u.bonus);
    if (compact) {
      lines.push(
        `  📤 ${esc(String(u.uploaded_text ?? "-"))} · 📥 ${esc(String(u.downloaded_text ?? "-"))} · 💎 ${esc(bonus || "-")} · 🌱 ${n.seeding}`
      );
    } else {
      lines.push(`  📤 ${esc(String(u.uploaded_text ?? "-"))} · 📥 ${esc(String(u.downloaded_text ?? "-"))}`);
      lines.push(
        `  ⚖️ ${esc(stripTags(u.share_ratio) || "-")} · 💎 ${esc(bonus || "-")} · 🌱 ${n.seeding} / 💧 ${n.leeching}`
      );
    }
  }

  if (failed.length) {
    lines.push("");
    lines.push("<b>❌ 失败站点</b>");
    for (const f of failed) lines.push(`• ${esc(f.site.name)}：${esc(clip(f.error || "", 120))}`);
  }

  await safeEdit(msg, limitText(lines));
}

async function handleUpload(msg: Api.Message, words: string[], flags: Record<string, string>): Promise<void> {
  const site = flags.site ? cfg.pick(String(flags.site)) : cfg.pick();
  const type = flags.t ?? flags.type;
  if (!type) {
    await safeEdit(
      msg,
      `❌ 缺少分类 ID\n\n用法：回复一个 .torrent 文件后发送\n<code>${mainPrefix}pt up 标题 -t 401</code>\n\n分类 ID 见 <code>${mainPrefix}pt sec</code>`
    );
    return;
  }
  if (!msg.isReply) {
    await safeEdit(msg, `❌ 请先回复一个 .torrent 文件，再发送 <code>${mainPrefix}pt up 标题 -t ${esc(String(type))}</code>`);
    return;
  }

  const replied: any = await msg.getReplyMessage?.();
  if (!replied?.media) {
    await safeEdit(msg, "❌ 回复的消息里没有文件");
    return;
  }

  const title = words.join(" ").trim();
  if (!title) {
    await safeEdit(msg, `❌ 请给出标题，例如 <code>${mainPrefix}pt up 电影名 2024 1080p -t ${esc(String(type))}</code>`);
    return;
  }

  const dir = createDirectoryInTemp(PLUGIN_NAME);
  const tmp = path.join(dir, `upload_${Date.now()}.torrent`);
  const client: any = await getGlobalClient();
  try {
    await client.downloadMedia(replied, { outputFile: tmp });
    const buf = fs.readFileSync(tmp);
    if (buf[0] !== 0x64) throw new PtApiError("回复的文件不是合法的 .torrent");

    const form: Record<string, string | number> = { name: title, type };
    const descr = flags.d ?? flags.descr;
    if (descr) form.descr = String(descr);
    // 副标题：-sub / -small
    const small = flags.sub ?? flags.small;
    if (small) form.small_descr = String(small);
    // 匿名发布：NexusPHP 判定的是 uplver == 'yes'，传 1 无效
    if (flags.anon !== undefined) form.uplver = "yes";
    // 标签：NexusPHP 用 array_column(tags,'name','id') 校验 isset($allTags[$tag])，
    // 即检查的是键 —— 所以这里必须传标签 ID，不是名称
    if (flags.tags) form.tags = String(flags.tags);
    // 二级分类：-source/-medium/-codec/-audio/-standard/-processing/-team
    const sub2: Record<string, string> = {
      source: "source",
      medium: "medium",
      codec: "codec",
      audio: "audiocodec",
      audiocodec: "audiocodec",
      standard: "standard",
      processing: "processing",
      team: "team",
    };
    for (const [flag, field] of Object.entries(sub2)) {
      if (flags[flag] !== undefined) form[field] = String(flags[flag]);
    }

    await api(site).upload("/api/v1/upload", form, `${title}.torrent`, buf);
    await safeEdit(msg, `✅ 已提交发布：<b>${esc(clip(title, 80))}</b>\n分类 ID ${esc(String(type))}\n\n若站点开启审核，需等待管理员通过`);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 清理失败不影响主流程 */
    }
  }
}

/* ------------------------------------------------------------------ */
/* 插件定义                                                            */
/* ------------------------------------------------------------------ */

class PtPlugin extends Plugin {
  description: string = "NexusPHP PT 站点助手：搜索种子、详情、评论、下载、收藏、发布（需站点开启 API v1）";

  panelAdapter: PanelSettingsAdapter = {
    id: PLUGIN_NAME,
    title: "PT 站点（NexusPHP）",
    description: "NexusPHP API v1 站点助手：搜索、详情、下载、收藏、发布",
    category: "插件配置",
    icon: "🧭",
    getSchema: (): PanelSettingField[] => [
      {
        key: "sites",
        label: "站点列表",
        type: "json",
        description:
          "多站配置，形如 [{\"name\":\"hellohk\",\"baseUrl\":\"https://pt.hellohk.me\",\"token\":\"xxx\",\"enabled\":true}]。" +
          "更推荐用命令添加：.pt site add <别名> <地址> <令牌>",
        default: [],
      },
      {
        key: "defaultSite",
        label: "默认站点别名",
        type: "string",
        description: "不带 -site 时使用的站点；留空则用列表第一个",
        default: "",
      },
      { key: "perPage", label: "每页条数", type: "number", min: 1, max: MAX_ITEMS, default: 8 },
      {
        key: "deadFilter",
        label: "死种过滤",
        type: "select",
        options: [
          { value: "0", label: "全部" },
          { value: "1", label: "仅活种" },
          { value: "2", label: "仅死种" },
        ],
        default: "1",
      },
    ],
    getValues: (): Record<string, unknown> => {
      const c = cfg.get();
      return {
        // 令牌一律打码，避免面板明文展示多个站的管理级凭据
        sites: c.sites.map((s) => ({
          name: s.name,
          baseUrl: s.baseUrl,
          token: s.token ? `${s.token.slice(0, 4)}…${s.token.slice(-4)}` : "",
          enabled: s.enabled,
        })),
        defaultSite: c.defaultSite,
        perPage: c.perPage,
        deadFilter: String(c.deadFilter),
      };
    },
    setValues: (patch: Record<string, unknown>): void => {
      if (patch.sites !== undefined) {
        let incoming: any = patch.sites;
        if (typeof incoming === "string") {
          try {
            incoming = JSON.parse(incoming);
          } catch {
            throw new Error("站点列表不是合法 JSON");
          }
        }
        if (!Array.isArray(incoming)) throw new Error("站点列表必须是数组");
        const old = cfg.get().sites;
        const sites: PtSite[] = incoming.map((s: any) => {
          const name = String(s?.name ?? "").trim();
          if (!SITE_NAME_RE.test(name)) throw new Error(`别名不合法：${name || "(空)"}`);
          const url = trimBase(String(s?.baseUrl ?? ""));
          if (!/^https?:\/\//i.test(url)) throw new Error(`站点地址不合法：${url || "(空)"}`);
          // 面板回显的是打码令牌，带 … 就沿用旧值，别把打码串存进去
          const shown = String(s?.token ?? "").trim();
          const prev = old.find((o) => o.name.toLowerCase() === name.toLowerCase());
          const token = !shown || shown.includes("…") ? prev?.token ?? "" : shown;
          return { name, baseUrl: url, token, enabled: s?.enabled !== false };
        });
        const dup = sites.map((s) => s.name.toLowerCase()).filter((n, i, a) => a.indexOf(n) !== i);
        if (dup.length) throw new Error(`别名重复：${dup[0]}`);
        cfg.saveSites(sites);
      }
      if (typeof patch.defaultSite === "string") {
        const d = patch.defaultSite.trim();
        if (d && !cfg.find(d)) throw new Error(`没有名为 ${d} 的站点`);
        cfg.save({ defaultSite: d });
      }
      if (patch.perPage !== undefined) {
        cfg.save({ perPage: clamp(Math.trunc(Number(patch.perPage) || 8), 1, MAX_ITEMS) });
      }
      if (patch.deadFilter !== undefined) {
        const d = Number(patch.deadFilter);
        cfg.save({ deadFilter: [0, 1, 2].includes(d) ? d : 1 });
      }
    },
  };

  cmdHandlers: Record<string, (msg: Api.Message) => Promise<void>> = {
    pt: async (msg: Api.Message): Promise<void> => {
      const { sub, words, flags } = parseCommand(msg.message || "");
      try {
        switch (sub) {
          case "":
          case "help":
          case "h":
            await safeEdit(msg, HELP());
            return;
          case "cfg":
          case "config":
            await handleConfig(msg, words, flags);
            return;
          case "site":
          case "sites":
            await handleSite(msg, words, flags);
            return;
          case "me":
          case "profile":
            await handleProfile(msg);
            return;
          case "s":
          case "search":
            await handleSearch(msg, words, flags);
            return;
          case "d":
          case "detail":
            await handleDetail(msg, words, flags);
            return;
          case "dl":
          case "download":
            await handleDownload(msg, words, flags);
            return;
          case "c":
          case "comments":
            await handleComments(msg, words, flags);
            return;
          case "bm":
          case "bookmark":
            await handleBookmark(msg, words, flags, false);
            return;
          case "unbm":
          case "unbookmark":
            await handleBookmark(msg, words, flags, true);
            return;
          case "bml":
          case "bookmarks":
            await handleBookmarkList(msg, words, flags);
            return;
          case "sec":
          case "sections":
            await handleSections(msg, flags);
            return;
          case "up":
          case "upload":
            await handleUpload(msg, words, flags);
            return;
          default:
            await safeEdit(msg, `❌ 未知子命令：<code>${esc(sub)}</code>\n\n${HELP()}`);
        }
      } catch (e: any) {
        const message = e instanceof PtApiError ? e.message : e?.message || String(e);
        console.error("[pt] 命令执行失败:", e);
        await safeEdit(msg, `❌ <b>操作失败</b>\n\n${esc(clip(message, 300))}`);
      }
    },
  };
}

export default new PtPlugin();
