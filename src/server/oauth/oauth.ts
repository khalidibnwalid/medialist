import { db } from "@/server/db";
import { oauthClientsTable, oauthCodesTable, oauthRefreshTokensTable, OAuthClient } from "@/server/db/schema";
import { $createSession, $generateSessionToken, $invalidateSession } from "@/server/utils/auth/session";
import { and, eq, isNull, lt } from "drizzle-orm";
import { $hashSecret, $randomToken, $verifyPkce, matchesRegisteredRedirectUri } from "./utils";

const CODE_LIFETIME = 1000 * 60 * 10; // 10 minutes
const REFRESH_TOKEN_LIFETIME = 1000 * 60 * 60 * 24 * 90; // 90 days
/** clients that never got a token are deleted after this */
const UNUSED_CLIENT_LIFETIME = 1000 * 60 * 60 * 24; // 1 day
/** access tokens are sessions, see SESSION_LIFETIME */
export const ACCESS_TOKEN_LIFETIME_SECONDS = 60 * 60 * 24 * 30;

export class OAuthError extends Error {
    constructor(public error: string, public description: string, public status = 400) {
        super(description)
    }
    toJSON() {
        return { error: this.error, error_description: this.description }
    }
}

export async function $registerClient(name: string, redirectUris: string[]) {
    // registration is open (MCP clients register themselves), keep abandoned registrations from piling up
    await db.delete(oauthClientsTable).where(and(
        isNull(oauthClientsTable.lastUsedAt),
        lt(oauthClientsTable.createdAt, new Date(Date.now() - UNUSED_CLIENT_LIFETIME)),
    ))

    const [client] = await db.insert(oauthClientsTable).values({
        id: $randomToken(16),
        name,
        redirectUris,
        createdAt: new Date(),
    }).returning()
    return client
}

export async function $getClient(clientId: unknown): Promise<OAuthClient | null> {
    if (typeof clientId !== 'string' || !clientId || clientId.length > 100) return null
    const [client] = await db.select().from(oauthClientsTable).where(eq(oauthClientsTable.id, clientId)).limit(1)
    return client ?? null
}

export interface AuthorizeParams {
    clientId: string
    redirectUri: string
    codeChallenge: string
    scope?: string | null
    resource?: string | null
}

/** @returns the plain code, only its hash is stored */
export async function $createAuthorizationCode(userId: string, params: AuthorizeParams) {
    // expired codes that were never exchanged
    await db.delete(oauthCodesTable).where(lt(oauthCodesTable.expiresAt, new Date()))

    const code = $randomToken()
    await db.insert(oauthCodesTable).values({
        id: $hashSecret(code),
        clientId: params.clientId,
        userId,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        scope: params.scope ?? null,
        resource: params.resource ?? null,
        expiresAt: new Date(Date.now() + CODE_LIFETIME),
    })
    return code
}

export interface TokenResponse {
    access_token: string
    token_type: "Bearer"
    expires_in: number
    refresh_token: string
    scope?: string
}

async function issueTokens(clientId: string, userId: string, scope: string | null, userAgent?: string): Promise<TokenResponse> {
    const accessToken = $generateSessionToken()
    const session = await $createSession(accessToken, userId, userAgent)

    const refreshToken = $randomToken()
    await db.insert(oauthRefreshTokensTable).values({
        id: $hashSecret(refreshToken),
        clientId,
        userId,
        sessionId: session.id,
        scope,
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_LIFETIME),
        createdAt: new Date(),
    })
    await db.update(oauthClientsTable).set({ lastUsedAt: new Date() }).where(eq(oauthClientsTable.id, clientId))

    return {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_LIFETIME_SECONDS,
        refresh_token: refreshToken,
        ...(scope ? { scope } : {}),
    }
}

export async function $exchangeAuthorizationCode(
    { code, clientId, redirectUri, codeVerifier }: { code: unknown, clientId: unknown, redirectUri: unknown, codeVerifier: unknown },
    userAgent?: string,
) {
    if (typeof code !== 'string' || !code || typeof clientId !== 'string')
        throw new OAuthError('invalid_request', 'code and client_id are required')

    // single use: deleted before anything else, a replayed code always fails
    const [row] = await db.delete(oauthCodesTable).where(eq(oauthCodesTable.id, $hashSecret(code))).returning()
    if (!row || row.expiresAt.getTime() < Date.now())
        throw new OAuthError('invalid_grant', 'The authorization code is invalid or expired')
    if (row.clientId !== clientId)
        throw new OAuthError('invalid_grant', 'The authorization code was issued to another client')
    if (redirectUri !== row.redirectUri)
        throw new OAuthError('invalid_grant', 'redirect_uri does not match the authorization request')
    if (!$verifyPkce(codeVerifier, row.codeChallenge))
        throw new OAuthError('invalid_grant', 'PKCE verification failed')

    return await issueTokens(row.clientId, row.userId, row.scope, userAgent)
}

/** rotates the refresh token and replaces the session (access token) it was tied to */
export async function $refreshTokens({ refreshToken, clientId }: { refreshToken: unknown, clientId: unknown }, userAgent?: string) {
    if (typeof refreshToken !== 'string' || !refreshToken || typeof clientId !== 'string')
        throw new OAuthError('invalid_request', 'refresh_token and client_id are required')

    const [row] = await db.delete(oauthRefreshTokensTable)
        .where(eq(oauthRefreshTokensTable.id, $hashSecret(refreshToken)))
        .returning()
    if (!row || row.expiresAt.getTime() < Date.now())
        throw new OAuthError('invalid_grant', 'The refresh token is invalid or expired')
    if (row.clientId !== clientId)
        throw new OAuthError('invalid_grant', 'The refresh token was issued to another client')

    await $invalidateSession(row.sessionId)
    return await issueTokens(row.clientId, row.userId, row.scope, userAgent)
}

export const $isRegisteredRedirectUri = (client: OAuthClient, redirectUri: string) =>
    matchesRegisteredRedirectUri(redirectUri, client.redirectUris)
