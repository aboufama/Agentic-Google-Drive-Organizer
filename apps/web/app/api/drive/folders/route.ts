import { NextResponse } from "next/server";
import { getDriveClient, prisma } from "@drive-sort-agent/shared";

const USER_ID = 1;
const FOLDER_MIME = "application/vnd.google-apps.folder";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function escapeQuery(value: string) {
  return value.replace(/'/g, "\\'");
}

export async function GET(request: Request) {
  const token = await prisma.googleToken.findUnique({ where: { userId: USER_ID } });
  if (!token) {
    return NextResponse.json({ error: "Not connected" }, { status: 401 });
  }

  const scope = token.scope || "";
  const hasDriveScope =
    scope.includes("https://www.googleapis.com/auth/drive") ||
    scope.includes("https://www.googleapis.com/auth/drive.readonly") ||
    scope.includes("https://www.googleapis.com/auth/drive.metadata.readonly");
  if (!hasDriveScope) {
    return NextResponse.json(
      {
        error:
          "Missing Drive scope. Reconnect with broader permissions to list folders.",
        scope,
      },
      { status: 403 }
    );
  }

  const { searchParams } = new URL(request.url);
  const query = searchParams.get("query")?.trim() || "";
  const limit = Math.min(Number(searchParams.get("limit") || 100), 200);
  const pageToken = searchParams.get("pageToken") || undefined;
  const mode = searchParams.get("mode") || "recent";
  const parentId = searchParams.get("parentId") || undefined;

  try {
    const drive = await getDriveClient(USER_ID);

    // Hierarchical browsing mode
    if (mode === "children" || parentId) {
      const targetParentId = parentId || "root";

      const response = await drive.files.list({
        q: `'${targetParentId}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`,
        fields: "nextPageToken, files(id, name, parents)",
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        corpora: "allDrives",
        spaces: "drive",
        pageSize: limit,
        pageToken,
        orderBy: "name",
      });

      const folders = (response.data.files || []).map((folder) => ({
        id: folder.id,
        name: folder.name,
        parentId: targetParentId,
      }));

      // Build breadcrumb path by walking up the parent chain
      const breadcrumbs: Array<{ id: string; name: string }> = [];
      if (targetParentId !== "root") {
        let currentId = targetParentId;
        for (let i = 0; i < 10; i++) {
          try {
            const meta = await drive.files.get({
              fileId: currentId,
              fields: "id, name, parents",
              supportsAllDrives: true,
            });
            if (!meta.data.id || !meta.data.name) break;
            breadcrumbs.unshift({ id: meta.data.id, name: meta.data.name });
            const parents = meta.data.parents || [];
            if (parents.length === 0) break;
            currentId = parents[0];
          } catch {
            break;
          }
        }
      }

      return NextResponse.json({
        folders,
        breadcrumbs,
        parentId: targetParentId,
        nextPageToken: response.data.nextPageToken || null,
      });
    }

    // Flat list mode (original behavior)
    const q = query
      ? `mimeType='${FOLDER_MIME}' and trashed=false and name contains '${escapeQuery(query)}'`
      : `mimeType='${FOLDER_MIME}' and trashed=false`;

    const response = await drive.files.list({
      q,
      fields: "nextPageToken, files(id, name)",
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      corpora: "allDrives",
      spaces: "drive",
      pageSize: limit,
      pageToken,
      orderBy: query ? "name" : mode === "all" ? "name" : "modifiedTime desc",
    });

    const folders = (response.data.files || []).map((folder) => ({
      id: folder.id,
      name: folder.name,
    }));

    return NextResponse.json({ folders, nextPageToken: response.data.nextPageToken || null });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Drive list failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/* ─── create folder in Drive (for picker) ─── */

export async function POST(request: Request) {
  const token = await prisma.googleToken.findUnique({ where: { userId: USER_ID } });
  if (!token) {
    return NextResponse.json({ error: "Not connected" }, { status: 401 });
  }

  const { parentId, name } = await request.json();
  if (!parentId || !name) {
    return NextResponse.json({ error: "parentId and name required" }, { status: 400 });
  }

  try {
    const drive = await getDriveClient(USER_ID);
    const created = await drive.files.create({
      requestBody: {
        name,
        parents: [parentId],
        mimeType: FOLDER_MIME,
      },
      fields: "id, name",
      supportsAllDrives: true,
    });

    return NextResponse.json({
      id: created.data.id,
      name: created.data.name,
      parentId,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Create failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
