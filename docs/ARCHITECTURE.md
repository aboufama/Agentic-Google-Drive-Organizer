# Drive Sort Agent -- Architecture

## System Overview

Drive Sort Agent connects to a user's Google Drive, accepts file uploads, and uses an agentic pipeline to sort files into a user-selected root folder. The system runs locally and consists of two main processes:

- **Next.js 14 web app** -- serves the UI and API routes
- **BullMQ worker** -- runs the sorting pipeline and performs Drive operations

Both processes are backed by **Postgres** (via Prisma) for persistent state and **Redis** for job queues.

---

## Repo Layout

```
/drive-sort-agent
  /apps/web              Next.js 14 App Router -- UI + API routes
  /apps/worker           BullMQ worker -- sorting pipeline + Drive operations
  /packages/shared       Prisma client, queue definitions, Google Drive client, shared utilities
  /prisma                Schema + migrations
  /docs                  Architecture + aesthetics documentation
  docker-compose.yml     Postgres + Redis
  .env.example           Env template
```

---

## Key Runtime Components

### Web App (`apps/web`)

**UI** -- Single-page application featuring a drag/drop zone, folder tree, talk bar, meeting recorder, and question popups.

**API routes** -- All backend logic exposed through Next.js App Router API routes:

| Route | Purpose |
|---|---|
| `POST /api/auth/google/start` | Redirects to Google OAuth |
| `GET /api/auth/google/callback` | Stores tokens after OAuth |
| `POST /api/auth/disconnect` | Deletes tokens, root, and all cached data |
| `GET /api/state` | Returns connection status + root info; syncs Drive folder name |
| `POST /api/root` | Sets root folder (validates via Drive API, uses actual Drive name) |
| `DELETE /api/root` | Removes root + all associated cached data |
| `POST /api/upload` | Saves files locally, creates jobs, enqueues to quick-match |
| `GET /api/jobs/:id/stream` | SSE stream polling JobEvent table every second |
| `POST /api/jobs/:id/move` | Direct file placement -- bypasses agent, uploads/moves directly |
| `GET /api/jobs/:id/download` | Serves the local file for download |
| `GET /api/folders` | Lists cached folders with file counts |
| `PATCH /api/folders` | Move or rename a folder via Drive API |
| `DELETE /api/folders` | Delete a folder via Drive API |
| `POST /api/record` | Whisper transcription + LLM meeting notes + PDF generation |
| `POST /api/questions/:id/answer` | Answers an agent question |
| `POST /api/instructions` | Creates an INSTRUCTION job |

### Worker (`apps/worker`)

The worker runs two BullMQ queues and a background sync loop.

**Queues:**

| Queue | Concurrency | Purpose |
|---|---|---|
| `quick-match` | 10 | Fast classify using filename + mime + content against sorting rules |
| `drive-jobs` | 2 | Full agent pipeline for files that could not be quick-matched |

**Background sync** -- Refreshes the folder cache from Google Drive every 15 seconds.

### Shared Package (`packages/shared`)

- Prisma client + connection management
- BullMQ queue definitions (`driveQueue`, `quickMatchQueue`)
- Redis connection config
- Google Drive OAuth + client helper (`getDriveClient`)

---

## Three-Tier Sort Pipeline

Every uploaded file passes through up to three tiers. The system exits as soon as a tier produces a high-confidence result.

### Tier 1 -- Quick-Match

- Uses filename + mime type only.
- Concurrency 10, effectively instant.
- If a high-confidence match is found against existing `SortingRule` records, the file is moved directly.

### Tier 2 -- Rule-Match

- Uses filename + mime type + extracted content against `SortingRule` records.
- Requires confidence >= 0.8 and hitCount >= 3.
- No LLM call needed.

### Tier 3 -- Full Agent

- Uses the OpenAI Responses API with a tool-calling loop.
- Only invoked for genuinely new or ambiguous files.
- See the Worker Pipeline section below for details.

---

## Content Extraction

Content is extracted once per file, before the agent runs, and persisted to both `job.content` and `DriveFileCache`.

1. **PDF** -- Full text via `pdf-parse`. If empty (scanned PDF), render page 1 and OCR via `tesseract.js`.
2. **Image** -- OCR via `tesseract.js` (with try/catch for unsupported formats like SVG).
3. **Fallback A** -- If still no content: generate a pixelated preview and describe it with a vision model.
4. **Fallback B** -- Use the original filename.

---

## Worker Pipeline

### UPLOAD Jobs -- Lean Agent

| Setting | Value |
|---|---|
| System prompt | Ultra-concise, focused on speed: "sort into existing folders, be fast and decisive" |
| Tool set | 8 tools |
| Max iterations | 5 |
| Max output tokens | 2048 |

Tools: `think`, `move_current_file`, `move_pending_uploads`, `suggest_destination`, `list_folders`, `search_folders`, `add_folder`, `ask_user`

