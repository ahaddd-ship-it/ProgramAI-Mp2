import { useEffect, useMemo, useRef, useState } from "react";
import { Bot, Download, Paperclip, Play, SendHorizontal, StopCircle, Trash2 } from "lucide-react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import "./App.css";

const API = "http://localhost:4000";
const STORAGE_MESSAGES = "local-coder.messages.v1";
const STORAGE_MODEL = "local-coder.model.v1";
const SYSTEM_PROMPT = "You are a local coding assistant running offline via Ollama. Be precise and produce production-ready code.";
const MAX_ATTACHMENT_CONTEXT = 40_000;

function createSystemMessage() {
  return { id: "system", role: "system", content: SYSTEM_PROMPT };
}

function extractCodeBlock(content) {
  const match = content.match(/```(\w+)?\n([\s\S]*?)```/);
  if (!match) return null;

  const langRaw = (match[1] || "").toLowerCase();
  const code = match[2];
  const language = langRaw.includes("py") ? "python" : "javascript";
  return { language, code };
}

function buildAttachmentContext(attachments) {
  if (!attachments.length) return "";
  const raw = attachments.map((f) => `FILE: ${f.name}\n${f.content}`).join("\n\n---\n\n");
  if (raw.length <= MAX_ATTACHMENT_CONTEXT) {
    return "\n\nAttached files:\n" + raw;
  }

  return (
    "\n\nAttached files (truncated):\n" +
    raw.slice(0, MAX_ATTACHMENT_CONTEXT) +
    "\n\n[Attachment context truncated for faster response.]"
  );
}

function parseSseChunk(chunk, onDelta, onDone, onError) {
  const events = chunk.split("\n\n");
  for (const evt of events) {
    if (!evt.trim()) continue;
    const lines = evt.split("\n");
    const eventLine = lines.find((l) => l.startsWith("event:"));
    const dataLine = lines.find((l) => l.startsWith("data:"));
    const event = eventLine ? eventLine.slice(6).trim() : "message";
    const raw = dataLine ? dataLine.slice(5).trim() : "{}";

    let payload = {};
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = {};
    }

    if (event === "delta") onDelta(payload.content || "");
    if (event === "done") onDone();
    if (event === "error") onError(payload.error || "Streaming error");
  }
}

