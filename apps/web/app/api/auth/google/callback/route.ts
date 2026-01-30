import { NextResponse } from "next/server";
import { getOAuthClient, saveOAuthTokens } from "@drive-sort-agent/shared";

const USER_ID = 1;
export const runtime = "nodejs";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  if (!code) {
    return NextResponse.json({ error: "Missing code" }, { status: 400 });
  }

  const oauth2Client = getOAuthClient();
  const { tokens } = await oauth2Client.getToken(code);
  await saveOAuthTokens(USER_ID, tokens);

  return NextResponse.redirect(new URL("/", request.url));
}
