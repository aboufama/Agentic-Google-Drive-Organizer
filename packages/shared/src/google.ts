import { google } from "googleapis";
import type { OAuth2Client } from "google-auth-library";
import { prisma } from "./prisma";
import { decryptToken, encryptToken } from "./crypto";

export function getOAuthClient(): OAuth2Client {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error("Missing Google OAuth env vars");
  }
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

export async function saveOAuthTokens(userId: number, tokens: {
  access_token?: string | null;
  refresh_token?: string | null;
  expiry_date?: number | null;
  scope?: string | null;
}) {
  const refreshToken = tokens.refresh_token;
  const encryptedRefresh = refreshToken ? encryptToken(refreshToken) : undefined;
  const expiryDate = tokens.expiry_date ? new Date(tokens.expiry_date) : undefined;

  const existing = await prisma.googleToken.findUnique({ where: { userId } });
  if (existing) {
    await prisma.googleToken.update({
      where: { userId },
      data: {
        accessToken: tokens.access_token ?? existing.accessToken,
        refreshToken: encryptedRefresh ?? existing.refreshToken,
        expiryDate: expiryDate ?? existing.expiryDate,
        scope: tokens.scope ?? existing.scope,
      },
    });
  } else {
    if (!encryptedRefresh) {
      throw new Error("No refresh token received. Try revoking and re-consenting.");
    }
    await prisma.googleToken.create({
      data: {
        userId,
        accessToken: tokens.access_token ?? undefined,
        refreshToken: encryptedRefresh,
        expiryDate,
        scope: tokens.scope ?? undefined,
      },
    });
  }
}

export async function getDriveClient(userId: number) {
  const token = await prisma.googleToken.findUnique({ where: { userId } });
  if (!token) {
    throw new Error("Google account not connected");
  }

  const oauth2Client = getOAuthClient();
  const refreshToken = decryptToken(token.refreshToken);

  oauth2Client.setCredentials({
    refresh_token: refreshToken,
    access_token: token.accessToken ?? undefined,
    expiry_date: token.expiryDate?.getTime(),
  });

  oauth2Client.on("tokens", async (tokens) => {
    if (!tokens.access_token && !tokens.refresh_token) return;
    await saveOAuthTokens(userId, tokens);
  });

  return google.drive({ version: "v3", auth: oauth2Client });
}

export function getGoogleAuthUrl(): string {
  const oauth2Client = getOAuthClient();
  return oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: [
      "https://www.googleapis.com/auth/drive",
    ],
  });
}
