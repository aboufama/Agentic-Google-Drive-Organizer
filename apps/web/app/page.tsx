"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";

/* ─── types ─── */

interface RootState {
  folderId: string;
  name?: string | null;
  description?: string | null;
}

interface AppState {
  connected: boolean;
  root: RootState | null;
}

interface AgentChoice {
  type: "suggested" | "misc" | "pickExisting" | "custom" | "confirm" | "cancel";
  label: string;
  path?: string;
  folderId?: string;
}

interface AgentQuestion {
  id: number;
  title: string;
  reasoning: string;
  choices: AgentChoice[];
  status?: string;
  jobId?: string;
}

interface LogEntry {
  id: number;
  type: string;
  message: string;
  createdAt: string;
  data?: Record<string, unknown> | null;
  jobId?: string;
}

interface TrackedFile {
  jobId: string;
  name: string;
  status: "pending" | "done" | "failed";
  destPath?: string;
}

interface BrowseFolder {
  id: string;
  name: string;
  parentId?: string;
}

interface Breadcrumb {
  id: string;
  name: string;
}

interface FolderItem {
  path: string;
  folderId: string;
  fileCount: number;
}

interface FolderNode {
  name: string;
  path: string;
  folderId?: string;
  children: FolderNode[];
  fileCount?: number;
  itemCount?: number;
}

/* ─── ascii spinner ─── */

const WORK_FRAMES = ["/", "-", "\\", "|"];

function useAsciiSpinner(active: boolean, interval = 180) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (!active) { setFrame(0); return; }
    const id = setInterval(() => setFrame((p) => (p + 1) % WORK_FRAMES.length), interval);
    return () => clearInterval(id);
  }, [active, interval]);
  return WORK_FRAMES[frame];
}

/* ─── helpers ─── */

function truncateName(name: string, max = 18): string {
  if (name.length <= max) return name;
  const ext = name.lastIndexOf(".");
  if (ext > 0 && name.length - ext <= 6) {
    const stem = name.slice(0, ext);
    const extension = name.slice(ext);
    const allowed = max - extension.length - 1;
    return stem.slice(0, allowed) + "~" + extension;
  }
  return name.slice(0, max - 1) + "~";
}

function buildFolderTree(folders: FolderItem[]): FolderNode {
  const root: FolderNode = { name: "/", path: "/", children: [], fileCount: 0 };
  const idMap = new Map<string, string>();
  const countMap = new Map<string, number>();
  for (const f of folders) {
    idMap.set(f.path, f.folderId);
    countMap.set(f.path, f.fileCount);
  }
  root.folderId = idMap.get("/");
  root.fileCount = countMap.get("/") || 0;

  for (const f of folders) {
    const parts = f.path.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    let current = root;
    let currentPath = "";
    for (const part of parts) {
      currentPath = `${currentPath}/${part}`;
      let child = current.children.find((c) => c.name === part);
      if (!child) {
        child = {
          name: part,
          path: currentPath,
          folderId: idMap.get(currentPath),
          children: [],
          fileCount: countMap.get(currentPath) || 0,
        };
        current.children.push(child);
      }
      current = child;
    }
  }

  const finalizeNode = (node: FolderNode) => {
    node.children.sort((a, b) => a.name.localeCompare(b.name));
    node.itemCount = (node.fileCount || 0) + node.children.length;
    node.children.forEach(finalizeNode);
  };
  finalizeNode(root);
  return root;
}

/* ─── main ─── */