### INSTRUCTION Jobs -- Full Agent

| Setting | Value |
|---|---|
| Tool set | 22 tools |
| Max iterations | 12 |
| Max output tokens | 4096 |

Handles folder creation, file moves, renames, batch operations, and deletions (with user confirmation).

### Full Tool List

| Category | Tools |
|---|---|
| Folders | `list_folders`, `search_folders`, `add_folder`, `create_folder_structure` |
| Moves | `move_current_file`, `move_pending_uploads`, `move_drive_file`, `move_folder`, `batch_move_files` |
| Inspection | `list_files`, `read_file_content`, `suggest_destination` |
| Modification | `rename_file` |
| Questions | `ask_user` |
| Deletion | `delete_file`, `delete_folders` (batch-capable, requires confirmation) |
| Internal | `think` |

### Folder Race Condition Prevention

`ensureFolderPath` checks the Drive API before creating a folder, preventing concurrent workers from creating duplicates. The `FolderCache` table enforces a unique constraint on `(driveRootId, path)`.

### Local File Cleanup

After successful processing, local upload files and preview images are deleted from disk.

---

## Drag-to-Folder (Manual Override)

Users can drag pending or completed files from the processing view directly onto a folder in the tree. This triggers the following sequence:

1. Calls `POST /api/jobs/:id/move` with the target `folderId` and `folderPath`.
2. For **pending** jobs: uploads from local disk directly to the chosen folder.
3. For **completed** jobs: moves the existing Drive file to the new folder.
4. Upserts a `SortingRule` so similar files auto-sort next time.
5. Closes the SSE stream and updates the UI optimistically.

---

## Data Model (Prisma)

### User

Single-user proof of concept (id: 1).

### GoogleToken

Encrypted refresh token + access token metadata. One-to-one with User.

### DriveRoot

Root folder configuration: `folderId`, `name` (synced from Drive), `description`.

### FolderCache

Cached folder tree under the root.

- Unique on `(driveRootId, folderId)` and `(driveRootId, path)`.
- Stores full path, e.g. `/Finance/Invoices/2026`.

### DriveFileCache

Persistent file content and metadata.

- Fields: `fileId`, `folderId`, `path`, `name`, `content` (human-readable summary), `mimeType`, `size`.
- Unique on `(driveRootId, fileId)`.

### Job

Upload or instruction job.

- `kind`: `UPLOAD` | `INSTRUCTION`
- `status`: `PENDING` | `PROCESSING` | `AWAITING_CONFIRMATION` | `COMPLETED` | `FAILED`
- Stores `localPath`, `mimeType`, `content` (derived), `destFolderId`, `destPath`, `driveFileId`, `error`.

### JobEvent

Append-only job log consumed by SSE streams.

- Types: `log`, `status`, `question`, `complete`, `error`.

### AgentQuestion

User clarification prompts with auto-resolve timeout.

### AgentInstruction

User commands for the agent.

### SortingRule

Learned patterns for auto-sorting.

- Fields: `pattern` (e.g. file extension), destination path, `confidence`, `hitCount`.
- Unique on `(driveRootId, pattern)`.
- Consumed by the quick-match and rule-match tiers.

---

## SSE Event Model

Each job has its own SSE stream (`GET /api/jobs/:id/stream`) that polls the `JobEvent` table every second. Event types are `log`, `status`, `question`, `complete`, and `error`. The UI can open multiple streams simultaneously for multi-file uploads.

---

## Environment Variables

### Required

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `REDIS_URL` | Redis connection string |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | Google OAuth client secret |
| `GOOGLE_REDIRECT_URI` | OAuth redirect URI |
| `ENCRYPTION_KEY` | Used to encrypt refresh tokens at rest |

### Optional

| Variable | Default | Purpose |
|---|---|---|
| `OPENAI_API_KEY` | -- | OpenAI API key for agent and content extraction |
| `OPENAI_MODEL` | -- | Model override |
| `OPENAI_BASE_URL` | -- | Custom API endpoint |
| `TIMEOUT_MINUTES` | 3 | Agent timeout per job |
| `BATCH_LIMIT` | 10 | Max files per batch operation |

---

## Security

- No external storage besides Google Drive.
- File content stored as short summaries in Postgres, not raw files.
- Image previews downscaled before being sent to the vision model.
- Refresh token encrypted at rest via `ENCRYPTION_KEY`.
- Root folder boundary enforced on all operations.
- Deletions require explicit user confirmation.

---

## Local Development

```bash
docker-compose up -d          # Start Postgres + Redis
pnpm i                        # Install dependencies
pnpm db:migrate               # Run Prisma migrations
pnpm dev:all                  # Start web + worker (or run separately below)
# pnpm --filter web dev
# pnpm --filter worker dev
```
