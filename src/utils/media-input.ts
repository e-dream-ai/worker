const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MEDIA_INPUT_DESCRIPTION = 'a dream UUID or an https URL on an allowed host';

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export function absoluteMediaUrl(url?: string | null): string | undefined {
  if (!url) {
    return undefined;
  }
  return url.startsWith('http://') || url.startsWith('https://') ? url : `https://${url}`;
}

export function parseHostList(input: string): ReadonlySet<string> {
  const hosts = input
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);

  for (const host of hosts) {
    const candidate = `https://${host}`;
    if (!URL.canParse(candidate) || new URL(candidate).hostname !== host) {
      throw new Error(`"${host}" is not a hostname, list hostnames only, without a scheme, port or path`);
    }
  }

  return new Set(hosts);
}

export function parseAllowedUrl(input: string, allowedHosts: ReadonlySet<string>): URL | undefined {
  if (!URL.canParse(input)) {
    return undefined;
  }

  const url = new URL(input);
  const isAllowed =
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    allowedHosts.has(url.hostname);

  return isAllowed ? url : undefined;
}
