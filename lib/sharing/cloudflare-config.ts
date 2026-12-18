import type { CloudflareConfig } from './settings';

export function validateConfig(config: CloudflareConfig): void {
  if (!config.apiToken.trim())
    throw new Error('Add a Cloudflare API token in Sharing settings.');
  if (!/^[a-f0-9]{32}$/i.test(config.accountId))
    throw new Error('Enter the 32-character Cloudflare account ID.');
  if (!/^[a-z0-9][a-z0-9-]{0,57}$/.test(config.projectName))
    throw new Error(
      'Enter a valid Pages project name (lowercase letters, digits and hyphens).',
    );
  if (!/^[a-f0-9-]{36}$/i.test(config.accessAppId))
    throw new Error(
      'Enter the Access application ID from Zero Trust → Access → Applications.',
    );
  teamIssuer(config.teamDomain);
}
export function teamIssuer(value: string): string {
  const host = value
    .trim()
    .replace(/^https:\/\//, '')
    .replace(/\/$/, '');
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(host))
    throw new Error('Enter your team domain, such as your-team.cloudflareaccess.com.');
  return `https://${host}`;
}
