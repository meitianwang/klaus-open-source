import { isDeepStrictEqual } from 'node:util';
import type { Json } from '../../ipc/contract';
import { ChannelSettingsStore } from '../channels/settings-store';
import { object, type JsonObject } from '../service-types';
import type { PreparedBuiltinInstall } from './builtin-config';

export const dingTalkServer = 'dingtalk-docs';
export const dingTalkScript = '@klaus/mcp-servers/dingtalk-mcp.cjs';
const operator = 'DINGTALK_OPERATOR';
const appId = 'DINGTALK_CLIENT_ID';
const appSecret = 'DINGTALK_CLIENT_SECRET';
const fields = [operator, appId, appSecret];
const target = { type: 'stdio', command: '@klaus/runtime-node', args: [dingTalkScript] };
export const dingTalkCatalog = {
  id: dingTalkServer, auth: 'apikey',
  config: { ...target, env: Object.fromEntries(fields.map(key => [key, '${' + key + '}'])) },
  envKeys: fields.map(key => ({ key, secret: true })),
};

export function validDingTalkCatalog(entry: JsonObject): boolean {
  const keys = entry.envKeys;
  return entry.auth === 'apikey' && entry.deviceAuth === undefined && isDeepStrictEqual(entry.config, dingTalkCatalog.config)
    && Array.isArray(keys) && keys.length === fields.length
    && fields.every(key => keys.some(row => object(row).key === key && object(row).secret === true));
}

export function isDingTalkTarget(config: JsonObject): boolean {
  return config.type === target.type && config.command === target.command && isDeepStrictEqual(config.args, target.args)
    && !config.url && !config.cwd && Object.keys(object(config.env)).every(key => fields.includes(key));
}

// Read the existing chat account without copying its envelope into MCP storage.
function channelAccount(root: string, decrypt: boolean) {
  const account = new ChannelSettingsStore(root).configuration('dingtalk', decrypt);
  const id = account.client_id || account.clientId;
  const secret = account.client_secret || account.clientSecret;
  if (!['1', 'true'].includes(account.enabled ?? '') || !id || !secret
    || (decrypt && /^[a-f0-9]{32}:[a-f0-9]+$/i.test(secret))) return undefined;
  return { [appId]: id, [appSecret]: secret };
}

export function prepareDingTalk(root: string, previous: Json | undefined, entry: JsonObject, input: JsonObject,
  saved: ReadonlySet<string>, clear: readonly string[]): PreparedBuiltinInstall {
  if (!validDingTalkCatalog(entry) || (previous !== undefined && !isDingTalkTarget(object(previous)))) {
    throw new Error('Invalid DingTalk connector target or credential fields');
  }
  const updates: Record<string, string> = {};
  const cleared = new Set(clear);
  for (const [key, value] of Object.entries(input)) {
    if (!fields.includes(key) || typeof value !== 'string' || value.length > 512 || /[\s\x00-\x1f\x7f]/.test(value)) {
      throw new Error('Invalid DingTalk credential. Check the fields and remove spaces.');
    }
    if (value) { updates[key] = value; cleared.delete(key); }
  }
  if ([...cleared].some(key => !saved.has(key) || !fields.includes(key))) throw new Error('Unknown DingTalk credential');
  const present = (key: string) => !!updates[key] || (saved.has(key) && !cleared.has(key));
  if (!present(operator) && !cleared.has(operator)) throw new Error('请填写本人 unionId、userId 或手机号。Enter your DingTalk identity.');
  if (updates[operator] && !/^(?:(?:unionId|userId):[^:]+|(?:mobile:)?\+?\d{6,15}|[^:]+)$/i.test(updates[operator])) {
    throw new Error('Enter a unionId, userId:ID or mobile number.');
  }
  if (present(appId) !== present(appSecret) || (updates[appId] && !updates[appSecret])) {
    throw new Error('请成对填写或清空应用凭据。Enter or clear both Client ID and Client Secret.');
  }
  if (present(operator) && !present(appId) && !channelAccount(root, false)) {
    throw new Error('请先配置钉钉聊天通道，或同时填写 Client ID 和 Client Secret。Configure DingTalk chat or enter both app credentials.');
  }
  const config: JsonObject = { ...object(previous), ...target };
  if (present(operator)) delete config.enabled;
  else config.enabled = false;
  return { config, secretUpdates: updates, clearedSecretKeys: [...cleared] };
}

export function dingTalkLaunchSecrets(root: string, secrets: Record<string, string>): Record<string, string> | undefined {
  if (!secrets[operator] || Object.keys(secrets).some(key => !fields.includes(key))) return undefined;
  if (secrets[appId] || secrets[appSecret]) return secrets[appId] && secrets[appSecret] ? secrets : undefined;
  const account = channelAccount(root, true);
  return account && { ...account, [operator]: secrets[operator] };
}
