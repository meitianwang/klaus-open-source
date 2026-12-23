import { isWecomCatalogEntry, isWecomTarget, wecomKeys, wecomServer } from './wecom';
import { emailSettings } from '../../../shared/email-presets';
import type { Json } from '../../ipc/contract';
import { object, type JsonObject } from '../service-types';
import { setEnabled, serverConfig } from './entries';
import { declaredSecretKeys, extractLegacyPlaintextSecrets } from './secret-store';

const variable = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function supplied(template: Json, values: JsonObject): boolean {
  if (typeof template === 'string') return [...template.matchAll(variable)].some(match => typeof values[match[1]!] === 'string');
  if (Array.isArray(template)) return template.some(value => supplied(value, values));
  return template !== null && typeof template === 'object' && Object.values(template).some(value => supplied(value, values));
}

function materialize(
  template: Json,
  values: JsonObject,
  secretKeys: ReadonlySet<string>,
  savedSecretKeys: ReadonlySet<string>,
  clearedSecretKeys: ReadonlySet<string> = new Set(),
): Json {
  if (typeof template === 'string') {
    return template.replace(variable, (_match, key: string) => {
      if (secretKeys.has(key)) {
        const hasIncoming = typeof values[key] === 'string' && values[key]!.length > 0;
        if (!hasIncoming && !savedSecretKeys.has(key) && !clearedSecretKeys.has(key)) {
          throw new Error('A value is required for ' + key);
        }
        // Keep a literal placeholder in config.toml; real secret bytes stay in McpSecretStore.
        return '${' + key + '}';
      }
      if (typeof values[key] !== 'string' || !values[key]) throw new Error('A value is required for ' + key);
      return values[key] as string;
    });
  }
  if (Array.isArray(template)) return template.map(value => materialize(value, values, secretKeys, savedSecretKeys, clearedSecretKeys));
  if (template !== null && typeof template === 'object') {
    const out: JsonObject = {};
    for (const [key, value] of Object.entries(template)) {
      out[key] = materialize(value, values, secretKeys, savedSecretKeys, clearedSecretKeys);
    }
    return out;
  }
  return template;
}

/** Reauthorization changes only declared credential slots, preserving unrelated user settings. */
function refreshSlots(
  previous: Json,
  template: Json,
  values: JsonObject,
  secretKeys: ReadonlySet<string>,
  savedSecretKeys: ReadonlySet<string>,
  clearedSecretKeys: ReadonlySet<string>,
): Json {
  if (!supplied(template, values)) return previous;
  if (typeof template === 'string' || Array.isArray(template)) {
    return materialize(template, values, secretKeys, savedSecretKeys, clearedSecretKeys);
  }
  return {
    ...object(previous),
    ...Object.fromEntries(
      Object.entries(object(template))
        .filter(([, value]) => supplied(value, values))
        .map(([key, value]) => [key, refreshSlots(object(previous)[key] ?? null, value, values, secretKeys, savedSecretKeys, clearedSecretKeys)]),
    ),
  };
}

function stripSecretEnvPlaceholders(config: JsonObject, secretKeys: ReadonlySet<string>): void {
  if (!secretKeys.size) return;
  if (config.env !== null && typeof config.env === 'object' && !Array.isArray(config.env)) {
    const envObj = config.env as JsonObject;
    for (const key of secretKeys) {
      if (Object.hasOwn(envObj, key)) delete envObj[key];
    }
    if (Object.keys(envObj).length === 0) delete config.env;
  }
}

export interface PreparedBuiltinInstall {
  config: JsonObject;
  secretUpdates: Record<string, string>;
  clearedSecretKeys: string[];
}

