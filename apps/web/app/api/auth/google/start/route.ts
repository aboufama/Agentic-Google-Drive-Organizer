import { NextResponse } from "next/server";
import { getGoogleAuthUrl } from "@drive-sort-agent/shared";

export const runtime = "nodejs";

export async function GET() {
  const url = getGoogleAuthUrl();
  return NextResponse.redirect(url);
}
