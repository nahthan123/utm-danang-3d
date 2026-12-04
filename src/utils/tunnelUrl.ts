/**
 * Routes remote Pinggy/Ngrok WebSocket and command URLs through the local :8000 relay
 * so browsers bypass tunnel interstitial screens and cross-origin blocks seamlessly.
 */

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function getLocalBackendHost(): string {
  if (typeof window !== 'undefined' && window.location?.hostname) {
    const h = window.location.hostname;
    if (LOCAL_HOSTNAMES.has(h)) return `${h}:8000`;
  }
  return '127.0.0.1:8000';
}

export function isRemoteTunnelUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (!['ws:', 'wss:', 'http:', 'https:'].includes(parsed.protocol)) return false;
    return !LOCAL_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function resolveTelemetryWsUrl(rawWsUrl: string): string {
  const trimmed = rawWsUrl.trim();
  if (!isRemoteTunnelUrl(trimmed)) return trimmed;
  return `ws://${getLocalBackendHost()}/ws/telemetry-relay?target=${encodeURIComponent(trimmed)}`;
}

export function resolveCommandsUrl(rawWsUrl: string): string {
  let directCmdUrl = 'http://localhost:8001/api/commands';
  try {
    const parsed = new URL(rawWsUrl.trim());
    const proto = parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 'https:' : 'http:';
    directCmdUrl = `${proto}//${parsed.host}/api/commands`;
  } catch {
    return directCmdUrl;
  }
  if (!isRemoteTunnelUrl(rawWsUrl)) return directCmdUrl;
  return `http://${getLocalBackendHost()}/api/commands-relay?target=${encodeURIComponent(directCmdUrl)}`;
}
