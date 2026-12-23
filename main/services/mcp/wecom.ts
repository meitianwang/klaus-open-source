import { object, type JsonObject } from '../service-types';

export const wecomServer = 'wecom-docs';
export const wecomScript = '@klaus/mcp-servers/wecom-mcp.cjs';
export const wecomKeys = ['WECOM_BOT_ID', 'WECOM_BOT_SECRET'];

// Credentials are only valid for the bundled, fixed-origin bridge. A catalog
// refresh must not add a loader, command-line argument or plaintext slot.
export function isWecomTarget(config: JsonObject): boolean {
  return (config.type ?? 'stdio') === 'stdio' && config.command === '@klaus/runtime-node'
    && Array.isArray(config.args) && config.args.length === 1 && config.args[0] === wecomScript
    && !config.cwd && !config.url && Object.keys(object(config.env)).every(key => wecomKeys.includes(key));
}

export function isWecomCatalogEntry(entry: JsonObject): boolean {
  const template = object(entry.config);
  const fields = entry.envKeys;
  return isWecomTarget(template) && template.type === 'stdio' && entry.auth === 'apikey'
    && Object.keys(template).every(key => ['type', 'command', 'args', 'env'].includes(key))
    && Array.isArray(fields) && fields.length === wecomKeys.length
    && wecomKeys.every(key => object(template.env)[key] === '${' + key + '}'
      && fields.some(field => object(field).key === key && object(field).secret === true));
}
