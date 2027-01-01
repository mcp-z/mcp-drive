import { AccountServer } from '@mcp-z/oauth';
import type { AuthorizationServerBearerAuth, CachedToken } from '@mcp-z/oauth-google';
import { AuthorizationServerProvider, createLoopbackCallbackRouter, LoopbackOAuthProvider, ServiceAccountProvider } from '@mcp-z/oauth-google';
import type { Logger, PromptModule, ToolModule } from '@mcp-z/server';
import type { Router } from 'express';
import type { Keyv } from 'keyv';
import { GOOGLE_SCOPE } from '../constants.ts';
import type { ServerConfig } from '../types.ts';

/**
 * Drive OAuth runtime dependencies
 */
export interface OAuthRuntimeDeps {
  logger: Logger;
  tokenStore: Keyv<CachedToken>;
}

/**
 * Auth middleware wrapper with withToolAuth/withResourceAuth/withPromptAuth methods
 * Uses structural constraints to avoid contravariance issues with handler types.
 */
export interface AuthMiddleware {
  withToolAuth<T extends { name: string; config: unknown; handler: unknown }>(module: T): T;
  withResourceAuth<T extends { name: string; template?: unknown; config?: unknown; handler: unknown }>(module: T): T;
  withPromptAuth<T extends { name: string; config: unknown; handler: unknown }>(module: T): T;
}

/**
 * Result of OAuth adapter creation
 */
export interface OAuthAdapters {
  primary: LoopbackOAuthProvider | ServiceAccountProvider | AuthorizationServerProvider;
  middleware: AuthMiddleware;
  accountTools: ToolModule[];
  accountPrompts: PromptModule[];
  /** Bearer gate for '/mcp' in authorization-server mode, always with expectedResource. */
  bearerAuth?: AuthorizationServerBearerAuth;
  /** RFC 9728 protected resource metadata document and paths in authorization-server mode. */
  protectedResourceMetadata?: ReturnType<AuthorizationServerProvider['protectedResourceMetadata']>;
  /** Looks up the authorization server at HTTP startup so misconfiguration fails fast. */
  start?: () => Promise<void>;
  loopbackRouter?: Router;
}

/**
 * Create Drive OAuth adapters based on transport and auth configuration.
 *
 * Returns primary adapter (loopback, service account or authorization server), pre-configured middleware,
 * auth email provider, and pre-selected account tools based on auth mode.
 *
 * Primary adapter selection is based on auth mode:
 * - 'loopback-oauth': LoopbackOAuthProvider (interactive OAuth with token storage)
 * - 'service-account': ServiceAccountProvider (JWT-based authentication)
 * - 'authorization-server': AuthorizationServerProvider (delegated sign-in with RFC 9728 metadata)
 *
 * @param config - Server configuration (transport + auth settings)
 * @param deps - Runtime dependencies (logger, tokenStore, etc.)
 * @returns OAuth adapters with pre-configured middleware and account tools
 * @throws Error if service account mode but no key file provided
 */
export async function createOAuthAdapters(config: ServerConfig, deps: OAuthRuntimeDeps, baseUrl?: string): Promise<OAuthAdapters> {
  const { logger, tokenStore } = deps;

  if (config.auth === 'authorization-server') {
    logger.debug('Creating authorization-server provider', { service: config.name });
    const primary = new AuthorizationServerProvider({
      authorizationServer: config.authorizationServer,
      logger,
    });
    return {
      primary,
      middleware: primary.authMiddleware(),
      accountTools: [],
      accountPrompts: [],
      bearerAuth: primary.bearerAuth(),
      protectedResourceMetadata: primary.protectedResourceMetadata(),
      start: () => primary.start(),
    };
  }

  const resolvedBaseUrl = baseUrl ?? config.baseUrl;
  const oauthStaticConfig = {
    service: config.name,
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    scope: GOOGLE_SCOPE,
    auth: config.auth,
    headless: config.headless,
    redirectUri: config.transport.type === 'stdio' ? undefined : config.redirectUri,
    ...(config.serviceAccountKeyFile && { serviceAccountKeyFile: config.serviceAccountKeyFile }),
    ...(resolvedBaseUrl && { baseUrl: resolvedBaseUrl }),
  };

  // Create primary adapter based on auth mode
  let primary: LoopbackOAuthProvider | ServiceAccountProvider;

  if (config.auth === 'service-account') {
    // Service account mode - JWT-based authentication
    if (!oauthStaticConfig.serviceAccountKeyFile) {
      throw new Error('Service account key file is required when auth mode is "service-account". ' + 'Set GOOGLE_SERVICE_ACCOUNT_KEY_FILE environment variable or use --service-account-key-file flag.');
    }

    logger.debug('Creating service account provider', { service: oauthStaticConfig.service });
    primary = new ServiceAccountProvider({
      keyFilePath: oauthStaticConfig.serviceAccountKeyFile,
      scopes: oauthStaticConfig.scope.split(' '),
      logger,
    });
  } else {
    // Loopback mode - interactive OAuth with token storage
    logger.debug('Creating loopback OAuth provider', { service: oauthStaticConfig.service });
    primary = new LoopbackOAuthProvider({
      service: oauthStaticConfig.service,
      clientId: oauthStaticConfig.clientId,
      clientSecret: oauthStaticConfig.clientSecret,
      scope: oauthStaticConfig.scope,
      headless: oauthStaticConfig.headless,
      logger,
      tokenStore,
      ...(oauthStaticConfig.redirectUri !== undefined && {
        redirectUri: oauthStaticConfig.redirectUri,
      }),
    });
  }

  // Select middleware AND account tools based on auth mode
  let middleware: ReturnType<LoopbackOAuthProvider['authMiddleware']>;
  let accountTools: ToolModule[];
  let accountPrompts: PromptModule[];

  if (!(primary instanceof LoopbackOAuthProvider)) {
    // Service account mode - no account management tools needed (single identity)
    middleware = primary.authMiddleware();
    accountTools = [];
    accountPrompts = [];
    logger.debug('Service account mode - no account tools', { service: oauthStaticConfig.service });
  } else {
    // Loopback OAuth - multi-account mode
    middleware = primary.authMiddleware();

    const result = AccountServer.createLoopback({
      service: oauthStaticConfig.service,
      store: tokenStore,
      logger,
      auth: primary,
    });
    accountTools = result.tools as ToolModule[];
    accountPrompts = result.prompts as PromptModule[];
    logger.debug('Loopback OAuth (multi-account mode)', { service: oauthStaticConfig.service });
  }

  const loopbackRouter = primary instanceof LoopbackOAuthProvider && oauthStaticConfig.redirectUri ? createLoopbackCallbackRouter(primary) : undefined;

  return { primary, middleware, accountTools, accountPrompts, loopbackRouter };
}