export function prepareBuiltinInstall(
  id: string,
  previous: Json | undefined,
  entry: JsonObject,
  input: unknown,
  options: { savedSecretKeys?: ReadonlySet<string>; clearSecrets?: readonly string[] } = {},
): PreparedBuiltinInstall {
  const template = object(entry.config);
  const environment = { ...object(input) };
  const declared = new Set(
    (Array.isArray(entry.envKeys) ? entry.envKeys : [])
      .map(row => object(row).key)
      .filter((key): key is string => typeof key === 'string'),
  );
  const secretKeys = declaredSecretKeys(entry);
  const clearSet = new Set((options.clearSecrets ?? []).filter(key => secretKeys.has(key)));
  const effectiveSavedSecrets = new Set(
    [...(options.savedSecretKeys ?? [])].filter(key => !clearSet.has(key)),
  );

  if (id === wecomServer) {
    if (!isWecomCatalogEntry(entry) || (previous !== undefined && !isWecomTarget(object(previous)))) {
      throw new Error('Invalid WeCom connector target or credential fields');
    }
    for (const key of wecomKeys) {
      const value = environment[key];
      if (!value && (effectiveSavedSecrets.has(key) || (previous !== undefined && clearSet.has(key)))) continue;
      if (typeof value !== 'string' || value.length > 512 || /[\s\x00-\x1f\x7f]/.test(value) || !value) {
        throw new Error('Enter a valid WeCom Bot ID and Secret without spaces');
      }
    }
    if (environment.WECOM_BOT_ID && !environment.WECOM_BOT_SECRET) {
      throw new Error('Re-enter the Secret when changing the WeCom Bot ID');
    }
  }

  if (id === 'email') {
    const prior = object(object(previous).env);
    const settings = emailSettings({ ...prior, ...environment });
    const slot = 'EMAIL_AUTH_CODE';
    const keys = [...Object.keys(settings), slot];
    const env = object(template.env);
    if (!secretKeys.has(slot) || template.command !== '@klaus/runtime-node' || template.type !== 'stdio'
      || JSON.stringify(template.args) !== JSON.stringify(['@klaus/mcp-servers/email-mcp.cjs'])
      || keys.length !== Object.keys(env).length || keys.some(key => env[key] !== '${' + key + '}')
      || Object.keys(prior).some(key => !keys.includes(key))) throw new Error('Invalid email connector target');
    if (!clearSet.has(slot) && !environment[slot]) {
      if (!effectiveSavedSecrets.has(slot)) throw new Error('An email app password is required');
      if (Object.entries(settings).some(([key, value]) => value !== prior[key])) throw new Error('Re-enter the app password when changing email settings');
    }
    Object.assign(environment, settings);
  }

  const secretUpdates: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(environment)) {
    if (!declared.has(key) || typeof value !== 'string' || value.length > 16_384 || /[\r\n\0]/.test(value)) {
      throw new Error('Invalid catalog environment field: ' + key);
    }
    if (!value) {
      if (secretKeys.has(key) && effectiveSavedSecrets.has(key)) {
        // Blank input for an already-saved secret preserves the encrypted value unchanged.
        continue;
      }
      throw new Error('A value is required for ' + key);
    }
    if (secretKeys.has(key)) {
      Object.defineProperty(secretUpdates, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      clearSet.delete(key);
    }
  }

  const normalizedEnvironment = Object.fromEntries(
    Object.entries(environment).filter(([key, value]) => !(secretKeys.has(key) && value === '' && effectiveSavedSecrets.has(key))),
  );

  if (!serverConfig(id, template)) throw new Error('The catalog transport is invalid');
  let config: JsonObject;
  if (previous === undefined) {
    config = object(materialize(template, normalizedEnvironment, secretKeys, effectiveSavedSecrets));
  } else {
    const legacy = extractLegacyPlaintextSecrets(previous, entry);
    for (const [k, v] of Object.entries(legacy.extracted)) {
      if (!Object.hasOwn(secretUpdates, k) && !clearSet.has(k) && !effectiveSavedSecrets.has(k)) {
        Object.defineProperty(secretUpdates, k, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        effectiveSavedSecrets.add(k);
      }
    }
    config = legacy.sanitized;
    if (Object.keys(normalizedEnvironment).length || clearSet.size > 0) {
      const changedTarget = (config.type ?? 'stdio') !== (template.type ?? 'stdio')
        || (typeof template.url === 'string' && !template.url.includes('${') && !supplied(template.url, normalizedEnvironment) && config.url !== template.url)
        || (typeof template.command === 'string' && (config.command !== template.command
          || (secretKeys.size > 0 && !JSON.stringify(template.args ?? []).includes('${')
            && JSON.stringify(config.args ?? []) !== JSON.stringify(template.args ?? []))));
      if (changedTarget) {
        throw new Error('The installed server target differs from this catalog entry; review its settings before replacing credentials');
      }
      if (Object.keys(normalizedEnvironment).length) {
        config = object(refreshSlots(config, template, normalizedEnvironment, secretKeys, effectiveSavedSecrets, clearSet));
      }
    }
  }

  stripSecretEnvPlaceholders(config, secretKeys);
  if (entry.auth === 'oauth' && !Object.hasOwn(config, 'oauth')) config.oauth = {};
  const missingClearedSecret = [...clearSet].some(key => !Object.hasOwn(secretUpdates, key) && !effectiveSavedSecrets.has(key));
  setEnabled(config, !missingClearedSecret);
  if (!serverConfig(id, config)) throw new Error('The installed MCP server configuration is invalid');
  return {
    config,
    secretUpdates,
    clearedSecretKeys: [...clearSet],
  };
}

export function installBuiltinEntry(id: string, previous: Json | undefined, entry: JsonObject, input: unknown): JsonObject {
  return prepareBuiltinInstall(id, previous, entry, input).config;
}