export default function App() {
  const [messages, setMessages] = useState([createSystemMessage()]);
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState([]);
  const [models, setModels] = useState(["deepseek-coder"]);
  const [selectedModel, setSelectedModel] = useState("deepseek-coder");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [runOut, setRunOut] = useState("");
  const [runningCode, setRunningCode] = useState(false);
  const endRef = useRef(null);
  const streamAbortRef = useRef(null);

  const visibleMessages = useMemo(
    () => messages.filter((m) => m.role !== "system"),
    [messages]
  );

  useEffect(() => {
    const storedMessages = localStorage.getItem(STORAGE_MESSAGES);
    const storedModel = localStorage.getItem(STORAGE_MODEL);

    if (storedMessages) {
      try {
        const parsed = JSON.parse(storedMessages);
        if (Array.isArray(parsed) && parsed.length) {
          setMessages([createSystemMessage(), ...parsed.filter((m) => m.role !== "system")]);
        }
      } catch {
        localStorage.removeItem(STORAGE_MESSAGES);
      }
    }

    if (storedModel) setSelectedModel(storedModel);
  }, []);

  useEffect(() => {
    const persistable = visibleMessages.map(({ role, content, id }) => ({ role, content, id }));
    localStorage.setItem(STORAGE_MESSAGES, JSON.stringify(persistable));
  }, [visibleMessages]);

  useEffect(() => {
    localStorage.setItem(STORAGE_MODEL, selectedModel);
  }, [selectedModel]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [visibleMessages, loading]);

  useEffect(() => {
    let ignore = false;

    async function fetchModels() {
      try {
        const r = await fetch(`${API}/models`);
        const data = await r.json();
        if (ignore) return;

        if (Array.isArray(data.models) && data.models.length) {
          setModels(data.models);
          if (!data.models.includes(selectedModel)) {
            setSelectedModel(data.defaultModel || data.models[0]);
          }
        }
      } catch {
        if (!ignore) {
          setModels(["deepseek-coder"]);
        }
      }
    }

    fetchModels();
    return () => {
      ignore = true;
    };
  }, []);

  async function onUpload(e) {
    setError("");
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      const fd = new FormData();
      fd.append("file", file);

      const r = await fetch(`${API}/upload`, { method: "POST", body: fd });
      const data = await r.json();
      if (data.error) {
        setError(data.error);
        return;
      }

      setAttachments((curr) => [...curr, data]);
      e.target.value = "";
    } catch (err) {
      setError(err.message);
    }
  }

  async function send() {
    if (!input.trim() || loading) return;
    setError("");
    setLoading(true);

    const messageId = Date.now().toString();
    const userMessage = {
      id: `user-${messageId}`,
      role: "user",
      content: input + buildAttachmentContext(attachments)
    };
    const assistantMessage = {
      id: `assistant-${messageId}`,
      role: "assistant",
      content: "",
      streaming: true
    };

    const nextMessages = [...messages, userMessage];
    setMessages([...nextMessages, assistantMessage]);
    setInput("");

    try {
      const abortController = new AbortController();
      streamAbortRef.current = abortController;
      const r = await fetch(`${API}/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: nextMessages, model: selectedModel }),
        signal: abortController.signal
      });

      if (!r.ok || !r.body) {
        const text = await r.text();
        throw new Error(text || "Unable to stream response");
      }

      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const boundaries = buffer.split("\n\n");
        buffer = boundaries.pop() || "";

        parseSseChunk(
          boundaries.join("\n\n"),
          (content) => {
            if (!content) return;
            setMessages((curr) =>
              curr.map((m) =>
                m.id === assistantMessage.id
                  ? { ...m, content: m.content + content }
                  : m
              )
            );
          },
          () => {
            setMessages((curr) =>
              curr.map((m) => (m.id === assistantMessage.id ? { ...m, streaming: false } : m))
            );
          },
          (streamErr) => {
            setError(streamErr);
            setMessages((curr) =>
              curr.map((m) => (m.id === assistantMessage.id ? { ...m, streaming: false } : m))
            );
          }
        );
      }

      if (buffer.trim()) {
        parseSseChunk(
          buffer,
          (content) => {
            if (!content) return;
            setMessages((curr) =>
              curr.map((m) =>
                m.id === assistantMessage.id
                  ? { ...m, content: m.content + content }
                  : m
              )
            );
          },
          () => {
            setMessages((curr) =>
              curr.map((m) => (m.id === assistantMessage.id ? { ...m, streaming: false } : m))
            );
          },
          (streamErr) => {
            setError(streamErr);
          }
        );
      }
    } catch (err) {
      if (err.name === "AbortError") {
        setError("Generation stopped.");
      } else {
        setError(err.message);
      }
      setMessages((curr) =>
        curr.map((m) =>
          m.id === assistantMessage.id
            ? {
                ...m,
                content: m.content || "Unable to generate response.",
                streaming: false
              }
            : m
        )
      );
    } finally {
      streamAbortRef.current = null;
      setLoading(false);
      setAttachments([]);
    }
  }

  function stopGeneration() {
    if (streamAbortRef.current) {
      streamAbortRef.current.abort();
      streamAbortRef.current = null;
    }
  }

  async function runCodeFrom(content) {
    setError("");
    setRunningCode(true);

    const block = extractCodeBlock(content);
    if (!block) {
      setRunOut("No code block found in the selected assistant message.");
      setRunningCode(false);
      return;
    }

    try {
      const r = await fetch(`${API}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(block)
      });
      const data = await r.json();

      if (data.error) {
        setRunOut(data.error);
      } else {
        setRunOut(
          `Exit: ${data.exitCode}\n\nSTDOUT:\n${data.stdout || ""}\n\nSTDERR:\n${data.stderr || ""}`
        );
      }
    } catch (err) {
      setRunOut(err.message);
    } finally {
      setRunningCode(false);
    }
  }

  function resetChat() {
    setMessages([createSystemMessage()]);
    setAttachments([]);
    setError("");
    localStorage.removeItem(STORAGE_MESSAGES);
  }

  function exportChat() {
    const blob = new Blob([JSON.stringify(visibleMessages, null, 2)], {
      type: "application/json"
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `chat-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="app-shell">
      <aside className="left-rail">
        <div>
          <h1 className="brand-title">
            <Bot size={18} />
            Program AI
          </h1>
          <p className="brand-kicker">Offline AI Studio</p>
          <p className="brand-copy">
            Local-first coding assistant powered by Ollama.
          </p>
        </div>

        <div className="control-group">
          <label id="model-label" htmlFor="model">Model</label>
          <select
            id="model"
            value={selectedModel}
            onChange={(e) => setSelectedModel(e.target.value)}
          >
            {models.map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </select>
        </div>

        <div className="control-group">
          <label className="upload-label" htmlFor="attachment">
            <Paperclip size={15} />
            Attach context file
          </label>
          <input id="attachment" type="file" onChange={onUpload} />

          <div className="attachments">
            {attachments.length === 0 && <p>No files attached</p>}
            {attachments.map((file, idx) => (
              <p key={`${file.name}-${idx}`}>{file.name}</p>
            ))}
          </div>
        </div>

        <div className="rail-actions">
          <button className="ghost-btn" onClick={resetChat}>
            <Trash2 size={14} />
            New chat
          </button>
          <button className="ghost-btn" onClick={exportChat}>
            <Download size={14} />
            Export
          </button>
        </div>
      </aside>

      <main className="chat-pane">
        <div className="chat-scroll">
          {visibleMessages.length === 0 && (
            <section className="empty-state">
              <h2>Build offline, ship faster.</h2>
              <p>Ask for architecture, refactors, tests, or bug fixes with attached files.</p>
            </section>
          )}

          {visibleMessages.map((m) => (
            <article
              key={m.id || `${m.role}-${m.content.slice(0, 20)}`}
              className={`message-card ${m.role === "user" ? "user-msg" : "assistant-msg"}`}
            >
              <header>
                <strong>{m.role === "user" ? "You" : "Assistant"}</strong>
                {m.role === "assistant" && (
                  <button
                    className="run-btn"
                    onClick={() => runCodeFrom(m.content)}
                    disabled={runningCode}
                  >
                    <Play size={14} />
                    Run code
                  </button>
                )}
              </header>

              <div className="message-body">
                <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>
                  {m.content || (m.streaming ? "Generating..." : "")}
                </ReactMarkdown>
              </div>
            </article>
          ))}

          <div ref={endRef} />
        </div>

        <footer className="composer-wrap">
          {error && <p className="error-banner">{error}</p>}
          <textarea
            rows={4}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask Program AI to write or debug code..."
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />

          <div className="composer-actions">
            <p>{loading ? "Streaming response..." : "Press Enter to send, Shift+Enter for newline."}</p>
            <div className="composer-btns">
              {loading && (
                <button className="stop-btn" onClick={stopGeneration}>
                  <StopCircle size={15} />
                  Stop
                </button>
              )}
              <button className="send-btn" onClick={send} disabled={loading || !input.trim()}>
                <SendHorizontal size={15} />
                Send
              </button>
            </div>
          </div>

          <section className="terminal-box">
            <h3>Code Run Output</h3>
            <pre>{runOut || "No code executed yet."}</pre>
          </section>
        </footer>
      </main>
    </div>
  );
}