export default function Home() {
  const [state, setState] = useState<AppState>({ connected: false, root: null });
  const [loading, setLoading] = useState(true);
  const [dragActive, setDragActive] = useState(false);
  const [jobIds, setJobIds] = useState<string[]>([]);
  const [, setJobStatus] = useState<Record<string, string>>({});
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [questions, setQuestions] = useState<AgentQuestion[]>([]);
  const [status, setStatus] = useState<string>("idle");
  const [trackedFiles, setTrackedFiles] = useState<TrackedFile[]>([]);

  // setup
  const [rootForm, setRootForm] = useState({ folderId: "", name: "", description: "" });
  const [folderOptions, setFolderOptions] = useState<{ path: string; folderId: string }[]>([]);
  const [browseParentId, setBrowseParentId] = useState<string | null>(null);
  const [browseFolders, setBrowseFolders] = useState<BrowseFolder[]>([]);
  const [browseBreadcrumbs, setBrowseBreadcrumbs] = useState<Breadcrumb[]>([]);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [selectedFolderLabel, setSelectedFolderLabel] = useState("");
  const [pasteMode, setPasteMode] = useState(false);

  // talk bar
  const [talkOpen, setTalkOpen] = useState(false);
  const [talkText, setTalkText] = useState("");
  const [talkStatus, setTalkStatus] = useState("");
  const [modCount, setModCount] = useState<{ files: number; folders: number }>({ files: 0, folders: 0 });
  const [talkDone, setTalkDone] = useState<"done" | "fading" | "typing" | null>(null);
  const [typewriterText, setTypewriterText] = useState("");

  // folder tree
  const [folderData, setFolderData] = useState<FolderItem[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [folderToDelete, setFolderToDelete] = useState<{ id: string; name: string } | null>(null);

  // hopper exit
  const [exiting, setExiting] = useState(false);
  // recording
  const [recording, setRecording] = useState(false);
  const [recordingTime, setRecordingTime] = useState(0);
  const [recordingProcessing, setRecordingProcessing] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [lastRecordingJobId, setLastRecordingJobId] = useState<string | null>(null);
  const [lastRecordingName, setLastRecordingName] = useState("");

  const eventSourceRef = useRef<Map<string, EventSource>>(new Map());
  const jobIdsRef = useRef<string[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const talkRef = useRef<HTMLDivElement>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const recordingStartTimeRef = useRef<number>(0);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioAnimRef = useRef<number | null>(null);

  const latestLog = logs[logs.length - 1];
  const isWorking = status === "working";
  const isDone = status === "done";
  const isError = status === "error";
  const isIdle = status === "idle";
  const hasFiles = trackedFiles.length > 0;

  const pendingFiles = useMemo(() => trackedFiles.filter((f) => f.status === "pending"), [trackedFiles]);
  const doneFiles = useMemo(() => trackedFiles.filter((f) => f.status === "done" || f.status === "failed"), [trackedFiles]);
  const completedCount = useMemo(() => trackedFiles.filter((f) => f.status === "done").length, [trackedFiles]);
  const failedCount = useMemo(() => trackedFiles.filter((f) => f.status === "failed").length, [trackedFiles]);
  const totalCount = trackedFiles.length;

  // Extract ordered unique phases from the full log history so that phases
  // arriving in a single SSE batch (e.g. "matching" then "scanning") each get
  // displayed for a minimum duration instead of the earlier ones being skipped.
  const phaseHistory = useMemo(() => {
    const phases: string[] = [];
    for (const log of logs) {
      const m = log.message.toLowerCase();
      let p = "";
      if (m.includes("quick-match")) p = "matching";
      else if (m.includes("refreshing")) p = "scanning";
      else if (m.includes("building")) p = "mapping";
      else if (m.includes("agent step")) p = "sorting";
      else if (m.includes("ocr")) p = "reading";
      else if (m.includes("vision")) p = "looking";
      else if (m.includes("moved") || m.includes("completed") || m.includes("sorted")) p = "moving";
      else if (m.includes("folder")) p = "organizing";
      else if (m.includes("batch")) p = "batching";
      if (p && phases[phases.length - 1] !== p) phases.push(p);
    }
    return phases;
  }, [logs]);

  // Walk through phaseHistory one entry at a time, holding each for ≥1.2 s.
  const [shownPhaseIdx, setShownPhaseIdx] = useState(-1);
  const phaseTimer = useRef<number | null>(null);

  // Reset when a new batch starts or when not working / no phases yet
  useEffect(() => {
    if (!isWorking || phaseHistory.length === 0) { setShownPhaseIdx(-1); return; }
    if (shownPhaseIdx === -1) setShownPhaseIdx(0);
  }, [isWorking, phaseHistory.length, shownPhaseIdx]);

  // Advance to next phase after minimum hold
  useEffect(() => {
    if (shownPhaseIdx < 0) return;
    if (shownPhaseIdx < phaseHistory.length - 1) {
      phaseTimer.current = window.setTimeout(() => setShownPhaseIdx((i) => i + 1), 1200);
      return () => { if (phaseTimer.current) clearTimeout(phaseTimer.current); };
    }
  }, [shownPhaseIdx, phaseHistory.length]);

  const agentBlurb = useMemo(() => {
    if (isIdle) return "";
    if (isDone) return failedCount > 0 ? "finished" : "done";
    if (isError) return "failed";
    // Use queued phase if available
    if (shownPhaseIdx >= 0 && shownPhaseIdx < phaseHistory.length) {
      return phaseHistory[shownPhaseIdx];
    }
    // Fallback for messages not captured as named phases
    const msg = latestLog?.message || "";
    const words = msg.split(/\s+/).slice(0, 2).join(" ").toLowerCase();
    return words || "working";
  }, [isIdle, isDone, isError, failedCount, shownPhaseIdx, phaseHistory, latestLog]);

  const spinner = useAsciiSpinner(isWorking || recordingProcessing);

  const folderTree = useMemo(() => buildFolderTree(folderData), [folderData]);
  const hasTree = folderData.length > 0;

  /* ─── state management ─── */

  const refreshState = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/state");
      if (!res.ok) {
        throw new Error(`Failed to fetch state: ${res.status}`);
      }
      const data = await res.json();
      setState(data);
      if (data.root?.folderId) {
        setRootForm({
          folderId: data.root.folderId,
          name: data.root.name || "",
          description: data.root.description || "",
        });
        setSelectedFolderLabel(data.root.name || "");
      }
    } catch (err) {
      console.error("Failed to refresh state:", err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { refreshState(); }, [refreshState]);
  useEffect(() => { jobIdsRef.current = jobIds; }, [jobIds]);

  const resetJobUi = useCallback(() => {
    eventSourceRef.current.forEach((s) => s.close());
    eventSourceRef.current.clear();
    setLogs([]);
    setQuestions([]);
    setStatus("working");
    setJobIds([]);
    setJobStatus({});
    setTrackedFiles([]);
    setExiting(false);
    setModCount({ files: 0, folders: 0 });
  }, []);

  const updateAggregateStatus = useCallback((statusMap: Record<string, string>) => {
    const total = jobIdsRef.current.length || Object.keys(statusMap).length || 1;
    const values = Object.values(statusMap);
    const completed = values.filter((v) => v === "COMPLETED").length;
    const failed = values.filter((v) => v === "FAILED").length;
    const done = completed + failed;
    if (done >= total) {
      setStatus(failed > 0 ? "error" : "done");
    } else {
      setStatus("working");
    }
  }, []);

  const fetchFolderTreeRef = useRef<() => void>(() => { });
  const folderRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const debouncedFolderRefresh = useCallback(() => {
    if (folderRefreshTimer.current) clearTimeout(folderRefreshTimer.current);
    folderRefreshTimer.current = setTimeout(() => {
      fetchFolderTreeRef.current();
    }, 800);
  }, []);

  const openStream = useCallback(
    (id: string) => {
      if (eventSourceRef.current.has(id)) return;
      const es = new EventSource(`/api/jobs/${id}/stream`);
      es.addEventListener("log", (event) => {
        const payload = JSON.parse(event.data);
        setLogs((prev) => [...prev, { ...payload, jobId: id }]);
        // refresh tree when agent creates/moves/deletes folders
        const msg = (payload.message || "").toLowerCase();
        if (msg.includes("folder") || msg.includes("moved") || msg.includes("created") || msg.includes("deleted")) {
          debouncedFolderRefresh();
        }
        // track live modification count
        const rawMsg = payload.message || "";
        const batchMatch = rawMsg.match(/Batch moved (\d+)/i);
        const mergeMatch = rawMsg.match(/Merged (\d+) files and (\d+) subfolders/i);
        if (batchMatch) {
          setModCount((prev) => ({ ...prev, files: prev.files + parseInt(batchMatch[1]) }));
        } else if (mergeMatch) {
          setModCount((prev) => ({
            files: prev.files + parseInt(mergeMatch[1]),
            folders: prev.folders + parseInt(mergeMatch[2]),
          }));
        } else if (/file moved|file deleted|file renamed|drive file moved|quick-classify match/i.test(msg)) {
          setModCount((prev) => ({ ...prev, files: prev.files + 1 }));
        } else if (/folder created|folder deleted|folder moved|folder renamed|created folders/i.test(msg)) {
          setModCount((prev) => ({ ...prev, folders: prev.folders + 1 }));
        }
      });
      es.addEventListener("status", (event) => {
        const payload = JSON.parse(event.data);
        const s = payload.data?.status || payload.status || "PROCESSING";
        setJobStatus((prev) => {
          const next = { ...prev, [id]: s };
          updateAggregateStatus(next);
          return next;
        });
      });
      es.addEventListener("question", (event) => {
        const payload = JSON.parse(event.data);
        const q = payload.data || payload;
        setQuestions((prev) => (prev.some((x) => x.id === q.id) ? prev : [...prev, { ...q, jobId: id }]));
      });
      es.addEventListener("complete", (event) => {
        const payload = JSON.parse(event.data);
        const destPath = payload.data?.destPath || payload.destPath;
        setJobStatus((prev) => {
          const next = { ...prev, [id]: "COMPLETED" };
          updateAggregateStatus(next);
          return next;
        });
        setTrackedFiles((prev) =>
          prev.map((f) => (f.jobId === id ? { ...f, status: "done" as const, destPath: destPath || undefined } : f))
        );
        // refresh tree immediately when a job completes
        fetchFolderTreeRef.current();
        es.close();
        eventSourceRef.current.delete(id);
      });
      es.addEventListener("error", () => {
        setJobStatus((prev) => {
          const next = { ...prev, [id]: "FAILED" };
          updateAggregateStatus(next);
          return next;
        });
        setTrackedFiles((prev) =>
          prev.map((f) => (f.jobId === id ? { ...f, status: "failed" as const } : f))
        );
      });
      eventSourceRef.current.set(id, es);
    },
    [updateAggregateStatus, debouncedFolderRefresh]
  );

  /* ─── folder tree ─── */

  const fetchFolderTree = useCallback(async () => {
    const res = await fetch("/api/folders");
    if (res.ok) {
      const data = await res.json();
      setFolderData(data.folders || []);
    }
    setTreeLoading(false);
  }, []);
  fetchFolderTreeRef.current = fetchFolderTree;

  useEffect(() => {
    if (state.connected && state.root) {
      setTreeLoading(true);
      fetchFolderTree();
      // poll for live updates (external drive changes)
      const interval = setInterval(fetchFolderTree, 3000);
      return () => clearInterval(interval);
    }
  }, [state.connected, state.root, fetchFolderTree]);

  useEffect(() => {
    if (isDone) fetchFolderTree();
  }, [isDone, fetchFolderTree]);

  /* ─── hopper exit ─── */

  // capture file count at the moment isDone fires so cleanup timer is stable
  const exitCountRef = useRef(0);

  // Step 1: when done, wait then start exit
  useEffect(() => {
    if (!isDone) {
      setExiting(false);
      return;
    }
    exitCountRef.current = trackedFiles.length;
    const timer = setTimeout(() => setExiting(true), 1500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDone]);

  // Step 2: when exiting starts, schedule DOM cleanup after transitions finish
  useEffect(() => {
    if (!exiting) return;
    const count = exitCountRef.current;
    // each file fades over 500ms with 120ms stagger
    // center text fades after files, border fades last
    const totalMs = count * 120 + 500 + 600 + 400;
    const timer = setTimeout(() => {
      setTrackedFiles([]);
      setStatus("idle");
      setExiting(false);
      setLogs([]);
    }, totalMs);
    return () => clearTimeout(timer);
  }, [exiting]);

  /* ─── talk bar done transition ─── */

  // detect when a non-file instruction job completes
  const prevStatusRef = useRef(status);
  useEffect(() => {
    const was = prevStatusRef.current;
    prevStatusRef.current = status;
    if (was === "working" && (status === "done" || status === "error") && !hasFiles) {
      setTalkDone("done");
    }
  }, [status, hasFiles]);

  // done → fade → typewriter → idle
  useEffect(() => {
    if (!talkDone) return;
    if (talkDone === "done") {
      const t = setTimeout(() => setTalkDone("fading"), 1000);
      return () => clearTimeout(t);
    }
    if (talkDone === "fading") {
      const t = setTimeout(() => {
        setTalkDone("typing");
        setTypewriterText("");
        setStatus("idle");
      }, 400);
      return () => clearTimeout(t);
    }
    if (talkDone === "typing") {
      const target = "tell the agent";
      if (typewriterText.length < target.length) {
        const t = setTimeout(() => {
          setTypewriterText(target.slice(0, typewriterText.length + 1));
        }, 40);
        return () => clearTimeout(t);
      }
      // typing complete
      const t = setTimeout(() => setTalkDone(null), 200);
      return () => clearTimeout(t);
    }
  }, [talkDone, typewriterText]);

  /* ─── click outside talk ─── */

  useEffect(() => {
    if (!talkOpen) return;
    const handler = (e: MouseEvent) => {
      if (talkRef.current && !talkRef.current.contains(e.target as Node)) {
        // Only close if empty
        if (!talkText.trim()) {
          setTalkOpen(false);
        }
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [talkOpen, talkText]);

  /* ─── upload ─── */

  const handleUpload = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      resetJobUi();

      const fileNames = files.map((f) => f.name);
      const form = new FormData();
      files.forEach((f) => form.append("file", f));
      const res = await fetch("/api/upload", { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      const ids: string[] = Array.isArray(data.jobIds) ? data.jobIds : data.jobId ? [data.jobId] : [];

      if (!res.ok || ids.length === 0) {
        setStatus("error");
        return;
      }

      const tracked: TrackedFile[] = ids.map((id, i) => ({
        jobId: id,
        name: fileNames[i] || `file ${i + 1}`,
        status: "pending",
      }));
      setTrackedFiles(tracked);
      setJobIds(ids);
      jobIdsRef.current = ids;
      setJobStatus({});
      ids.forEach((id) => openStream(id));
    },
    [openStream, resetJobUi]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragActive(false);
      const files = Array.from(e.dataTransfer.files || []);
      if (files.length > 0) handleUpload(files);
    },
    [handleUpload]
  );

  const handleFileInput = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files || []);
      if (files.length > 0) handleUpload(files);
    },
    [handleUpload]
  );

  /* ─── recording ─── */

  const startRecording = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mediaRecorder = new MediaRecorder(stream, {
        mimeType: MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
          ? "audio/webm;codecs=opus"
          : "audio/webm",
      });
      audioChunksRef.current = [];

      mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) audioChunksRef.current.push(e.data);
      };

      // audio level analyser
      const audioCtx = new AudioContext();
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.15;
      source.connect(analyser);
      audioContextRef.current = audioCtx;
      analyserRef.current = analyser;

      const dataArray = new Uint8Array(analyser.fftSize);
      let smoothed = 0;
      const tick = () => {
        analyser.getByteTimeDomainData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) {
          const v = (dataArray[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / dataArray.length);
        const target = Math.min(1, rms * 3.5);
        // Lerp: rise fast, fall gently
        smoothed += (target - smoothed) * (target > smoothed ? 0.35 : 0.12);
        setAudioLevel(smoothed);
        audioAnimRef.current = requestAnimationFrame(tick);
      };
      tick();

      mediaRecorder.start(1000);
      mediaRecorderRef.current = mediaRecorder;
      setRecording(true);
      setRecordingTime(0);
      recordingStartTimeRef.current = Date.now();
      recordingTimerRef.current = setInterval(() => setRecordingTime((t) => t + 1), 1000);
    } catch {
      // mic permission denied
    }
  }, []);

  const stopRecording = useCallback(async () => {
    const mr = mediaRecorderRef.current;
    if (!mr) return;

    // clean up audio analyser
    if (audioAnimRef.current) cancelAnimationFrame(audioAnimRef.current);
    audioAnimRef.current = null;
    audioContextRef.current?.close();
    audioContextRef.current = null;
    analyserRef.current = null;
    setAudioLevel(0);

    return new Promise<void>((resolve) => {
      mr.onstop = async () => {
        if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
        setRecording(false);

        const duration = (Date.now() - recordingStartTimeRef.current) / 1000;
        if (duration < 10) {
          mr.stream.getTracks().forEach((t) => t.stop());
          setAudioLevel(0);
          resolve();
          return;
        }

        setRecordingProcessing(true);

        mr.stream.getTracks().forEach((t) => t.stop());

        const blob = new Blob(audioChunksRef.current, { type: "audio/webm" });
        const form = new FormData();
        form.append("audio", blob, "recording.webm");

        try {
          const res = await fetch("/api/record", { method: "POST", body: form });
          const data = await res.json();

          if (data.jobId) {
            setLastRecordingJobId(data.jobId);
            setLastRecordingName(data.title || "meeting-notes.pdf");
            setJobIds([data.jobId]);
            jobIdsRef.current = [data.jobId];
            setJobStatus({});
            setStatus("working");
            setTrackedFiles([{
              jobId: data.jobId,
              name: data.title || "Meeting Notes.pdf",
              status: "pending",
            }]);
            setLogs([]);
            setQuestions([]);
            setModCount({ files: 0, folders: 0 });
            openStream(data.jobId);
          }
        } catch { /* ignore */ }

        setRecordingProcessing(false);
        resolve();
      };
      mr.stop();
    });
  }, [openStream]);

  /* ─── questions ─── */

  const answerQuestion = async (questionId: number, choice: AgentChoice, value?: string) => {
    // optimistic update
    setQuestions((prev) => prev.filter((q) => q.id !== questionId));

    const payload: Record<string, string> = { type: choice.type };
    if (choice.path) payload.path = choice.path;
    if (choice.folderId) payload.folderId = choice.folderId;
    if (value) payload.value = value;

    try {
      await fetch(`/api/questions/${questionId}/answer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      console.error("Answer failed", e);
      // Re-fetch questions if failed? For now assume success.
    }
  };

  const fetchFolderOptions = useCallback(async () => {
    const res = await fetch("/api/folders");
    if (res.ok) {
      const data = await res.json();
      setFolderOptions(data.folders || []);
    }
  }, []);

  /* ─── folder tree mutations ─── */

  const createFolder = useCallback(async (path: string) => {
    const res = await fetch("/api/folders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (res.ok) fetchFolderTree();
  }, [fetchFolderTree]);

  const requestDeleteFolder = useCallback((folderId: string, name: string) => {
    setFolderToDelete({ id: folderId, name });
  }, []);

  const confirmDeleteFolder = useCallback(async () => {
    if (!folderToDelete) return;
    const { id: folderId } = folderToDelete;

    // optimistic update
    setFolderData((prev) => {
      const target = prev.find((f) => f.folderId === folderId);
      if (!target) return prev;
      return prev.filter((f) => f.folderId !== folderId && !f.path.startsWith(target.path + "/"));
    });

    setFolderToDelete(null);
    try {
      const res = await fetch("/api/folders", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folderId }),
      });
      if (res.ok) fetchFolderTree();
      else fetchFolderTree(); // revert/sync on failure
    } catch (err) {
      console.error(err);
      fetchFolderTree();
    }
  }, [folderToDelete, fetchFolderTree]);

  const renameFolder = useCallback(async (folderId: string, newName: string) => {
    try {
      if (!state.root) return;
      await fetch("/api/folders", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folderId, name: newName }),
      });
      fetchFolderTree(); // Refresh the tree to reflect the change
    } catch (err) {
      console.error("Rename failed", err);
    }
  }, [state.root, fetchFolderTree]);

  const moveFolder = useCallback(async (folderId: string, destFolderId: string) => {
    // optimistic: rearrange paths locally before API responds
    setFolderData((prev) => {
      const src = prev.find((f) => f.folderId === folderId);
      const dest = prev.find((f) => f.folderId === destFolderId);
      if (!src || !dest) return prev;
      const oldPath = src.path;
      const srcName = oldPath.split("/").filter(Boolean).pop() || "";
      const newPath = dest.path === "/" ? `/${srcName}` : `${dest.path}/${srcName}`;
      return prev.map((f) => {
        if (f.folderId === folderId) return { ...f, path: newPath };
        if (f.path.startsWith(oldPath + "/")) return { ...f, path: f.path.replace(oldPath, newPath) };
        return f;
      });
    });
    // fire API in background, then reconcile with server state
    const res = await fetch("/api/folders", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folderId, destFolderId }),
    });
    if (res.ok) fetchFolderTree();
    else fetchFolderTree(); // revert on failure
  }, [fetchFolderTree]);

  const moveFileToFolder = useCallback(async (jobId: string, folderId: string, folderPath: string) => {
    // Optimistically mark as done
    setTrackedFiles((prev) =>
      prev.map((f) => f.jobId === jobId ? { ...f, status: "done" as const, destPath: folderPath } : f)
    );

    // Also update job status map so aggregate "done" check can see it
    setJobStatus((prev) => {
      const next = { ...prev, [jobId]: "COMPLETED" };
      updateAggregateStatus(next);
      return next;
    });

    try {
      const res = await fetch(`/api/jobs/${jobId}/move`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folderId, folderPath }),
      });

      if (!res.ok) {
        // Revert on failure
        setTrackedFiles((prev) =>
          prev.map((f) => f.jobId === jobId ? { ...f, status: "pending" as const, destPath: undefined } : f)
        );
        setJobStatus((prev) => {
          const next = { ...prev, [jobId]: "PROCESSING" };
          updateAggregateStatus(next);
          return next;
        });
      } else {
        // Close the SSE stream for this job since we handled it manually
        const es = eventSourceRef.current.get(jobId);
        if (es) { es.close(); eventSourceRef.current.delete(jobId); }
        fetchFolderTree();
      }
    } catch {
      setTrackedFiles((prev) =>
        prev.map((f) => f.jobId === jobId ? { ...f, status: "pending" as const, destPath: undefined } : f)
      );
      setJobStatus((prev) => {
        const next = { ...prev, [jobId]: "PROCESSING" };
        updateAggregateStatus(next);
        return next;
      });
    }
  }, [updateAggregateStatus, fetchFolderTree]);

  /* ─── talk / instructions ─── */

  const sendInstruction = useCallback(async () => {
    if (!talkText.trim()) return;
    setTalkStatus("sending...");
    const res = await fetch("/api/instructions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: talkText.trim() }),
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      setTalkStatus("");
      if (data.jobId) {
        setJobIds([data.jobId]);
        jobIdsRef.current = [data.jobId];
        setJobStatus({});
        setStatus("working");
        setTrackedFiles([]);
        setLogs([]);
        setQuestions([]);
        setModCount({ files: 0, folders: 0 });
        openStream(data.jobId);
      }
      setTalkText("");
      setTalkOpen(false);
    } else {
      const data = await res.json().catch(() => ({}));
      setTalkStatus(data.error || `failed (${res.status})`);
      setTimeout(() => setTalkStatus(""), 3000);
    }
  }, [talkText, openStream]);

  /* ─── root setup ─── */

  const submitRoot = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const res = await fetch("/api/root", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(rootForm),
    });
    if (res.ok) await refreshState();
  };

  const handleChangeFolder = useCallback(async () => {
    const res = await fetch("/api/root", { method: "DELETE" });
    if (res.ok) {
      setFolderData([]);
      setRootForm({ folderId: "", name: "", description: "" });
      setSelectedFolderLabel("");
      await refreshState();
    }
  }, [refreshState]);

  const handleDisconnect = useCallback(async () => {
    const res = await fetch("/api/auth/disconnect", { method: "POST" });
    if (res.ok) {
      setFolderData([]);
      setRootForm({ folderId: "", name: "", description: "" });
      setSelectedFolderLabel("");
      await refreshState();
    }
  }, [refreshState]);

  const browseTo = useCallback(async (parentId: string | null) => {
    setBrowseLoading(true);
    const params = new URLSearchParams();
    params.set("mode", "children");
    if (parentId) params.set("parentId", parentId);
    try {
      const res = await fetch(`/api/drive/folders?${params.toString()}`);
      if (res.ok) {
        const data = await res.json();
        setBrowseFolders(data.folders || []);
        setBrowseBreadcrumbs(data.breadcrumbs || []);
        setBrowseParentId(parentId);
      }
    } catch (err) {
      console.error("Browse failed", err);
    }
    setBrowseLoading(false);
  }, []);

  const createSubfolder = useCallback(async () => {
    if (!newFolderName.trim()) return;
    setCreatingFolder(true);
    const parentId = browseParentId || "root";
    try {
      const res = await fetch("/api/drive/folders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parentId, name: newFolderName.trim() }),
      });
      if (res.ok) {
        setNewFolderName("");
        setCreatingFolder(false);
        await browseTo(browseParentId);
      } else {
        setCreatingFolder(false);
      }
    } catch {
      setCreatingFolder(false);
    }
  }, [newFolderName, browseParentId, browseTo]);

  useEffect(() => {
    if (state.connected && !state.root) {
      browseTo(null);
    }
  }, [state.connected, state.root, browseTo]);

  /* ─── render ─── */

  if (loading) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <span className="text-muted text-xs tracking-widest">...</span>
      </main>
    );
  }

  // ── onboarding: connect + pick root (unified) ──
  if (!state.connected || !state.root) {
    const currentBrowseId = browseParentId || "root";
    const currentBrowseName =
      browseBreadcrumbs.length > 0
        ? browseBreadcrumbs[browseBreadcrumbs.length - 1].name
        : "My Drive";

    return (
      <main className="min-h-screen flex items-center justify-center p-6">
        <div className="w-full max-w-md space-y-6">
          {/* header */}
          <div className="flex items-center justify-center gap-2.5">
            <GoogleDriveLogo size={24} />
            <div className="text-muted text-[11px] tracking-[0.2em] uppercase">drive sort</div>
          </div>

          {/* step 1: connection */}
          {!state.connected ? (
            <div className="text-center">
              <a
                href="/api/auth/google/start"
                className="inline-block px-5 py-2.5 text-xs border border-ink/20 rounded-full text-ink hover:bg-ink hover:text-sand transition-colors"
              >
                connect google drive
              </a>
            </div>
          ) : (
            <>
              {/* connected badge */}
              <div className="flex items-center justify-center gap-2">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                <span className="text-[11px] text-dim">connected</span>
                <button
                  type="button"
                  onClick={handleDisconnect}
                  className="text-[11px] text-muted hover:text-ink transition-colors ml-2"
                >
                  disconnect
                </button>
              </div>

              {/* step 2: pick root folder */}
              <form onSubmit={submitRoot} className="space-y-5">
                <div className="text-muted text-[11px] tracking-[0.2em] uppercase text-center">
                  pick a root folder
                </div>

                <textarea
                  className="w-full bg-transparent border-b border-ink/25 pb-2 text-sm text-ink placeholder:text-warm outline-none focus:border-ink/40 transition resize-none min-h-[48px]"
                  placeholder="description (context for the agent)"
                  value={rootForm.description}
                  onChange={(e) => setRootForm({ ...rootForm, description: e.target.value })}
                />

                {/* ── hierarchical folder browser ── */}
                <div className="space-y-2">
                  {/* breadcrumbs */}
                  <div className="flex items-center gap-1 text-[11px] text-muted min-h-[20px] flex-wrap">
                    <button
                      type="button"
                      onClick={() => browseTo(null)}
                      className="hover:text-ink transition-colors shrink-0"
                    >
                      My Drive
                    </button>
                    {browseBreadcrumbs.map((bc) => (
                      <Fragment key={bc.id}>
                        <span className="text-ink/30 shrink-0">/</span>
                        <button
                          type="button"
                          onClick={() => browseTo(bc.id)}
                          className="hover:text-ink transition-colors truncate max-w-[120px]"
                        >
                          {bc.name}
                        </button>
                      </Fragment>
                    ))}
                  </div>

                  {/* folder list */}
                  <div className="border border-ink/15 rounded-xl overflow-hidden">
                    {/* select current directory */}
                    <button
                      type="button"
                      className={`w-full text-left px-3 py-2.5 text-xs flex items-center gap-2.5 transition border-b border-ink/10 ${rootForm.folderId === currentBrowseId
                        ? "bg-ink/[0.06] text-ink"
                        : "text-dim hover:bg-ink/[0.03]"
                        }`}
                      onClick={() => {
                        setRootForm((p) => ({
                          ...p,
                          folderId: currentBrowseId,
                          name: p.name || currentBrowseName,
                        }));
                        setSelectedFolderLabel(currentBrowseName);
                      }}
                    >
                      <span className="w-4 h-4 rounded-full border border-ink/25 flex items-center justify-center shrink-0">
                        {rootForm.folderId === currentBrowseId && (
                          <span className="w-2 h-2 rounded-full bg-ink" />
                        )}
                      </span>
                      <span>select this folder</span>
                    </button>

                    {/* scrollable folder contents */}
                    <div className="max-h-64 overflow-y-auto">
                      {browseLoading && (
                        <div className="px-3 py-6 text-[11px] text-muted text-center">loading...</div>
                      )}
                      {!browseLoading && browseFolders.length === 0 && (
                        <div className="px-3 py-6 text-[11px] text-muted text-center">no subfolders</div>
                      )}
                      {!browseLoading &&
                        browseFolders.map((f) => (
                          <div
                            key={f.id}
                            className={`flex items-center px-3 py-2 text-xs transition group ${rootForm.folderId === f.id
                              ? "bg-ink/[0.05]"
                              : "hover:bg-ink/[0.03]"
                              }`}
                          >
                            {/* radio select */}
                            <button
                              type="button"
                              className="w-4 h-4 rounded-full border border-ink/25 flex items-center justify-center shrink-0 mr-2.5"
                              onClick={() => {
                                setRootForm((p) => ({
                                  ...p,
                                  folderId: f.id,
                                  name: p.name || f.name,
                                }));
                                setSelectedFolderLabel(f.name);
                              }}
                            >
                              {rootForm.folderId === f.id && (
                                <span className="w-2 h-2 rounded-full bg-ink" />
                              )}
                            </button>

                            {/* folder name — click to navigate in */}
                            <button
                              type="button"
                              className="flex items-center gap-2 min-w-0 flex-1 text-left"
                              onClick={() => browseTo(f.id)}
                            >
                              <FolderIcon />
                              <span className="truncate text-ink">{f.name}</span>
                            </button>

                            {/* navigate chevron */}
                            <svg
                              width="12"
                              height="12"
                              viewBox="0 0 12 12"
                              className="text-muted opacity-0 group-hover:opacity-100 transition-opacity shrink-0 ml-1"
                            >
                              <path
                                d="M4.5 3L7.5 6L4.5 9"
                                stroke="currentColor"
                                strokeWidth="1.2"
                                fill="none"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            </svg>
                          </div>
                        ))}
                    </div>
                  </div>

                  {/* create folder inline */}
                  <div className="flex items-center gap-2 min-h-[24px]">
                    {creatingFolder || newFolderName !== "" ? (
                      <div className="flex items-center gap-2 flex-1">
                        <input
                          className="flex-1 bg-transparent border-b border-ink/25 pb-1 text-xs text-ink placeholder:text-warm outline-none"
                          placeholder="new folder name"
                          value={newFolderName}
                          onChange={(e) => setNewFolderName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              createSubfolder();
                            }
                            if (e.key === "Escape") {
                              setNewFolderName("");
                              setCreatingFolder(false);
                            }
                          }}
                          autoFocus
                        />
                        <button
                          type="button"
                          onClick={createSubfolder}
                          className="text-[11px] text-muted hover:text-ink transition-colors"
                        >
                          create
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setCreatingFolder(true)}
                        className="text-[11px] text-muted hover:text-ink transition-colors"
                      >
                        + new folder
                      </button>
                    )}
                  </div>

                  {/* paste ID fallback */}
                  {!pasteMode ? (
                    <button
                      type="button"
                      onClick={() => setPasteMode(true)}
                      className="text-[10px] text-muted/60 hover:text-muted transition-colors"
                    >
                      or paste folder ID
                    </button>
                  ) : (
                    <input
                      className="w-full bg-transparent border-b border-ink/25 pb-1.5 text-xs text-ink placeholder:text-warm outline-none"
                      placeholder="paste folder id"
                      value={rootForm.folderId}
                      onChange={(e) => {
                        setRootForm({ ...rootForm, folderId: e.target.value });
                        setSelectedFolderLabel("");
                      }}
                    />
                  )}

                  {/* selected indicator */}
                  {rootForm.folderId && (
                    <div className="text-[11px] text-muted">
                      selected:{" "}
                      <span className="text-ink">
                        {selectedFolderLabel || rootForm.folderId.slice(0, 16)}
                      </span>
                    </div>
                  )}
                </div>

                <button
                  type="submit"
                  className="w-full px-4 py-2.5 text-xs border border-ink/20 rounded-full text-ink hover:bg-ink hover:text-sand transition-colors disabled:opacity-30 disabled:pointer-events-none"
                  disabled={!rootForm.folderId}
                >
                  save
                </button>
              </form>
            </>
          )}
        </div>
      </main>
    );
  }

  // ── main interface ──
  const showProcessingView = hasFiles && !isIdle;

  return (
    <main className="min-h-screen flex items-center justify-center px-6 relative">
      {/* ─── drive selector (top left) ─── */}
      <DriveSelector
        rootName={state.root?.name}
        rootFolderId={state.root?.folderId}
        onChangeFolder={handleChangeFolder}
        onDisconnect={handleDisconnect}
      />

      {/* ─── main content row ─── */}
      <div className="relative">
        {/* ─── recording panel (absolutely positioned left of drop zone) ─── */}
        <div className="absolute right-full top-1/2 -translate-y-1/2 mr-8 w-44 flex flex-col items-center justify-center">
          {!recording && !recordingProcessing && (
            <div className="flex flex-col items-center gap-3">
              <button
                onClick={startRecording}
                className="group flex flex-col items-center gap-2.5 px-5 py-4 border border-ink/15 rounded-xl text-muted hover:text-dim hover:border-ink/25 transition-all"
                title="Record meeting"
              >
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none" className="transition-colors">
                  <rect x="7" y="2" width="6" height="10" rx="3" stroke="currentColor" strokeWidth="1.2" />
                  <path d="M4 10a6 6 0 0012 0" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                  <line x1="10" y1="16" x2="10" y2="18" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                </svg>
                <span className="text-[10px] tracking-[0.1em] uppercase whitespace-nowrap">meeting assistant</span>
              </button>
              {lastRecordingJobId && (
                <a
                  href={`/api/jobs/${lastRecordingJobId}/download`}
                  className="flex items-center gap-1.5 text-[10px] text-muted hover:text-dim transition-colors max-w-[140px]"
                  download
                >
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" className="shrink-0">
                    <path d="M8 2v8m0 0l-3-3m3 3l3-3M3 13h10" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  <span className="truncate">{lastRecordingName}</span>
                </a>
              )}
            </div>
          )}

          {recording && (
            <button
              onClick={stopRecording}
              className="flex flex-col items-center gap-3 py-3 group"
              title="Stop recording"
            >
              {/* audio level bars */}
              <div className="flex items-end gap-[3px] h-10">
                {Array.from({ length: 5 }).map((_, i) => {
                  const bases = [0.35, 0.65, 1.0, 0.75, 0.45];
                  const t = Date.now() / 1000;
                  const jitter = Math.sin(t * (3.7 + i * 2.1) + i * 1.3) * 0.18
                    + Math.sin(t * (5.3 + i * 1.7) + i * 2.7) * 0.12;
                  const barH = Math.max(3, audioLevel * 40 * (bases[i] + jitter));
                  return (
                    <div
                      key={i}
                      className="w-[3px] rounded-full bg-red-400 transition-[height] duration-100 ease-out"
                      style={{ height: `${barH}px` }}
                    />
                  );
                })}
              </div>

              {/* timer */}
              <span className="text-[10px] text-dim tabular-nums">
                {String(Math.floor(recordingTime / 60)).padStart(2, "0")}:{String(recordingTime % 60).padStart(2, "0")}
              </span>

              {/* stop label */}
              <span className="text-[9px] tracking-[0.1em] uppercase text-warm group-hover:text-dim transition-colors">stop</span>
            </button>
          )}

          {recordingProcessing && (
            <div className="flex flex-col items-center gap-2 py-3">
              <span className="text-[11px] text-dim">{spinner}</span>
              <span className="text-[9px] tracking-[0.1em] uppercase text-muted">processing</span>
            </div>
          )}
        </div>

        {/* ─── drop zone column ─── */}
        <div className="relative">
          <div
            className={`relative w-[580px] h-[440px] rounded-2xl transition-colors ${dragActive ? "bg-ink/[0.04]" : ""
              } flex flex-col items-center justify-center cursor-pointer group`}
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            onClick={(e) => {
              if (showProcessingView && (e.target as HTMLElement).closest("[data-filelist]")) return;
              if (exiting) return;
              fileInputRef.current?.click();
            }}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={handleFileInput}
            />

            {/* dashed border */}
            <div
              className={`absolute inset-4 rounded-xl border border-dashed transition-colors ${dragActive ? "border-ink/30" : "border-ink/20"
                }`}
            />

            {/* ── idle state ── */}
            {!showProcessingView && (
              <div className="relative z-10 text-center space-y-2">
                <div className="text-[13px] tracking-[0.25em] text-muted uppercase flex items-center justify-center gap-3 transition-all">
                  <span className="opacity-0 group-hover:opacity-100 transition-opacity translate-x-1 group-hover:translate-x-0 duration-300">&gt;</span>
                  <span>drop files</span>
                  <span className="opacity-0 group-hover:opacity-100 transition-opacity -translate-x-1 group-hover:translate-x-0 duration-300">&lt;</span>
                </div>
              </div>
            )}

            {/* ── processing state ── */}
            {showProcessingView && (
              <div className="relative z-10 w-full h-full flex items-stretch px-10 py-8" data-filelist>
                {/* ── working: three-column layout ── */}
                {isWorking && (
                  <>
                    {/* left column: pending files */}
                    <div className="flex-1 flex flex-col items-start justify-center gap-1 min-w-0 overflow-y-auto max-h-full">
                      {pendingFiles.map((f) => (
                        <div
                          key={f.jobId}
                          draggable
                          onDragStart={(e) => {
                            e.dataTransfer.setData("application/job-id", f.jobId);
                            e.dataTransfer.setData("application/job-name", f.name);
                            e.dataTransfer.effectAllowed = "move";
                          }}
                          className="text-[11px] text-muted truncate max-w-full animate-fade-in shrink-0 cursor-grab active:cursor-grabbing"
                          title={f.name}
                        >
                          {truncateName(f.name)}
                        </div>
                      ))}
                    </div>

                    {/* center: spinner + blurb + fraction */}
                    <div className="flex flex-col items-center justify-center px-6 shrink-0">
                      <div
                        style={{
                          opacity: exiting ? 0 : 1,
                          transition: exiting
                            ? `opacity 0.4s ease-out ${doneFiles.length * 120 + 200}ms`
                            : undefined,
                        }}
                        className="flex flex-col items-center"
                      >
                        <span className="text-dim text-sm font-medium">{spinner}</span>
                        <span className="text-[11px] text-dim mt-1">{agentBlurb}</span>
                        <span className="text-[11px] text-muted mt-0.5">
                          {completedCount}/{totalCount}
                        </span>
                      </div>
                    </div>

                    {/* right column: done files */}
                    <div className="flex-1 flex flex-col items-end justify-center gap-1 min-w-0 overflow-y-auto max-h-full">
                      {doneFiles.map((f, i) => (
                        <div
                          key={f.jobId}
                          draggable={f.status !== "failed"}
                          onDragStart={(e) => {
                            e.dataTransfer.setData("application/job-id", f.jobId);
                            e.dataTransfer.setData("application/job-name", f.name);
                            e.dataTransfer.effectAllowed = "move";
                          }}
                          className={`text-[11px] truncate max-w-full ${!exiting ? "animate-slide-up" : ""
                            } ${f.status === "failed" ? "text-dim line-through" : "text-ink/70 cursor-grab active:cursor-grabbing"}`}
                          style={{
                            opacity: exiting ? 0 : 1,
                            transition: exiting
                              ? `opacity 0.5s ease-out ${i * 120}ms`
                              : undefined,
                          }}
                          title={f.destPath || f.name}
                        >
                          {truncateName(f.name)}
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {/* ── done: show where each file went ── */}
                {(isDone || (isError && !isWorking)) && (
                  <div className="w-full flex flex-col items-center justify-center gap-1.5 overflow-y-auto max-h-full">
                    {doneFiles.map((f, i) => (
                      <div
                        key={f.jobId}
                        className={`text-[11px] truncate max-w-full animate-fade-in ${f.status === "failed" ? "text-dim line-through" : "text-ink/70"
                          }`}
                        style={{
                          opacity: exiting ? 0 : 1,
                          transition: exiting
                            ? `opacity 0.5s ease-out ${i * 120}ms`
                            : undefined,
                        }}
                      >
                        <span>{truncateName(f.name, 22)}</span>
                        {f.destPath && f.status !== "failed" && (
                          <span className="text-muted"> → {f.destPath}</span>
                        )}
                        {f.status === "failed" && (
                          <span className="text-muted"> failed</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* ─── talk bar (aligned with dashed border) ─── */}
          <div className="absolute top-full left-4 right-4 mt-3 z-10" ref={talkRef}>
            <div className="border border-ink/20 rounded-lg overflow-hidden bg-sand/95 backdrop-blur">
              {/* Prioritize AI Questions or Delete Confirm over standard Talk Bar content */}
              {questions.length > 0 ? (
                <QuestionCard
                  question={questions[0]}
                  onAnswer={answerQuestion}
                  onFetchFolders={fetchFolderOptions}
                  folderOptions={folderOptions}
                />
              ) : folderToDelete ? (
                <DeleteConfirmModal
                  name={folderToDelete.name}
                  onConfirm={confirmDeleteFolder}
                  onCancel={() => setFolderToDelete(null)}
                />
              ) : isWorking && !hasFiles ? (
                /* Working state - show spinner + live modification count */
                <div className="w-full px-3 py-2 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-dim text-xs font-medium">{spinner}</span>
                    <span className="text-[11px] text-dim">{agentBlurb}</span>
                    {(modCount.files > 0 || modCount.folders > 0) && (
                      <span className="text-[11px] text-muted ml-1">
                        {[
                          modCount.files > 0 ? `${modCount.files} file${modCount.files !== 1 ? "s" : ""}` : "",
                          modCount.folders > 0 ? `${modCount.folders} folder${modCount.folders !== 1 ? "s" : ""}` : "",
                        ].filter(Boolean).join(", ")}
                      </span>
                    )}
                  </div>
                  <button
                    onClick={() => {
                      setStatus("idle");
                      setTalkOpen(false);
                    }}
                    className="text-muted hover:text-ink transition-colors text-sm leading-none"
                    title="cancel"
                  >
                    ×
                  </button>
                </div>
              ) : talkDone === "done" || talkDone === "fading" ? (
                <div
                  className="w-full px-3 py-2 text-[11px] text-dim transition-opacity duration-300"
                  style={{ opacity: talkDone === "fading" ? 0 : 1 }}
                >
                  done!
                </div>
              ) : talkDone === "typing" ? (
                <div className="w-full px-3 py-2 text-[11px] text-warm">
                  {typewriterText}<span className="animate-pulse">|</span>
                </div>
              ) : !talkOpen ? (
                <button
                  onClick={() => setTalkOpen(true)}
                  className="w-full text-left px-3 py-2 text-[11px] text-warm hover:text-dim transition-colors"
                >
                  tell the agent
                </button>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    sendInstruction();
                  }}
                  className="flex items-end gap-2 p-2.5"
                >
                  <textarea
                    className="flex-1 bg-transparent text-xs text-ink placeholder:text-warm outline-none resize-none min-h-[20px] max-h-[80px]"
                    placeholder="tell the agent..."
                    value={talkText}
                    onChange={(e) => setTalkText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        sendInstruction();
                      }
                      if (e.key === "Escape") {
                        setTalkOpen(false);
                      }
                    }}
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="text-[11px] text-muted hover:text-ink transition-colors disabled:opacity-30"
                    disabled={!talkText.trim()}
                  >
                    send
                  </button>
                </form>
              )}
            </div>
          </div>

        {/* ─── folder map (absolutely positioned right of drop zone) ─── */}
        {treeLoading && !hasTree && (
          <div className="hidden lg:flex absolute left-full top-4 ml-8 flex-col w-64 animate-fade-in">
            <div className="text-[10px] text-muted tracking-[0.15em] uppercase">fetching folders...</div>
          </div>
        )}
        {hasTree && (
          <div className="hidden lg:flex absolute left-full top-4 ml-8 flex-col w-64 max-h-[480px] animate-fade-in">
            <div className="text-[10px] font-bold text-ink/80 tracking-[0.15em] uppercase mb-2 flex-shrink-0">folders</div>
            <div className="overflow-y-auto pr-2 flex-1">
              <FolderTreeView
                node={folderTree}
                onCreateFolder={createFolder}
                onDeleteFolder={requestDeleteFolder}
                onMoveFolder={moveFolder}
                onRenameFolder={renameFolder}
                onMoveFileToFolder={moveFileToFolder}
              />
            </div>
          </div>
        )}
      </div>
      </div>

      {/* root info moved to DriveSelector (top left) */}
    </main>
  );
}

/* ─── folder tree view ─── */

interface TreeCallbacks {
  onCreateFolder: (path: string) => void;
  onDeleteFolder: (folderId: string, name: string) => void;
  onMoveFolder: (folderId: string, destFolderId: string) => void;
  onRenameFolder: (folderId: string, newName: string) => void;
  onMoveFileToFolder?: (jobId: string, folderId: string, folderPath: string) => void;
}

function FolderTreeView({
  node,
  onCreateFolder,
  onDeleteFolder,
  onMoveFolder,
  onRenameFolder,
  onMoveFileToFolder,
}: { node: FolderNode } & TreeCallbacks) {
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");

  const submitNew = () => {
    const name = newName.trim();
    if (!name) return;
    onCreateFolder(`/${name}`);
    setNewName("");
    setAdding(false);
  };

  return (
    <div>
      {node.children.length === 0 && !adding && (
        <div className="text-[10px] text-warm">empty</div>
      )}
      {node.children.map((child, i) => (
        <TreeLine
          key={child.folderId || child.name}
          node={child}
          level={0}
          isLast={i === node.children.length - 1 && !adding}
          onCreateFolder={onCreateFolder}
          onDeleteFolder={onDeleteFolder}
          onMoveFolder={onMoveFolder}
          onRenameFolder={onRenameFolder}
          onMoveFileToFolder={onMoveFileToFolder}
        />
      ))}
      {adding && (
        <div className="flex items-center gap-1 mt-0.5">
          <input
            className="text-[10px] bg-transparent border-b border-ink/20 pb-0.5 text-ink outline-none w-24"
            placeholder="folder name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitNew();
              if (e.key === "Escape") { setAdding(false); setNewName(""); }
            }}
            onBlur={() => { setAdding(false); setNewName(""); }}
            autoFocus
          />
          <button onClick={submitNew} className="text-[10px] text-muted hover:text-ink transition">ok</button>
        </div>
      )}
      <button
        onClick={() => setAdding(true)}
        className="text-[10px] text-muted/50 hover:text-dim transition mt-1"
        title="add top-level folder"
      >
        + folder
      </button>
    </div>
  );
}

function TreeLine({
  node,
  level,
  isLast,
  onCreateFolder,
  onDeleteFolder,
  onMoveFolder,
  onRenameFolder,
  onMoveFileToFolder,
}: { node: FolderNode; level: number; isLast: boolean } & TreeCallbacks) {
  const [open, setOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  // Adding state
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");

  // Renaming state
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isRenaming && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isRenaming]);

  const handleRenameSubmit = () => {
    const val = renameValue.trim();
    if (val && val !== node.name) {
      onRenameFolder(node.folderId!, val);
    }
    setIsRenaming(false);
  };

  const hasChildren = node.children && node.children.length > 0;

  const submitNew = () => {
    const name = newName.trim();
    if (!name) return;
    onCreateFolder(`${node.path}/${name}`);
    setNewName("");
    setAdding(false);
  };

  return (
    <div
      className="relative pl-3"
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        e.stopPropagation();
        setDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setDragOver(false);
        // folder-to-folder move
        const srcId = e.dataTransfer.getData("application/folder-id");
        if (srcId && node.folderId && srcId !== node.folderId) {
          onMoveFolder(srcId, node.folderId);
          return;
        }
        // file-to-folder move
        const jobId = e.dataTransfer.getData("application/job-id");
        if (jobId && node.folderId && onMoveFileToFolder) {
          onMoveFileToFolder(jobId, node.folderId, node.path);
        }
      }}
    >
      {/* vertical line */}
      <div
        className="absolute left-0 top-0 w-px bg-ink/20"
        style={{ height: isLast ? 11 : "100%" }}
      />
      {/* horizontal connector */}
      <div className="absolute left-0 top-[11px] h-px w-3 bg-ink/20" />

      {/* node label + controls */}
      <div
        className={`group flex items-center text-[10px] leading-[22px] select-none rounded-sm px-0.5 -mx-0.5 cursor-pointer ${dragOver ? "bg-ink/[0.08]" : ""
          } ${hasChildren ? "text-dim" : "text-muted"}`}
        draggable={!!node.folderId}
        onDragStart={(e) => {
          if (node.folderId) {
            e.dataTransfer.setData("application/folder-id", node.folderId);
            e.dataTransfer.effectAllowed = "move";
          }
        }}
        title={node.name}
      >
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          {/* <div className="text-warm/80 shrink-0">
            {open ? <IconFolderOpen size={12} /> : <IconFolder size={12} />}
          </div> */}

          {isRenaming ? (
            <input
              ref={inputRef}
              className="bg-transparent border-none rounded-none px-0 py-0 text-[11px] font-medium text-ink w-full outline-none shadow-none"
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleRenameSubmit();
                if (e.key === "Escape") setIsRenaming(false);
              }}
              onBlur={handleRenameSubmit}
              onClick={(e) => e.stopPropagation()}
            />
          ) : (
            <span
              className="truncate text-[11px] font-medium text-ink select-none"
              onDoubleClick={(e) => {
                e.stopPropagation();
                if (node.folderId) {
                  setIsRenaming(true);
                  setRenameValue(node.name);
                }
              }}
            >
              {node.name}
              {node.itemCount !== undefined && node.itemCount > 0 && (
                <span className="opacity-0 group-hover:opacity-60 ml-1.5 font-normal transition-opacity">
                  ({node.itemCount})
                </span>
              )}
            </span>
          )}
        </div>

        {/* hover actions */}
        <div className="opacity-0 group-hover:opacity-100 flex items-center gap-1 ml-2 transition-opacity">
          <button
            onClick={(e) => { e.stopPropagation(); setAdding(true); }}
            className="text-sm text-dim hover:text-ink transition leading-none"
            title="add subfolder"
          >
            +
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onDeleteFolder(node.folderId!, node.name);
            }}
            className="text-sm text-dim hover:text-ink transition leading-none"
            title="delete folder"
          >
            &times;
          </button>
        </div>
      </div>

      {/* inline add input */}
      {adding && (
        <div className="pl-3 flex items-center gap-1 mt-0.5">
          <input
            className="text-[10px] bg-transparent border-b border-ink/20 pb-0.5 text-ink outline-none w-24"
            placeholder="folder name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitNew();
              if (e.key === "Escape") { setAdding(false); setNewName(""); }
            }}
            onBlur={() => { setAdding(false); setNewName(""); }}
            autoFocus
          />
          <button onClick={submitNew} className="text-[10px] text-muted hover:text-ink transition">ok</button>
        </div>
      )}

      {/* children */}
      {node.children.map((child, i) => (
        <div key={child.folderId || child.name} className="relative">
          {child.children.length > 0 && <div className="h-full w-px bg-ink/5 absolute left-0 top-0 bottom-0" />}
          <TreeLine
            node={child}
            level={level + 1}
            isLast={i === node.children.length - 1}
            onCreateFolder={onCreateFolder}
            onDeleteFolder={onDeleteFolder}
            onMoveFolder={onMoveFolder}
            onRenameFolder={onRenameFolder}
            onMoveFileToFolder={onMoveFileToFolder}
          />
        </div>
      ))}
    </div>
  );
}

/* ─── question card ─── */

function QuestionCard({
  question,
  onAnswer,
  onFetchFolders,
  folderOptions,
}: {
  question: AgentQuestion;
  onAnswer: (id: number, choice: AgentChoice, value?: string) => void;
  onFetchFolders: () => void;
  folderOptions: { path: string; folderId: string }[];
}) {
  const [showFolders, setShowFolders] = useState(false);

  return (
    <div className="p-3 space-y-2">
      <div className="text-[11px] text-ink">{question.title}</div>
      <div className="text-[10px] text-muted leading-relaxed">{question.reasoning}</div>
      <div className="flex flex-wrap gap-1.5">
        {question.choices.map((choice) => {
          if (choice.type === "pickExisting") {
            return (
              <button
                key={`${question.id}-${choice.type}`}
                onClick={() => {
                  onFetchFolders();
                  setShowFolders(true);
                }}
                className="px-2 py-1 text-[10px] rounded-full border border-ink/25 text-dim hover:text-ink hover:border-ink/25 transition"
              >
                {choice.label}
              </button>
            );
          }
          if (choice.type === "custom") {
            return (
              <InlineCustomChoice
                key={`${question.id}-${choice.type}`}
                label={choice.label}
                onSubmit={(v) => onAnswer(question.id, choice, v)}
              />
            );
          }
          return (
            <button
              key={`${question.id}-${choice.label}`}
              onClick={() => onAnswer(question.id, choice)}
              className="px-2 py-1 text-[10px] rounded-full border border-ink/25 text-dim hover:text-ink hover:border-ink/25 transition"
            >
              {choice.label}
            </button>
          );
        })}
      </div>
      {showFolders && folderOptions.length > 0 && (
        <select
          className="w-full text-[10px] bg-transparent border-b border-ink/25 pb-1 text-ink outline-none"
          onChange={(e) => {
            const opt = folderOptions.find((f) => f.folderId === e.target.value);
            if (opt) {
              onAnswer(question.id, { type: "pickExisting", label: "pick", folderId: opt.folderId });
            }
          }}
          defaultValue=""
        >
          <option value="" disabled>
            select folder
          </option>
          {folderOptions.map((f) => (
            <option key={f.folderId} value={f.folderId}>
              {f.path}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

/* ─── inline custom choice input ─── */

function InlineCustomChoice({
  label,
  onSubmit,
}: {
  label: string;
  onSubmit: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        className="px-2 py-1 text-[10px] rounded-full border border-ink/25 text-dim hover:text-ink hover:border-ink/25 transition"
      >
        {label}
      </button>
    );
  }

  return (
    <div className="flex gap-1.5 items-center">
      <input
        className="text-[10px] bg-transparent border-b border-ink/25 pb-0.5 text-ink outline-none w-28"
        placeholder="folder name"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && value.trim()) {
            onSubmit(value.trim());
            setOpen(false);
          }
        }}
        autoFocus
      />
      <button
        onClick={() => {
          if (value.trim()) {
            onSubmit(value.trim());
            setOpen(false);
          }
        }}
        className="text-[10px] text-muted hover:text-ink transition"
      >
        ok
      </button>
    </div>
  );
}

/* ─── folder icon ─── */

function FolderIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" className="text-warm/80 shrink-0">
      <path
        d="M2 3.5h4l1.5 1.5H12v7H2V3.5z"
        stroke="currentColor"
        strokeWidth="1"
        fill="none"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/* ─── google drive logo ─── */

function GoogleDriveLogo({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 87.3 78"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M6.6 66.85l3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8H0c0 1.55.4 3.1 1.2 4.5l5.4 9.35z"
        fill="#0066DA"
      />
      <path
        d="M43.65 25L29.9 1.2c-1.35.8-2.5 1.9-3.3 3.3L1.2 48.35c-.8 1.4-1.2 2.95-1.2 4.5h27.5L43.65 25z"
        fill="#00AC47"
      />
      <path
        d="M73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5H59.85l6.1 11.8 7.6 12z"
        fill="#EA4335"
      />
      <path
        d="M43.65 25L57.4 1.2C56.05.4 54.5 0 52.9 0H34.4c-1.6 0-3.15.45-4.5 1.2L43.65 25z"
        fill="#00832D"
      />
      <path
        d="M59.85 53H27.5l-13.75 23.8c1.35.8 2.9 1.2 4.5 1.2h50.4c1.6 0 3.15-.45 4.5-1.2L59.85 53z"
        fill="#2684FC"
      />
      <path
        d="M73.4 26.5l-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3L43.65 25l16.2 28h27.45c0-1.55-.4-3.1-1.2-4.5l-12.7-22z"
        fill="#FFBA00"
      />
    </svg>
  );
}

/* ─── drive selector ─── */

function DriveSelector({
  rootName,
  rootFolderId,
  onChangeFolder,
  onDisconnect,
}: {
  rootName?: string | null;
  rootFolderId?: string;
  onChangeFolder: () => void;
  onDisconnect: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  const displayName = rootName || (rootFolderId ? rootFolderId.slice(0, 12) : "Drive");

  return (
    <div ref={ref} className="fixed top-4 left-4 z-50">
      <button
        onClick={() => setOpen((p) => !p)}
        className="flex items-center gap-2.5 px-3 py-2 rounded-lg hover:bg-ink/[0.04] transition-colors group"
      >
        <GoogleDriveLogo size={18} />
        <span className="text-[11px] text-dim group-hover:text-ink transition-colors font-medium truncate max-w-[140px]">
          {displayName}
        </span>
        <svg
          width="10"
          height="10"
          viewBox="0 0 10 10"
          className={`text-muted transition-transform ${open ? "rotate-180" : ""}`}
        >
          <path d="M2 3.5L5 6.5L8 3.5" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open && (
        <div className="absolute top-full left-0 mt-1 w-52 bg-sand border border-ink/15 rounded-lg shadow-[0_4px_24px_rgba(0,0,0,0.08)] overflow-hidden animate-fade-in">
          {/* current workspace info */}
          <div className="px-3 py-2.5 border-b border-ink/10">
            <div className="text-[10px] text-muted tracking-[0.1em] uppercase">workspace</div>
            <div className="text-[11px] text-ink font-medium mt-0.5 truncate">{displayName}</div>
            {rootFolderId && (
              <div className="text-[10px] text-muted mt-0.5 truncate">{rootFolderId.slice(0, 20)}...</div>
            )}
          </div>

          {/* actions */}
          <div className="py-1">
            {rootFolderId && (
              <a
                href={`https://drive.google.com/drive/folders/${rootFolderId}`}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setOpen(false)}
                className="w-full text-left px-3 py-2 text-[11px] text-dim hover:text-ink hover:bg-ink/[0.04] transition-colors flex items-center gap-2"
              >
                <svg width="14" height="14" viewBox="0 0 14 14" className="text-muted shrink-0">
                  <path d="M9 2L12 5L9 8M12 5H5M2 6v5h8" stroke="currentColor" strokeWidth="1" fill="none" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                open in google drive
              </a>
            )}
            <button
              onClick={() => {
                setOpen(false);
                onChangeFolder();
              }}
              className="w-full text-left px-3 py-2 text-[11px] text-dim hover:text-ink hover:bg-ink/[0.04] transition-colors flex items-center gap-2"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" className="text-muted shrink-0">
                <path d="M2 3.5h4l1.5 1.5H12v7H2V3.5z" stroke="currentColor" strokeWidth="1" fill="none" strokeLinejoin="round" />
              </svg>
              change folder
            </button>
            <button
              onClick={() => {
                setOpen(false);
                onDisconnect();
              }}
              className="w-full text-left px-3 py-2 text-[11px] text-dim hover:text-ink hover:bg-ink/[0.04] transition-colors flex items-center gap-2"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" className="text-muted shrink-0">
                <path d="M9 4.5L12 7L9 9.5M12 7H5M6 2H3v10h3" stroke="currentColor" strokeWidth="1" fill="none" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              log out
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ─── delete confirm modal ─── */

function DeleteConfirmModal({
  name,
  onConfirm,
  onCancel,
}: {
  name: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="p-4 w-full animate-fade-in relative z-10">
      <div className="text-xs font-medium mb-4 text-ink">
        Delete <span className="text-dim">"{truncateName(name)}"</span>?
      </div>
      <div className="flex gap-2 justify-end">
        <button
          onClick={onCancel}
          className="text-[11px] text-muted hover:text-ink px-2 py-1 transition-colors"
        >
          cancel
        </button>
        <button
          onClick={onConfirm}
          className="text-[11px] text-warm hover:text-orange-600 px-2 py-1 border border-warm/20 rounded hover:bg-warm/5 transition-colors"
        >
          delete
        </button>
      </div>
    </div>
  );
}
