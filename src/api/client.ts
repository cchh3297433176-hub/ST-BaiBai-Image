import { getContext } from '@/st/context';
import type { ApiChannel } from '@/state/settings';
import {
  beginLlm,
  failLlm,
  finishLlm,
  patchLlmTokens,
  safeHistory,
  FOLLOW_MAIN_API,
} from '@/state/history';

/**
 * 通过 SillyTavern 的服务端代理调用任意 OpenAI 兼容端点。
 * (与柏宝书 src/api/client.ts 同源,行为保持一致。)
 *
 * 关键:以 chat_completion_source='openai' + reverse_proxy(base url)+ proxy_password(key)
 * 走 /api/backends/chat-completions/generate。请求由 ST 服务端转发,
 * 因此没有浏览器 CORS 问题,也无需把密钥存进 ST 的 secrets。
 */

const GENERATE_URL = '/api/backends/chat-completions/generate';
const DEFAULT_TIMEOUT_SEC = 180;

export interface ChatMsg {
  role: 'system' | 'user' | 'assistant';
  content: string;
  /** Local-only diagnostics. Never serialized as part of a wire message. */
  contextSource?: string;
  estimatedInputTokens?: number;
}

/** Read preset metadata only. The helper must never assemble a tag request. */
interface TavernHelperPresetReader {
  getPresetNames?: () => string[];
  getPreset?: (presetName: string) => { settings?: Record<string, unknown> };
}
function getTavernHelperPresetReader(): TavernHelperPresetReader | null {
  return (globalThis as { TavernHelper?: TavernHelperPresetReader }).TavernHelper ?? null;
}

/** 当前预设实验模式是否可调用。 */
export function currentPresetAvailable(): boolean {
  return Boolean(getContext()?.chatCompletionSettings || getTavernHelperPresetReader()?.getPresetNames);
}

/** 读取成功返回名列表;TH 未加载、接口缺失或读取异常返回 null,调用方不得据此误判预设已删除。 */
function readStPresetNames(): string[] | null {
  const helper = getTavernHelperPresetReader();
  if (!helper?.getPresetNames) return null;
  try {
    return helper.getPresetNames().filter(name => typeof name === 'string' && name.trim() && name !== 'in_use');
  } catch {
    return null;
  }
}

/** ST 已保存的聊天补全预设名;in_use 是当前未保存状态的伪预设,不列入可指定项。 */
export function listStPresetNames(): string[] {
  return readStPresetNames() ?? [];
}

/** 指定预设是否仍存在;null = 当前无法确认。 */
export function isStPresetAvailable(name: string): boolean | null {
  return readStPresetNames()?.includes(name) ?? null;
}

export class ApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * 规范化 OpenAI 兼容 base url:
 * - 用户填完整 /chat/completions 时只去掉端点后缀;
 * - 纯域名自动补 /v1;
 * - 已带路径的地址原样保留,避免破坏 /v2/coding 等自定义路由。
 */
