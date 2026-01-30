# drive-sort-agent

Proof-of-concept agentic Google Drive sorter. Drag a file, let the pipeline classify it, and it ends up inside a restricted Drive root folder.

## Features
- Google Drive OAuth (offline access, refresh token stored encrypted in Postgres)
- Drag/drop upload UI with live SSE progress
- Agentic sorter pipeline (OpenAI Responses API)
  1) Filename-only agent decision
  2) OCR/text agent decision
  3) Pixelated vision agent decision
  4) Optional Agent Question with timeout auto-resolve
- Folder cache under a user-chosen root folder
- BullMQ worker + Redis queue
- Prisma + Postgres

## Tech stack
- Next.js 14 (App Router) + TypeScript
- TailwindCSS
- Prisma + Postgres
- Redis + BullMQ
- Node.js worker (TypeScript)
- OCR: tesseract.js
- PDF rendering: pdfjs-dist + @napi-rs/canvas
- Vision + agent: OpenAI Responses API (image inputs supported)

## Setup

1) Start Postgres + Redis
```bash
cd drive-sort-agent
docker compose up -d
```

2) Install dependencies
```bash
pnpm i
```

3) Configure environment
```bash
cp .env.example .env
```
Fill in Google OAuth values and generate a token key:
```bash
openssl rand -base64 32
```
Set `TOKEN_ENCRYPTION_KEY` to that value.
Optional: set `OPENAI_MODEL` (default `gpt-4o-mini`) and `OPENAI_BASE_URL` if using a compatible endpoint.

4) Run migrations + seed
```bash
pnpm db:migrate
```

5) Run the web app + worker (two terminals)
```bash
pnpm dev
```
```bash
pnpm worker
```

App runs at `http://localhost:3000`.

## Root folder ID
After connecting Google Drive, the UI asks for a root folder ID and a short workspace description (used as context for the agent on every step). You can either search folders in the UI or paste an ID from the Drive URL:
```
https://drive.google.com/drive/folders/<FOLDER_ID>
```
Paste `<FOLDER_ID>` in the form. The agent will only create/move files inside this root.

## Pipeline behavior
- **Agent routing** happens at each step (filename, OCR, vision). The agent can create any folders under the root.
- **Agent question** if still ambiguous
  - If unanswered for `TIMEOUT_MINUTES` (default 3), the agent auto-moves to `/Misc/YYYY`
- **Deletes require confirmation** (agent will request confirmation through the UI)
- **Agent notes** can be sent from the UI. If idle, they run immediately; if a job is in progress, they run after.
- **Agent context** includes a Drive tree snapshot (folders + files with IDs) before each agent call.

## Agent tools
The agent can call tools to manage the root space:
- `list_folders`, `search_folders`
- `add_folder`
- `move_current_file` (uploads the current job file into a chosen folder)
- `move_drive_file` (move existing Drive file by fileId)
- `move_folder` (move existing Drive folder)
- `ask_user` (creates a UI prompt with choices)
- `delete_folder`, `delete_file` (always require confirmation)

## Local storage
Uploads are stored in `/uploads` and derived previews in `/uploads/previews` at the repo root.

## Acceptance criteria checklist
1) `docker compose up -d` brings up Postgres + Redis.
2) `pnpm i` then `pnpm db:migrate` then `pnpm dev` and `pnpm worker` starts both.
3) User can connect Google, set root folder ID, drag file.
4) Filename-only agent can directly choose a folder and move the file.
5) If uncertain, OCR/text step calls the agent with extracted text.
6) If still uncertain, vision step calls the agent with a pixelated preview.
7) If still ambiguous, Agent Question appears; if unanswered for `TIMEOUT_MINUTES`, auto-moves to `/Misc/YYYY`.
8) After completion, UI returns to idle state with ASCII face.

## Notes
- This is a PoC. It assumes a single user (id=1).
- The OpenAI step is optional. If `OPENAI_API_KEY` is missing, the agent steps are skipped and the UI asks for a destination.
- The app never deletes files and only writes under the chosen root folder.
