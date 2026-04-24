const express = require("express");
const cors = require("cors");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));

const upload = multer({ dest: path.join(__dirname, "uploads") });

const OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const OLLAMA_CHAT_URL = `${OLLAMA_BASE_URL}/api/chat`;
const OLLAMA_TAGS_URL = `${OLLAMA_BASE_URL}/api/tags`;
const DEFAULT_MODEL = "deepseek-coder";
const MAX_CODE_SIZE = 100_000;

function normalizeMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((m) => m && typeof m === "object")
    .map((m) => ({
      role: typeof m.role === "string" ? m.role : "user",
      content: typeof m.content === "string" ? m.content : ""
    }));
}

function sendSse(res, event, payload) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

app.get("/health", (_, res) => {
  res.json({ ok: true, model: DEFAULT_MODEL });
});

app.get("/models", async (_, res) => {
  try {
    const r = await fetch(OLLAMA_TAGS_URL);
    if (!r.ok) {
      const text = await r.text();
      return res.status(502).json({ error: `Ollama tags request failed: ${text}` });
    }

    const data = await r.json();
    const models = Array.isArray(data.models)
      ? data.models.map((m) => m.name).filter(Boolean)
      : [];

    res.json({ models, defaultModel: DEFAULT_MODEL });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Upload file and return extracted text (basic txt/code files)
app.post("/upload", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const filePath = req.file.path;
    const originalName = req.file.originalname;
    const ext = path.extname(originalName).toLowerCase();

    // Basic text/code reader
    const textLike = [".txt", ".md", ".js", ".ts", ".py", ".json", ".html", ".css", ".java", ".c", ".cpp", ".cs", ".go", ".rs"];
    let content = "";

    if (textLike.includes(ext)) {
      content = fs.readFileSync(filePath, "utf8");
    } else {
      content = `Unsupported file type for direct parsing: ${ext}. Please convert to txt/md/code file.`;
    }

    res.json({
      name: originalName,
      content: content.slice(0, 200000) // cap
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Chat endpoint (non-streaming for simplicity first)
app.post("/chat", async (req, res) => {
  try {
    const { messages, model } = req.body || {};
    const safeMessages = normalizeMessages(messages);
    const selectedModel = model || DEFAULT_MODEL;

    if (!safeMessages.length) {
      return res.status(400).json({ error: "messages array required" });
    }

    const r = await fetch(OLLAMA_CHAT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: selectedModel,
        messages: safeMessages,
        stream: false
      })
    });

    if (!r.ok) {
      const text = await r.text();
      return res.status(502).json({ error: `Ollama request failed: ${text}` });
    }

    const data = await r.json();
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/chat/stream", async (req, res) => {
  const { messages, model } = req.body || {};
  const safeMessages = normalizeMessages(messages);
  const selectedModel = model || DEFAULT_MODEL;

  if (!safeMessages.length) {
    return res.status(400).json({ error: "messages array required" });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const abortController = new AbortController();
  let clientDisconnected = false;
  res.on("close", () => {
    clientDisconnected = true;
    abortController.abort();
  });

  try {
    const r = await fetch(OLLAMA_CHAT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: selectedModel,
        messages: safeMessages,
        stream: true
      }),
      signal: abortController.signal
    });

    if (!r.ok || !r.body) {
      const text = await r.text();
      sendSse(res, "error", { error: `Ollama stream failed: ${text}` });
      return res.end();
    }

    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }

        if (parsed.done) {
          sendSse(res, "done", { done: true });
          res.end();
          return;
        }

        const delta = parsed?.message?.content || "";
        if (delta) sendSse(res, "delta", { content: delta });
      }
    }

    sendSse(res, "done", { done: true });
    res.end();
  } catch (e) {
    // AbortError is expected when browser closes the stream.
    if (!res.writableEnded && !clientDisconnected && e.name !== "AbortError") {
      sendSse(res, "error", { error: e.message });
      res.end();
    }
  }
});

// Run code locally (VERY basic guardrails)
app.post("/run", async (req, res) => {
  try {
    const { language, code } = req.body;
    if (!language || !code) return res.status(400).json({ error: "language and code required" });
    if (typeof code !== "string" || code.length > MAX_CODE_SIZE) {
      return res.status(400).json({ error: "code is too large" });
    }

    const runDir = path.join(__dirname, "runs");
    if (!fs.existsSync(runDir)) fs.mkdirSync(runDir, { recursive: true });

    const id = Date.now().toString();

    let cmd, args, file;
    if (language === "python") {
      file = path.join(runDir, `${id}.py`);
      fs.writeFileSync(file, code, "utf8");
      cmd = "python";
      args = [file];
    } else if (language === "javascript") {
      file = path.join(runDir, `${id}.js`);
      fs.writeFileSync(file, code, "utf8");
      cmd = "node";
      args = [file];
    } else {
      return res.status(400).json({ error: "Only python/javascript supported right now" });
    }

    const child = spawn(cmd, args, { shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    let killed = false;

    const t = setTimeout(() => {
      killed = true;
      child.kill("SIGTERM");
    }, 8000);

    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));

    child.on("close", (code) => {
      clearTimeout(t);
      fs.promises.unlink(file).catch(() => {});
      res.json({
        exitCode: killed ? -1 : code,
        stdout,
        stderr: killed ? stderr + "\nProcess timed out." : stderr
      });
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const PORT = 4000;
app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));