function normalizeUrl(url: string): string {
  const u = url.trim().replace(/\/+$/, '');
  if (!u) return u;
  if (/\/chat\/completions$/i.test(u)) return u.replace(/\/chat\/completions$/i, '');
  if (/^https?:\/\/[^/?#]+$/i.test(u)) return `${u}/v1`;
  return u;
}

/** 测试渠道时备用的 /v1 形式。只在首个地址明确返回 404/405 时才会尝试。 */
function alternateUrl(url: string): string {
  return /\/v1$/i.test(url) ? url.replace(/\/v1$/i, '') : `${url}/v1`;
}

export interface RequestOptions {
  signal?: AbortSignal;
  /**
   * 用途标签,只用于请求历史页的展示(如「自动 tag」)。
   * 不传也不影响请求本身,历史里显示为「未标注」。
   */
  source?: string;
  /**
   * 调用方验收回调:拿到文本后、记入历史前执行。
   *
   * 历史里「成功」的口径是「调用方验收通过」,不是「HTTP 拿到了文本」——
   * 否则「返回了但协议解析不过 → 调用方重试」会留下两条绿色成功记录,
   * 看历史的人会误以为成功也重复调用。验收抛错 = 记为失败并把错误原样抛出,
   * 由调用方决定重试/放弃。
   */
  validate?: (content: string) => void;
}

/* ============ 请求历史埋点(纯辅助,绝不允许影响主流程) ============ */

/** 从响应体取 OpenAI 标准 usage。ST 代理非流式分支原样透传上游 JSON,故这里拿到的是真值。 */
function readUsage(data: any): { prompt: number | null; completion: number | null } {
  const usage = data?.usage;
  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  return {
    prompt: num(usage?.prompt_tokens),
    completion: num(usage?.completion_tokens),
  };
}

/**
 * 本地估算 token(拿不到真值时的兜底):流式与「跟随主 API」两条路都没有 usage。
 *
 * 用 ST 的 getTokenCountAsync —— 但它用的是**主界面当前模型**的分词器,
 * 与副 API 渠道的模型未必同源,所以结果只能当估算,UI 上以 ≈ 标注。
 * 任何失败都降级为 null(不显示数字),不抛。
 */
async function estimateTokens(id: number, messages: ChatMsg[], response: string): Promise<void> {
  try {
    const count = getContext()?.getTokenCountAsync;
    if (typeof count !== 'function') return;
    const promptText = messages.map(m => m.content).join('\n');
    const prompt = await count(promptText);
    const completion = response ? await count(response) : 0;
    safeHistory(() =>
      patchLlmTokens(
        id,
        typeof prompt === 'number' ? prompt : null,
        typeof completion === 'number' ? completion : null,
      ),
    );
  } catch (e) {
    console.debug('[柏宝绘] token 估算失败(已忽略)', e);
  }
}

function validTimeoutSec(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_TIMEOUT_SEC;
}

/**
 * 给完整请求生命周期套超时:不仅覆盖 fetch 建连,也覆盖非流式 JSON 读取和流式 SSE 读取。
 * 外部 signal 仍可提前取消;只有本定时器触发时才转换成明确的超时报错。
 */
async function withTimeout<T>(
  timeoutSec: number,
  externalSignal: AbortSignal | undefined,
  label: string,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ctrl = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => ctrl.abort();
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, Math.max(1000, timeoutSec * 1000));

  try {
    return await task(ctrl.signal);
  } catch (e) {
    if (timedOut) throw new ApiError(`${label}超时(>${timeoutSec}秒)`);
    throw e;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * 发起一次补全请求,返回文本内容。
 */
export async function requestCompletion(
  channel: ApiChannel,
  messages: ChatMsg[],
  opts: RequestOptions = {},
): Promise<string> {
  return requestCompletionAtUrl(channel, messages, normalizeUrl(channel.url), opts);
}

/**
 * 构造发给 ST 代理的请求体(纯函数,便于测两条分支的产物)。
 *
 * 两条分支,按渠道有没有设思考强度二选一:
 *
 * ① 未设(reasoningEffort 为空 = auto):走 `chat_completion_source: 'openai'`,
 *    除下面固定的 `tool_choice` 外,与加本功能之前**逐字节一致**——存量用户零变化。
 *
 * ② 已设:走 `'custom'`。因为 ST 代理对 openai 源的 reasoning_effort 卡**模型名白名单**
 *    (src/constants.js 的 OPENAI_REASONING_EFFORT_MODELS,精确匹配 o1/o3/gpt-5 那批),
 *    模型名对不上就静默丢弃、还照样返回 200(实测确认),用户设了却无效且看不出来。
 *    custom 源的 custom_include_body 由服务端 mergeObjectWithYaml 直接并进上游请求体,
 *    不过任何白名单,任意字段/嵌套对象都能透传。
 *
 * 两条路都仍然走 ST 服务端转发(同一个 /generate 端点),没有浏览器直连,
 * 因此 CORS、密钥不落浏览器、SSE 转发等性质完全不变。
 *
 * custom 源的两个坑(都已规避):
 * - 它**不读 proxy_password**,只读 ST 自己存的 Custom 密钥,所以 key 必须靠
 *   custom_include_headers 注入 Authorization(服务端 `...headers` 排在默认
 *   Authorization 之后,覆盖成立);
 * - custom_include_* 是 YAML 字符串且**解析失败会静默忽略**(util.js 的 catch 是空的)。
 *   key 里带 `:` `#` `{` 或以 `*` 开头都会让 YAML 解析炸 → header 没注入 →
 *   退回用 ST 的 Custom 密钥,可能把用户另一个服务商的 key 发到本端点。
 *   故一律用 JSON.stringify 生成(YAML 是 JSON 的超集),转义交给它,不手拼。
 *
 * 另:请求体固定带 `tool_choice: 'none'`,这是给第三方 fetch 拦截器的声明式放行握手。
 * 酒馆助手预设脚本(如 Kemini Dramatron 面板)可能 monkey-patch `window.parent.fetch`,
 * 拦截所有 `/api/backends/…/generate` 请求并注入合成工具 + 控制消息,让模型把整段输出
 * 塞进工具调用。对生图 tag 这种「要严格 JSON 协议」的请求,它会把控制消息插进对话、
 * 诱导模型改用工具调用而非直接输出 JSON,拖慢数倍甚至逼出重试。
 * 这类拦截器普遍支持「调用方自带 tool_choice 就放行」(Dramatron 的 callerControlsTools
 * 对 'none' 明确 bypass),所以我们主动声明不用工具。
 * 对上游无影响:ST 服务端只在 tools 为非空数组时才转发 tool_choice
 * (src/endpoints/backends/chat-completions.js),本函数从不发 tools,该字段到不了服务商。
 *
 * (与柏宝书 src/api/client.ts 的同名函数同源,行为保持一致。)
 */
export function buildRequestBody(
  channel: ApiChannel,
  messages: ChatMsg[],
  reverseProxy: string,
  stream: boolean,
): Record<string, unknown> {
  const effort = channel.reasoningEffort?.trim() ?? '';
  const common = {
    model: channel.model,
    messages: messages.map(({ role, content }) => ({ role, content })),
    temperature: channel.temperature ?? 1.0,
    max_tokens: channel.maxTokens ?? 65535,
    stream,
    // 不用工具:见函数头注释,防第三方 fetch 拦截器把生图 tag 改写成工具调用
    tool_choice: 'none',
    // 静默:不影响主对话状态
    presence_penalty: 0,
    frequency_penalty: 0,
  };

  const body: Record<string, unknown> = effort
    ? {
        chat_completion_source: 'custom',
        custom_url: reverseProxy,
        custom_include_headers: JSON.stringify({ Authorization: `Bearer ${channel.key || ''}` }),
        custom_include_body: JSON.stringify({ reasoning_effort: effort }),
        ...common,
      }
    : {
        chat_completion_source: 'openai',
        reverse_proxy: reverseProxy,
        proxy_password: channel.key || '',
        ...common,
      };

  // 排除参数:把用户指定的字段从 body 删掉,规避不接受这些参数的兼容端点报错。
  for (const p of channel.excludeParams ?? []) {
    const key = p.trim();
    if (key) delete body[key];
  }
  return body;
}

async function requestCompletionAtUrl(
  channel: ApiChannel,
  messages: ChatMsg[],
  reverseProxy: string,
  opts: RequestOptions = {},
): Promise<string> {
  const ctx = getContext();
  if (!ctx) throw new ApiError('SillyTavern 上下文不可用');
  if (!channel.url || !channel.model) throw new ApiError('副 API 渠道未配置完整(缺 url 或 model)');

  const stream = channel.stream ?? false;
  const body = buildRequestBody(channel, messages, reverseProxy, stream);

  return requestExplicitBody(body, messages, {
    channelName: channel.name || channel.model || '(未命名渠道)', model: channel.model,
    stream, timeoutSec: channel.timeoutSec,
  }, opts);
}

async function requestExplicitBody(
  body: Record<string, unknown>, messages: ChatMsg[],
  route: {channelName: string; model: string; stream: boolean; timeoutSec?: number}, opts: RequestOptions,
): Promise<string> {
  const ctx = getContext();
  if (!ctx) throw new ApiError('SillyTavern 上下文不可用');
  const { stream } = route;
  const timeoutSec = validTimeoutSec(route.timeoutSec);

  // 历史埋点:登记在真正发请求之前,失败/超时也留痕(排查时要看的往往正是失败那次)。
  const historyId = safeHistory(() =>
    beginLlm({
      source: opts.source || '未标注',
      channelName: route.channelName,
      model: route.model,
      stream,
      messages,
    }),
  );

  try {
    const result = await withTimeout(timeoutSec, opts.signal, '副 API 请求', async signal => {
      const resp = await fetch(GENERATE_URL, {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify(body),
        signal,
      });

      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new ApiError(`副 API 请求失败 (${resp.status}): ${text.slice(0, 300)}`, resp.status);
      }

      // 流式:按 SSE 增量拼接;非流式:直接解析 JSON。
      if (stream) {
        const streamed = await readSseContent(resp);
        if (!streamed) throw new ApiError('空回复');
        // 流式无 usage:ST 构造上游请求体是字段白名单,不含 stream_options,
        // 没法让上游在末尾回 usage chunk。只能事后本地估算。
        return { content: streamed, usage: { prompt: null, completion: null } };
      }

      const data = await resp.json();
      if (data?.error) {
        throw new ApiError(data.error.message || '副 API 返回错误');
      }

      const parsed = extractContent(data);
      if (!parsed) throw new ApiError('空回复');
      // ST 代理非流式分支是 response.send(json) 原样透传,故 usage 是上游真值。
      return { content: parsed, usage: readUsage(data) };
    });

    // 验收在记历史之前:验收不过 → 落进 catch 记失败,不给「HTTP 成功」的假象
    opts.validate?.(result.content);

    if (historyId !== null) {
      const hasReal = result.usage.prompt !== null;
      safeHistory(() =>
        finishLlm(historyId, {
          response: result.content,
          promptTokens: result.usage.prompt,
          completionTokens: result.usage.completion,
          tokensEstimated: false,
        }),
      );
      // 没有真值(流式)才估算。估算是异步的,不 await——不能让它拖慢主流程。
      if (!hasReal) void estimateTokens(historyId, messages, result.content);
    }
    return result.content;
  } catch (e) {
    if (historyId !== null) {
      const aborted = e instanceof DOMException && e.name === 'AbortError';
      safeHistory(() => failLlm(historyId, e instanceof Error ? e.message : String(e), aborted));
    }
    throw e;
  }
}

/**
 * 读取 SSE 流(text/event-stream),拼接 delta.content。
 * ST 的 generate 端点在 stream=true 时透传上游 SSE:每行 `data: {json}`,以 `data: [DONE]` 结束。
 * 推理模型的思维链增量(delta.reasoning 等)单独缓冲:只有 content 全空时才回退用它,
 * 避免在 content 正常时把思维链混进正文。
 *
 * 兼容异常上游:部分中转站(或特定模型)会忽略 `stream: true`,直接返回完整的非流式 JSON
 * (如 `object: "chat.completion"`),且 ST 的 forwardFetchResponse 透传时可能不带 Content-Type。
 * 当整个流未解析到任何 `data:` 行时,若原始响应体本身是合法 JSON,自动回退按非流式 JSON 提取内容。
 */
export async function readSseContent(resp: Response): Promise<string> {
  const reader = resp.body?.getReader();
  if (!reader) {
    // 无法流式读取(理论上不会):退回当作整体 JSON 处理
    const data = await resp.json().catch(() => null);
    if (data?.error) throw new ApiError(data.error.message || '副 API 返回错误');
    return data ? extractContent(data) : '';
  }
  const decoder = new TextDecoder();
  let buf = '';
  let rawAll = '';
  let seenDataLine = false;
  let out = '';
  let reasoningOut = '';

  const processLine = (line: string) => {
    const t = line.trim();
    if (!t || !t.startsWith('data:')) return;
    seenDataLine = true;
    const payload = t.slice(5).trim();
    if (payload === '[DONE]') return;
    try {
      const json = JSON.parse(payload);
      if (json?.error) throw new ApiError(json.error.message || '副 API 返回错误');
      const choice = json?.choices?.[0];
      const src = choice?.delta ?? choice?.message;
      const piece = textOf(src?.content) || textOf(choice?.text);
      if (piece) out += piece;
      const reasoningPiece =
        textOf(src?.reasoning) || textOf(src?.reasoning_content) || textOf(src?.thinking);
      if (reasoningPiece) reasoningOut += reasoningPiece;
    } catch (e) {
      if (e instanceof ApiError) throw e;
      // 单行解析失败忽略(可能是注释行/心跳)
    }
  };

  for (; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    if (!seenDataLine) rawAll += chunk;
    buf += chunk;
    // 按行解析,保留最后一段不完整的行到下次
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) processLine(line);
  }
  const tail = decoder.decode();
  if (tail) {
    if (!seenDataLine) rawAll += tail;
    buf += tail;
  }
  if (buf) processLine(buf);

  const streamed = out.trim() || reasoningOut.trim();
  if (streamed) return streamed;

  // 未收到任何 SSE `data:` 行时,兼容「要流式却回了非流式 JSON」的上游中转站。
  if (!seenDataLine) {
    const trimmed = rawAll.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      let json: any = null;
      try {
        json = JSON.parse(trimmed);
      } catch {
        // 非 JSON 文本忽略
      }
      if (json?.error) throw new ApiError(json.error.message || '副 API 返回错误');
      if (json) return extractContent(json);
    }
  }
  return '';
}

