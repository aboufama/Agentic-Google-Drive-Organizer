import type { drive_v3 } from "googleapis";
import { createReadStream } from "fs";
import { prisma } from "@drive-sort-agent/shared";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const refreshLocks = new Map<number, Promise<void>>();

async function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function refreshFolderCache(
  drive: drive_v3.Drive,
  driveRootId: number,
  rootFolderId: string
) {
  const existing = refreshLocks.get(driveRootId);
  if (existing) {
    await existing;
    return;
  }

  const task = (async () => {
    // Soft sync: Upsert root, track seen IDs, delete unseen at the end
    // Do NOT delete everything first to avoid UI flashing

    await prisma.folderCache.upsert({
      where: { driveRootId_folderId: { driveRootId, folderId: rootFolderId } },
      update: {
        parentId: null,
        name: "root",
        path: "/",
      },
      create: {
        driveRootId,
        folderId: rootFolderId,
        parentId: null,
        name: "root",
        path: "/",
      },
    });

    const seenIds = new Set<string>();
    seenIds.add(rootFolderId);

    const queue: Array<{ id: string; path: string }> = [{ id: rootFolderId, path: "" }];

    while (queue.length > 0) {
      const { id: parentId, path } = queue.shift()!;
      let pageToken: string | undefined;

      do {
        try {
          const response = await drive.files.list({
            q: `'${parentId}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`,
            fields: "nextPageToken, files(id, name, parents)",
            supportsAllDrives: true,
            includeItemsFromAllDrives: true,
            corpora: "allDrives",
            pageToken,
            pageSize: 1000,
          });

          const folders = response.data.files || [];
          for (const folder of folders) {
            if (!folder.id || !folder.name) continue;
            const folderPath = `${path}/${folder.name}`;
            await prisma.folderCache.upsert({
              where: { driveRootId_folderId: { driveRootId, folderId: folder.id } },
              update: {
                parentId: parentId,
                name: folder.name,
                path: folderPath,
              },
              create: {
                driveRootId,
                folderId: folder.id,
                parentId: parentId,
                name: folder.name,
                path: folderPath,
              },
            });
            seenIds.add(folder.id);
            queue.push({ id: folder.id, path: folderPath });
          }

          pageToken = response.data.nextPageToken || undefined;
          if (pageToken) {
            await delay(150);
          }
        } catch (e) {
          console.error("Sync error in loop", e);
          return; // Stop sync on critical error to avoid partial delete
        }
      } while (pageToken);
    }

    // Delete folders not seen in this scan (orphaned/remote deleted)
    // We only do this if scan completed successfully (queue empty)
    try {
      if (seenIds.size > 0) {
        const seenArray = Array.from(seenIds);
        // Batch delete if too large? For <20k params it's usually ok in Postgres (65k limit)
        await prisma.folderCache.deleteMany({
          where: {
            driveRootId,
            folderId: { notIn: seenArray }
          }
        });
      }
    } catch (e) {
      console.error("Cleanup error", e);
    }

  })();

  refreshLocks.set(driveRootId, task);
  try {
    await task;
  } finally {
    refreshLocks.delete(driveRootId);
  }
}

export async function findFolderByPath(driveRootId: number, path: string) {
  return prisma.folderCache.findFirst({
    where: { driveRootId, path },
  });
}

export async function findFolderById(driveRootId: number, folderId: string) {
  return prisma.folderCache.findUnique({
    where: { driveRootId_folderId: { driveRootId, folderId } },
  });
}

export async function ensureFolderPath(
  drive: drive_v3.Drive,
  driveRootId: number,
  rootFolderId: string,
  path: string
): Promise<{ folderId: string; path: string; createdPaths: string[] }> {
  const parts = path.split("/").filter(Boolean);
  let currentPath = "";
  let parentId = rootFolderId;
  const createdPaths: string[] = [];

  for (const part of parts) {
    currentPath = `${currentPath}/${part}`;
    const existing = await findFolderByPath(driveRootId, currentPath);
    if (existing) {
      parentId = existing.folderId;
      continue;
    }

    // Race-condition guard: check Drive API before creating to prevent
    // two concurrent workers both creating the same folder.
    const existingOnDrive = await drive.files.list({
      q: `name = '${part.replace(/'/g, "\\'")}' and '${parentId}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`,
      fields: "files(id, name)",
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });

    let folderId: string;

    if (existingOnDrive.data.files?.length) {
      // Folder already exists on Drive — use it and sync cache
      folderId = existingOnDrive.data.files[0].id!;
    } else {
      // Truly doesn't exist — create it
      const created = await drive.files.create({
        requestBody: {
          name: part,
          parents: [parentId],
          mimeType: FOLDER_MIME,
        },
        fields: "id, name",
        supportsAllDrives: true,
      });

      folderId = created.data.id!;
      if (!folderId) {
        throw new Error("Failed to create folder");
      }
      createdPaths.push(currentPath);
    }

    await prisma.folderCache.upsert({
      where: { driveRootId_folderId: { driveRootId, folderId } },
      update: {
        parentId,
        name: part,
        path: currentPath,
      },
      create: {
        driveRootId,
        folderId,
        parentId,
        name: part,
        path: currentPath,
      },
    });

    parentId = folderId;
  }

  return { folderId: parentId, path: currentPath || "/", createdPaths };
}

export async function uploadFileToDrive(
  drive: drive_v3.Drive,
  filePath: string,
  mimeType: string | undefined,
  filename: string,
  folderId: string
): Promise<string> {
  const response = await drive.files.create({
    requestBody: {
      name: filename,
      parents: [folderId],
    },
    media: {
      mimeType: mimeType || undefined,
      body: createReadStream(filePath),
    },
    fields: "id",
    supportsAllDrives: true,
  });

  if (!response.data.id) {
    throw new Error("Drive upload failed");
  }

  return response.data.id;
}
