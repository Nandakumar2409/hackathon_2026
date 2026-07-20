import { Component, useState, useRef, useEffect, useCallback } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

const apiUrl = import.meta.env.VITE_API_URL || "http://localhost:3001";

// ── Hash router ───────────────────────────────────────────────────────────────

function useRoute() {
  const [route, setRoute] = useState(() => window.location.hash.slice(1) || "chat");
  useEffect(() => {
    const handler = () => setRoute(window.location.hash.slice(1) || "chat");
    window.addEventListener("hashchange", handler);
    return () => window.removeEventListener("hashchange", handler);
  }, []);
  return route;
}

function navigate(hash) {
  window.location.hash = hash;
}

// ── Browser session ID (anonymous, stable across page loads) ──────────────────

const SESSION_KEY = "dq_browser_session_id";
function getOrCreateSessionId() {
  let id = localStorage.getItem(SESSION_KEY);
  if (!id) { id = crypto.randomUUID(); localStorage.setItem(SESSION_KEY, id); }
  return id;
}

// ── Markdown renderer ─────────────────────────────────────────────────────────

function Markdown({ text }) {
  return <div className="md">{parseBlocks(text).map((b, i) => renderBlock(b, i))}</div>;
}

function parseBlocks(raw) {
  const lines = raw.split("\n");
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("```")) {
      const lang = line.slice(3).trim();
      const code = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) { code.push(lines[i]); i++; }
      blocks.push({ t: "code", lang, text: code.join("\n") });
      i++; continue;
    }
    const hm = line.match(/^(#{1,4})\s+(.*)/);
    if (hm) { blocks.push({ t: "h", level: hm[1].length, text: hm[2] }); i++; continue; }
    if (/^[-*]{3,}$/.test(line.trim())) { blocks.push({ t: "hr" }); i++; continue; }
    if (line.includes("|") && lines[i + 1]?.match(/^\|?[\s|:|-]+\|?$/)) {
      const headers = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|")) { rows.push(splitRow(lines[i])); i++; }
      blocks.push({ t: "table", headers, rows });
      continue;
    }
    if (/^[-*•]\s/.test(line)) {
      const items = [];
      while (i < lines.length && /^[-*•]\s/.test(lines[i])) { items.push(lines[i].replace(/^[-*•]\s+/, "")); i++; }
      blocks.push({ t: "ul", items }); continue;
    }
    if (/^\d+\.\s/.test(line)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s/.test(lines[i])) { items.push(lines[i].replace(/^\d+\.\s+/, "")); i++; }
      blocks.push({ t: "ol", items }); continue;
    }
    if (!line.trim()) { i++; continue; }
    const plines = [];
    while (
      i < lines.length && lines[i].trim() &&
      !lines[i].startsWith("#") && !lines[i].startsWith("```") &&
      !/^[-*•]\s/.test(lines[i]) && !/^\d+\.\s/.test(lines[i]) &&
      !/^[-*]{3,}$/.test(lines[i].trim()) && !lines[i].includes("|")
    ) { plines.push(lines[i]); i++; }
    if (plines.length) blocks.push({ t: "p", text: plines.join(" ") });
  }
  return blocks;
}

function splitRow(row) {
  return row.replace(/^\||\|$/g, "").split("|").map(c => c.trim());
}

function renderBlock(b, key) {
  switch (b.t) {
    case "code":  return <pre key={key} className="md-code"><code>{b.text}</code></pre>;
    case "h": {
      const Tag = `h${Math.min(b.level + 2, 6)}`;
      return <Tag key={key} className="md-h">{inlineNodes(b.text)}</Tag>;
    }
    case "hr":    return <hr key={key} className="md-hr" />;
    case "table": return (
      <div key={key} className="md-table-wrap">
        <table className="md-table">
          <thead><tr>{b.headers.map((h, i) => <th key={i}>{inlineNodes(h)}</th>)}</tr></thead>
          <tbody>{b.rows.map((row, ri) => <tr key={ri}>{row.map((cell, ci) => <td key={ci}>{inlineNodes(cell)}</td>)}</tr>)}</tbody>
        </table>
      </div>
    );
    case "ul":    return <ul key={key} className="md-ul">{b.items.map((it, i) => <li key={i}>{inlineNodes(it)}</li>)}</ul>;
    case "ol":    return <ol key={key} className="md-ol">{b.items.map((it, i) => <li key={i}>{inlineNodes(it)}</li>)}</ol>;
    case "p":     return <p key={key} className="md-p">{inlineNodes(b.text)}</p>;
    default:      return null;
  }
}