/** 把可能是 string / content-parts 数组 / 其他类型的值转成文本;非字符串成分一律丢弃。 */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    let out = '';
    for (const part of value) {
      if (typeof part === 'string') out += part;
      else if (part && typeof part === 'object') {
        const text = (part as Record<string, unknown>).text;
        if (typeof text === 'string') out += text;
      }
    }
    return out;
  }
  return '';
}

/**
 * 从响应体提取答案文本。
 * 标准链:message.content / choices[0].text / data.content;
 * 推理模型(如 deepseek-v4-flash)可能把整段答案(思维链+最终 JSON)全放进
 * reasoning / reasoning_content / thinking 而 content 为空——标准链全空时回退取之,
 * 混入的思维链由 parseImagePlan 的 JSON 块扫描自然剔除。
 */
export function extractContent(data: any): string {
  const msg = data?.choices?.[0]?.message;
  const content =
    textOf(msg?.content) || textOf(data?.choices?.[0]?.text) || textOf(data?.content);
  if (content.trim()) return content.trim();
  return (
    textOf(msg?.reasoning) || textOf(msg?.reasoning_content) || textOf(msg?.thinking)
  ).trim();
}

/* ============ 跟随主 API(主界面当前在用的 API 设置) ============ */

/** 跟随主 API 时的响应上限:够装下思维链 + 输出,避免被主 API 默认 max tokens 截断。 */
const MAIN_API_RESPONSE_LENGTH = 65535;

