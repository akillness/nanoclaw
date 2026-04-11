/**
 * Credential proxy for container isolation.
 * Containers connect here instead of directly to the Anthropic API.
 * The proxy injects real credentials so containers never see them.
 *
 * Two auth modes:
 *   API key:  Proxy injects x-api-key on every request.
 *   OAuth:    Container CLI exchanges its placeholder token for a temp
 *             API key via /api/oauth/claude_cli/create_api_key.
 *             Proxy injects real OAuth token on that exchange request;
 *             subsequent requests carry the temp key which is valid as-is.
 */
import { createServer, Server } from 'http';
import { execFileSync } from 'child_process';
import { request as httpsRequest } from 'https';
import { request as httpRequest, RequestOptions } from 'http';

import { readEnvFile } from './env.js';
import { logger } from './logger.js';

export type AuthMode = 'api-key' | 'oauth';

export interface ProxyConfig {
  authMode: AuthMode;
}

function normalizeSlotName(slot: string): string {
  return slot
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_');
}

function readAuthSecretsForSlot(slot?: string): Record<string, string> {
  const defaultKeys = [
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
  ];
  const defaultSecrets = readEnvFile(defaultKeys);
  if (!slot || slot === 'default') return defaultSecrets;

  const normalized = normalizeSlotName(slot);
  const slotSecrets = readEnvFile([
    `ANTHROPIC_API_KEY_${normalized}`,
    `CLAUDE_CODE_OAUTH_TOKEN_${normalized}`,
    `ANTHROPIC_AUTH_TOKEN_${normalized}`,
  ]);

  return {
    ANTHROPIC_API_KEY: slotSecrets[`ANTHROPIC_API_KEY_${normalized}`],
    CLAUDE_CODE_OAUTH_TOKEN:
      slotSecrets[`CLAUDE_CODE_OAUTH_TOKEN_${normalized}`],
    ANTHROPIC_AUTH_TOKEN: slotSecrets[`ANTHROPIC_AUTH_TOKEN_${normalized}`],
    ANTHROPIC_BASE_URL: defaultSecrets.ANTHROPIC_BASE_URL,
  };
}

function detectAuthModeFromSecrets(secrets: Record<string, string>): AuthMode {
  return secrets.ANTHROPIC_API_KEY ? 'api-key' : 'oauth';
}

function extractSlotFromUrl(url: string | undefined): {
  slot?: string;
  upstreamPath: string;
} {
  const raw = url || '/';
  const match = raw.match(/^\/__slot\/([^/]+)(\/.*|$)/);
  if (!match) return { upstreamPath: raw };
  const upstreamPath = match[2] || '/';
  return { slot: decodeURIComponent(match[1]), upstreamPath };
}

export function startCredentialProxy(
  port: number,
  host = '127.0.0.1',
): Promise<Server> {
  const baseSecrets = readAuthSecretsForSlot();

  const upstreamUrl = new URL(
    baseSecrets.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
  );
  const isHttps = upstreamUrl.protocol === 'https:';
  const makeRequest = isHttps ? httpsRequest : httpRequest;

  function getGitHubToken(): string | null {
    const githubSecrets = readEnvFile(['GITHUB_TOKEN']);
    if (githubSecrets.GITHUB_TOKEN) return githubSecrets.GITHUB_TOKEN;

    try {
      const token = execFileSync('gh', ['auth', 'token'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return token || null;
    } catch {
      return null;
    }
  }

  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      if (req.url === '/github/git-credential') {
        const token = getGitHubToken();
        if (!token) {
          res.writeHead(503, { 'content-type': 'text/plain' });
          res.end('GitHub token unavailable');
          return;
        }

        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`username=x-access-token\npassword=${token}\n`);
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const { slot, upstreamPath } = extractSlotFromUrl(req.url);
        const secrets = readAuthSecretsForSlot(slot);
        const authMode = detectAuthModeFromSecrets(secrets);
        const oauthToken =
          secrets.CLAUDE_CODE_OAUTH_TOKEN || secrets.ANTHROPIC_AUTH_TOKEN;
        const body = Buffer.concat(chunks);
        const headers: Record<string, string | number | string[] | undefined> =
          {
            ...(req.headers as Record<string, string>),
            host: upstreamUrl.host,
            'content-length': body.length,
          };

        // Strip hop-by-hop headers that must not be forwarded by proxies
        delete headers['connection'];
        delete headers['keep-alive'];
        delete headers['transfer-encoding'];

        if (authMode === 'api-key') {
          // API key mode: inject x-api-key on every request
          delete headers['x-api-key'];
          headers['x-api-key'] = secrets.ANTHROPIC_API_KEY;
        } else {
          // OAuth mode: replace placeholder Bearer token with the real one
          // only when the container actually sends an Authorization header
          // (exchange request + auth probes). Post-exchange requests use
          // x-api-key only, so they pass through without token injection.
          if (headers['authorization']) {
            delete headers['authorization'];
            if (oauthToken) {
              headers['authorization'] = `Bearer ${oauthToken}`;
            }
          }
        }

        const upstream = makeRequest(
          {
            hostname: upstreamUrl.hostname,
            port: upstreamUrl.port || (isHttps ? 443 : 80),
            path: upstreamPath,
            method: req.method,
            headers,
          } as RequestOptions,
          (upRes) => {
            res.writeHead(upRes.statusCode!, upRes.headers);
            upRes.pipe(res);
          },
        );

        upstream.on('error', (err) => {
          logger.error(
            { err, url: req.url },
            'Credential proxy upstream error',
          );
          if (!res.headersSent) {
            res.writeHead(502);
            res.end('Bad Gateway');
          }
        });

        upstream.write(body);
        upstream.end();
      });
    });

    server.listen(port, host, () => {
      logger.info(
        { port, host, authMode: detectAuthModeFromSecrets(baseSecrets) },
        'Credential proxy started',
      );
      resolve(server);
    });

    server.on('error', reject);
  });
}

/** Detect which auth mode the host is configured for. */
export function detectAuthMode(): AuthMode {
  return detectAuthModeForSlot();
}

export function detectAuthModeForSlot(slot?: string): AuthMode {
  const secrets = readAuthSecretsForSlot(slot);
  return detectAuthModeFromSecrets(secrets);
}