function inlineNodes(text) {
  const rx = /(\*\*(.+?)\*\*|\*(.+?)\*|`(.+?)`)/g;
  const out = [];
  let last = 0, m;
  while ((m = rx.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[2] !== undefined) out.push(<strong key={m.index}>{m[2]}</strong>);
    else if (m[3] !== undefined) out.push(<em key={m.index}>{m[3]}</em>);
    else if (m[4] !== undefined) out.push(<code key={m.index} className="md-ic">{m[4]}</code>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  if (!out.length) return "";
  if (out.length === 1 && typeof out[0] === "string") return out[0];
  return out;
}

// ── Error boundary ────────────────────────────────────────────────────────────

class ErrorBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  render() {
    if (this.state.error) return (
      <div className="crash">
        <h2>Application could not start</h2>
        <p style={{ color: "var(--error)" }}>{this.state.error.message}</p>
      </div>
    );
    return this.props.children;
  }
}

// ── Left Navigation ───────────────────────────────────────────────────────────

const NAV_ITEMS = [
  { id: "dashboard",    label: "Dashboard",               icon: "🏠" },
  { id: "chat",         label: "AI Chat",                 icon: "💬" },
  { id: "metadata",     label: "Metadata Discovery",      icon: "🗂️" },
  { id: "templates",    label: "SQL Template Repository", icon: "🗄️" },
  { id: "skills",       label: "Skills Repository",       icon: "🧩" },
  { id: "history",      label: "Execution History",       icon: "📊" },
  { id: "pg-explorer",  label: "Cache Repository",         icon: "🗄️" },
  { id: "settings",     label: "Settings",                icon: "⚙️" },
];

function SideNav({ route, collapsed, onToggle }) {
  return (
    <nav className={`sidenav${collapsed ? " sidenav--collapsed" : ""}`}>
      <div className="sidenav-brand">
        <div className="sidenav-brand-icon">V</div>
        {!collapsed && <span className="sidenav-brand-name">Validate</span>}
      </div>
      <button className="sidenav-toggle" onClick={onToggle} title={collapsed ? "Expand" : "Collapse"}>
        {collapsed ? "›" : "‹"}
      </button>
      <ul className="sidenav-list">
        {NAV_ITEMS.map((item) => (
          <li key={item.id}>
            <a
              href={`#${item.id}`}
              className={`sidenav-item${route === item.id ? " sidenav-item--active" : ""}`}
              title={item.label}
              onClick={(e) => { e.preventDefault(); navigate(item.id); }}
            >
              <span className="sidenav-icon">{item.icon}</span>
              {!collapsed && <span className="sidenav-label">{item.label}</span>}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

// ── Conversation Cache (localStorage fallback layer) ──────────────────────────

const CONV_LIST_KEY = "dq_conv_list_v2";

function loadLocalConvList() {
  try { return JSON.parse(localStorage.getItem(CONV_LIST_KEY) || "[]"); } catch { return []; }
}
function saveLocalConvList(list) {
  try { localStorage.setItem(CONV_LIST_KEY, JSON.stringify(list.slice(0, 100))); } catch {}
}
function loadLocalMsgs(convId) {
  try { return JSON.parse(localStorage.getItem(`dq_msgs_${convId}`) || "[]"); } catch { return []; }
}
function saveLocalMsgs(convId, msgs) {
  try { localStorage.setItem(`dq_msgs_${convId}`, JSON.stringify(msgs.slice(0, 500))); } catch {}
}

function truncateTitle(text, len = 52) {
  return text.length > len ? text.slice(0, len).trimEnd() + "…" : text;
}

// ── ConversationSidebar ───────────────────────────────────────────────────────

function ConversationSidebar({ conversations, activeId, onSelect, onNew, onDelete, onRename, onSearch }) {
  const [renamingId, setRenamingId] = useState(null);
  const [renameVal,  setRenameVal]  = useState("");
  const [searchVal,  setSearchVal]  = useState("");

  function startRename(conv, e) {
    e.stopPropagation();
    setRenamingId(conv.id);
    setRenameVal(conv.title);
  }

  function commitRename(id) {
    if (renameVal.trim()) onRename(id, renameVal.trim());
    setRenamingId(null);
  }

  function handleSearch(e) {
    setSearchVal(e.target.value);
    if (onSearch) onSearch(e.target.value);
  }

  return (
    <aside className="conv-sidebar">
      <div className="conv-sidebar-header">
        <span className="conv-sidebar-title">Conversations</span>
        <button className="conv-new-btn" onClick={onNew} title="New conversation">+</button>
      </div>
      <div className="conv-search-wrap">
        <input
          className="conv-search-input"
          placeholder="Search conversations…"
          value={searchVal}
          onChange={handleSearch}
        />
      </div>
      <div className="conv-list">
        {conversations.length === 0 && (
          <div className="conv-empty">
            {searchVal ? "No matching conversations." : "No conversations yet.\nStart typing to begin."}
          </div>
        )}
        {conversations.map(conv => (
          <div
            key={conv.id}
            className={`conv-item${conv.id === activeId ? " conv-item--active" : ""}`}
            onClick={() => onSelect(conv.id)}
          >
            {renamingId === conv.id ? (
              <input
                className="conv-rename-input"
                value={renameVal}
                autoFocus
                onChange={e => setRenameVal(e.target.value)}
                onBlur={() => commitRename(conv.id)}
                onKeyDown={e => {
                  if (e.key === "Enter") commitRename(conv.id);
                  if (e.key === "Escape") setRenamingId(null);
                  e.stopPropagation();
                }}
                onClick={e => e.stopPropagation()}
              />
            ) : (
              <>
                <span
                  className="conv-item-title"
                  title={conv.fullPrompt || conv.title}
                >
                  {conv.title}
                </span>
                <span className="conv-item-time">
                  {new Date(conv.updated_at || conv.updatedAt).toLocaleDateString([], { month: "short", day: "numeric" })}
                </span>
                <div className="conv-item-actions">
                  <button className="conv-action-btn" title="Rename" onClick={e => startRename(conv, e)}>✎</button>
                  <button className="conv-action-btn conv-action-delete" title="Delete"
                    onClick={e => { e.stopPropagation(); onDelete(conv.id); }}>✕</button>
                </div>
              </>
            )}
          </div>
        ))}
      </div>
    </aside>
  );
}

// ── ExecutionDetails — expandable execution metadata per message ──────────────

function ExecutionDetails({ details, fromCache }) {
  const [open, setOpen] = useState(false);
  if (!details) return null;
  const hasContent = details.validationType || details.sqlUsed || details.executionTimeMs != null;
  if (!hasContent) return null;
  return (
    <div className="exec-details">
      <button className="exec-details-toggle" onClick={() => setOpen(o => !o)}>
        {fromCache
          ? <span className="ed-hit">⚡ Cache Hit</span>
          : <span className="ed-miss">⚙ Execution Details</span>}
        {details.validationType && <span className="ed-vtype">{details.validationType}</span>}
        {details.executionTimeMs != null && <span className="ed-time">{details.executionTimeMs}ms</span>}
        <span className={`ed-chevron${open ? " open" : ""}`}>▼</span>
      </button>
      {open && (
        <div className="exec-details-body">
          <div className="exec-detail-grid">
            <span className="ed-label">Cache</span>
            <span className="ed-value">{details.cacheHit ? <span className="ed-yes">HIT</span> : <span className="ed-no">MISS</span>}</span>
            {details.templateId != null && <>
              <span className="ed-label">Template ID</span>
              <span className="ed-value">#{details.templateId}</span>
            </>}
            {details.executionTimeMs != null && <>
              <span className="ed-label">Duration</span>
              <span className="ed-value">{details.executionTimeMs}ms</span>
            </>}
            <span className="ed-label">Metadata Lookup</span>
            <span className="ed-value">{details.metadataLookupPerformed ? <span className="ed-yes">✓</span> : <span className="ed-dim">—</span>}</span>
            <span className="ed-label">Similar Prompt Found</span>
            <span className="ed-value">{details.similarPromptFound ? <span className="ed-yes">✓</span> : <span className="ed-dim">—</span>}</span>
            <span className="ed-label">Template Created</span>
            <span className="ed-value">{details.newTemplateCreated ? <span className="ed-yes">✓</span> : <span className="ed-dim">—</span>}</span>
            <span className="ed-label">Prompt Stored</span>
            <span className="ed-value">{details.promptStored ? <span className="ed-yes">✓</span> : <span className="ed-dim">—</span>}</span>
            {details.tokenUsage && <>
              <span className="ed-label">Tokens</span>
              <span className="ed-value">
                {(details.tokenUsage.inputTokens || 0).toLocaleString()} in / {(details.tokenUsage.outputTokens || 0).toLocaleString()} out
              </span>
            </>}
          </div>
          {details.sqlUsed && (
            <div className="ed-sql-section">
              <div className="ed-sql-label">SQL {details.cacheHit ? "(from template cache)" : "(generated by AI)"}</div>
              <pre className="ed-sql-block">{details.sqlUsed}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── ProcessingTrace — step-by-step lookup trace under each assistant message ──

const STEP_STATUS_ICON = { hit: "✓", miss: "✗", error: "⚠", skip: "–" };
const STEP_SOURCE_LABEL = {
  "regex":                    "Regex",
  "prompt_repository":        "Prompt Repository",
  "validation_sql_templates": "SQL Cache",
  "metadata_tables":          "Metadata Tables",
  "anthropic":                "LLM",
};

function stepSourceLabel(src) {
  return STEP_SOURCE_LABEL[src] || src.replace("warehouse:", "").toUpperCase();
}

function ProcessingTrace({ steps }) {
  const [open, setOpen] = useState(false);
  if (!steps || !steps.length) return null;

  const hasError = steps.some(s => s.status === "error");
  const hasMiss  = steps.some(s => s.status === "miss");
  const summary  = hasError ? "error" : hasMiss ? "partial" : "success";

  return (
    <div className="proc-trace">
      <button className="proc-trace-toggle" onClick={() => setOpen(o => !o)}>
        <span className={`proc-trace-icon proc-trace-${summary}`}>
          {summary === "error" ? "⚠" : summary === "partial" ? "↻" : "✓"}
        </span>
        <span className="proc-trace-label">Processing trace</span>
        <span className="proc-trace-count">{steps.length} steps</span>
        <span className={`ed-chevron${open ? " open" : ""}`}>▼</span>
      </button>
      {open && (
        <div className="proc-trace-body">
          {steps.map(st => (
            <div key={st.step} className={`proc-step proc-step--${st.status}`}>
              <span className="proc-step-num">{st.step}</span>
              <span className={`proc-step-status proc-step-status--${st.status}`}>
                {STEP_STATUS_ICON[st.status] || "•"}
              </span>
              <div className="proc-step-content">
                <span className="proc-step-label">{st.label}</span>
                <span className="proc-step-detail">{st.detail}</span>
              </div>
              <div className="proc-step-meta">
                <span className="proc-step-source">{stepSourceLabel(st.source)}</span>
                {st.durationMs != null && st.durationMs > 0 && (
                  <span className="proc-step-dur">{st.durationMs}ms</span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Chat Page ─────────────────────────────────────────────────────────────────

function ChatPage() {
  const sessionId = useRef(getOrCreateSessionId()).current;

  const [conversations, setConversations] = useState(() => loadLocalConvList());
  const [activeConvId,  setActiveConvId]  = useState(() => {
    const local = loadLocalConvList();
    return local.length > 0 ? local[0].id : null;
  });
  const [messages,  setMessages] = useState(() => {
    const local = loadLocalConvList();
    return local.length > 0 ? loadLocalMsgs(local[0].id) : [];
  });

  const [input,         setInput]         = useState("");
  const [loading,       setLoading]       = useState(false);
  const [error,         setError]         = useState("");
  const [attachments,   setAttachments]   = useState([]);
  const [execBatch,     setExecBatch]     = useState(null);
  const [batchProgress, setBatchProgress] = useState("");

  // ── Prompt history (Up/Down arrow navigation, current session only) ────────
  // Stores every prompt the user has sent this session. historyIdx tracks the
  // current position while navigating (-1 = not navigating, at the live input).
  const promptHistory    = useRef([]);   // ["oldest", ..., "newest"]
  const historyIdx       = useRef(-1);   // -1 = not in history mode
  const savedDraftInput  = useRef("");   // the in-progress text before Up was pressed

  const bottomRef    = useRef(null);
  const textareaRef  = useRef(null);
  const batchPollRef = useRef(null);
  const fileInputRef = useRef(null);

  useEffect(() => () => clearInterval(batchPollRef.current), []);
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages, loading]);

  const [convSearch, setConvSearch] = useState("");
  const convSearchTimer = useRef(null);

  // Sync from server on mount
  useEffect(() => {
    async function syncFromServer() {
      try {
        const res  = await fetch(`${apiUrl}/api/conversations?sessionId=${sessionId}`);
        if (!res.ok) return;
        const body = await res.json();
        const serverConvs = body.data || [];
        if (!serverConvs.length) return;
        setConversations(serverConvs);
        saveLocalConvList(serverConvs);
        const serverHasCurrent = serverConvs.some(c => c.id === activeConvId);
        if (!serverHasCurrent) {
          setActiveConvId(serverConvs[0].id);
          fetchConvMessages(serverConvs[0].id);
        }
      } catch (_) {}
    }
    syncFromServer();
  }, []); // eslint-disable-line

  async function searchConversations(term) {
    setConvSearch(term);
    clearTimeout(convSearchTimer.current);
    if (!term.trim()) {
      // Reset to full list
      try {
        const res  = await fetch(`${apiUrl}/api/conversations?sessionId=${sessionId}`);
        if (!res.ok) return;
        const body = await res.json();
        setConversations(body.data || []);
      } catch (_) {}
      return;
    }
    convSearchTimer.current = setTimeout(async () => {
      try {
        const res  = await fetch(`${apiUrl}/api/conversations?sessionId=${sessionId}&search=${encodeURIComponent(term)}`);
        if (!res.ok) return;
        const body = await res.json();
        setConversations(body.data || []);
      } catch (_) {}
    }, 300);
  }

  async function fetchConvMessages(convId) {
    const local = loadLocalMsgs(convId);
    if (local.length) setMessages(local);
    try {
      const res  = await fetch(`${apiUrl}/api/conversations/${convId}/messages`);
      if (!res.ok) return;
      const body = await res.json();
      const raw = body.data?.messages || [];
      const mapped = raw.map(m => ({
        role:      m.role,
        content:   m.content,
        fromCache: m.from_cache ?? false,
        usage:     m.token_usage ? (typeof m.token_usage === "string" ? JSON.parse(m.token_usage) : m.token_usage) : null,
        executionDetails: m.cache_hit != null ? {
          cacheHit:                m.cache_hit,
          validationType:          m.validation_type,
          sqlUsed:                 m.sql_used,
          templateId:              m.template_id,
          executionTimeMs:         m.execution_time_ms,
          promptStored:            m.prompt_stored,
          metadataLookupPerformed: m.metadata_lookup_performed,
          similarPromptFound:      m.similar_prompt_found,
          newTemplateCreated:      m.new_template_created,
          tokenUsage:              m.token_usage ? (typeof m.token_usage === "string" ? JSON.parse(m.token_usage) : m.token_usage) : null,
        } : null,
      }));
      if (mapped.length) { setMessages(mapped); saveLocalMsgs(convId, mapped); }
    } catch (_) {}
  }

  async function reloadConvList() {
    try {
      const res  = await fetch(`${apiUrl}/api/conversations?sessionId=${sessionId}`);
      if (!res.ok) return;
      const body = await res.json();
      const convs = body.data || [];
      setConversations(convs);
      saveLocalConvList(convs);
    } catch (_) {}
  }

  function startNewConversation() {
    setActiveConvId(null);
    setMessages([]);
    setError(""); setExecBatch(null); setBatchProgress(""); setAttachments(""); setInput("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  }

  function selectConversation(id) {
    if (id === activeConvId) return;
    setActiveConvId(id);
    setMessages(loadLocalMsgs(id));
    setError(""); setExecBatch(null); setBatchProgress(""); setInput("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    fetchConvMessages(id);
  }

  async function deleteConversation(id) {
    try { await fetch(`${apiUrl}/api/conversations/${id}`, { method: "DELETE" }); } catch (_) {}
    setConversations(prev => {
      const next = prev.filter(c => c.id !== id);
      saveLocalConvList(next);
      if (id === activeConvId) {
        if (next.length) { setActiveConvId(next[0].id); fetchConvMessages(next[0].id); }
        else { setActiveConvId(null); setMessages([]); }
      }
      return next;
    });
  }

  async function renameConversation(id, newTitle) {
    try {
      await fetch(`${apiUrl}/api/conversations/${id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: newTitle }),
      });
    } catch (_) {}
    setConversations(prev => {
      const next = prev.map(c => c.id === id ? { ...c, title: newTitle } : c);
      saveLocalConvList(next);
      return next;
    });
  }

  function handleInput(e) {
    setInput(e.target.value);
    // If the user starts typing while browsing history, exit history mode
    // so Down arrow eventually returns to their new text (not the old draft)
    if (historyIdx.current !== -1) {
      savedDraftInput.current = e.target.value;
      historyIdx.current = -1;
    }
    const ta = textareaRef.current;
    if (ta) { ta.style.height = "auto"; ta.style.height = `${ta.scrollHeight}px`; }
  }

  function handleKeyDown(e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); return; }

    const history = promptHistory.current;
    if (!history.length) return;

    // Up arrow — navigate to older prompts (like terminal / ChatGPT)
    if (e.key === "ArrowUp") {
      // Only intercept when the cursor is at the very start of the input
      // (or the input is empty), to avoid blocking normal text cursor movement.
      const ta = textareaRef.current;
      const atStart = !ta || ta.selectionStart === 0;
      if (!atStart && historyIdx.current === -1) return;

      e.preventDefault();
      if (historyIdx.current === -1) {
        // Save whatever the user was typing before pressing Up
        savedDraftInput.current = input;
      }
      const nextIdx = historyIdx.current === -1
        ? history.length - 1
        : Math.max(0, historyIdx.current - 1);
      historyIdx.current = nextIdx;
      setInput(history[nextIdx]);
      // Move cursor to end of the recalled text
      setTimeout(() => {
        if (textareaRef.current) {
          const len = history[nextIdx].length;
          textareaRef.current.setSelectionRange(len, len);
        }
      }, 0);
      return;
    }

    // Down arrow — navigate back towards the draft / live input
    if (e.key === "ArrowDown") {
      if (historyIdx.current === -1) return; // not in history mode
      e.preventDefault();
      const nextIdx = historyIdx.current + 1;
      if (nextIdx >= history.length) {
        // Reached the end — restore the draft the user was typing
        historyIdx.current = -1;
        setInput(savedDraftInput.current);
        setTimeout(() => {
          if (textareaRef.current) {
            const len = savedDraftInput.current.length;
            textareaRef.current.setSelectionRange(len, len);
          }
        }, 0);
      } else {
        historyIdx.current = nextIdx;
        setInput(history[nextIdx]);
      }
    }
  }

  async function send(overrideMessage) {
    const message = (overrideMessage ?? input).trim();
    if (!message || loading) return;
    setInput("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    setError("");
    setLoading(true);

    // Record in prompt history and reset navigation cursor
    promptHistory.current = [...promptHistory.current, message];
    historyIdx.current    = -1;
    savedDraftInput.current = "";

    const newUserMsg = { role: "user", content: message };
    const updatedMessages = [...messages, newUserMsg];
    setMessages(updatedMessages);

    try {
      if (attachments.length > 0) {
        const res = await fetch(`${apiUrl}/api/execution`, {
          method: "POST",
          headers: {"Content-Type":"application/json"},
          body: JSON.stringify({
            sessionId, prompt: message,
            files: attachments.map(f => ({name: f.name, content: f.base64, mimeType: f.mimeType, size: f.size}))
          })
        });
        const ctA = res.headers.get("content-type") || "";
        if (!ctA.includes("application/json")) throw new Error(`Backend unreachable (HTTP ${res.status}).`);
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || "Batch submission failed");
        const batchId = body.data.batchId;
        setAttachments([]);
        setBatchProgress("Processing rules…");
        const poll = setInterval(async () => {
          try {
            const r2   = await fetch(`${apiUrl}/api/execution/${batchId}`);
            const ct2  = r2.headers.get("content-type") || "";
            if (!ct2.includes("application/json")) return;
            const b2   = await r2.json();
            const batch = b2.data;
            const done  = batch.rules?.filter(r => r.status !== "pending" && r.status !== "running").length || 0;
            setBatchProgress(`Processing rule ${done} of ${batch.unique_rules ?? batch.total_rules ?? "?"}…`);
            if (batch.status === "complete" || batch.status === "failed") {
              clearInterval(poll); setBatchProgress(""); setExecBatch(batch);
            }
          } catch (pollErr) { console.warn("Batch poll error:", pollErr.message); }
        }, 2000);
        batchPollRef.current = poll;
      } else {
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), 120_000);
        const chatRunId = crypto.randomUUID();
        openActivity(chatRunId);
        let res;
        try {
          res = await fetch(`${apiUrl}/api/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Activity-Run-Id": chatRunId },
            body: JSON.stringify({ sessionId, conversationId: activeConvId, message }),
            signal: controller.signal,
          });
        } catch (fetchErr) {
          if (fetchErr.name === "AbortError") throw new Error("Request timed out after 2 minutes.");
          throw fetchErr;
        } finally { clearTimeout(tid); }

        const ct = res.headers.get("content-type") || "";
        if (!ct.includes("application/json")) {
          throw new Error(`Backend unreachable or returned non-JSON (HTTP ${res.status}). Is the backend running on ${apiUrl}?`);
        }
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || "Request failed");

        const { conversationId: serverConvId, answer, executionDetails, fromCache, processingSteps } = body;

        if (serverConvId && serverConvId !== activeConvId) setActiveConvId(serverConvId);

        const assistantMsg = {
          role: "assistant", content: answer,
          fromCache: !!fromCache, usage: body.usage || null,
          executionDetails: executionDetails || null,
          processingSteps:  processingSteps  || null,
        };
        const finalMessages = [...updatedMessages, assistantMsg];
        setMessages(finalMessages);
        if (serverConvId) saveLocalMsgs(serverConvId, finalMessages);
        setTimeout(() => reloadConvList(), 600);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="chat-layout">
      <ConversationSidebar
        conversations={conversations}
        activeId={activeConvId}
        onSelect={selectConversation}
        onNew={startNewConversation}
        onDelete={deleteConversation}
        onRename={renameConversation}
        onSearch={searchConversations}
      />
      <main className="page-chat">
        <div className="messages">
          {execBatch ? (
            <ExecutionResultsDashboard batch={execBatch} onClose={() => setExecBatch(null)} />
          ) : (
            <>
              {messages.length === 0 && (
                <div className="empty-state">
                  <h1>Validate</h1>
                  <p>Ask a question about your data quality, tables, or validation rules.</p>
                </div>
              )}
              {messages.map((msg, i) =>
                msg.role === "user" ? (
                  <div key={i} className="msg-user">
                    <button
                      className="msg-retry-btn"
                      title="Retry this prompt"
                      aria-label="Retry prompt"
                      onClick={() => send(msg.content)}
                      disabled={loading}
                    >↺</button>
                    <div>{msg.content}</div>
                  </div>
                ) : (
                  <div key={i} className="msg-assistant">
                    {msg.fromCache && (
                      <div className="cache-badge">
                        <span className="cache-badge-icon">⚡</span> Served from SQL Template Cache
                      </div>
                    )}
                    <Markdown text={msg.content} />
                    <ProcessingTrace steps={msg.processingSteps} />
                    <ExecutionDetails details={msg.executionDetails} fromCache={msg.fromCache} />
                    {msg.usage && !msg.executionDetails?.tokenUsage && (
                      <div className="token-usage">
                        <span className="token-in" title="Input tokens">{msg.usage.inputTokens.toLocaleString()} in</span>
                        <span className="token-sep">/</span>
                        <span className="token-out" title="Output tokens">{msg.usage.outputTokens.toLocaleString()} out</span>
                        <span className="token-total">({(msg.usage.inputTokens + msg.usage.outputTokens).toLocaleString()} tokens)</span>
                      </div>
                    )}
                  </div>
                )
              )}
              {loading && <div className="loading-dots">Thinking…</div>}
              {error   && <div className="error-msg">{error}</div>}
            </>
          )}
          <div ref={bottomRef} />
        </div>
        <div className="input-bar">
          <div className="input-card">
            {attachments.length > 0 && (
              <div className="file-chips">
                {attachments.map((f,i) => (
                  <span key={i} className="file-chip">
                    📎 {f.name}
                    <button className="file-chip-remove" onClick={() => setAttachments(prev => prev.filter((_,j)=>j!==i))}>×</button>
                  </span>
                ))}
              </div>
            )}
            <textarea
              ref={textareaRef}
              value={input}
              onChange={handleInput}
              onKeyDown={handleKeyDown}
              placeholder="Write a message…"
              rows={1}
              disabled={loading}
            />
            <div className="input-toolbar">
              <div className="toolbar-left">
                <input ref={fileInputRef} type="file" accept=".xlsx,.xls,.csv,.txt" multiple style={{display:"none"}}
                  onChange={e => {
                    const files = Array.from(e.target.files || []);
                    files.forEach(file => {
                      const reader = new FileReader();
                      reader.onload = ev => {
                        const base64 = ev.target.result.split(",")[1];
                        setAttachments(prev => [...prev, { name: file.name, size: file.size, mimeType: file.type, base64 }]);
                      };
                      reader.readAsDataURL(file);
                    });
                    e.target.value = "";
                  }}
                />
                <button className="btn-add" type="button" title="Attach" aria-label="Attach"
                  onClick={() => fileInputRef.current.click()}>+</button>
              </div>
              <div className="toolbar-right">
                {batchProgress && <span className="batch-progress">{batchProgress}</span>}
                <span className="model-pill"><span className="name">Validate</span></span>
                <button className="btn-send" type="button" onClick={send}
                  disabled={!input.trim() || loading} title="Send (Enter)" aria-label="Send">↑</button>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}

// ── Metadata Discovery Page ───────────────────────────────────────────────────

// ── Discovery Log Panel ───────────────────────────────────────────────────────

const CACHE_INDICATOR_CLASS = {
  "Cache Hit":                  "ci-hit",
  "Cache Miss":                 "ci-miss",
  "Metadata Reused":            "ci-reused",
  "Fresh Scan Required":        "ci-fresh",
  "Repository Updated":         "ci-updated",
  "Repository Already Up-to-Date": "ci-uptodate",
};

function CacheIndicatorBadge({ indicator }) {
  if (!indicator) return null;
  const cls = CACHE_INDICATOR_CLASS[indicator] || "ci-info";
  return <span className={`cache-indicator ${cls}`}>{indicator}</span>;
}

function DiscoveryLogPanel({ scanId, onClose }) {
  const [log, setLog]         = useState(null);
  const [error, setError]     = useState(null);
  const pollRef               = useRef(null);

  useEffect(() => {
    if (!scanId) return;
    setLog(null); setError(null);

    async function fetchLog() {
      try {
        const res  = await fetch(`${apiUrl}/api/metadata/scan-log/${scanId}`);
        const body = await res.json();
        if (!res.ok) { setError(body.error || "Failed to load log"); return; }
        setLog(body.data);
        // Stop polling once scan is done or failed
        if (body.data.status !== "running") clearInterval(pollRef.current);
      } catch (err) {
        setError(err.message);
        clearInterval(pollRef.current);
      }
    }

    fetchLog();
    pollRef.current = setInterval(fetchLog, 1500);
    return () => clearInterval(pollRef.current);
  }, [scanId]);

  return (
    <div className="discovery-log-panel">
      <div className="discovery-log-header">
        <span className="discovery-log-title">
          Discovery Activity Log
          {log && (
            <span className={`dl-status dl-status--${log.status}`}>
              {log.status === "running" ? "● Running" : log.status === "done" ? "✓ Complete" : "✗ Failed"}
            </span>
          )}
        </span>
        <div style={{display:"flex",gap:"0.5rem",alignItems:"center"}}>
          {log?.sourceName && <span className="dl-source">{log.sourceName}</span>}
          <button className="btn-icon" onClick={onClose}>✕</button>
        </div>
      </div>

      {error && <div className="dl-error">{error}</div>}
      {!log && !error && <div className="meta-loading" style={{padding:"1rem"}}>Loading discovery log…</div>}

      {log && (
        <div className="discovery-log-entries">
          {log.entries.map((entry, i) => (
            <div key={i} className={`dl-entry dl-entry--${entry.type}`}>
              <span className="dl-entry-icon">
                {entry.type === "step"    ? "▶" :
                 entry.type === "success" ? "✓" :
                 entry.type === "error"   ? "✗" :
                 entry.type === "warning" ? "⚠" : "·"}
              </span>
              <div className="dl-entry-body">
                <span className="dl-entry-msg">{entry.message}</span>
                {entry.step && (
                  <span className="dl-step-badge">Step {entry.step}/{entry.total}</span>
                )}
                {entry.cacheIndicator && (
                  <CacheIndicatorBadge indicator={entry.cacheIndicator} />
                )}
              </div>
              <span className="dl-entry-ts">{new Date(entry.ts).toLocaleTimeString()}</span>
            </div>
          ))}
          {log.status === "running" && (
            <div className="dl-entry dl-entry--running">
              <span className="dl-entry-icon dl-spinner">⟳</span>
              <span className="dl-entry-msg">Scan in progress…</span>
            </div>
          )}
          {log.entries.length === 0 && log.status === "running" && (
            <div className="meta-loading" style={{padding:"0.75rem"}}>Waiting for first event…</div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Repository Status Panel ───────────────────────────────────────────────────

function RepositoryStatusPanel({ onClose }) {
  const { data, loading, error, reload } = useApi("/api/metadata/repository-status", []);

  return (
    <div className="detail-panel">
      <div className="detail-header">
        <h3 className="detail-title">🗄️ Cache Repository Status</h3>
        <div style={{ marginLeft: "auto", display: "flex", gap: "0.5rem" }}>
          <button className="btn-icon" onClick={reload} title="Refresh">↻</button>
          <button className="btn-icon" onClick={onClose}>✕</button>
        </div>
      </div>

      {loading && <div className="meta-loading">Loading repository status…</div>}
      {error && <div className="meta-error">{error}</div>}

      {!loading && data && (
        <>
          <div className="detail-stats">
            <div className="stat-tile"><span className="stat-val">{data.totals.totalSources}</span><span className="stat-lbl">Sources</span></div>
            <div className="stat-tile"><span className="stat-val" style={{color:"var(--accent)"}}>{data.totals.connectedSources}</span><span className="stat-lbl">Connected</span></div>
            <div className="stat-tile"><span className="stat-val">{data.totals.totalTables}</span><span className="stat-lbl">Tables</span></div>
            <div className="stat-tile"><span className="stat-val">{data.totals.totalColumns.toLocaleString()}</span><span className="stat-lbl">Columns</span></div>
            <div className="stat-tile"><span className="stat-val">{data.totals.totalRelationships}</span><span className="stat-lbl">Relationships</span></div>
          </div>

          <div className="detail-table-wrap" style={{marginTop:"1rem"}}>
            <table className="detail-table">
              <thead>
                <tr>
                  <th>Source</th><th>Type</th><th>Database</th><th>Schema</th>
                  <th>Tables</th><th>Columns</th><th>FK Relations</th><th>Status</th><th>Last Scan</th>
                </tr>
              </thead>
              <tbody>
                {(data.sources || []).map(s => (
                  <tr key={s.sourceId}>
                    <td className="col-name">{s.sourceName}</td>
                    <td><span className={`db-badge db-badge--${s.databaseType}`}>{s.databaseType}</span></td>
                    <td className="col-type">{s.databaseName || "—"}</td>
                    <td className="col-type">{s.schemaName || "—"}</td>
                    <td className="col-type">
                      <span style={{color:"var(--accent)"}}>{s.activeTables}</span>
                      <span className="text-dim"> / {s.totalTables}</span>
                    </td>
                    <td className="col-type">{s.totalColumns.toLocaleString()}</td>
                    <td className="col-type">{s.totalRelationships}</td>
                    <td><StatusBadge status={s.connectionStatus} /></td>
                    <td className="col-type">
                      {s.lastScanned ? new Date(s.lastScanned).toLocaleString() : <span className="text-dim">Never</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function StatusBadge({ status }) {
  const map = {
    success:   { cls: "badge-success",  label: "Success" },
    running:   { cls: "badge-running",  label: "Running" },
    failed:    { cls: "badge-failed",   label: "Failed"  },
    connected: { cls: "badge-success",  label: "Connected" },
    unknown:   { cls: "badge-unknown",  label: "Unknown"  },
  };
  const { cls, label } = map[status] || map.unknown;
  return <span className={`status-badge ${cls}`}>{label}</span>;
}

function useApi(fullPath, deps = []) {
  const [data,    setData]    = useState(null);
  const [loading, setLoading] = useState(false);
  const [error,   setError]   = useState(null);

  const load = useCallback(async () => {
    if (!fullPath) return;
    setLoading(true); setError(null);
    try {
      const res = await fetch(`${apiUrl}${fullPath}`);
      const ct  = res.headers.get("content-type") || "";
      if (!ct.includes("application/json")) {
        throw new Error(`Backend unreachable or returned non-JSON (HTTP ${res.status}). Is the backend server running on ${apiUrl}?`);
      }
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "Request failed");
      setData(body.data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [fullPath, ...deps]); // eslint-disable-line

  useEffect(() => { load(); }, [load]);
  return { data, loading, error, reload: load };
}

function useMetadataApi(path, deps = []) {
  return useApi(path ? `/api/metadata${path}` : null, deps);
}

const FILE_TYPE_ICONS = {
  sql: "🗃️", python: "🐍", dbt: "🔷", spark: "⚡",
  csv: "📄", json: "📋", xml: "📑", excel: "📊",
  ssis: "🔧", adf: "☁️", stored_procedure: "⚙️", other: "📁",
};

function MetadataPage() {
  const { data: sources, loading: srcLoading, error: srcError, reload: reloadSources } = useMetadataApi("/datasources");
  const [selectedSource,  setSelectedSource]  = useState(null);
  const [selectedSchema,  setSelectedSchema]  = useState(null);
  const [selectedTable,   setSelectedTable]   = useState(null);
  const [search,          setSearch]          = useState("");
  const [scanningId,      setScanningId]      = useState(null);
  const [scanMsg,         setScanMsg]         = useState("");
  const [expandedSources, setExpandedSources] = useState({});
  const [expandedSchemas, setExpandedSchemas] = useState({});
  const [activeTab,       setActiveTab]       = useState("overview");
  const [showHistory,     setShowHistory]     = useState(false);
  const [activeScanId,    setActiveScanId]    = useState(null);   // for discovery log panel
  const [showRepoStatus,  setShowRepoStatus]  = useState(false);
  const [selectedView,    setSelectedView]    = useState(null);   // "sql-cache" | "prompt-history" | null

  // ── GitHub / File Systems state ──────────────────────────────────────────
  const [ghRepos,          setGhRepos]          = useState([]);
  const [ghReposLoading,   setGhReposLoading]   = useState(false);
  const [selectedGHRepo,   setSelectedGHRepo]   = useState(null);
  const [expandedGHRepos,  setExpandedGHRepos]  = useState({});
  const [expandedGHFolders,setExpandedGHFolders]= useState({});
  const [ghFiles,          setGhFiles]          = useState([]);
  const [ghFilesLoading,   setGhFilesLoading]   = useState(false);
  const [selectedGHFile,   setSelectedGHFile]   = useState(null);

  // Tables query depends on selected source + search
  const tableQuery = selectedSource
    ? `/tables?sourceId=${selectedSource.id}${search ? `&search=${encodeURIComponent(search)}` : ""}`
    : "/tables";
  const { data: tables, loading: tablesLoading, reload: reloadTables } = useMetadataApi(tableQuery, [selectedSource?.id, search]);

  // Table detail
  const detailQuery = selectedTable ? `/tables/${selectedTable.id}` : null;
  const { data: tableDetail, loading: detailLoading } = useMetadataApi(detailQuery, [selectedTable?.id]);

  // Scan history
  const histQuery = showHistory
    ? `/scan-history${selectedSource ? `?sourceId=${selectedSource.id}` : ""}`
    : null;
  const { data: scanHistory, loading: histLoading, reload: reloadHistory } = useMetadataApi(histQuery, [showHistory, selectedSource?.id]);

  // Keep selectedSource in sync when source list reloads (e.g. after a scan)
  useEffect(() => {
    if (selectedSource && sources) {
      const updated = sources.find(s => s.id === selectedSource.id);
      if (updated) setSelectedSource(updated);
    }
  }, [sources]);

  // Load GitHub repositories on mount
  useEffect(() => {
    setGhReposLoading(true);
    fetch(`${apiUrl}/api/github/repositories`)
      .then(r => r.json())
      .then(b => setGhRepos(b.data || []))
      .catch(() => setGhRepos([]))
      .finally(() => setGhReposLoading(false));
  }, []);

  // Load files when a GitHub repo is selected/expanded
  useEffect(() => {
    if (!selectedGHRepo) { setGhFiles([]); return; }
    setGhFilesLoading(true);
    fetch(`${apiUrl}/api/github/repositories/${selectedGHRepo.id}/files`)
      .then(r => r.json())
      .then(b => setGhFiles(b.data || []))
      .catch(() => setGhFiles([]))
      .finally(() => setGhFilesLoading(false));
  }, [selectedGHRepo?.id]); // eslint-disable-line

  function buildGHTree(fileList) {
    const tree = {};
    for (const f of (fileList || [])) {
      const parts = f.file_path.split("/");
      const dir   = parts.length > 1 ? parts[0] : "(root)";
      (tree[dir] = tree[dir] || []).push(f);
    }
    return tree;
  }

  function toggleSource(id) {
    setExpandedSources(prev => ({ ...prev, [id]: !prev[id] }));
  }
  function toggleSchema(key) {
    setExpandedSchemas(prev => ({ ...prev, [key]: !prev[key] }));
  }

  async function triggerScan(sourceId) {
    setScanningId(sourceId ?? "all"); setScanMsg("");
    setActiveScanId(null);
    const path = sourceId ? `/api/metadata/scan/${sourceId}` : `/api/metadata/scan`;
    const runId = crypto.randomUUID();
    if (sourceId) openActivity(runId);
    try {
      const res = await fetch(`${apiUrl}${path}`, {
        method: "POST",
        headers: sourceId ? { "X-Activity-Run-Id": runId } : {},
      });
      const ct  = res.headers.get("content-type") || "";
      if (!ct.includes("application/json")) {
        throw new Error(`Backend unreachable or returned non-JSON (HTTP ${res.status}). Is the backend running on ${apiUrl}?`);
      }
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || `Scan request failed (HTTP ${res.status})`);

      // Show the discovery log panel for this scan
      const scanId = body.scanId ?? (body.started?.[0]?.scanId ?? null);
      if (scanId) setActiveScanId(scanId);

      setScanMsg(body.message || "Scan started");
      // Reload sources after a delay so status reflects completion
      setTimeout(() => { reloadSources(); reloadTables(); setScanMsg(""); }, 5000);
    } catch (err) {
      setScanMsg(`Scan error: ${err.message}`);
    } finally {
      setScanningId(null);
    }
  }

  // Group tables by schema
  const schemaGroups = {};
  (tables || []).forEach(t => {
    const key = `${t.database_name}.${t.schema_name}`;
    (schemaGroups[key] = schemaGroups[key] || { db: t.database_name, schema: t.schema_name, tables: [] }).tables.push(t);
  });

  const filteredDetail = tableDetail && search
    ? { ...tableDetail, columns: (tableDetail.columns || []).filter(c => c.column_name.toLowerCase().includes(search.toLowerCase())) }
    : tableDetail;

  return (
    <div className="metadata-page">
      {/* ── Top bar ── */}
      <div className="metadata-topbar">
        <div className="metadata-topbar-left">
          <h2 className="page-title">🗂️ Metadata Discovery</h2>
          {scanMsg && <span className="scan-msg">{scanMsg}</span>}
        </div>
        <div className="metadata-topbar-right">
          <div className="search-wrap">
            <input
              className="meta-search"
              placeholder="Search tables, columns…"
              value={search}
              onChange={e => { setSearch(e.target.value); setSelectedTable(null); }}
            />
          </div>
          <button className="btn-icon" onClick={() => { setShowRepoStatus(v => !v); setShowHistory(false); setActiveScanId(null); }} title="Repository Status">
            🗄
          </button>
          <button className="btn-icon" onClick={() => { setShowHistory(h => !h); setShowRepoStatus(false); setActiveScanId(null); }} title="Scan history">
            📋
          </button>
          {activeScanId && (
            <button className="btn-icon" style={{color:"var(--accent)"}} onClick={() => { setActiveScanId(v => v ? null : activeScanId); }} title="Discovery Log">
              📡
            </button>
          )}
          <button className="btn-primary" onClick={() => triggerScan(selectedSource?.id)}
            disabled={!!scanningId}>
            {scanningId ? "Scanning…" : "↻ Refresh Metadata"}
          </button>
        </div>
      </div>

      <div className="metadata-body">
        {/* ── Left explorer panel ── */}
        <aside className="meta-explorer">
          <div className="explorer-header">
            <span className="explorer-title">Data Sources</span>
            <button className="btn-tiny" onClick={reloadSources} title="Reload">↻</button>
          </div>

          {srcLoading && <div className="meta-loading">Loading sources…</div>}
          {srcError   && <div className="meta-error">{srcError}</div>}

          {(sources || []).map(src => (
            <div key={src.id} className="explorer-source">
              <div
                className={`explorer-source-header${selectedSource?.id === src.id ? " selected" : ""}`}
                onClick={() => { setSelectedSource(src); toggleSource(src.id); setSelectedTable(null); }}
              >
                <span className="tree-toggle">{expandedSources[src.id] ? "▾" : "▸"}</span>
                <span className="src-icon">{src.database_type === "snowflake" ? "❄️" : "🗄️"}</span>
                <span className="src-name">{src.source_name}</span>
                <StatusBadge status={src.connection_status} />
                <button className="btn-scan-inline" onClick={e => { e.stopPropagation(); triggerScan(src.id); }}
                  disabled={scanningId === src.id} title="Scan this source">
                  {scanningId === src.id ? "…" : "↻"}
                </button>
              </div>

              {expandedSources[src.id] && (
                <div className="explorer-schemas">
                  {tablesLoading && <div className="meta-loading-sm">Loading…</div>}
                  {Object.values(schemaGroups)
                    .filter(g => selectedSource?.id === src.id)
                    .map(g => {
                      const schKey = `${src.id}.${g.db}.${g.schema}`;
                      return (
                        <div key={schKey} className="explorer-schema">
                          <div
                            className="explorer-schema-header"
                            onClick={() => { setSelectedSchema(g); toggleSchema(schKey); }}
                          >
                            <span className="tree-toggle">{expandedSchemas[schKey] ? "▾" : "▸"}</span>
                            <span className="schema-icon">📁</span>
                            <span className="schema-name">{g.schema}</span>
                            <span className="schema-count">{g.tables.length}</span>
                          </div>
                          {expandedSchemas[schKey] && (
                            <ul className="explorer-tables">
                              {g.tables.map(t => (
                                <li key={t.id}
                                  className={`explorer-table${selectedTable?.id === t.id ? " selected" : ""}`}
                                  onClick={() => { setSelectedTable(t); setActiveTab("overview"); }}>
                                  <span className="table-icon">{t.table_type === "VIEW" ? "👁" : "📋"}</span>
                                  <span className="table-name">{t.table_name}</span>
                                  {t.row_count != null && (
                                    <span className="row-count">{Number(t.row_count).toLocaleString()}</span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
          ))}

          {!srcLoading && !sources?.length && (
            <div className="meta-empty">No data sources configured.</div>
          )}

          {/* ── PostgreSQL Repository tables ── */}
          <div className="explorer-header" style={{marginTop:"0.75rem",borderTop:"1px solid var(--border)",paddingTop:"0.5rem"}}>
            <span className="explorer-title">Repository Tables</span>
          </div>
          {[
            { key: "sql-cache",       icon: "⚡", label: "SQL Cache" },
            { key: "prompt-history",  icon: "📝", label: "Prompt History" },
          ].map(item => (
            <div
              key={item.key}
              className={`explorer-source-header${selectedView === item.key ? " selected" : ""}`}
              onClick={() => { setSelectedView(item.key); setSelectedTable(null); setSelectedSource(null); setShowHistory(false); setShowRepoStatus(false); setActiveScanId(null); }}
            >
              <span className="src-icon">{item.icon}</span>
              <span className="src-name">{item.label}</span>
            </div>
          ))}

          {/* ── File Systems (GitHub repositories) ── */}
          {(ghReposLoading || ghRepos.length > 0) && (
            <>
              <div className="explorer-header" style={{marginTop:"0.75rem",borderTop:"1px solid var(--border)",paddingTop:"0.5rem"}}>
                <span className="explorer-title">File Systems</span>
                {ghReposLoading && <span className="meta-loading-sm">Loading…</span>}
              </div>
              {ghRepos.map(gh => (
                <div key={gh.id} className="explorer-source">
                  <div
                    className={`explorer-source-header${selectedGHRepo?.id === gh.id ? " selected" : ""}`}
                    onClick={() => {
                      const next = selectedGHRepo?.id === gh.id && expandedGHRepos[gh.id] ? null : gh;
                      setSelectedGHRepo(next);
                      setExpandedGHRepos(prev => ({ ...prev, [gh.id]: !prev[gh.id] }));
                      setSelectedGHFile(null);
                      setSelectedTable(null);
                    }}
                  >
                    <span className="tree-toggle">{expandedGHRepos[gh.id] ? "▾" : "▸"}</span>
                    <span className="src-icon">🐙</span>
                    <span className="src-name">{gh.repo_name}</span>
                    <StatusBadge status={gh.connection_status} />
                  </div>
                  {expandedGHRepos[gh.id] && (
                    <div className="explorer-schemas">
                      {ghFilesLoading && selectedGHRepo?.id === gh.id && (
                        <div className="meta-loading-sm">Loading files…</div>
                      )}
                      {!ghFilesLoading && selectedGHRepo?.id === gh.id && Object.entries(buildGHTree(ghFiles)).map(([folder, folderFiles]) => {
                        const fKey = `gh.${gh.id}.${folder}`;
                        return (
                          <div key={fKey} className="explorer-schema">
                            <div
                              className="explorer-schema-header"
                              onClick={() => setExpandedGHFolders(prev => ({ ...prev, [fKey]: !prev[fKey] }))}
                            >
                              <span className="tree-toggle">{expandedGHFolders[fKey] ? "▾" : "▸"}</span>
                              <span className="schema-icon">📁</span>
                              <span className="schema-name">{folder}</span>
                              <span className="schema-count">{folderFiles.length}</span>
                            </div>
                            {expandedGHFolders[fKey] && (
                              <ul className="explorer-tables">
                                {folderFiles.map(f => (
                                  <li key={f.id}
                                    className={`explorer-table${selectedGHFile?.id === f.id ? " selected" : ""}`}
                                    onClick={() => { setSelectedGHFile(f); setSelectedTable(null); setSelectedSource(null); }}>
                                    <span className="table-icon">{FILE_TYPE_ICONS[f.file_type] || "📄"}</span>
                                    <span className="table-name">{f.file_name}</span>
                                    {f.parsed && <span className="gh-parsed-dot" title="Parsed" />}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </>
          )}
        </aside>

        {/* ── Right detail panel ── */}
        <section className="meta-detail">
          {activeScanId ? (
            <DiscoveryLogPanel
              scanId={activeScanId}
              onClose={() => setActiveScanId(null)}
            />
          ) : showRepoStatus ? (
            <RepositoryStatusPanel onClose={() => setShowRepoStatus(false)} />
          ) : showHistory ? (
            <HistoryPanel
              history={scanHistory}
              loading={histLoading}
              onClose={() => setShowHistory(false)}
              onReload={reloadHistory}
            />
          ) : selectedView === "sql-cache" ? (
            <SqlCachePanel onClose={() => setSelectedView(null)} />
          ) : selectedView === "prompt-history" ? (
            <PromptHistoryPanel onClose={() => setSelectedView(null)} />
          ) : selectedTable ? (
            <TableDetailPanel
              table={selectedTable}
              detail={filteredDetail}
              loading={detailLoading}
              activeTab={activeTab}
              onTabChange={setActiveTab}
            />
          ) : selectedGHFile ? (
            <GHFileMetaPanel
              file={selectedGHFile}
              onClose={() => setSelectedGHFile(null)}
            />
          ) : selectedSource ? (
            <SourceSummaryPanel
              source={selectedSource}
              tables={tables || []}
              onScan={() => triggerScan(selectedSource.id)}
              scanning={scanningId === selectedSource.id}
            />
          ) : (
            <div className="meta-empty-panel">
              <div className="meta-empty-icon">🗂️</div>
              <h3>Select a data source</h3>
              <p>Choose a source from the explorer to browse its metadata.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function SqlCachePanel({ onClose }) {
  const [types,    setTypes]   = useState([]);
  const [loading,  setLoading] = useState(true);
  const [error,    setError]   = useState(null);
  const [selected, setSelected]= useState(null);

  useEffect(() => {
    setLoading(true);
    fetch(`${apiUrl}/api/cache/types`)
      .then(r => r.json())
      .then(b => { setTypes(b.data || []); setLoading(false); })
      .catch(e => { setError(e.message); setLoading(false); });
  }, []);

  const allTemplates = types.flatMap(g =>
    (g.templates || []).map(t => ({ ...t, validationType: g.validationType }))
  );

  return (
    <div className="detail-panel">
      <div className="detail-header">
        <span className="detail-icon">⚡</span>
        <div><h3 className="detail-title">SQL Cache</h3>
        <span className="detail-sub">validation_sql_templates — parameterized SQL for reuse</span></div>
        <button className="btn-icon" style={{marginLeft:"auto"}} onClick={onClose}>✕</button>
      </div>
      {loading && <div className="meta-loading">Loading…</div>}
      {error   && <div className="meta-error">{error}</div>}
      {!loading && !error && (
        <div className="detail-table-wrap" style={{marginTop:"1rem"}}>
          <table className="detail-table">
            <thead><tr><th>#</th><th>Validation Type</th><th>Database</th><th>Cache Hits</th><th>Last Used</th><th>Parameterized SQL</th></tr></thead>
            <tbody>
              {allTemplates.map(t => (
                <tr key={t.id} className={selected === t.id ? "row-selected" : ""} style={{cursor:"pointer"}} onClick={() => setSelected(s => s === t.id ? null : t.id)}>
                  <td className="col-type">#{t.id}</td>
                  <td><span className="vtype-badge">{t.validationType}</span></td>
                  <td><span className="db-badge">{t.databaseType}</span></td>
                  <td className="col-type">⚡ {t.usageCount ?? 0}</td>
                  <td className="col-type">{t.lastUsed ? new Date(t.lastUsed).toLocaleDateString() : "—"}</td>
                  <td className="col-type" style={{maxWidth:300,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}} title={t.parameterizedSql}>{t.parameterizedSql}</td>
                </tr>
              ))}
              {allTemplates.length === 0 && (
                <tr><td colSpan={6} style={{textAlign:"center",padding:"1.5rem",color:"var(--text-muted)"}}>No cached templates yet. Ask a validation question to populate the cache.</td></tr>
              )}
            </tbody>
          </table>
          {selected != null && (() => {
            const t = allTemplates.find(x => x.id === selected);
            return t ? (
              <div style={{marginTop:"1rem"}}>
                <div className="ed-sql-label">Parameterized SQL — Template #{t.id}</div>
                <pre className="ed-sql-block">{t.parameterizedSql}</pre>
              </div>
            ) : null;
          })()}
        </div>
      )}
    </div>
  );
}

function PromptHistoryPanel({ onClose }) {
  const [prompts,  setPrompts]  = useState([]);
  const [loading,  setLoading]  = useState(true);
  const [error,    setError]    = useState(null);
  const [search,   setSearch]   = useState("");

  useEffect(() => {
    setLoading(true);
    fetch(`${apiUrl}/api/conversations/prompts/repository?limit=200`)
      .then(r => r.json())
      .then(b => { setPrompts(b.data || []); setLoading(false); })
      .catch(e => { setError(e.message); setLoading(false); });
  }, []);

  const filtered = search.trim()
    ? prompts.filter(p =>
        (p.original_prompt || "").toLowerCase().includes(search.toLowerCase()) ||
        (p.validation_type || "").toLowerCase().includes(search.toLowerCase())
      )
    : prompts;

  return (
    <div className="detail-panel">
      <div className="detail-header">
        <span className="detail-icon">📝</span>
        <div><h3 className="detail-title">Prompt History</h3>
        <span className="detail-sub">prompt_repository — all stored prompts with SQL</span></div>
        <button className="btn-icon" style={{marginLeft:"auto"}} onClick={onClose}>✕</button>
      </div>
      <div style={{padding:"0.75rem 0 0.25rem"}}>
        <input
          className="meta-search"
          style={{width:"100%",boxSizing:"border-box"}}
          placeholder="Filter prompts…"
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
      </div>
      {loading && <div className="meta-loading">Loading…</div>}
      {error   && <div className="meta-error">{error}</div>}
      {!loading && !error && (
        <div className="detail-table-wrap" style={{marginTop:"0.5rem"}}>
          <table className="detail-table">
            <thead><tr><th>#</th><th>Prompt</th><th>Type</th><th>DB</th><th>Cache</th><th>SQL</th><th>Date</th></tr></thead>
            <tbody>
              {filtered.map(p => (
                <tr key={p.id}>
                  <td className="col-type">{p.id}</td>
                  <td style={{maxWidth:260,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}} title={p.original_prompt}>{p.original_prompt}</td>
                  <td>{p.validation_type ? <span className="vtype-badge">{p.validation_type}</span> : <span className="text-dim">—</span>}</td>
                  <td className="col-type">{p.db_type || "—"}</td>
                  <td>{p.cache_hit ? <span className="cache-hit-pill hit">⚡ hit</span> : <span className="cache-hit-pill miss">new</span>}</td>
                  <td className="col-type" style={{maxWidth:220,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}} title={p.generated_sql}>{p.generated_sql || "—"}</td>
                  <td className="col-type">{p.created_at ? new Date(p.created_at).toLocaleDateString() : "—"}</td>
                </tr>
              ))}
              {filtered.length === 0 && (
                <tr><td colSpan={7} style={{textAlign:"center",padding:"1.5rem",color:"var(--text-muted)"}}>No prompts found.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function GHFileMetaPanel({ file, onClose }) {
  const [detail, setDetail]   = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    fetch(`${apiUrl}/api/github/files/${file.id}`)
      .then(r => r.json())
      .then(b => setDetail(b.data))
      .catch(() => setDetail(null))
      .finally(() => setLoading(false));
  }, [file.id]); // eslint-disable-line

  const mappings = detail?.mappings || [];

  return (
    <div className="detail-panel">
      <div className="detail-header">
        <span className="detail-icon">{FILE_TYPE_ICONS[file.file_type] || "📄"}</span>
        <div style={{flex:1,minWidth:0}}>
          <h3 className="detail-title">{file.file_name}</h3>
          <span className="detail-sub" title={file.file_path}>{file.file_path}</span>
        </div>
        <button className="btn-icon" style={{marginLeft:"auto"}} onClick={onClose}>✕</button>
      </div>

      {loading && <div className="meta-loading">Loading file details…</div>}
      {!loading && (
        <>
          <div className="detail-stats">
            <div className="stat-tile">
              <span className="stat-val">{FILE_TYPE_ICONS[file.file_type] || "📄"} {file.file_type || "—"}</span>
              <span className="stat-lbl">Type</span>
            </div>
            <div className="stat-tile">
              <span className="stat-val">{detail?.file_size ? `${(detail.file_size / 1024).toFixed(1)} KB` : "—"}</span>
              <span className="stat-lbl">Size</span>
            </div>
            <div className="stat-tile">
              <span className="stat-val">{mappings.length}</span>
              <span className="stat-lbl">Mappings</span>
            </div>
            <div className="stat-tile">
              <span className="stat-val">{detail?.parse_method || (detail?.parsed ? "parsed" : "—")}</span>
              <span className="stat-lbl">Parse Method</span>
            </div>
          </div>

          {detail?.last_commit_date && (
            <p className="detail-meta">
              Last commit: {new Date(detail.last_commit_date).toLocaleString()}
              {detail.last_commit_msg && ` — ${detail.last_commit_msg.slice(0, 80)}`}
            </p>
          )}

          {mappings.length > 0 && (
            <div style={{marginTop:"1rem"}}>
              <h4 className="keys-section-title">Transformation Mappings ({mappings.length})</h4>
              <div className="detail-table-wrap" style={{marginTop:"0.5rem"}}>
                <table className="detail-table">
                  <thead>
                    <tr><th>Source</th><th>→ Target</th><th>Type</th><th>Columns</th></tr>
                  </thead>
                  <tbody>
                    {mappings.map((m, i) => (
                      <tr key={i}>
                        <td className="col-name">{m.source_table || "—"}</td>
                        <td className="col-name">{m.target_table || "—"}</td>
                        <td className="col-type">{m.transformation_type || "—"}</td>
                        <td className="col-type">{(m.columns || []).length}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {mappings.length === 0 && (
            <p className="detail-meta" style={{marginTop:"1rem"}}>
              No transformation mappings extracted for this file.
            </p>
          )}
        </>
      )}
    </div>
  );
}

function SourceSummaryPanel({ source, tables, onScan, scanning }) {
  const schemas = [...new Set(tables.map(t => t.schema_name))];
  const tableCount = tables.filter(t => t.table_type === "TABLE").length;
  const viewCount  = tables.filter(t => t.table_type === "VIEW").length;
  const { data: capabilities } = useApi(source?.id ? `/api/metadata/datasources/${source.id}/capabilities` : null, [source?.id]);
  const { data: scanHistory }  = useMetadataApi(source?.id ? `/scan-history?sourceId=${source.id}` : null, [source?.id]);
  const latestScan = scanHistory?.[0];
  const scanError  = latestScan?.status === "failed" && latestScan?.errors ? latestScan.errors : null;

  return (
    <div className="detail-panel">
      <div className="detail-header">
        <span className="detail-icon">{source.database_type === "snowflake" ? "❄️" : "🗄️"}</span>
        <div>
          <h3 className="detail-title">{source.source_name}</h3>
          <span className="detail-sub">{source.database_type.toUpperCase()} · {source.host}</span>
        </div>
        <StatusBadge status={source.connection_status} />
      </div>

      {scanError && (
        <div className="scan-error-block">
          <div className="scan-error-title">⚠ Last scan failed</div>
          <div className="scan-error-msg">{scanError}</div>
          <div className="scan-error-hint">
            Check database credentials, network connectivity, and firewall rules.
            {latestScan?.scan_start && ` Failed at ${new Date(latestScan.scan_start).toLocaleString()}.`}
          </div>
        </div>
      )}

      <div className="detail-stats">
        <div className="stat-tile"><span className="stat-val">{schemas.length}</span><span className="stat-lbl">Schemas</span></div>
        <div className="stat-tile"><span className="stat-val">{tableCount}</span><span className="stat-lbl">Tables</span></div>
        <div className="stat-tile"><span className="stat-val">{viewCount}</span><span className="stat-lbl">Views</span></div>
      </div>

      {source.last_scanned && (
        <p className="detail-meta">Last scanned: {new Date(source.last_scanned).toLocaleString()}</p>
      )}
      <button className="btn-primary" onClick={onScan} disabled={scanning}>
        {scanning ? "Scanning…" : "↻ Scan Now"}
      </button>

      {capabilities && capabilities.length > 0 && (
        <div style={{marginTop:"1.25rem"}}>
          <h4 className="keys-section-title">Validation Capabilities</h4>
          <table className="detail-table" style={{marginTop:"0.5rem"}}>
            <thead><tr><th>Validation Type</th><th>Templates</th><th>Hits</th><th>Available</th></tr></thead>
            <tbody>
              {capabilities.filter(c => c.available).map(c => (
                <tr key={c.validation_type}>
                  <td className="col-name">{c.validation_type}</td>
                  <td className="col-type">{c.templates}</td>
                  <td className="col-type">{c.total_hits}</td>
                  <td><StatusBadge status="success" /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function TableDetailPanel({ table, detail, loading, activeTab, onTabChange }) {
  const [previewData, setPreviewData] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [checksData, setChecksData] = useState(null);
  const [checksLoading, setChecksLoading] = useState(false);

  // Reset lazy-loaded data when table changes
  useEffect(() => {
    setPreviewData(null);
    setChecksData(null);
  }, [table?.id]);

  useEffect(() => {
    if (activeTab === "preview" && !previewData && table?.id) {
      setPreviewLoading(true);
      fetch(`${apiUrl}/api/metadata/tables/${table.id}/preview`)
        .then(r => r.json())
        .then(r => setPreviewData(r.data))
        .catch(() => setPreviewData({ rows: [], columns: [], message: "Failed to load preview." }))
        .finally(() => setPreviewLoading(false));
    }
    if (activeTab === "checks" && !checksData && table?.data_source_id) {
      setChecksLoading(true);
      fetch(`${apiUrl}/api/metadata/datasources/${table.data_source_id}/capabilities`)
        .then(r => r.json())
        .then(r => setChecksData(r.data))
        .catch(() => setChecksData([]))
        .finally(() => setChecksLoading(false));
    }
  }, [activeTab, table?.id, table?.data_source_id]);

  if (loading) return <div className="meta-loading">Loading table details…</div>;
  if (!detail) return <div className="meta-empty" style={{padding:"2rem"}}>No table details available.</div>;

  const pks = (detail.columns || []).filter(c => c.primary_key);
  const fks = (detail.columns || []).filter(c => c.foreign_key);

  return (
    <div className="detail-panel">
      <div className="detail-header">
        <span className="detail-icon">{table.table_type === "VIEW" ? "👁" : "📋"}</span>
        <div>
          <h3 className="detail-title">{table.table_name}</h3>
          <span className="detail-sub">{table.schema_name} · {table.database_name}</span>
        </div>
        <div className="detail-header-right">
          {detail.business_layer && <span className="layer-badge">{detail.business_layer}</span>}
          {table.row_count != null && (
            <span className="row-count-badge">{Number(table.row_count).toLocaleString()} rows</span>
          )}
        </div>
      </div>

      <div className="detail-tabs">
        {[["overview","Overview"],["preview","Data Preview"],["checks","Active Checks"]].map(([id,label]) => (
          <button key={id} className={`detail-tab${activeTab === id ? " active" : ""}`}
            onClick={() => onTabChange(id)}>
            {label}
          </button>
        ))}
      </div>

      {activeTab === "overview" && (
        <div style={{padding:"1rem"}}>
          <div className="detail-stats" style={{borderBottom:"none",padding:0,marginBottom:"1rem"}}>
            <div className="stat-tile"><span className="stat-val">{(detail.columns || []).length}</span><span className="stat-lbl">Columns</span></div>
            <div className="stat-tile"><span className="stat-val">{pks.length}</span><span className="stat-lbl">Primary Keys</span></div>
            <div className="stat-tile"><span className="stat-val">{fks.length}</span><span className="stat-lbl">Foreign Keys</span></div>
            <div className="stat-tile"><span className="stat-val">{(detail.relationships || []).length}</span><span className="stat-lbl">Relationships</span></div>
          </div>
          <div className="detail-table-wrap">
            <table className="detail-table">
              <thead>
                <tr>
                  <th>#</th><th>Column</th><th>Type</th><th>Nullable</th><th>Flags</th><th>Default</th>
                </tr>
              </thead>
              <tbody>
                {(detail.columns || []).map(col => (
                  <tr key={col.id}>
                    <td className="col-ord">{col.ordinal_position}</td>
                    <td className="col-name">{col.column_name}</td>
                    <td className="col-type">
                      {col.data_type}
                      {col.length ? `(${col.length})` : ""}
                      {col.precision && col.scale ? `(${col.precision},${col.scale})` : ""}
                    </td>
                    <td>{col.nullable ? <span className="flag-yes">YES</span> : <span className="flag-no">NO</span>}</td>
                    <td>
                      {col.primary_key && <span className="key-badge pk">PK</span>}
                      {col.foreign_key && <span className="key-badge fk">FK</span>}
                      {col.unique_key  && <span className="key-badge uk">UK</span>}
                    </td>
                    <td className="col-default">{col.default_value || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!(detail.columns || []).length && <div className="meta-empty">No columns found.</div>}
          </div>
          {detail.last_scanned && (
            <p className="detail-meta" style={{marginTop:"0.75rem"}}>Last scanned: {new Date(detail.last_scanned).toLocaleString()}</p>
          )}
        </div>
      )}

      {activeTab === "preview" && (
        <div className="detail-table-wrap" style={{padding:"1rem"}}>
          {previewLoading && <div className="meta-loading">Loading data preview…</div>}
          {!previewLoading && previewData?.message && (
            <div className="meta-empty">{previewData.message}</div>
          )}
          {!previewLoading && previewData && !previewData.message && (
            <>
              <p className="detail-meta" style={{marginBottom:"0.5rem"}}>First {previewData.rows.length} rows</p>
              <div style={{overflowX:"auto"}}>
                <table className="detail-table preview-table">
                  <thead>
                    <tr>{(previewData.columns || []).map(col => <th key={col}>{col}</th>)}</tr>
                  </thead>
                  <tbody>
                    {(previewData.rows || []).map((row, i) => (
                      <tr key={i}>
                        {(previewData.columns || []).map(col => (
                          <td key={col} className="col-type">{row[col] == null ? <span className="text-dim">NULL</span> : String(row[col])}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!(previewData.rows || []).length && <div className="meta-empty">No rows returned.</div>}
              </div>
            </>
          )}
        </div>
      )}

      {activeTab === "checks" && (
        <div className="detail-table-wrap" style={{padding:"1rem"}}>
          {checksLoading && <div className="meta-loading">Loading validation checks…</div>}
          {!checksLoading && (
            <table className="detail-table">
              <thead><tr><th>Validation Type</th><th>Templates</th><th>Total Hits</th><th>Status</th></tr></thead>
              <tbody>
                {(checksData || []).map(c => (
                  <tr key={c.validation_type}>
                    <td className="col-name">{c.validation_type}</td>
                    <td className="col-type">{c.templates}</td>
                    <td className="col-type">{c.total_hits}</td>
                    <td><StatusBadge status={c.available ? "success" : "unknown"} /></td>
                  </tr>
                ))}
                {!(checksData || []).length && (
                  <tr><td colSpan={4} className="col-type" style={{textAlign:"center",padding:"1rem"}}>No capabilities data.</td></tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}

function HistoryPanel({ history, loading, onClose, onReload }) {
  return (
    <div className="detail-panel">
      <div className="detail-header">
        <h3 className="detail-title">📋 Scan History</h3>
        <div style={{ marginLeft: "auto", display: "flex", gap: "0.5rem" }}>
          <button className="btn-icon" onClick={onReload} title="Reload">↻</button>
          <button className="btn-icon" onClick={onClose} title="Close">✕</button>
        </div>
      </div>
      {loading && <div className="meta-loading">Loading history…</div>}
      {!loading && !(history || []).length && <div className="meta-empty">No scan history found.</div>}
      {!loading && !!(history || []).length && (
        <div className="detail-table-wrap">
          <table className="detail-table">
            <thead>
              <tr><th>Source</th><th>Started</th><th>Duration</th><th>Tables</th><th>Status</th><th>Errors</th></tr>
            </thead>
            <tbody>
              {(history || []).map(h => {
                const duration = h.scan_end
                  ? `${Math.round((new Date(h.scan_end) - new Date(h.scan_start)) / 1000)}s`
                  : "—";
                return (
                  <tr key={h.id}>
                    <td>{h.source_name}</td>
                    <td>{new Date(h.scan_start).toLocaleString()}</td>
                    <td>{duration}</td>
                    <td>{h.tables_scanned}</td>
                    <td><StatusBadge status={h.status} /></td>
                    <td className="col-type">{h.errors || "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── Placeholder pages ─────────────────────────────────────────────────────────

function PlaceholderPage({ icon, title, description }) {
  return (
    <div className="placeholder-page">
      <div className="placeholder-icon">{icon}</div>
      <h2>{title}</h2>
      <p>{description}</p>
    </div>
  );
}

// ── Data Validation / SQL Template Cache Page ─────────────────────────────────

const VALIDATION_TYPES = [
  "Duplicate Check","Null Check","Record Count Validation","PK Validation",
  "FK Validation","CDC Validation","Transformation Validation","Range Check",
  "Uniqueness Check","Data Type Check","Completeness Check","Consistency Check",
  "Freshness Check","Referential Integrity Check",
];

function ValidationPage() {
  const [filterType, setFilterType] = useState("");
  const [filterDb,   setFilterDb]   = useState("");
  const [activeOnly, setActiveOnly] = useState(true);
  const [selected,   setSelected]   = useState(null);   // template detail drawer

  // Build query string
  const qs = new URLSearchParams();
  if (filterType) qs.set("validationType", filterType);
  if (filterDb)   qs.set("databaseType",   filterDb);
  if (!activeOnly) qs.set("activeOnly",    "false");
  const qStr = qs.toString();

  const { data: stats,    loading: statsLoading }   = useApi("/api/templates/stats",   []);
  const { data: templates, loading: tmplLoading, reload: reloadTmpl } =
    useApi(`/api/templates?${qStr}`, [filterType, filterDb, activeOnly]);

  async function toggleActive(id, current) {
    const path = current ? "deactivate" : "activate";
    await fetch(`${apiUrl}/api/templates/${id}/${path}`, { method: "PATCH" });
    reloadTmpl();
    if (selected?.id === id) setSelected(prev => ({ ...prev, active_flag: !current }));
  }

  return (
    <div className="validation-page">
      {/* ── Top bar ── */}
      <div className="metadata-topbar">
        <div className="metadata-topbar-left">
          <h2 className="page-title">✅ SQL Template Cache</h2>
        </div>
        <div className="metadata-topbar-right">
          <button className="btn-icon" onClick={reloadTmpl} title="Refresh">↻</button>
        </div>
      </div>

      {/* ── Stats bar ── */}
      {!statsLoading && stats && (
        <div className="vp-stats-bar">
          <div className="vp-stat"><span className="stat-val">{stats.total_templates ?? 0}</span><span className="stat-lbl">Templates</span></div>
          <div className="vp-stat"><span className="stat-val">{stats.active_templates ?? 0}</span><span className="stat-lbl">Active</span></div>
          <div className="vp-stat accent"><span className="stat-val">{Number(stats.total_cache_hits ?? 0).toLocaleString()}</span><span className="stat-lbl">Cache Hits</span></div>
          <div className="vp-stat"><span className="stat-val">{stats.unique_validation_types ?? 0}</span><span className="stat-lbl">Validation Types</span></div>
          <div className="vp-stat"><span className="stat-val">{stats.supported_databases ?? 0}</span><span className="stat-lbl">Databases</span></div>
        </div>
      )}

      {/* ── Filter bar ── */}
      <div className="vp-filters">
        <select className="vp-select" value={filterType} onChange={e => setFilterType(e.target.value)}>
          <option value="">All Validation Types</option>
          {VALIDATION_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
        <select className="vp-select" value={filterDb} onChange={e => setFilterDb(e.target.value)}>
          <option value="">All Databases</option>
          <option value="snowflake">Snowflake</option>
          <option value="mssql">SQL Server</option>
          <option value="postgres">PostgreSQL</option>
        </select>
        <label className="vp-check">
          <input type="checkbox" checked={activeOnly} onChange={e => setActiveOnly(e.target.checked)} />
          Active only
        </label>
      </div>

      {/* ── Template list + detail ── */}
      <div className="vp-body">
        <div className="vp-list-wrap">
          {tmplLoading && <div className="meta-loading">Loading templates…</div>}
          {!tmplLoading && !(templates || []).length && (
            <div className="vp-empty">
              <div style={{ fontSize: "2.5rem", marginBottom: "0.75rem", opacity: 0.4 }}>💾</div>
              <p>No templates yet. Run a validation query and the SQL will be cached here automatically.</p>
            </div>
          )}
          {!tmplLoading && !!(templates || []).length && (
            <table className="detail-table">
              <thead>
                <tr>
                  <th>Validation Type</th>
                  <th>Database</th>
                  <th>Transformation Logic</th>
                  <th>Hits</th>
                  <th>Last Used</th>
                  <th>Status</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {(templates || []).map(t => (
                  <tr key={t.id}
                    className={`tmpl-row${selected?.id === t.id ? " tmpl-row--selected" : ""}`}
                    onClick={() => setSelected(t)}>
                    <td><span className="vtype-badge">{t.validation_type}</span></td>
                    <td><span className={`db-badge db-badge--${t.database_type}`}>{t.database_type}</span></td>
                    <td className="col-type">{t.transformation_logic || <span className="text-dim">—</span>}</td>
                    <td><span className="hit-count">{t.usage_count}</span></td>
                    <td className="col-type">
                      {t.last_used ? new Date(t.last_used).toLocaleString() : <span className="text-dim">Never</span>}
                    </td>
                    <td>
                      <StatusBadge status={t.active_flag ? "success" : "failed"} />
                    </td>
                    <td>
                      <button
                        className={`btn-tiny ${t.active_flag ? "btn-deactivate" : "btn-activate"}`}
                        onClick={e => { e.stopPropagation(); toggleActive(t.id, t.active_flag); }}
                        title={t.active_flag ? "Deactivate" : "Activate"}>
                        {t.active_flag ? "Deactivate" : "Activate"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* ── Template detail drawer ── */}
        {selected && (
          <div className="vp-drawer">
            <div className="vp-drawer-header">
              <span className="detail-title">{selected.validation_type}</span>
              <button className="btn-icon" onClick={() => setSelected(null)}>✕</button>
            </div>
            <div className="vp-drawer-meta">
              <span className="db-badge">{selected.database_type}</span>
              <StatusBadge status={selected.active_flag ? "success" : "failed"} />
              <span className="hit-count">{selected.usage_count} hits</span>
            </div>
            {selected.transformation_logic && (
              <p className="vp-logic">{selected.transformation_logic}</p>
            )}
            <div className="vp-sql-section">
              <div className="vp-sql-label">Parameterized SQL</div>
              <pre className="vp-sql-block">{selected.parameterized_sql}</pre>
            </div>
            <div className="vp-drawer-footer">
              <span className="col-type">Stored {new Date(selected.created_on).toLocaleString()}</span>
              <button
                className={`btn-primary ${selected.active_flag ? "" : "btn-primary--outline"}`}
                onClick={() => toggleActive(selected.id, selected.active_flag)}>
                {selected.active_flag ? "Deactivate" : "Activate"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const TemplatesPage = ValidationPage;

// ── GitHub Repository Discovery Page ─────────────────────────────────────────

function GitHubPage() {
  const [repos,           setRepos]           = useState([]);
  const [selectedRepo,    setSelectedRepo]    = useState(null);
  const [selectedFile,    setSelectedFile]    = useState(null);
  const [fileDetail,      setFileDetail]      = useState(null);
  const [showConfig,      setShowConfig]      = useState(false);
  const [editRepo,        setEditRepo]        = useState(null);    // repo being edited
  const [search,          setSearch]          = useState("");
  const [filterType,      setFilterType]      = useState("");
  const [expandedDirs,    setExpandedDirs]    = useState({});
  const [scanMsg,         setScanMsg]         = useState("");
  const [polling,         setPolling]         = useState(false);
  const pollRef = useRef(null);

  // ── Load repositories ──
  const loadRepos = useCallback(async () => {
    try {
      const res  = await fetch(`${apiUrl}/api/github/repositories`);
      const body = await res.json();
      setRepos(body.data || []);
    } catch (_) {}
  }, []);

  useEffect(() => { loadRepos(); }, [loadRepos]);

  // ── Poll selected repo while scan/refresh is running ──
  useEffect(() => {
    if (!selectedRepo) { clearInterval(pollRef.current); return; }
    if (["scanning","refreshing"].includes(selectedRepo.scan_status)) {
      setPolling(true);
      pollRef.current = setInterval(async () => {
        try {
          const res  = await fetch(`${apiUrl}/api/github/repositories/${selectedRepo.id}`);
          const body = await res.json();
          const updated = body.data;
          setSelectedRepo(updated);
          setRepos(prev => prev.map(r => r.id === updated.id ? updated : r));
          if (!["scanning","refreshing"].includes(updated.scan_status)) {
            clearInterval(pollRef.current);
            setPolling(false);
          }
        } catch (_) {}
      }, 2500);
    } else {
      clearInterval(pollRef.current);
      setPolling(false);
    }
    return () => clearInterval(pollRef.current);
  }, [selectedRepo?.id, selectedRepo?.scan_status]); // eslint-disable-line

  // ── Load files for selected repo ──
  const ghFilesQs = (() => {
    const p = new URLSearchParams();
    if (filterType) p.set("fileType", filterType);
    if (search)     p.set("search",   search);
    const s = p.toString();
    return s ? `?${s}` : "";
  })();
  const { data: files, loading: filesLoading, reload: reloadFiles } = useApi(
    selectedRepo ? `/api/github/repositories/${selectedRepo.id}/files${ghFilesQs}` : null,
    [selectedRepo?.id, filterType, search]
  );

  // ── Load file detail ──
  useEffect(() => {
    if (!selectedFile) { setFileDetail(null); return; }
    fetch(`${apiUrl}/api/github/files/${selectedFile.id}`)
      .then(r => r.json())
      .then(b => setFileDetail(b.data))
      .catch(() => setFileDetail(null));
  }, [selectedFile?.id]); // eslint-disable-line

  async function triggerScan() {
    if (!selectedRepo) return;
    setScanMsg("Scan initiated…");
    const runId = crypto.randomUUID();
    openActivity(runId);
    try {
      const res  = await fetch(`${apiUrl}/api/github/repositories/${selectedRepo.id}/scan`, {
        method: "POST",
        headers: { "X-Activity-Run-Id": runId },
      });
      const body = await res.json();
      setScanMsg(body.message || "Scan started");
      // Reload repo to get updated scan_status
      setTimeout(() => loadRepos().then(() =>
        fetch(`${apiUrl}/api/github/repositories/${selectedRepo.id}`)
          .then(r => r.json())
          .then(b => setSelectedRepo(b.data))
      ), 500);
    } catch (err) {
      setScanMsg(`Error: ${err.message}`);
    }
  }

  async function triggerRefresh() {
    if (!selectedRepo) return;
    setScanMsg("Refresh initiated…");
    const runId = crypto.randomUUID();
    openActivity(runId);
    try {
      const res  = await fetch(`${apiUrl}/api/github/repositories/${selectedRepo.id}/refresh`, {
        method: "POST",
        headers: { "X-Activity-Run-Id": runId },
      });
      const body = await res.json();
      setScanMsg(body.message || "Refresh started");
      setTimeout(() => loadRepos().then(() =>
        fetch(`${apiUrl}/api/github/repositories/${selectedRepo.id}`)
          .then(r => r.json())
          .then(b => setSelectedRepo(b.data))
      ), 500);
    } catch (err) {
      setScanMsg(`Error: ${err.message}`);
    }
  }

  // ── Group files into directory tree ──
  function buildTree(fileList) {
    const tree = {};
    for (const f of (fileList || [])) {
      const parts = f.file_path.split("/");
      const dir   = parts.slice(0, -1).join("/") || "(root)";
      (tree[dir] = tree[dir] || []).push(f);
    }
    return tree;
  }

  const tree = buildTree(files);

  return (
    <div className="gh-page">
      {/* ── Top bar ── */}
      <div className="metadata-topbar">
        <div className="metadata-topbar-left">
          <h2 className="page-title">🐙 GitHub Repository Discovery</h2>
          {scanMsg && <span className="scan-msg">{scanMsg}</span>}
          {polling && <span className="scan-msg">Scanning…</span>}
        </div>
        <div className="metadata-topbar-right">
          <input
            className="meta-search"
            placeholder="Search files…"
            value={search}
            onChange={e => { setSearch(e.target.value); setSelectedFile(null); }}
          />
          <select
            className="vp-select"
            value={filterType}
            onChange={e => setFilterType(e.target.value)}
          >
            <option value="">All Types</option>
            {Object.keys(FILE_TYPE_ICONS).map(t => (
              <option key={t} value={t}>{FILE_TYPE_ICONS[t]} {t}</option>
            ))}
          </select>
          <button className="btn-icon" onClick={loadRepos} title="Reload">↻</button>
          {selectedRepo && (
            <>
              <button
                className="btn-primary"
                style={{ background: "var(--surface2)", color: "var(--text)", border: "1px solid var(--border)" }}
                onClick={triggerRefresh}
                disabled={polling}
              >
                {polling && selectedRepo.scan_status === "refreshing" ? "Refreshing…" : "↻ Refresh Repository"}
              </button>
              <button
                className="btn-primary"
                onClick={triggerScan}
                disabled={polling}
              >
                {polling && selectedRepo.scan_status === "scanning" ? "Scanning…" : "🔍 Discover Repository"}
              </button>
            </>
          )}
          <button className="btn-primary" onClick={() => { setEditRepo(null); setShowConfig(true); }}>
            + Connect Repository
          </button>
        </div>
      </div>

      <div className="metadata-body">
        {/* ── Left panel: repo list + file explorer ── */}
        <aside className="meta-explorer" style={{ width: 300, minWidth: 300 }}>
          <div className="explorer-header">
            <span className="explorer-title">Repositories</span>
          </div>

          {repos.length === 0 && (
            <div className="meta-empty" style={{ padding: "1rem" }}>
              No repositories configured. Click <strong>+ Connect Repository</strong> to add one.
            </div>
          )}

          {repos.map(r => (
            <div key={r.id} className="explorer-source">
              <div
                className={`explorer-source-header${selectedRepo?.id === r.id ? " selected" : ""}`}
                onClick={() => { setSelectedRepo(r); setSelectedFile(null); setFileDetail(null); }}
              >
                <span className="src-icon">🐙</span>
                <span className="src-name" title={r.repo_url}>{r.repo_name}</span>
                <span className="schema-count">{r.branch}</span>
                <ScanStatusBadge status={r.scan_status} connStatus={r.connection_status} />
                <button
                  className="btn-tiny"
                  onClick={e => { e.stopPropagation(); setEditRepo(r); setShowConfig(true); }}
                  title="Edit configuration"
                >⚙</button>
              </div>
            </div>
          ))}

          {/* File tree for selected repo */}
          {selectedRepo && (
            <>
              <div className="explorer-header" style={{ marginTop: "0.5rem" }}>
                <span className="explorer-title">Files</span>
                {filesLoading && <span className="meta-loading-sm">Loading…</span>}
              </div>

              {Object.entries(tree).map(([dir, dirFiles]) => {
                const key = `${selectedRepo.id}.${dir}`;
                return (
                  <div key={key} className="explorer-schema">
                    <div
                      className="explorer-schema-header"
                      onClick={() => setExpandedDirs(prev => ({ ...prev, [key]: !prev[key] }))}
                    >
                      <span className="tree-toggle">{expandedDirs[key] ? "▾" : "▸"}</span>
                      <span className="schema-icon">📁</span>
                      <span className="schema-name" style={{ fontSize: "0.8rem" }}>{dir}</span>
                      <span className="schema-count">{dirFiles.length}</span>
                    </div>
                    {expandedDirs[key] && (
                      <ul className="explorer-tables">
                        {dirFiles.map(f => (
                          <li
                            key={f.id}
                            className={`explorer-table${selectedFile?.id === f.id ? " selected" : ""}`}
                            onClick={() => setSelectedFile(f)}
                          >
                            <span className="table-icon">{FILE_TYPE_ICONS[f.file_type] || "📄"}</span>
                            <span className="table-name">{f.file_name}</span>
                            {f.parsed && <span className="gh-parsed-dot" title="Parsed" />}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}

              {!filesLoading && files && files.length === 0 && (
                <div className="meta-empty" style={{ padding: "0.75rem" }}>
                  No files found. Run <strong>Discover Repository</strong> first.
                </div>
              )}
            </>
          )}
        </aside>

        {/* ── Right panel ── */}
        <section className="meta-detail">
          {showConfig ? (
            <RepoConfigPanel
              repo={editRepo}
              onSaved={async (id) => {
                await loadRepos();
                setShowConfig(false);
                const res = await fetch(`${apiUrl}/api/github/repositories/${id}`);
                const b   = await res.json();
                setSelectedRepo(b.data);
              }}
              onClose={() => setShowConfig(false)}
            />
          ) : fileDetail ? (
            <FileDetailPanel file={fileDetail} repoFiles={reloadFiles} />
          ) : selectedRepo ? (
            <RepoSummaryPanel
              repo={selectedRepo}
              onScan={triggerScan}
              onRefresh={triggerRefresh}
              polling={polling}
            />
          ) : (
            <div className="meta-empty-panel">
              <div className="meta-empty-icon">🐙</div>
              <h3>GitHub Repository Discovery</h3>
              <p>Connect a repository and discover ETL transformation metadata automatically.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function ScanStatusBadge({ status, connStatus }) {
  if (status === "scanning" || status === "refreshing") {
    return <span className="status-badge badge-running">{status === "scanning" ? "Scanning" : "Refreshing"}</span>;
  }
  if (connStatus === "connected") return <span className="status-badge badge-success">Connected</span>;
  if (connStatus === "failed")    return <span className="status-badge badge-failed">Failed</span>;
  return <span className="status-badge badge-unknown">Unknown</span>;
}

function RepoConfigPanel({ repo, onSaved, onClose }) {
  const [repoUrl,  setRepoUrl]  = useState(repo?.repo_url  || "");
  const [branch,   setBranch]   = useState(repo?.branch    || "main");
  const [repoName, setRepoName] = useState(repo?.repo_name || "");
  const [pat,      setPat]      = useState("");
  const [saving,   setSaving]   = useState(false);
  const [error,    setError]    = useState("");
  const [testing,  setTesting]  = useState(false);
  const [testMsg,  setTestMsg]  = useState("");

  async function save() {
    if (!repoUrl.trim()) { setError("Repository URL is required."); return; }
    setSaving(true); setError("");
    try {
      const res  = await fetch(`${apiUrl}/api/github/repositories`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoUrl: repoUrl.trim(), branch: branch.trim() || "main", repoName: repoName.trim() || undefined, pat: pat.trim() || undefined }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "Save failed");
      onSaved(body.data.id);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function testConnection() {
    if (!repo?.id) { setTestMsg("Save the configuration first."); return; }
    setTesting(true); setTestMsg("");
    try {
      const res  = await fetch(`${apiUrl}/api/github/repositories/${repo.id}/test`, { method: "POST" });
      const body = await res.json();
      if (body.data?.connected) {
        setTestMsg(`✅ Connected — ${body.data.fullName} (${body.data.defaultBranch})`);
      } else {
        setTestMsg(`❌ ${body.data?.error || "Connection failed"}`);
      }
    } catch (err) {
      setTestMsg(`❌ ${err.message}`);
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="detail-panel">
      <div className="detail-header">
        <span className="detail-icon">🐙</span>
        <div>
          <h3 className="detail-title">{repo ? "Edit Repository" : "Connect Repository"}</h3>
          <span className="detail-sub">GitHub configuration</span>
        </div>
        <button className="btn-icon" style={{ marginLeft: "auto" }} onClick={onClose}>✕</button>
      </div>

      <div className="gh-config-form">
        <label className="gh-label">Repository URL *</label>
        <input
          className="gh-input"
          placeholder="https://github.com/owner/repo"
          value={repoUrl}
          onChange={e => setRepoUrl(e.target.value)}
        />

        <label className="gh-label">Branch</label>
        <input
          className="gh-input"
          placeholder="main"
          value={branch}
          onChange={e => setBranch(e.target.value)}
        />

        <label className="gh-label">Display Name</label>
        <input
          className="gh-input"
          placeholder="Derived from URL if blank"
          value={repoName}
          onChange={e => setRepoName(e.target.value)}
        />

        <label className="gh-label">Personal Access Token (PAT)</label>
        <input
          className="gh-input"
          type="password"
          placeholder="ghp_… — required for private repositories"
          value={pat}
          onChange={e => setPat(e.target.value)}
          autoComplete="new-password"
        />
        <p className="gh-hint">Leave blank for public repositories. PAT is stored securely and never displayed.</p>

        {error  && <p className="gh-error">{error}</p>}
        {testMsg && <p className="gh-testmsg">{testMsg}</p>}

        <div className="gh-config-actions">
          {repo && (
            <button className="btn-icon" onClick={testConnection} disabled={testing}>
              {testing ? "Testing…" : "🔌 Test Connection"}
            </button>
          )}
          <button className="btn-primary" onClick={save} disabled={saving}>
            {saving ? "Saving…" : "💾 Save Configuration"}
          </button>
        </div>
      </div>
    </div>
  );
}

function RepoSummaryPanel({ repo, onScan, onRefresh, polling }) {
  const progress = repo.scan_progress || {};
  const isActive = ["scanning","refreshing"].includes(repo.scan_status);

  return (
    <div className="detail-panel">
      <div className="detail-header">
        <span className="detail-icon">🐙</span>
        <div>
          <h3 className="detail-title">{repo.repo_name}</h3>
          <span className="detail-sub">{repo.repo_url} · {repo.branch}</span>
        </div>
        <ScanStatusBadge status={repo.scan_status} connStatus={repo.connection_status} />
      </div>

      {/* Progress bar during scan/refresh */}
      {isActive && progress.total > 0 && (
        <div className="gh-progress-wrap">
          <div className="gh-progress-label">
            {progress.phase} — {progress.processed}/{progress.total} files
          </div>
          <div className="gh-progress-bar">
            <div
              className="gh-progress-fill"
              style={{ width: `${Math.round((progress.processed / progress.total) * 100)}%` }}
            />
          </div>
        </div>
      )}

      {/* Stats grid */}
      <div className="detail-stats">
        <div className="stat-tile"><span className="stat-val">{repo.total_files}</span><span className="stat-lbl">Total Files</span></div>
        <div className="stat-tile"><span className="stat-val">{repo.mapping_files}</span><span className="stat-lbl">With Mappings</span></div>
        <div className="stat-tile"><span className="stat-val">{repo.sql_files}</span><span className="stat-lbl">SQL</span></div>
        <div className="stat-tile"><span className="stat-val">{repo.python_files}</span><span className="stat-lbl">Python</span></div>
        <div className="stat-tile"><span className="stat-val">{repo.dbt_models}</span><span className="stat-lbl">dbt</span></div>
        <div className="stat-tile"><span className="stat-val">{repo.ssis_packages}</span><span className="stat-lbl">SSIS</span></div>
        <div className="stat-tile"><span className="stat-val">{repo.adf_pipelines}</span><span className="stat-lbl">ADF</span></div>
        <div className="stat-tile"><span className="stat-val">{repo.stored_procs}</span><span className="stat-lbl">Stored Procs</span></div>
      </div>

      {repo.last_scanned && (
        <p className="detail-meta">Last scan: {new Date(repo.last_scanned).toLocaleString()}</p>
      )}
      {repo.last_refreshed && (
        <p className="detail-meta">Last refresh: {new Date(repo.last_refreshed).toLocaleString()}</p>
      )}

      <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap" }}>
        <button className="btn-primary" onClick={onScan} disabled={polling}>
          {polling && repo.scan_status === "scanning" ? "Scanning…" : "🔍 Discover Repository"}
        </button>
        <button
          className="btn-primary"
          style={{ background: "var(--surface2)", color: "var(--text)", border: "1px solid var(--border)" }}
          onClick={onRefresh}
          disabled={polling}
        >
          {polling && repo.scan_status === "refreshing" ? "Refreshing…" : "↻ Refresh Repository"}
        </button>
      </div>

      <div className="gh-type-legend">
        <p className="detail-meta" style={{ marginTop: "1.25rem", marginBottom: "0.5rem" }}>
          <strong>Supported artifact types scanned automatically:</strong>
        </p>
        <div className="gh-type-chips">
          {Object.entries(FILE_TYPE_ICONS).map(([t, icon]) => (
            <span key={t} className="gh-type-chip">{icon} {t}</span>
          ))}
        </div>
      </div>
    </div>
  );
}

function FileDetailPanel({ file }) {
  const [activeTab, setActiveTab] = useState("mappings");

  const allMappings = file.mappings || [];
  const firstMapping = allMappings[0];

  return (
    <div className="detail-panel">
      <div className="detail-header">
        <span className="detail-icon">{FILE_TYPE_ICONS[file.file_type] || "📄"}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h3 className="detail-title">{file.file_name}</h3>
          <span className="detail-sub" title={file.file_path}>{file.file_path}</span>
        </div>
        <div className="detail-header-right">
          <span className="db-badge">{file.file_type}</span>
          {file.parsed
            ? <span className="status-badge badge-success">Parsed</span>
            : file.parse_error
              ? <span className="status-badge badge-failed">Parse Error</span>
              : <span className="status-badge badge-unknown">Pending</span>
          }
        </div>
      </div>

      {/* File metadata row */}
      <div className="gh-file-meta">
        {file.last_commit_date && (
          <span>Last commit: <strong>{new Date(file.last_commit_date).toLocaleDateString()}</strong></span>
        )}
        {file.last_commit_msg && (
          <span title={file.last_commit_msg}>"{file.last_commit_msg.slice(0, 60)}{file.last_commit_msg.length > 60 ? "…" : ""}"</span>
        )}
        {file.file_size && (
          <span>{Math.round(file.file_size / 1024)} KB</span>
        )}
        {file.parse_method && (
          <span className="db-badge">{file.parse_method}</span>
        )}
      </div>

      {file.parse_error && (
        <div className="gh-parse-error">⚠ Parse error: {file.parse_error}</div>
      )}

      {/* Stats */}
      <div className="detail-stats">
        <div className="stat-tile"><span className="stat-val">{allMappings.length}</span><span className="stat-lbl">Mappings</span></div>
        <div className="stat-tile">
          <span className="stat-val">{allMappings.reduce((a, m) => a + (m.columns?.length || 0), 0)}</span>
          <span className="stat-lbl">Columns</span>
        </div>
        <div className="stat-tile">
          <span className="stat-val">{[...new Set(allMappings.map(m => m.source_table))].filter(Boolean).length}</span>
          <span className="stat-lbl">Source Tables</span>
        </div>
        <div className="stat-tile">
          <span className="stat-val">{[...new Set(allMappings.map(m => m.target_table))].filter(Boolean).length}</span>
          <span className="stat-lbl">Target Tables</span>
        </div>
      </div>

      <div className="detail-tabs">
        {["mappings","columns","sql"].map(tab => (
          <button key={tab} className={`detail-tab${activeTab === tab ? " active" : ""}`}
            onClick={() => setActiveTab(tab)}>
            {tab === "mappings" ? "Transformation Mappings" : tab === "columns" ? "Column Mappings" : "SQL Templates"}
          </button>
        ))}
      </div>

      {activeTab === "mappings" && (
        <div className="detail-table-wrap">
          {!allMappings.length && <div className="meta-empty">No transformation mappings extracted from this file.</div>}
          {allMappings.length > 0 && (
            <table className="detail-table">
              <thead>
                <tr><th>Source Table</th><th>Target Table</th><th>Type</th><th>Join Conditions</th><th>Filters</th></tr>
              </thead>
              <tbody>
                {allMappings.map(m => (
                  <tr key={m.id}>
                    <td>
                      <span className="col-name">{m.source_table}</span>
                      {m.source_schema && <span className="col-type"> · {m.source_schema}</span>}
                    </td>
                    <td>
                      <span className="col-name">{m.target_table}</span>
                      {m.target_schema && <span className="col-type"> · {m.target_schema}</span>}
                    </td>
                    <td><span className="gh-type-badge">{m.transformation_type || "—"}</span></td>
                    <td className="col-type">{m.join_conditions?.slice(0, 80) || "—"}</td>
                    <td className="col-type">{m.filters?.slice(0, 80) || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {activeTab === "columns" && (
        <div className="detail-table-wrap">
          {allMappings.every(m => !(m.columns?.length)) && (
            <div className="meta-empty">No column mappings extracted.</div>
          )}
          {allMappings.map(m => (
            m.columns?.length ? (
              <div key={m.id} className="gh-mapping-group">
                <div className="gh-mapping-group-title">
                  <span className="col-name">{m.source_table}</span>
                  <span style={{ color: "var(--text-dim)", margin: "0 0.4rem" }}>→</span>
                  <span className="col-name">{m.target_table}</span>
                </div>
                <table className="detail-table">
                  <thead>
                    <tr><th>Source Column</th><th>Target Column</th><th>Type</th><th>Expression</th></tr>
                  </thead>
                  <tbody>
                    {m.columns.map((c, i) => (
                      <tr key={i}>
                        <td className="col-name">{c.source_column || <span className="text-dim">—</span>}</td>
                        <td className="col-name">{c.target_column}</td>
                        <td><span className="gh-col-type-badge">{c.transformation_type || "direct"}</span></td>
                        <td className="col-type" title={c.transformation_expression}>
                          {c.transformation_expression
                            ? c.transformation_expression.slice(0, 60) + (c.transformation_expression.length > 60 ? "…" : "")
                            : <span className="text-dim">—</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null
          ))}
        </div>
      )}

      {activeTab === "sql" && (
        <div className="meta-empty" style={{ padding: "2rem" }}>
          <div style={{ fontSize: "2rem", marginBottom: "0.5rem", opacity: 0.4 }}>🗄️</div>
          <p>SQL templates for this file's transformations are stored in the <strong>SQL Template Cache</strong>.</p>
          <p style={{ marginTop: "0.5rem" }}>Run a transformation validation query via AI Chat to populate templates automatically.</p>
        </div>
      )}
    </div>
  );
}

// ── Dashboard Page ───────────────────────────────────────────────────────────

function DashboardPage() {
  const { data: stats, loading } = useApi("/api/dashboard/stats", []);
  const s = stats || {};
  return (
    <div className="dashboard-page">
      <div className="metadata-topbar">
        <div className="metadata-topbar-left"><h2 className="page-title">🏠 Dashboard</h2></div>
      </div>
      {loading && <div className="meta-loading" style={{padding:"2rem"}}>Loading…</div>}
      {!loading && (
        <div className="dashboard-body">
          <div className="dashboard-grid">
            <div className="stat-tile large"><span className="stat-val">{s.connectedSources ?? 0}</span><span className="stat-lbl">Connected Sources</span></div>
            <div className="stat-tile large"><span className="stat-val">{s.totalDatabases ?? 0}</span><span className="stat-lbl">Databases</span></div>
            <div className="stat-tile large"><span className="stat-val">{s.totalSchemas ?? 0}</span><span className="stat-lbl">Schemas</span></div>
            <div className="stat-tile large"><span className="stat-val">{s.totalTables ?? 0}</span><span className="stat-lbl">Tables</span></div>
            <div className="stat-tile large"><span className="stat-val">{s.sqlTemplates ?? 0}</span><span className="stat-lbl">SQL Templates</span></div>
            <div className="stat-tile large"><span className="stat-val">{s.skillsAvailable ?? 0}</span><span className="stat-lbl">Skills Available</span></div>
          </div>
          <div className="dashboard-meta-row">
            <span className="detail-meta">Metadata last refresh: {s.metadataLastRefresh ? new Date(s.metadataLastRefresh).toLocaleString() : "Never"}</span>
            <button className="btn-primary" onClick={() => navigate("metadata")}>Open Metadata Discovery</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Skills Repository Page ────────────────────────────────────────────────────

function SkillsPage() {
  const [selectedCategory, setSelectedCategory] = useState(null);
  const [selectedSkill, setSelectedSkill] = useState(null);
  const [activeTab, setActiveTab] = useState("overview");
  const { data: skills, loading } = useApi("/api/skills", []);

  const grouped = (skills || []).reduce((acc, s) => {
    (acc[s.category] = acc[s.category] || []).push(s);
    return acc;
  }, {});

  return (
    <div className="skills-page">
      <div className="metadata-topbar">
        <div className="metadata-topbar-left"><h2 className="page-title">🧩 Skills Repository</h2></div>
      </div>
      <div className="metadata-body">
        <aside className="meta-explorer">
          <div className="explorer-header"><span className="explorer-title">Validation Skills</span></div>
          {loading && <div className="meta-loading" style={{padding:"0.75rem"}}>Loading…</div>}
          {Object.entries(grouped).map(([cat, catSkills]) => (
            <div key={cat} className="explorer-schema">
              <div className="explorer-schema-header" onClick={() => setSelectedCategory(c => c===cat ? null : cat)}>
                <span className="tree-toggle">{selectedCategory===cat ? "▾" : "▸"}</span>
                <span className="schema-name">{cat}</span>
                <span className="schema-count">{catSkills.length}</span>
              </div>
              {selectedCategory===cat && (
                <ul className="explorer-tables">
                  {catSkills.map(sk => (
                    <li key={sk.id}
                      className={`explorer-table${selectedSkill?.id===sk.id ? " selected" : ""}`}
                      onClick={() => { setSelectedSkill(sk); setActiveTab("overview"); }}>
                      <span className="table-icon">🧩</span>
                      <span className="table-name">{sk.skill_name}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </aside>
        <section className="meta-detail">
          {selectedSkill ? (
            <div className="detail-panel">
              <div className="detail-header">
                <span className="detail-icon">🧩</span>
                <div>
                  <h3 className="detail-title">{selectedSkill.skill_name}</h3>
                  <span className="detail-sub">{selectedSkill.category} · v{selectedSkill.version}</span>
                </div>
                <StatusBadge status={selectedSkill.active_flag ? "success" : "unknown"} />
              </div>
              <div className="detail-tabs">
                {["overview","workflow","databases","example"].map(t => (
                  <button key={t} className={`detail-tab${activeTab===t?" active":""}`} onClick={()=>setActiveTab(t)}>
                    {t==="overview"?"Overview":t==="workflow"?"Workflow":t==="databases"?"Databases":"Example"}
                  </button>
                ))}
              </div>
              {activeTab==="overview" && <p className="detail-meta" style={{marginTop:"1rem",lineHeight:1.6}}>{selectedSkill.description}</p>}
              {activeTab==="workflow" && (
                <pre className="skill-workflow">{selectedSkill.workflow || "Workflow not specified."}</pre>
              )}
              {activeTab==="databases" && (
                <div style={{marginTop:"1rem",display:"flex",gap:"0.5rem",flexWrap:"wrap"}}>
                  {(selectedSkill.supported_databases||[]).map(db => (
                    <span key={db} className="db-badge" style={{padding:"0.3rem 0.8rem"}}>{db}</span>
                  ))}
                </div>
              )}
              {activeTab==="example" && (
                <div style={{marginTop:"1rem"}}>
                  <p className="col-type">Example usage:</p>
                  <p className="detail-meta" style={{marginTop:"0.5rem"}}>{selectedSkill.example_usage || "No example available."}</p>
                </div>
              )}
            </div>
          ) : (
            <div className="meta-empty-panel">
              <div className="meta-empty-icon">🧩</div>
              <h3>Skills Repository</h3>
              <p>Select a validation skill from the left panel to view its description, workflow, and usage details.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

// ── Execution Results Dashboard ───────────────────────────────────────────────

function ExecutionResultsDashboard({ batch, onClose, readOnly = false }) {
  const rules = batch?.rules || [];
  const hasFailed = rules.some(r => r.status === "failed");

  return (
    <div className="exec-results-dashboard">
      <div className="detail-header">
        <span className="detail-icon">📊</span>
        <div style={{flex:1}}>
          <h3 className="detail-title">Execution Results</h3>
          <span className="detail-sub">{batch.created_at ? new Date(batch.created_at).toLocaleString() : "—"}</span>
        </div>
        <div style={{display:"flex",gap:"0.5rem",alignItems:"center"}}>
          <a href={`${apiUrl}/api/execution/${batch.id}/export?format=excel`}
             className="btn-icon" download title="Export to Excel">⬇ Excel</a>
          <a href={`${apiUrl}/api/execution/${batch.id}/export?format=pdf`}
             className="btn-icon" download title="Export to PDF">⬇ PDF</a>
          {!readOnly && onClose && (
            <button className="btn-icon" onClick={onClose}>✕ Back</button>
          )}
        </div>
      </div>

      <div className="detail-stats">
        <div className="stat-tile"><span className="stat-val">{batch.total_rules}</span><span className="stat-lbl">Total Rules</span></div>
        <div className="stat-tile"><span className="stat-val">{batch.unique_rules}</span><span className="stat-lbl">Unique</span></div>
        <div className="stat-tile"><span className="stat-val">{batch.duplicate_rules}</span><span className="stat-lbl">Duplicates Removed</span></div>
        <div className="stat-tile"><span className="stat-val" style={{color:"var(--accent)"}}>{batch.successful_rules}</span><span className="stat-lbl">Successful</span></div>
        <div className="stat-tile"><span className="stat-val" style={{color:hasFailed?"var(--danger)":"inherit"}}>{batch.failed_rules}</span><span className="stat-lbl">Failed</span></div>
        <div className="stat-tile"><span className="stat-val">{batch.total_duration_ms ? `${(batch.total_duration_ms/1000).toFixed(1)}s` : "—"}</span><span className="stat-lbl">Duration</span></div>
      </div>

      <div className="detail-table-wrap" style={{marginTop:"1rem"}}>
        <table className="detail-table exec-rule-grid">
          <thead>
            <tr>
              <th>Rule</th><th>Type</th><th>Table</th><th>Status</th>
              <th>Records</th><th>Failed</th><th>Template</th><th>Time</th>
            </tr>
          </thead>
          <tbody>
            {rules.map(r => (
              <tr key={r.id}>
                <td className="col-type" style={{maxWidth:240,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}} title={r.rule_description}>{r.rule_description}</td>
                <td>{r.validation_type ? <span className="vtype-badge">{r.validation_type}</span> : <span className="text-dim">—</span>}</td>
                <td className="col-name">{[r.database_name, r.schema_name, r.table_name].filter(Boolean).join(".") || "—"}</td>
                <td><StatusBadge status={r.status==="success"?"success":r.status==="failed"?"failed":r.status==="running"?"running":"unknown"} /></td>
                <td className="col-type">{r.records_validated ?? "—"}</td>
                <td className="col-type" style={{color:r.failed_records>0?"var(--danger)":"inherit"}}>{r.failed_records ?? "—"}</td>
                <td>{r.sql_template_used ? <span className="cache-badge">Cache Hit</span> : <span className="text-dim">—</span>}</td>
                <td className="col-type">{r.execution_time_ms ? `${r.execution_time_ms}ms` : "—"}</td>
              </tr>
            ))}
            {rules.length===0 && (
              <tr><td colSpan={8} className="col-type" style={{textAlign:"center",padding:"1.5rem"}}>No rules processed yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Execution History Page ────────────────────────────────────────────────────

function ExecutionHistoryPage() {
  const [selectedBatch, setSelectedBatch] = useState(null);
  const { data: batches, loading, reload } = useApi("/api/execution", []);

  return (
    <div className="history-page">
      <div className="metadata-topbar">
        <div className="metadata-topbar-left"><h2 className="page-title">📊 Execution History</h2></div>
        <div className="metadata-topbar-right">
          <button className="btn-icon" onClick={reload} title="Reload">↻</button>
        </div>
      </div>
      <div className="metadata-body">
        <aside className="meta-explorer">
          <div className="explorer-header"><span className="explorer-title">Batches</span></div>
          {loading && <div className="meta-loading" style={{padding:"0.75rem"}}>Loading…</div>}
          {!loading && (!batches || batches.length===0) && (
            <div className="meta-empty" style={{padding:"1rem"}}>No executions yet. Upload a rule file in AI Chat to get started.</div>
          )}
          {(batches||[]).map(b => (
            <div key={b.id}
              className={`history-item${selectedBatch?.id===b.id?" selected":""}`}
              onClick={() => {
                fetch(`${apiUrl}/api/execution/${b.id}`).then(r=>r.json()).then(res=>setSelectedBatch(res.data));
              }}>
              <div className="history-item-row">
                <span className="history-item-date">{new Date(b.created_at).toLocaleDateString()}</span>
                <StatusBadge status={b.status==="complete"?"success":b.status==="failed"?"failed":b.status==="running"?"running":"unknown"} />
              </div>
              <div className="history-item-meta">
                {b.unique_rules} rules · {b.total_duration_ms ? `${(b.total_duration_ms/1000).toFixed(1)}s` : "—"}
              </div>
              {b.original_prompt && <div className="history-item-prompt" title={b.original_prompt}>{b.original_prompt.slice(0,60)}{b.original_prompt.length>60?"…":""}</div>}
            </div>
          ))}
        </aside>
        <section className="meta-detail">
          {selectedBatch ? (
            <ExecutionResultsDashboard batch={selectedBatch} readOnly />
          ) : (
            <div className="meta-empty-panel">
              <div className="meta-empty-icon">📊</div>
              <h3>Execution History</h3>
              <p>Select a past execution batch from the left to view its results.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

// ── Settings Page ─────────────────────────────────────────────────────────────

function SettingsPage() {
  const [section, setSection] = useState("datasources");
  const { data: sources } = useApi("/api/metadata/datasources", []);

  return (
    <div className="settings-page">
      <div className="metadata-topbar">
        <div className="metadata-topbar-left"><h2 className="page-title">⚙️ Settings</h2></div>
      </div>
      <div className="metadata-body">
        <aside className="meta-explorer" style={{width:220,minWidth:220}}>
          <div className="explorer-header"><span className="explorer-title">Configuration</span></div>
          {[
            {id:"datasources", label:"Data Sources", icon:"🗄"},
            {id:"github",      label:"GitHub Repositories", icon:"🐙"},
          ].map(item => (
            <div key={item.id}
              className={`explorer-source-header${section===item.id?" selected":""}`}
              onClick={() => setSection(item.id)}>
              <span className="src-icon">{item.icon}</span>
              <span className="src-name">{item.label}</span>
            </div>
          ))}
        </aside>
        <section className="meta-detail">
          {section === "datasources" && (
            <div className="detail-panel">
              <div className="detail-header">
                <span className="detail-icon">🗄</span>
                <div><h3 className="detail-title">Data Source Connections</h3>
                <span className="detail-sub">Connected databases for metadata discovery and validation</span></div>
              </div>
              <table className="detail-table" style={{marginTop:"1rem"}}>
                <thead><tr><th>Source</th><th>Type</th><th>Database</th><th>Status</th><th>Last Scan</th></tr></thead>
                <tbody>
                  {(sources||[]).map(s => (
                    <tr key={s.id}>
                      <td className="col-name">{s.source_name}</td>
                      <td><span className="db-badge">{s.database_type}</span></td>
                      <td className="col-type">{s.database_name || "—"}</td>
                      <td><StatusBadge status={s.connection_status} /></td>
                      <td className="col-type">{s.last_scanned ? new Date(s.last_scanned).toLocaleString() : "Never"}</td>
                    </tr>
                  ))}
                  {(!sources||sources.length===0) && (
                    <tr><td colSpan={5} className="col-type" style={{textAlign:"center",padding:"1rem"}}>No data sources configured.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
          {section === "github" && <GitHubPage />}
        </section>
      </div>
    </div>
  );
}

// ── App shell ─────────────────────────────────────────────────────────────────

function useBackendHealth() {
  const [online, setOnline] = useState(true); // optimistic — don't flash on load
  useEffect(() => {
    let timer;
    async function check() {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 3000);
      try {
        const res = await fetch(`${apiUrl}/health`, { signal: controller.signal });
        setOnline(res.ok);
      } catch {
        setOnline(false);
      } finally {
        clearTimeout(tid);
      }
    }
    check();
    timer = setInterval(check, 10_000);
    return () => clearInterval(timer);
  }, []);
  return online;
}

// ── Cache Repository Page ─────────────────────────────────────────────────────

function CacheRepositoryPage() {
  const [stats,            setStats]           = useState(null);
  const [types,            setTypes]           = useState([]);
  const [loading,          setLoading]         = useState(true);
  const [error,            setError]           = useState(null);
  const [selectedTemplate, setSelectedTemplate]= useState(null);
  const [prompts,          setPrompts]         = useState([]);
  const [promptsLoading,   setPromptsLoading]  = useState(false);
  const [expandedTypes,    setExpandedTypes]   = useState(new Set());

  useEffect(() => { fetchAll(); }, []);

  async function fetchAll() {
    setLoading(true); setError(null);
    try {
      const [sRes, tRes] = await Promise.all([
        fetch(`${apiUrl}/api/cache/stats`).then(r => r.json()),
        fetch(`${apiUrl}/api/cache/types`).then(r => r.json()),
      ]);
      setStats(sRes.data || null);
      const typeData = tRes.data || [];
      setTypes(typeData);
      // Auto-expand all types so user sees templates immediately
      setExpandedTypes(new Set(typeData.map(g => g.validationType)));
    } catch (err) { setError(err.message); }
    finally { setLoading(false); }
  }

  async function selectTemplate(tmpl) {
    setSelectedTemplate(tmpl);
    setPromptsLoading(true);
    try {
      const res  = await fetch(`${apiUrl}/api/cache/prompts?templateId=${tmpl.id}&limit=30`);
      const body = await res.json();
      setPrompts(body.data || []);
    } catch (_) { setPrompts([]); }
    finally { setPromptsLoading(false); }
  }

  function toggleType(vt) {
    const next = new Set(expandedTypes);
    if (next.has(vt)) next.delete(vt); else next.add(vt);
    setExpandedTypes(next);
  }

  function fmtDate(ts) {
    if (!ts) return "—";
    try { return new Date(ts).toLocaleString(); } catch(_) { return ts; }
  }

  function fmtHitRate(hits, total) {
    if (!total) return "—";
    return `${hits} / ${total} (${Math.round(hits/total*100)}%)`;
  }

  return (
    <div className="cache-repo-page">
      {/* ── Stats header ─────────────────────────────────── */}
      <div className="cache-stats-header">
        <div className="cache-page-title-row">
          <h2 className="cache-page-title">🗄️ Cache Repository</h2>
          <button className="btn-icon" onClick={fetchAll} title="Refresh">↻</button>
        </div>
        {stats && (
          <div className="cache-stat-tiles">
            <div className="cache-stat-tile">
              <span className="cst-value">{stats.activeTemplates}</span>
              <span className="cst-label">Active Templates</span>
            </div>
            <div className="cache-stat-tile accent">
              <span className="cst-value">{stats.totalHits}</span>
              <span className="cst-label">Cache Hits</span>
            </div>
            <div className="cache-stat-tile">
              <span className="cst-value">{stats.uniqueTypes}</span>
              <span className="cst-label">Validation Types</span>
            </div>
            <div className="cache-stat-tile">
              <span className="cst-value">{stats.totalPrompts}</span>
              <span className="cst-label">Stored Prompts</span>
            </div>
            <div className="cache-stat-tile accent2">
              <span className="cst-value">{stats.cacheHitRate ? `${(stats.cacheHitRate*100).toFixed(0)}%` : "—"}</span>
              <span className="cst-label">Hit Rate</span>
            </div>
            <div className="cache-stat-tile">
              <span className="cst-value">{stats.semanticPrompts}</span>
              <span className="cst-label">Semantic Indexed</span>
            </div>
          </div>
        )}
      </div>

      {loading && <div className="meta-loading" style={{padding:"2rem",textAlign:"center"}}>Loading cache data…</div>}
      {error   && <div className="meta-error"  style={{margin:"1rem"}}>{error}</div>}

      {!loading && !error && (
        <div className="cache-repo-body">
          {/* ── Left panel: validation type tree ──────────── */}
          <div className="cache-left-panel">
            {types.length === 0 ? (
              <div className="cache-empty-hint">
                <div style={{fontSize:"2rem",marginBottom:"0.5rem"}}>💡</div>
                <p>No cached templates yet.</p>
                <p>Ask a validation question (e.g. "check for duplicates in ORDERS") to populate the cache.</p>
              </div>
            ) : types.map(group => (
              <div key={group.validationType} className="cache-type-group">
                <div className="cache-type-header" onClick={() => toggleType(group.validationType)}>
                  <span className="cache-type-chevron">{expandedTypes.has(group.validationType) ? "▾" : "▸"}</span>
                  <span className="cache-type-name">{group.validationType}</span>
                  <span className="cache-type-badge">{group.totalHits} hit{group.totalHits !== 1 ? "s" : ""}</span>
                </div>
                {expandedTypes.has(group.validationType) && (
                  <div className="cache-type-templates">
                    {group.templates.map(tmpl => (
                      <div
                        key={tmpl.id}
                        className={`cache-tmpl-item${selectedTemplate?.id === tmpl.id ? " active" : ""}`}
                        onClick={() => selectTemplate(tmpl)}
                      >
                        <span className="ctm-db">{tmpl.databaseType}</span>
                        <span className="ctm-hits">⚡ {tmpl.usageCount}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* ── Right panel: template detail ─────────────── */}
          <div className="cache-right-panel">
            {!selectedTemplate ? (
              <div className="cache-empty-detail">
                <div style={{fontSize:"3.5rem",lineHeight:1}}>🗄️</div>
                <h2>Select a template</h2>
                <p>Choose a validation type on the left, then click a template to see its parameterized SQL and prompt history.</p>
              </div>
            ) : (
              <div className="cache-detail-panel">
                <div className="cache-detail-header">
                  <div>
                    <h3 className="cache-detail-title">Template #{selectedTemplate.id}</h3>
                    <div className="cache-detail-chips">
                      <span className="cache-chip-type">{selectedTemplate.validationType}</span>
                      <span className="cache-chip-db">{selectedTemplate.databaseType}</span>
                    </div>
                  </div>
                  <div className="cache-detail-kpis">
                    <div className="cdkpi">
                      <span className="cdkpi-v">⚡ {selectedTemplate.usageCount}</span>
                      <span className="cdkpi-l">Cache Hits</span>
                    </div>
                    <div className="cdkpi">
                      <span className="cdkpi-v">{fmtDate(selectedTemplate.lastUsed)}</span>
                      <span className="cdkpi-l">Last Used</span>
                    </div>
                  </div>
                </div>

                <div className="cache-detail-section">
                  <div className="cache-section-label">Parameterized SQL</div>
                  <pre className="cache-sql-block">{selectedTemplate.parameterizedSql}</pre>
                </div>

                <div className="cache-detail-section">
                  <div className="cache-section-label">
                    Prompt History
                    {prompts.length > 0 && <span className="cache-prompt-count">{prompts.length} entries</span>}
                  </div>
                  {promptsLoading && <div className="meta-loading" style={{padding:"0.75rem 0"}}>Loading…</div>}
                  {!promptsLoading && prompts.length === 0 && (
                    <div className="cache-no-prompts">No prompts recorded for this template yet.</div>
                  )}
                  {!promptsLoading && prompts.map(p => (
                    <div key={p.id} className="cache-prompt-row">
                      <span className={`cache-hit-pill ${p.cache_hit ? "hit" : "miss"}`}>
                        {p.cache_hit ? "⚡ hit" : "🔧 new"}
                      </span>
                      <span className="cache-prompt-text" title={p.original_prompt}>{p.original_prompt}</span>
                      <span className="cache-prompt-ts">{fmtDate(p.created_at)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Activity Log Modal ────────────────────────────────────────────────────────

const LEVEL_ICON = {
  info:    "ℹ️",
  success: "✅",
  warning: "⚠️",
  error:   "❌",
  ai:      "🤖",
  db:      "🗄️",
  repo:    "📁",
  cache:   "⚡",
};

function ActivityLogModal({ runId, onClose }) {
  const [entries,    setEntries]    = useState([]);
  const [status,     setStatus]     = useState("running");
  const [summary,    setSummary]    = useState(null);
  const [errorInfo,  setErrorInfo]  = useState(null);
  const [opName,     setOpName]     = useState("Operation");
  const [progress,   setProgress]   = useState(0);
  const [expanded,   setExpanded]   = useState({});
  const [minimized,  setMinimized]  = useState(false);
  const bottomRef = useRef(null);
  const esRef     = useRef(null);

  useEffect(() => {
    if (!runId) return;
    const es = new EventSource(`${apiUrl}/api/activity/stream/${runId}`);
    esRef.current = es;

    es.addEventListener("entry", (e) => {
      const entry = JSON.parse(e.data);
      setEntries(prev => [...prev, entry]);
      if (entry.progress != null) setProgress(entry.progress);
    });

    es.addEventListener("complete", (e) => {
      const payload = JSON.parse(e.data);
      setStatus("completed");
      setOpName(payload.operationName || "Operation");
      setSummary(payload.summary);
      setProgress(100);
      es.close();
    });

    es.addEventListener("fail", (e) => {
      const payload = JSON.parse(e.data);
      setStatus("failed");
      setOpName(payload.operationName || "Operation");
      setErrorInfo(payload.errorInfo);
      es.close();
    });

    es.addEventListener("error", () => {
      setStatus("failed");
      setErrorInfo({ message: "Lost connection to the activity stream.", suggestion: "Check that the backend is running." });
      es.close();
    });

    // Read operation name from run metadata endpoint
    fetch(`${apiUrl}/api/activity/runs/${runId}`)
      .then(r => r.json())
      .then(b => { if (b.data?.operationName) setOpName(b.data.operationName); })
      .catch(() => {});

    return () => { es.close(); };
  }, [runId]);

  useEffect(() => {
    if (!minimized && bottomRef.current) {
      bottomRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [entries, minimized]);

  const isDone = status === "completed" || status === "failed";

  return (
    <div className={`act-overlay${minimized ? " act-overlay--minimized" : ""}`}>
      <div className="act-modal">
        <div className={`act-header act-header--${status}`}>
          <span className="act-op-name">{opName}</span>
          <div className="act-header-actions">
            <button className="act-btn-icon" title={minimized ? "Expand" : "Minimize"} onClick={() => setMinimized(m => !m)}>{minimized ? "▲" : "▼"}</button>
            {isDone && <button className="act-btn-icon" title="Close" onClick={onClose}>✕</button>}
          </div>
        </div>

        {!minimized && (
          <>
            {!isDone && (
              <div className="act-progress-bar">
                <div className="act-progress-fill" style={{ width: `${progress}%` }} />
              </div>
            )}

            <div className="act-log-list">
              {entries.map((entry) => (
                <div key={entry.id} className={`act-entry act-entry--${entry.level}`}>
                  <span className="act-entry-icon">{LEVEL_ICON[entry.level] || "•"}</span>
                  <div className="act-entry-body">
                    <span className="act-entry-msg">{entry.message}</span>
                    {entry.duration != null && (
                      <span className="act-entry-dur">{entry.duration < 1000 ? `${entry.duration}ms` : `${(entry.duration / 1000).toFixed(1)}s`}</span>
                    )}
                    {entry.detail && (
                      <button className="act-entry-expand" onClick={() => setExpanded(p => ({ ...p, [entry.id]: !p[entry.id] }))}>
                        {expanded[entry.id] ? "▲ hide" : "▼ details"}
                      </button>
                    )}
                    {entry.detail && expanded[entry.id] && (
                      <div className="act-entry-detail">
                        {Object.entries(entry.detail).map(([k, v]) => (
                          <div key={k} className="act-detail-row">
                            <span className="act-detail-key">{k}</span>
                            <span className="act-detail-val">{String(v)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ))}
              <div ref={bottomRef} />
            </div>

            {status === "completed" && summary && (
              <div className="act-summary act-summary--success">
                <span className="act-summary-icon">✅</span>
                <div className="act-summary-body">
                  <strong>Completed</strong>
                  <div className="act-summary-kv">
                    {Object.entries(summary).filter(([, v]) => v != null).map(([k, v]) => (
                      <span key={k} className="act-summary-chip">{k}: {String(v)}</span>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {status === "failed" && errorInfo && (
              <div className="act-summary act-summary--error">
                <span className="act-summary-icon">❌</span>
                <div className="act-summary-body">
                  <strong>Failed: {errorInfo.message}</strong>
                  {errorInfo.suggestion && <p className="act-error-suggestion">{errorInfo.suggestion}</p>}
                </div>
              </div>
            )}

            {isDone && (
              <div className="act-footer">
                <button className="btn-primary" onClick={onClose}>Close</button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// Bridge: allows any page component to open the modal without prop drilling
let _openActivityModal = null;
function openActivity(runId) {
  if (_openActivityModal) _openActivityModal(runId);
}

// ── App ───────────────────────────────────────────────────────────────────────

function App() {
  const route         = useRoute();
  const [navCollapsed, setNavCollapsed] = useState(false);
  const backendOnline = useBackendHealth();
  const [activeRunId, setActiveRunId] = useState(null);

  // Wire up the module-level bridge so page components can call openActivity()
  useEffect(() => {
    _openActivityModal = (runId) => setActiveRunId(runId);
    return () => { _openActivityModal = null; };
  }, []);

  function renderOtherPage() {
    switch (route) {
      case "dashboard":   return <DashboardPage />;
      case "metadata":    return <MetadataPage />;
      case "templates":   return <TemplatesPage />;
      case "skills":      return <SkillsPage />;
      case "history":     return <ExecutionHistoryPage />;
      case "settings":    return <SettingsPage />;
      case "pg-explorer": return <CacheRepositoryPage />;
      default:            return <DashboardPage />;
    }
  }

  return (
    <div className={`app-shell${navCollapsed ? " nav-collapsed" : ""}${!backendOnline ? " has-offline-banner" : ""}`}>
      {!backendOnline && (
        <div className="backend-offline-banner">
          <span className="offline-dot" />
          Backend server is offline at <strong>{apiUrl}</strong>
          <span className="offline-sep">—</span>
          start it with:&nbsp;
          <code>cd backend &amp;&amp; node --watch src/server.js</code>
        </div>
      )}
      <SideNav route={route} collapsed={navCollapsed} onToggle={() => setNavCollapsed(c => !c)} />
      <div className="page-content">
        {/* ChatPage is always mounted to preserve conversation state across tab navigation */}
        <div style={{ display: route === "chat" ? "contents" : "none" }}>
          <ChatPage />
        </div>
        {route !== "chat" && renderOtherPage()}
      </div>
      {activeRunId && (
        <ActivityLogModal runId={activeRunId} onClose={() => setActiveRunId(null)} />
      )}
    </div>
  );
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────

window.addEventListener("error", (event) => {
  const root = document.getElementById("root");
  if (root && !root.textContent?.trim()) {
    root.textContent = `Startup error: ${event.error?.message || event.message}`;
  }
});

createRoot(document.getElementById("root")).render(
  <ErrorBoundary><App /></ErrorBoundary>
);
