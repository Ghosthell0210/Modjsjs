import path from 'node:path';
import net from 'node:net';

const PRIVATE_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
]);

function isPrivateOrLoopbackIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (version === 6) {
    const normalized = ip.toLowerCase();
    if (
      normalized === '::1' ||
      normalized === '::' ||
      normalized.startsWith('fe80:') ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd')
    ) {
      return true;
    }
    if (normalized.startsWith('::ffff:')) {
      return isPrivateOrLoopbackIp(normalized.slice(7));
    }
    return false;
  }
  return false;
}

export function validateMoodleHost(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('La URL de la instancia Moodle es obligatoria.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL de Moodle inválida.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Solo se permiten esquemas https:// o http:// para Moodle.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    PRIVATE_HOSTNAMES.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateOrLoopbackIp(host)
  ) {
    throw new Error('Host no permitido: no se permiten direcciones locales o privadas.');
  }
  // Normalize trailing slash, strip query/hash
  const basePath = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
  return `${parsed.protocol}//${parsed.host}${basePath}`;
}

export function validateProxyUrl(rawProxy?: string | null): string | undefined {
  if (!rawProxy || !rawProxy.trim()) return undefined;
  const trimmed = rawProxy.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL de proxy inválida.');
  }
  const allowedProtocols = new Set(['http:', 'https:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:']);
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new Error('Protocolo de proxy no soportado (usa http, https, socks4 o socks5).');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    PRIVATE_HOSTNAMES.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateOrLoopbackIp(host)
  ) {
    throw new Error('Dirección de proxy no permitida.');
  }
  return parsed.toString();
}

export function sanitizeFilename(rawName: string): string {
  const base = path.basename((rawName || 'archivo').replace(/\\/g, '/'));
  const cleaned = base.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').trim();
  return cleaned || 'archivo';
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function redactSensitiveText(text: string, extraSecrets: string[] = []): string {
  let result = text || '';
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 3) {
      result = result.split(secret).join('[REDACTADO]');
    }
  }
  // Redact Telegram bot tokens
  result = result.replace(/\b\d{6,12}:[A-Za-z0-9_-]{25,}\b/g, '[TOKEN_TELEGRAM_REDACTADO]');
  // Redact MoodleSession / sesskey / logintoken / token query params
  result = result.replace(/(MoodleSession\s*=\s*)([^;\s]+)/gi, '$1[REDACTADO]');
  result = result.replace(/([?&](?:sesskey|logintoken|token|password|wstoken)=)([^&\s]+)/gi, '$1[REDACTADO]');
  result = result.replace(/("(?:password|token|sesskey|logintoken|MoodleSession)"\s*:\s*")([^"]*)(")/gi, '$1[REDACTADO]$3');
  return result;
}
