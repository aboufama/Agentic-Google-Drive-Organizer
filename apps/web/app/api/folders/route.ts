import { NextResponse } from "next/server";
import { getDriveClient, prisma } from "@drive-sort-agent/shared";

const USER_ID = 1;
const FOLDER_MIME = "application/vnd.google-apps.folder";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });
  if (!root) {
    return NextResponse.json({ folders: [] });
  }

  const [folders, fileCounts] = await Promise.all([
    prisma.folderCache.findMany({
      where: { driveRootId: root.id },
      orderBy: { path: "asc" },
    }),
    prisma.driveFileCache.groupBy({
      where: { driveRootId: root.id },
      by: ["folderId"],
      _count: true,
    }),
  ]);

  const countMap = Object.fromEntries(
    fileCounts.map((c) => [c.folderId, c._count])
  );

  return NextResponse.json({
    folders: folders.map((folder) => ({
      folderId: folder.folderId,
      path: folder.path,
      fileCount: countMap[folder.folderId] || 0,
    })),
  });
}

/* ─── create folder ─── */

export async function POST(request: Request) {
  const body = await request.json();
  const { path } = body as { path: string };
  if (!path) return NextResponse.json({ error: "path required" }, { status: 400 });

  const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });
  if (!root) return NextResponse.json({ error: "No root folder" }, { status: 400 });

  try {
    const drive = await getDriveClient(USER_ID);
    const parts = path.split("/").filter(Boolean);
    let currentPath = "";
    let parentId = root.folderId;

    for (const part of parts) {
      currentPath = `${currentPath}/${part}`;
      const existing = await prisma.folderCache.findFirst({
        where: { driveRootId: root.id, path: currentPath },
      });
      if (existing) {
        parentId = existing.folderId;
        continue;
      }

      const created = await drive.files.create({
        requestBody: { name: part, parents: [parentId], mimeType: FOLDER_MIME },
        fields: "id",
        supportsAllDrives: true,
      });

      const folderId = created.data.id;
      if (!folderId) return NextResponse.json({ error: "Drive create failed" }, { status: 500 });

      await prisma.folderCache.upsert({
        where: { driveRootId_folderId: { driveRootId: root.id, folderId } },
        update: { parentId, name: part, path: currentPath },
        create: { driveRootId: root.id, folderId, parentId, name: part, path: currentPath },
      });

      parentId = folderId;
    }

    return NextResponse.json({ ok: true, folderId: parentId, path: currentPath });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Create failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

/* ─── delete folder ─── */

export async function DELETE(request: Request) {
  const body = await request.json();
  const { folderId } = body as { folderId: string };
  if (!folderId) return NextResponse.json({ error: "folderId required" }, { status: 400 });

  const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });
  if (!root) return NextResponse.json({ error: "No root folder" }, { status: 400 });

  try {
    const drive = await getDriveClient(USER_ID);
    await drive.files.delete({ fileId: folderId, supportsAllDrives: true });

    const folder = await prisma.folderCache.findUnique({
      where: { driveRootId_folderId: { driveRootId: root.id, folderId } },
    });
    if (folder) {
      await prisma.folderCache.deleteMany({
        where: { driveRootId: root.id, path: { startsWith: folder.path + "/" } },
      });
      await prisma.folderCache.delete({
        where: { driveRootId_folderId: { driveRootId: root.id, folderId } },
      });
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Delete failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

/* ─── move / rename folder ─── */

export async function PATCH(request: Request) {
  const body = await request.json();
  const { folderId, destFolderId, name } = body as {
    folderId: string;
    destFolderId?: string;
    name?: string;
  };
  if (!folderId) {
    return NextResponse.json({ error: "folderId required" }, { status: 400 });
  }
  if (!destFolderId && !name) {
    return NextResponse.json(
      { error: "destFolderId or name required" },
      { status: 400 }
    );
  }

  const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });
  if (!root) return NextResponse.json({ error: "No root folder" }, { status: 400 });

  try {
    const drive = await getDriveClient(USER_ID);

    // ── Rename only (no move) ──
    if (name && !destFolderId) {
      await drive.files.update({
        fileId: folderId,
        requestBody: { name },
        supportsAllDrives: true,
        fields: "id",
      });

      const source = await prisma.folderCache.findUnique({
        where: { driveRootId_folderId: { driveRootId: root.id, folderId } },
      });

      if (source) {
        const oldPath = source.path;
        const parentPath = oldPath.substring(0, oldPath.lastIndexOf("/"));
        const newPath = parentPath ? `${parentPath}/${name}` : `/${name}`;

        // Update descendants first
        const descendants = await prisma.folderCache.findMany({
          where: { driveRootId: root.id, path: { startsWith: oldPath + "/" } },
        });
        for (const d of descendants) {
          await prisma.folderCache.update({
            where: { driveRootId_folderId: { driveRootId: root.id, folderId: d.folderId } },
            data: { path: d.path.replace(oldPath, newPath) },
          });
        }

        // Update file cache paths too
        const files = await prisma.driveFileCache.findMany({
          where: { driveRootId: root.id, path: { startsWith: oldPath } },
        });
        for (const f of files) {
          await prisma.driveFileCache.update({
            where: { driveRootId_fileId: { driveRootId: root.id, fileId: f.fileId } },
            data: { path: f.path.replace(oldPath, newPath) },
          });
        }

        // Update the folder itself
        await prisma.folderCache.update({
          where: { driveRootId_folderId: { driveRootId: root.id, folderId } },
          data: { name, path: newPath },
        });
      }

      return NextResponse.json({ ok: true });
    }

    // ── Move to different parent ──
    const file = await drive.files.get({
      fileId: folderId,
      fields: "parents",
      supportsAllDrives: true,
    });
    const previousParents = (file.data.parents || []).join(",");

    await drive.files.update({
      fileId: folderId,
      addParents: destFolderId!,
      removeParents: previousParents,
      supportsAllDrives: true,
      fields: "id",
    });

    const source = await prisma.folderCache.findUnique({
      where: { driveRootId_folderId: { driveRootId: root.id, folderId } },
    });
    const dest = await prisma.folderCache.findUnique({
      where: { driveRootId_folderId: { driveRootId: root.id, folderId: destFolderId! } },
    });

    if (source && dest) {
      const oldPath = source.path;
      const newPath = dest.path === "/" ? `/${source.name}` : `${dest.path}/${source.name}`;

      const descendants = await prisma.folderCache.findMany({
        where: { driveRootId: root.id, path: { startsWith: oldPath + "/" } },
      });
      for (const d of descendants) {
        await prisma.folderCache.update({
          where: { driveRootId_folderId: { driveRootId: root.id, folderId: d.folderId } },
          data: { path: d.path.replace(oldPath, newPath) },
        });
      }

      await prisma.folderCache.update({
        where: { driveRootId_folderId: { driveRootId: root.id, folderId } },
        data: { path: newPath, parentId: destFolderId! },
      });
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Move/rename failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