/**
 * 是否具备「跟随主 API」的条件:ST 暴露了 generateRaw(稳定 API)即可。
 * 不再依赖连接管理/连接档——直接借用主界面当前正在用的 API。
 */
export function mainApiAvailable(): boolean {
  return typeof getContext()?.generateRaw === 'function';
}

/**
 * 用「当前主 API」(主界面正在用的聊天补全/文本补全设置)发一次补全。
 * 走 ST 的 generateRaw:只发我们给的这几条消息,不带聊天历史/角色卡;无需连接档。
 * quiet 类型内部强制非流式,返回清洗后的整段文本;失败抛 ApiError。
 *
 * ⚠️ 这条路径的请求体由 ST 构造,带不上 `tool_choice: 'none'`,第三方 fetch 拦截器
 * (如 Kemini 防截断脚本)仍可能改写它。生成 tag 尽量指派副 API 渠道,走 buildRequestBody 那条路。
 */
export async function requestViaMainApi(messages: ChatMsg[], opts: RequestOptions = {}): Promise<string> {
  const ctx = getContext();
  if (typeof ctx?.generateRaw !== 'function') {
    throw new ApiError('当前 ST 版本不支持 generateRaw,无法跟随主 API');
  }

  // 历史埋点。跟随主 API 走 ST 内部黑盒,拿不到 usage,token 一律靠估算。
  const historyId = safeHistory(() =>
    beginLlm({
      source: opts.source || '未标注',
      channelName: FOLLOW_MAIN_API,
      model: '',
      stream: false,
      messages,
    }),
  );

  try {
    const content = (await ctx.generateRaw({ prompt: messages, responseLength: MAIN_API_RESPONSE_LENGTH }))?.trim();
    if (!content) throw new ApiError('空回复');
    // 与副 API 同口径:验收不过记失败,不记「成功」
    opts.validate?.(content);
    if (historyId !== null) {
      safeHistory(() =>
        finishLlm(historyId, {
          response: content,
          promptTokens: null,
          completionTokens: null,
          tokensEstimated: true,
        }),
      );
      void estimateTokens(historyId, messages, content);
    }
    return content;
  } catch (e) {
    if (historyId !== null) {
      const aborted = e instanceof DOMException && e.name === 'AbortError';
      safeHistory(() => failLlm(historyId, e instanceof Error ? e.message : String(e), aborted));
    }
    throw e;
  }
}

