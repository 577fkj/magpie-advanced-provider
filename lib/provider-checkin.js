import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { accountHeaders, protocolOf, providerBaseURLs, providerCredentials } from "./provider-config.js";
import { withCheckinSession } from "./checkin-session.js";
import { xingchiCheckin } from "./checkin-xingchi.js";
import { omniaiCheckin } from "./checkin-omniai.js";
import { chatflowsaiCheckin } from "./checkin-chatflowsai.js";
import { apikeyCasaCheckin } from "./checkin-apikey-casa.js";
import { agentRouterCheckin } from "./checkin-agentrouter.js";
import { agentRouterAccountCheckin } from "./checkin-agentrouter-account.js";
import { anyRouterAccount } from "./anyrouter.js";
import { zenshiCheckin } from "./checkin-zenshi.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const OUTCOMES = new Set(["claimed", "done", "ineligible", "inactive", "captcha", "failed"]);
const failed = (message) => ({ outcome: "failed", message });
let uploadSequence = 0;

function checkinResult(result, secrets) {
  if (!result || typeof result !== "object" || !OUTCOMES.has(result.outcome)) return failed("签到代码未返回有效的 outcome");
  const output = { outcome: result.outcome };
  // Only forward the documented host fields, never arbitrary script data.
  if (typeof result.message === "string") {
    output.message = [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length)
      .reduce((message, secret) => message.split(secret).join("[REDACTED]"), result.message).slice(0, 2000);
  }
  for (const field of ["credit", "streak"]) if (typeof result[field] === "number" && Number.isFinite(result[field]) && result[field] >= 0) output[field] = result[field];
  const until = typeof result.until === "number" ? result.until : typeof result.until === "string" ? Date.parse(result.until) : NaN;
  if (Number.isFinite(until) && until > 0 && until <= 8640000000000000) output.until = new Date(until).toISOString();
  return output;
}

// Trusted administrator code, not a sandbox. No import, compilation, network or
// user code runs until Magpie actually calls auth.checkin.
export function createProviderCheckin(config) {
  const checkin = config.checkin;
  let handler, pending, uploadURL;
  const load = async () => {
    if (handler) return handler;
    if (checkin.type === "preset") handler = checkin.preset === "omniai" ? omniaiCheckin
      : checkin.preset === "chatflowsai" ? chatflowsaiCheckin
        : checkin.preset === "apikey-casa" ? apikeyCasaCheckin
      : checkin.preset === "agentrouter" ? agentRouterCheckin
        : checkin.preset === "agentrouter-account" ? agentRouterAccountCheckin
        : checkin.preset === "anyrouter" ? (ctx) => anyRouterAccount(config, "checkin", ctx.signal)
          : checkin.preset === "zenshi" ? zenshiCheckin(config) : xingchiCheckin;
    else if (checkin.type === "code") handler = new AsyncFunction("ctx", `"use strict";\n${checkin.source}`);
    else {
      // A unique URL keeps module-level state private to this provider instance;
      // reuse it on later calls so the native import cache still applies.
      if (checkin.type === "upload") uploadURL ??= `data:text/javascript;base64,${Buffer.from(checkin.source, "utf8").toString("base64")}#checkin-${++uploadSequence}`;
      const module = await import(checkin.type === "upload" ? uploadURL : pathToFileURL(resolve(PACKAGE_ROOT, checkin.source.trim())).href);
      if (typeof module.default !== "function") throw new Error("Missing default checkin function");
      handler = module.default;
    }
    return handler;
  };
  const run = async (provider) => {
    const controller = new AbortController();
    let timer;
    try {
      const baseURLs = providerBaseURLs(config), keys = providerCredentials(config, config.id), protocol = protocolOf(config);
      const headers = accountHeaders(config.headers ?? {}, keys[0], protocol);
      const credential = typeof config.cred === "string" ? config.cred : "";
      const refreshToken = checkin.refreshToken ?? "";
      const secrets = [...keys, ...Object.values(config.headers ?? {}), credential, credential.trim(), credential.trim().replace(/^Bearer\s+/i, ""), refreshToken, refreshToken.trim()];
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error("Checkin timed out")); }, checkin.timeoutMs ?? 15000);
      });
      const execute = async () => {
        const fn = await load();
        controller.signal.throwIfAborted();
        const request = (input, init, manualRedirect = false) => {
          const target = input instanceof Request ? input : new URL(String(input), baseURLs[0]);
          const req = new Request(target, init);
          return fetch(req, { signal: AbortSignal.any([controller.signal, req.signal]), redirect: manualRedirect ? "manual" : "error",
            ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
            ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
          });
        };
        const context = { id: config.id, baseURL: baseURLs[0].replace(/\/$/, ""), baseURLs, protocol,
          key: keys[0], keys, credential, refreshToken, headers, provider: provider === undefined ? undefined : structuredClone(provider),
          signal: controller.signal, fetch: request,
          ...(checkin.type === "preset" && checkin.preset === "agentrouter"
            ? { fetchManualRedirect: (input, init) => request(input, init, true) } : {}) };
        return checkinResult(checkin.type === "preset" && !["agentrouter", "agentrouter-account", "anyrouter", "zenshi"].includes(checkin.preset)
          ? await withCheckinSession(config, { ...context, secrets }, fn)
          : await fn(checkin.type === "preset" && checkin.preset === "zenshi" ? { ...context, secrets } : context), secrets);
      };
      return await Promise.race([deadline, execute()]);
    } catch {
      return failed(controller.signal.aborted ? "签到超时，请检查签到代码或上游服务" : "签到执行失败，请检查签到代码或上游服务");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
  return (_getAuth, provider) => {
    if (!pending) pending = run(provider).finally(() => { pending = undefined; });
    return pending;
  };
}
