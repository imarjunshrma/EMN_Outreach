import { randomBytes } from 'node:crypto';
import type { RouteDef } from '../http/router.js';

export const CHATGPT_MCP_PATH = '/api/v1/mcp/chatgpt';
export const CHATGPT_SCOPE = 'mcp:chatgpt';
export const CHATGPT_INTERNAL_HEADER = 'x-outvexa-mcp-internal';
export const chatgptInternalToken = randomBytes(32).toString('hex');

const credentialPaths = [
  /^\/api-keys(?:\/|$)/,
  /^\/ai\/providers(?:$|\/[^/]+(?:\/test)?$)/,
  /^\/email-accounts\/(?:oauth\/|smtp$|import(?:\/|$))/,
  /^\/copilot\/voice\/session$/,
  /\/webhook-token$/,
];

export function chatgptAllows(route: Pick<RouteDef, 'auth' | 'path' | 'method' | 'tag' | 'aiOwnerOnly'>) {
  const prefix = '/w/:workspaceId';
  if (route.auth !== 'workspace' || (route.path !== prefix && !route.path.startsWith(prefix + '/'))) return false;
  const path = route.path.slice(prefix.length);
  if (route.aiOwnerOnly && !/^\/(?:ai-runs(?:\/|$)|ai-queue$)/.test(path)) return false;
  if (credentialPaths.some((pattern) => pattern.test(path))) return false;
  if (route.method === 'post' && ['/invitations', '/webhooks'].includes(path)) return false;
  if (route.tag === 'Integrations' || route.tag === 'Data providers') return route.method === 'get' || path.endsWith('/test');
  return true;
}

const credentialField = /^(?:credentials?|authorization|token|accessToken|refreshToken|sessionToken|bearerToken|encrypted.*|.*(?:apiKey|secret|password|passwordHash|keyHash)|inviteUrl|webhookUrl)$/i;

function isCredentialField(name: string) {
  return credentialField.test(name.replace(/[_-]/g, ''));
}

export function redactChatgptCredentials(value: unknown, hideWebhookUrls = false, redactWorkflowUrls = true): unknown {
  if (Array.isArray(value)) return value.map((item) => redactChatgptCredentials(item, hideWebhookUrls, redactWorkflowUrls));
  if (!value || typeof value !== 'object') return value;
  const fields = value as Record<string, unknown>;
  const hideUrl = hideWebhookUrls || (redactWorkflowUrls && fields.action === 'trigger_webhook');
  return Object.fromEntries(Object.entries(fields)
    .filter(([name]) => !isCredentialField(name) && !(hideUrl && name === 'url'))
    .map(([name, field]) => [name, redactChatgptCredentials(field, hideUrl, redactWorkflowUrls)]));
}