/** Drawing-only safe projection. Never dispatches the native preset/roleplay assembly pipeline. */
export async function requestViaExplicitDrawingApi(
  messages: ChatMsg[],
  opts: RequestOptions & { channel?: ApiChannel; usePreset?: boolean; presetName?: string } = {},
): Promise<string> {
  const ctx = getContext();
  const active = ctx?.chatCompletionSettings;
  const helper = getTavernHelperPresetReader();
  const named = opts.presetName?.trim();
  if (opts.presetName !== undefined && !named) throw new ApiError('请先选择绘图预设');
  if (named && !opts.channel) {
    throw new ApiError('指定预设的隔离请求需要配置绘图副 API；不会改用主聊天完整预设。');
  }
  let preset = active;
  let caption = '跟随主 API（独立绘图）';
  if (opts.usePreset) {
    if (named) {
      try { preset = helper?.getPreset?.(named)?.settings; }
      catch { throw new ApiError('无法读取指定绘图预设参数；本次未发送。'); }
      if (!preset) throw new ApiError('无法读取指定绘图预设参数；本次未发送。');
    }
    if (!preset) throw new ApiError('无法读取当前绘图预设参数；本次未发送。');
    caption = (named || '当前预设') + '（仅参数）';
  }
  const scalar = (v: unknown, low: number, high: number): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= low && v <= high ? v : undefined;
  const presetEffort = typeof preset?.reasoning_effort === 'string' ? preset.reasoning_effort.trim().toLowerCase() : '';
  const effort = ['none', 'minimal', 'min', 'low', 'medium', 'high', 'xhigh', 'max'].includes(presetEffort)
    ? presetEffort === 'min' ? 'minimal' : presetEffort : undefined;
  if (opts.channel) {
    const channel = opts.channel;
    if (!channel.url || !channel.model) throw new ApiError('绘图副 API 渠道未配置完整');
    const excludes = new Set((channel.excludeParams ?? []).map(x => x.trim()));
    const selected = {...channel, reasoningEffort: excludes.has('reasoning_effort') ? '' : (channel.reasoningEffort?.trim() || effort || '') };
    const stream = Boolean(channel.stream);
    const body = buildRequestBody(selected, messages, normalizeUrl(channel.url), stream);
    if (opts.usePreset) {
      for (const [nativeName, wireName, low, high] of [
        ['top_p_openai','top_p',0,1], ['freq_pen_openai','frequency_penalty',-2,2],
        ['pres_pen_openai','presence_penalty',-2,2],
      ] as const) {
        const value = scalar(preset?.[nativeName] ?? preset?.[wireName], low, high);
        if (value !== undefined && !excludes.has(wireName)) body[wireName] = value;
      }
    }
    // These fields are mandatory for a safe explicit transport, even if old channel excludes list them.
    if (!Array.isArray(body.messages) || !body.model || !body.chat_completion_source ||
      (body.chat_completion_source === 'custom' ? !body.custom_url || !body.custom_include_headers : !body.reverse_proxy)) {
      throw new ApiError('副 API 的参数排除含绘图连接必需字段；本次未发送。');
    }
    body.tool_choice = 'none';
    return requestExplicitBody(body, messages, {channelName:opts.usePreset ? caption : channel.name,model:channel.model,stream,timeoutSec:channel.timeoutSec}, opts);
  }
  const mainApi = (ctx as (typeof ctx & { mainApi?: string }) | undefined)?.mainApi;
  const source = active?.chat_completion_source;
  if (!active || mainApi !== 'openai' || (source !== 'openai' && source !== 'custom' && source !== 'openrouter')) {
    throw new ApiError('当前主 API 不支持隔离绘图；请配置 OpenAI 兼容的绘图副 API。本次未发送。');
  }
  const model = active[`${source}_model`];
  if (typeof model !== 'string' || !model.trim() || model === 'OR_Website') {
    throw new ApiError('当前主 API 缺少明确绘图模型；本次未发送。');
  }
  const safeText = (v: unknown) => typeof v === 'string' ? v.trim() : '';
  const customOverride = (v: unknown) => typeof v === 'string' ? Boolean(v.trim()) : v != null && v !== false;
  const stream = Boolean(active.stream_openai);
  const body: Record<string, unknown> = {
    chat_completion_source: source, model, stream, max_tokens: MAIN_API_RESPONSE_LENGTH,
    messages: messages.map(({role, content}) => ({role, content})), tool_choice: 'none',
    temperature: scalar(active.temp_openai, 0, 2) ?? 1,
  };
  if (source === 'custom') {
    // Arbitrary native YAML can replace the normalized messages or overwrite transport credentials.
    if (!safeText(active.custom_url) || [active.custom_include_headers, active.custom_include_body, active.custom_exclude_body].some(customOverride)) {
      throw new ApiError('主 API 的 Custom 自定义请求无法确认隔离；请配置绘图副 API。本次未发送。');
    }
    body.custom_url = active.custom_url;
  }
  if (source === 'openai' && safeText(active.reverse_proxy)) {
    body.reverse_proxy = active.reverse_proxy;
    body.proxy_password = typeof active.proxy_password === 'string' ? active.proxy_password : '';
  }
  for (const [nativeName, wireName, low, high] of [
    ['top_p_openai','top_p',0,1], ['freq_pen_openai','frequency_penalty',-2,2],
    ['pres_pen_openai','presence_penalty',-2,2],
  ] as const) {
    const value = scalar(active[nativeName], low, high);
    if (value !== undefined) body[wireName] = value;
  }
  if (effort && source !== 'openrouter') body.reasoning_effort = effort;
  return requestExplicitBody(body, messages, {channelName:caption,model,stream}, opts);
}

