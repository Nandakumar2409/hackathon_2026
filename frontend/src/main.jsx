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
  { id: "chat",      label: "AI Chat",                 icon: "💬" },
  { id: "metadata",  label: "Metadata Discovery",      icon: "🗂️" },
  { id: "github",    label: "GitHub Discovery",        icon: "🐙" },
  { id: "validation", label: "Data Validation",        icon: "✅" },
  { id: "transform", label: "Transformation Validation", icon: "🔄" },
  { id: "history",   label: "Execution History",       icon: "📊" },
  { id: "settings",  label: "Settings",                icon: "⚙️" },
];

function SideNav({ route, collapsed, onToggle }) {
  return (
    <nav className={`sidenav${collapsed ? " sidenav--collapsed" : ""}`}>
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

// ── Chat Page (existing, preserved exactly) ───────────────────────────────────

function ChatPage() {
  const [sessionId, setSessionId] = useState("");
  const [messages,  setMessages]  = useState([]);
  const [input,     setInput]     = useState("");
  const [loading,   setLoading]   = useState(false);
  const [error,     setError]     = useState("");

  const bottomRef   = useRef(null);
  const textareaRef = useRef(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  function handleInput(e) {
    setInput(e.target.value);
    const ta = textareaRef.current;
    if (ta) { ta.style.height = "auto"; ta.style.height = `${ta.scrollHeight}px`; }
  }

  function handleKeyDown(e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
  }

  async function send() {
    const message = input.trim();
    if (!message || loading) return;
    setInput("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    setError("");
    setLoading(true);
    setMessages(prev => [...prev, { role: "user", content: message }]);
    try {
      const res  = await fetch(`${apiUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, message }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "Request failed");
      setSessionId(body.sessionId);
      setMessages(prev => [...prev, { role: "assistant", content: body.answer, fromCache: !!body.fromCache }]);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="page-chat">
      <div className="messages">
        {messages.length === 0 && (
          <div className="empty-state">
            <h1>Snowflake DQ</h1>
            <p>Ask a business question about your Snowflake data.</p>
          </div>
        )}
        {messages.map((msg, i) =>
          msg.role === "user" ? (
            <div key={i} className="msg-user"><div>{msg.content}</div></div>
          ) : (
            <div key={i} className="msg-assistant">
              {msg.fromCache && (
                <div className="cache-badge">
                  <span className="cache-badge-icon">⚡</span> Served from SQL Template Cache
                </div>
              )}
              <Markdown text={msg.content} />
            </div>
          )
        )}
        {loading && <div className="loading-dots">Discovering metadata…</div>}
        {error   && <div className="error-msg">{error}</div>}
        <div ref={bottomRef} />
      </div>
      <div className="input-bar">
        <div className="input-card">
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
              <button className="btn-add" type="button" title="Attach" aria-label="Attach">+</button>
            </div>
            <div className="toolbar-right">
              <span className="model-pill"><span className="name">Snowflake DQ</span></span>
              <button className="btn-send" type="button" onClick={send}
                disabled={!input.trim() || loading} title="Send (Enter)" aria-label="Send">↑</button>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}

// ── Metadata Discovery Page ───────────────────────────────────────────────────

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
      const res  = await fetch(`${apiUrl}${fullPath}`);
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
  const [activeTab,       setActiveTab]       = useState("columns");
  const [showHistory,     setShowHistory]     = useState(false);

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

  function toggleSource(id) {
    setExpandedSources(prev => ({ ...prev, [id]: !prev[id] }));
  }
  function toggleSchema(key) {
    setExpandedSchemas(prev => ({ ...prev, [key]: !prev[key] }));
  }

  async function triggerScan(sourceId) {
    setScanningId(sourceId ?? "all"); setScanMsg("");
    const path = sourceId ? `/api/metadata/scan/${sourceId}` : `/api/metadata/scan`;
    try {
      const res  = await fetch(`${apiUrl}${path}`, { method: "POST" });
      const body = await res.json();
      setScanMsg(body.message || "Scan started");
      setTimeout(() => { reloadSources(); reloadTables(); setScanMsg(""); }, 3000);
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
          <button className="btn-icon" onClick={() => { setShowHistory(h => !h); }} title="Scan history">
            📋
          </button>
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
                                  onClick={() => { setSelectedTable(t); setActiveTab("columns"); }}>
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
        </aside>

        {/* ── Right detail panel ── */}
        <section className="meta-detail">
          {showHistory ? (
            <HistoryPanel
              history={scanHistory}
              loading={histLoading}
              onClose={() => setShowHistory(false)}
              onReload={reloadHistory}
            />
          ) : selectedTable ? (
            <TableDetailPanel
              table={selectedTable}
              detail={filteredDetail}
              loading={detailLoading}
              activeTab={activeTab}
              onTabChange={setActiveTab}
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

function SourceSummaryPanel({ source, tables, onScan, scanning }) {
  const schemas = [...new Set(tables.map(t => t.schema_name))];
  const tableCount = tables.filter(t => t.table_type === "TABLE").length;
  const viewCount  = tables.filter(t => t.table_type === "VIEW").length;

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
    </div>
  );
}

function TableDetailPanel({ table, detail, loading, activeTab, onTabChange }) {
  if (loading) return <div className="meta-loading">Loading table details…</div>;
  if (!detail) return <div className="meta-loading">Loading…</div>;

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

      <div className="detail-stats">
        <div className="stat-tile"><span className="stat-val">{(detail.columns || []).length}</span><span className="stat-lbl">Columns</span></div>
        <div className="stat-tile"><span className="stat-val">{pks.length}</span><span className="stat-lbl">Primary Keys</span></div>
        <div className="stat-tile"><span className="stat-val">{fks.length}</span><span className="stat-lbl">Foreign Keys</span></div>
        <div className="stat-tile"><span className="stat-val">{(detail.relationships || []).length}</span><span className="stat-lbl">Relationships</span></div>
      </div>

      {detail.last_scanned && (
        <p className="detail-meta">Last scanned: {new Date(detail.last_scanned).toLocaleString()}</p>
      )}

      <div className="detail-tabs">
        {["columns","keys","relationships"].map(tab => (
          <button key={tab} className={`detail-tab${activeTab === tab ? " active" : ""}`}
            onClick={() => onTabChange(tab)}>
            {tab === "columns" ? "Columns" : tab === "keys" ? "Keys" : "Relationships"}
          </button>
        ))}
      </div>

      {activeTab === "columns" && (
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
      )}

      {activeTab === "keys" && (
        <div className="detail-table-wrap">
          <h4 className="keys-section-title">Primary Keys</h4>
          {pks.length ? (
            <ul className="keys-list">
              {pks.map(c => <li key={c.id} className="key-item"><span className="key-badge pk">PK</span>{c.column_name} <span className="col-type-sm">{c.data_type}</span></li>)}
            </ul>
          ) : <p className="meta-empty">No primary keys.</p>}

          <h4 className="keys-section-title">Foreign Keys</h4>
          {fks.length ? (
            <ul className="keys-list">
              {fks.map(c => <li key={c.id} className="key-item"><span className="key-badge fk">FK</span>{c.column_name} <span className="col-type-sm">{c.data_type}</span></li>)}
            </ul>
          ) : <p className="meta-empty">No foreign keys.</p>}
        </div>
      )}

      {activeTab === "relationships" && (
        <div className="detail-table-wrap">
          {(detail.relationships || []).length ? (
            <table className="detail-table">
              <thead>
                <tr><th>Type</th><th>Direction</th><th>Related Table</th><th>Join Columns</th></tr>
              </thead>
              <tbody>
                {(detail.relationships || []).map(r => {
                  const isParent = r.parent_table_id === table.id;
                  return (
                    <tr key={r.id}>
                      <td><span className="rel-badge">{r.relationship_type}</span></td>
                      <td>{isParent ? "→ child" : "← parent"}</td>
                      <td className="col-name">{isParent ? r.child_table_name : r.parent_table_name}</td>
                      <td className="col-type">
                        {isParent
                          ? `${r.parent_column} → ${r.child_column}`
                          : `${r.child_column} → ${r.parent_column}`}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : <div className="meta-empty">No relationships found.</div>}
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
                    <td><span className="db-badge db-badge--{t.database_type}">{t.database_type}</span></td>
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


// ── GitHub Repository Discovery Page ─────────────────────────────────────────

const FILE_TYPE_ICONS = {
  sql: "🗃️", python: "🐍", dbt: "🔷", spark: "⚡",
  csv: "📄", json: "📋", xml: "📑", excel: "📊",
  ssis: "🔧", adf: "☁️", stored_procedure: "⚙️", other: "📁",
};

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
  const { data: files, loading: filesLoading, reload: reloadFiles } = useApi(
    selectedRepo ? `/api/github/repositories/${selectedRepo.id}/files?${filterType ? `fileType=${filterType}` : ""}${search ? `&search=${encodeURIComponent(search)}` : ""}` : null,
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
    try {
      const res  = await fetch(`${apiUrl}/api/github/repositories/${selectedRepo.id}/scan`, { method: "POST" });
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
    try {
      const res  = await fetch(`${apiUrl}/api/github/repositories/${selectedRepo.id}/refresh`, { method: "POST" });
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
  const [repoUrl, setRepoUrl]   = useState(repo?.repo_url || "");
  const [pat,     setPat]       = useState("");
  const [branch,  setBranch]    = useState(repo?.branch || "main");
  const [repoName, setRepoName] = useState(repo?.repo_name || "");
  const [saving,  setSaving]    = useState(false);
  const [error,   setError]     = useState("");
  const [testing, setTesting]   = useState(false);
  const [testMsg, setTestMsg]   = useState("");

  async function save() {
    if (!repoUrl.trim()) { setError("Repository URL is required."); return; }
    setSaving(true); setError("");
    try {
      const res  = await fetch(`${apiUrl}/api/github/repositories`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoUrl: repoUrl.trim(), pat: pat.trim() || undefined, branch: branch.trim() || "main", repoName: repoName.trim() || undefined }),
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

        <label className="gh-label">Personal Access Token (PAT)</label>
        <input
          className="gh-input"
          type="password"
          placeholder="ghp_xxxx… (leave blank for public repos)"
          value={pat}
          onChange={e => setPat(e.target.value)}
          autoComplete="new-password"
        />
        <p className="gh-hint">Token is stored securely and never sent to the AI.</p>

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

// ── App shell ─────────────────────────────────────────────────────────────────

function App() {
  const route    = useRoute();
  const [navCollapsed, setNavCollapsed] = useState(false);

  function renderPage() {
    switch (route) {
      case "chat":       return <ChatPage />;
      case "metadata":   return <MetadataPage />;
      case "github":     return <GitHubPage />;
      case "validation": return <ValidationPage />;
      case "transform":  return <PlaceholderPage icon="🔄" title="Transformation Validation" description="Validate data transformation results." />;
      case "history":    return <PlaceholderPage icon="📊" title="Execution History" description="Review past validation runs and results." />;
      case "settings":   return <PlaceholderPage icon="⚙️" title="Settings" description="Configure platform connections and preferences." />;
      default:           return <ChatPage />;
    }
  }

  return (
    <div className={`app-shell${navCollapsed ? " nav-collapsed" : ""}`}>
      <SideNav route={route} collapsed={navCollapsed} onToggle={() => setNavCollapsed(c => !c)} />
      <div className="page-content">
        {renderPage()}
      </div>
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