export async function testChannel(channel: ApiChannel): Promise<{ ok: boolean; message: string }> {
  const primaryUrl = normalizeUrl(channel.url);
  try {
    const reply = await requestCompletionAtUrl(
      channel,
      [{ role: 'user', content: '回复"ok"两个字符即可。' }],
      primaryUrl,
      { source: '连通性测试' },
    );
    const changed = channel.url.trim().replace(/\/+$/, '') !== primaryUrl;
    if (changed) channel.url = primaryUrl;
    return {
      ok: true,
      message: `连通正常${changed ? `,已采用:${primaryUrl}` : ''},返回:${reply.slice(0, 40)}`,
    };
  } catch (e) {
    if (!(e instanceof ApiError) || (e.status !== 404 && e.status !== 405)) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }

    const fallbackUrl = alternateUrl(primaryUrl);
    if (!fallbackUrl || fallbackUrl === primaryUrl) {
      return { ok: false, message: e.message };
    }
    try {
      const reply = await requestCompletionAtUrl(
        channel,
        [{ role: 'user', content: '回复"ok"两个字符即可。' }],
        fallbackUrl,
        { source: '连通性测试(备用地址)' },
      );
      channel.url = fallbackUrl;
      return {
        ok: true,
        message: `连通正常,已自动改用:${fallbackUrl},返回:${reply.slice(0, 40)}`,
      };
    } catch {
      // 备用地址也失败时保留首个错误,避免把模型名等真实问题掩盖成路径错误。
      return { ok: false, message: e.message };
    }
  }
}

const STATUS_URL = '/api/backends/chat-completions/status';

/**
 * 拉取渠道可用的模型列表(走 ST 的 /status 代理,标准 /v1/models)。
 * 只需 url + key,不需要先填 model。
 */
export async function fetchModels(
  channel: Pick<ApiChannel, 'url' | 'key'> & Partial<Pick<ApiChannel, 'timeoutSec'>>,
): Promise<string[]> {
  const ctx = getContext();
  if (!ctx) throw new ApiError('SillyTavern 上下文不可用');
  if (!channel.url) throw new ApiError('请先填写 API 地址');

  const body = {
    chat_completion_source: 'openai',
    reverse_proxy: normalizeUrl(channel.url),
    proxy_password: channel.key || '',
  };

  const timeoutSec = validTimeoutSec(channel.timeoutSec);
  return withTimeout(timeoutSec, undefined, '拉取模型', async signal => {
    const resp = await fetch(STATUS_URL, {
      method: 'POST',
      headers: ctx.getRequestHeaders(),
      body: JSON.stringify(body),
      signal,
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new ApiError(`拉取模型失败 (${resp.status}): ${text.slice(0, 200)}`);
    }

    const data = await resp.json();
    if (data?.error && !Array.isArray(data?.data)) {
      throw new ApiError(data?.message || '拉取模型失败');
    }

    const list: unknown = data?.data ?? data?.models ?? [];
    if (!Array.isArray(list)) return [];
    return list
      .map((m: any) => (typeof m === 'string' ? m : m?.id))
      .filter((x: unknown): x is string => typeof x === 'string' && x.length > 0)
      .sort();
  });
}
