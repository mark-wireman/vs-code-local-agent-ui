import * as vscode from 'vscode';
import { getActiveAgent, setActiveAgent } from './extension';
import { discoverAgents, type AgentDefinition } from './agentLoader';

export class ReviewPanel {
  public static currentPanel: ReviewPanel | undefined;
  private static readonly viewType = 'copilotReviewPanel';

  private readonly _panel: vscode.WebviewPanel;
  private readonly _extensionUri: vscode.Uri;
  private _disposables: vscode.Disposable[] = [];

  // ── Factory ────────────────────────────────────────────────────────────────
  public static createOrShow(extensionUri: vscode.Uri) {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;

    if (ReviewPanel.currentPanel) {
      ReviewPanel.currentPanel._panel.reveal(column);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      ReviewPanel.viewType,
      'Code Review',
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true }
    );

    ReviewPanel.currentPanel = new ReviewPanel(panel, extensionUri);
  }

  private constructor(panel: vscode.WebviewPanel, extensionUri: vscode.Uri) {
    this._panel = panel;
    this._extensionUri = extensionUri;

    // Render with current agents
    const agents = discoverAgents();
    this._panel.webview.html = this._buildHtml(agents, getActiveAgent());

    // Handle messages from webview
    this._panel.webview.onDidReceiveMessage(
      async (msg: { command: string; agentPath?: string }) => {
        switch (msg.command) {
          case 'selectAgent': {
            // User picked from the in-panel dropdown
            const agents = discoverAgents();
            const chosen = agents.find(a => a.filePath === msg.agentPath);
            if (chosen) {
              setActiveAgent(chosen);
              this._panel.webview.postMessage({
                command: 'agentChanged',
                name: chosen.name,
                description: chosen.description,
                filePath: chosen.filePath,
              });
            }
            break;
          }
          case 'openAgentPicker':
            // Delegate to the full QuickPick command
            await vscode.commands.executeCommand('copilot-reviewer.selectAgent');
            break;
          case 'copyToClipboard':
            await vscode.env.clipboard.writeText(msg.agentPath ?? '');
            vscode.window.showInformationMessage('Copied to clipboard!');
            break;
          case 'openChat':
            await vscode.commands.executeCommand('workbench.action.chat.open');
            break;
          case 'openAgentFile':
            if (msg.agentPath) {
              const uri = vscode.Uri.file(msg.agentPath);
              await vscode.window.showTextDocument(uri);
            }
            break;
        }
      },
      null,
      this._disposables
    );

    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
  }

  // ── Public: called by extension when agent changes ─────────────────────────
  public refreshAgent(agent: AgentDefinition): void {
    this._panel.webview.postMessage({
      command: 'agentChanged',
      name: agent.name,
      description: agent.description,
      filePath: agent.filePath,
    });
  }

  public refreshAgentList(agents: AgentDefinition[]): void {
    this._panel.webview.postMessage({
      command: 'agentListUpdated',
      agents: agents.map(a => ({
        name: a.name,
        description: a.description,
        scope: a.scope,
        filePath: a.filePath,
        isActive: a.filePath === getActiveAgent()?.filePath,
      })),
    });
  }

  // ── Public: run a live review ──────────────────────────────────────────────
  public async startReview(
    code: string,
    lang: string,
    fileName: string,
    context: vscode.ExtensionContext
  ) {
    const agent = getActiveAgent();
    this._panel.webview.postMessage({ command: 'startReview', fileName, lang, agentName: agent?.name ?? 'Default' });

    const [model] = await vscode.lm.selectChatModels({ vendor: 'copilot', family: 'gpt-4o' });
    if (!model) {
      this._panel.webview.postMessage({ command: 'error', text: 'No Copilot model available.' });
      return;
    }

    // Build system prompt: agent file body > built-in default
    const systemPrompt = agent?.systemPrompt ??
      `You are an expert code reviewer. Review the following ${lang} code from "${fileName}".
Format your response with these Markdown sections:
## 🐛 Bugs & Issues  ## ⚠️ Code Quality  ## 🚀 Performance  ## ✅ What's Good  ## 💡 Top Recommendations`;

    const messages = [
      vscode.LanguageModelChatMessage.User(systemPrompt),
      vscode.LanguageModelChatMessage.User(
        `Review this ${lang} code from "${fileName}":\n\`\`\`${lang}\n${code}\n\`\`\``
      ),
    ];

    const tokenSource = new vscode.CancellationTokenSource();
    context.subscriptions.push(tokenSource);

    try {
      const response = await model.sendRequest(messages, {}, tokenSource.token);
      for await (const chunk of response.text) {
        this._panel.webview.postMessage({ command: 'chunk', text: chunk });
      }
      this._panel.webview.postMessage({ command: 'done' });
    } catch (err) {
      this._panel.webview.postMessage({
        command: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ── HTML ───────────────────────────────────────────────────────────────────
  private _buildHtml(agents: AgentDefinition[], current?: AgentDefinition): string {
    const agentsJson = JSON.stringify(
      agents.map(a => ({
        name: a.name,
        description: a.description,
        scope: a.scope,
        filePath: a.filePath,
        isActive: a.filePath === current?.filePath,
      }))
    );
    const currentName = current?.name ?? '';
    const currentDesc = current?.description ?? 'No agent selected';
    const currentPath = current?.filePath ?? '';
    const hasAgents = agents.length > 0;

    const scopeIcon: Record<string, string> = {
      workspace: '⬡',
      user:      '◉',
      claude:    '✦',
    };

    return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1.0"/>
<title>Code Review</title>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
:root{
  --bg:var(--vscode-editor-background);
  --surface:var(--vscode-sideBar-background,#1e1e2e);
  --surface2:var(--vscode-input-background,#2a2a3e);
  --border:var(--vscode-panel-border,#333);
  --accent:var(--vscode-focusBorder,#007acc);
  --text:var(--vscode-editor-foreground,#cdd6f4);
  --muted:var(--vscode-descriptionForeground,#6c7086);
  --success:#a6e3a1;--warn:#f9e2af;--danger:#f38ba8;--info:#89b4fa;
  --radius:8px;
  --font-mono:var(--vscode-editor-font-family,'Cascadia Code',monospace);
  --font-ui:var(--vscode-font-family,system-ui,sans-serif);
}
body{background:var(--bg);color:var(--text);font-family:var(--font-ui);font-size:13px;line-height:1.6;min-height:100vh;display:flex;flex-direction:column}

/* ── Header ── */
.header{background:var(--surface);border-bottom:1px solid var(--border);padding:12px 16px;position:sticky;top:0;z-index:10;display:flex;flex-direction:column;gap:8px}
.header-row{display:flex;align-items:center;gap:10px}
.header-icon{width:26px;height:26px;background:var(--accent);border-radius:6px;display:grid;place-items:center;font-size:14px;flex-shrink:0}
.header-title{font-weight:700;font-size:14px}
.badge{font-size:10px;font-weight:700;letter-spacing:.5px;padding:2px 7px;border-radius:20px;text-transform:uppercase;background:rgba(0,122,204,.15);color:var(--accent);border:1px solid var(--accent)}
.badge.ok{background:rgba(166,227,161,.1);color:var(--success);border-color:var(--success)}
.badge.warn{background:rgba(249,226,175,.1);color:var(--warn);border-color:var(--warn)}
.badge.active{background:rgba(0,122,204,.2);color:var(--info);border-color:var(--info)}
.ml-auto{margin-left:auto}

/* ── Agent selector strip ── */
.agent-strip{background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius);padding:8px 10px;display:flex;align-items:center;gap:8px;cursor:pointer;transition:border-color .15s}
.agent-strip:hover{border-color:var(--accent)}
.agent-icon{font-size:16px;flex-shrink:0;line-height:1}
.agent-info{flex:1;min-width:0}
.agent-name{font-weight:700;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.agent-desc{font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.agent-change{font-size:11px;color:var(--accent);white-space:nowrap;flex-shrink:0;text-decoration:none;cursor:pointer}
.agent-change:hover{text-decoration:underline}
.no-agent{color:var(--warn)}

/* ── Agent dropdown list ── */
.agent-dropdown{position:relative}
.agent-list{display:none;position:absolute;top:calc(100% + 4px);left:0;right:0;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;z-index:100;box-shadow:0 8px 24px rgba(0,0,0,.3)}
.agent-list.open{display:block}
.agent-item{padding:8px 12px;cursor:pointer;display:flex;align-items:center;gap:8px;border-bottom:1px solid rgba(255,255,255,.05)}
.agent-item:last-child{border-bottom:none}
.agent-item:hover,.agent-item.selected{background:rgba(0,122,204,.15)}
.agent-item-name{font-weight:600;font-size:12px}
.agent-item-desc{font-size:11px;color:var(--muted)}
.agent-item-scope{font-size:10px;color:var(--muted);margin-left:auto;white-space:nowrap}
.scope-dot{display:inline-block;width:6px;height:6px;border-radius:50%;margin-right:3px;vertical-align:middle}
.scope-workspace{background:#89b4fa}
.scope-user{background:#a6e3a1}
.scope-claude{background:#cba6f7}

/* ── Main body ── */
.body{flex:1;padding:16px;max-width:900px;width:100%;margin:0 auto;overflow:visible}

/* ── Empty state ── */
.empty-state{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;height:50vh;color:var(--muted);text-align:center}
.empty-icon{font-size:40px;opacity:.4}
.empty-title{font-size:15px;font-weight:600;color:var(--text)}
.empty-desc{font-size:12px;max-width:300px}

/* ── Buttons ── */
.btn{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:var(--radius);background:var(--accent);color:#fff;border:none;font-size:12px;font-weight:600;cursor:pointer;transition:opacity .15s}
.btn:hover{opacity:.85}
.btn.ghost{background:transparent;color:var(--accent);border:1px solid var(--accent)}

/* ── Review card ── */
.review-card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;margin-bottom:16px}
.card-header{padding:8px 14px;background:rgba(255,255,255,.03);border-bottom:1px solid var(--border);display:flex;align-items:center;gap:8px;font-size:11px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;color:var(--muted)}
.card-body{padding:14px}
.progress-bar{height:2px;background:linear-gradient(90deg,var(--accent),#a78bfa);border-radius:2px;animation:progress 2s ease-in-out infinite alternate;margin-bottom:14px}
@keyframes progress{from{width:20%}to{width:95%}}
.cursor{display:inline-block;width:2px;height:13px;background:var(--accent);vertical-align:middle;animation:blink .7s step-end infinite}
@keyframes blink{0%,100%{opacity:1}50%{opacity:0}}

/* ── Markdown ── */
#output h2{font-size:13px;font-weight:700;margin:18px 0 7px;padding-bottom:3px;border-bottom:1px solid var(--border)}
#output h3{font-size:12px;font-weight:600;margin:10px 0 5px;color:var(--info)}
#output p{margin-bottom:9px}
#output ul,#output ol{padding-left:18px;margin-bottom:9px}
#output li{margin-bottom:3px}
#output code{font-family:var(--font-mono);font-size:11px;background:rgba(255,255,255,.07);padding:1px 4px;border-radius:3px;color:var(--info)}
#output pre{background:rgba(0,0,0,.3);border:1px solid var(--border);border-radius:var(--radius);padding:12px 14px;overflow-x:auto;margin:10px 0}
#output pre code{background:none;padding:0;border-radius:0;color:var(--text);display:block;white-space:pre}
#output blockquote{border-left:3px solid var(--accent);padding:5px 10px;color:var(--muted);margin:8px 0;background:rgba(0,122,204,.06);border-radius:0 4px 4px 0}
#output strong{font-weight:700}

/* ── Toolbar ── */
.toolbar{display:flex;gap:8px;align-items:center;padding:10px 16px;border-top:1px solid var(--border);background:var(--surface);position:sticky;bottom:0}
.toolbar-right{margin-left:auto;display:flex;gap:8px}
::-webkit-scrollbar{width:5px;height:5px}
::-webkit-scrollbar-track{background:transparent}
::-webkit-scrollbar-thumb{background:var(--border);border-radius:3px}
</style>
</head>
<body>

<!-- ── Header ── -->
<div class="header">
  <div class="header-row">
    <div class="header-icon">🔍</div>
    <div>
      <div class="header-title">Code Review Panel</div>
    </div>
    <div class="ml-auto">
      <span class="badge" id="status-badge">Ready</span>
    </div>
  </div>

  <!-- Agent selector strip -->
  <div class="agent-dropdown" id="agent-dropdown">
    <div class="agent-strip" id="agent-strip" onclick="toggleDropdown()">
      <span class="agent-icon" id="agent-icon">${currentName ? '✦' : '○'}</span>
      <div class="agent-info">
        <div class="agent-name ${currentName ? '' : 'no-agent'}" id="agent-name">
          ${currentName || 'No agent selected'}
        </div>
        <div class="agent-desc" id="agent-desc">${currentDesc}</div>
      </div>
      <span class="agent-change" title="Click to open full picker" onclick="event.stopPropagation(); openPicker()">
        ${hasAgents ? '⌄ change' : '+ add agent'}
      </span>
    </div>

    <!-- Dropdown list -->
    <div class="agent-list" id="agent-list">
      ${agents.map(a => `
        <div class="agent-item ${a.filePath === currentPath ? 'selected' : ''}"
             onclick="selectAgent('${escapeAttr(a.filePath)}')"
             data-path="${escapeAttr(a.filePath)}">
          <div>
            <div class="agent-item-name">${escapeHtml(a.name)}</div>
            <div class="agent-item-desc">${escapeHtml(a.description)}</div>
          </div>
          <div class="agent-item-scope">
            <span class="scope-dot scope-${a.scope}"></span>${scopeLabel(a.scope)}
          </div>
        </div>
      `).join('')}
      ${agents.length === 0 ? `<div style="padding:12px;color:var(--muted);font-size:12px">
        No agents found in .github/agents or user profile
      </div>` : ''}
      <div class="agent-item" style="border-top:1px solid var(--border)" onclick="openAgentFile()">
        <div class="agent-item-name" style="color:var(--accent)">Open agent file…</div>
      </div>
    </div>
  </div>
</div>

<!-- ── Body ── -->
<div class="body">
  <div class="empty-state" id="empty-state">
    <div class="empty-icon">🧐</div>
    <div class="empty-title">No review running</div>
    <div class="empty-desc">Select an agent above, then right-click a file and choose <strong>Review Active File</strong>, or use <code>@reviewer /review</code> in Copilot Chat.</div>
    <button class="btn" onclick="openChat()">Open Copilot Chat</button>
  </div>

  <div class="review-card" id="review-card" style="display:none">
    <div class="card-header">
      <span style="width:7px;height:7px;border-radius:50%;background:var(--info);display:inline-block"></span>
      <span id="card-title">Review Output</span>
    </div>
    <div class="card-body">
      <div id="progress" class="progress-bar" style="display:none"></div>
      <div id="output"></div>
      <span class="cursor" id="cursor" style="display:none"></span>
    </div>
  </div>
</div>

<!-- ── Toolbar ── -->
<div class="toolbar" id="toolbar" style="display:none">
  <span style="font-size:11px;color:var(--muted)" id="toolbar-label">Review complete</span>
  <div class="toolbar-right">
    <button class="btn ghost" onclick="copyOutput()">📋 Copy</button>
    <button class="btn" onclick="openChat()">💬 Continue in Chat</button>
  </div>
</div>

<script>
const vscode = acquireVsCodeApi();
let allAgents = ${agentsJson};
let rawMarkdown = '';
let activeFilePath = '${escapeJs(currentPath)}';

function escapeHtml(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}

// ── Scope label helper ──
function scopeLabel(s){return s==='workspace'?'Workspace':s==='user'?'User profile':'Claude';}

// ── Dropdown ──────────────────────────────────────────────────────────────────
function toggleDropdown(){
  document.getElementById('agent-list').classList.toggle('open');
}
document.addEventListener('click', e => {
  const d = document.getElementById('agent-dropdown');
  if (!d.contains(e.target)) document.getElementById('agent-list').classList.remove('open');
});

function selectAgent(filePath){
  activeFilePath = filePath;
  document.getElementById('agent-list').classList.remove('open');
  vscode.postMessage({command:'selectAgent', agentPath: filePath});
  const a = allAgents.find(x => x.filePath === filePath);
  if(a){ updateAgentStrip(a); }
  document.querySelectorAll('.agent-item').forEach(el => {
    el.classList.toggle('selected', el.dataset.path === filePath);
  });
}

function openPicker(){
  document.getElementById('agent-list').classList.remove('open');
  vscode.postMessage({command:'openAgentPicker'});
}

function openAgentFile(){
  document.getElementById('agent-list').classList.remove('open');
  if(activeFilePath) vscode.postMessage({command:'openAgentFile', agentPath: activeFilePath});
}

function updateAgentStrip(a){
  document.getElementById('agent-name').textContent = a.name;
  document.getElementById('agent-name').classList.toggle('no-agent', false);
  document.getElementById('agent-desc').textContent = a.description;
  document.getElementById('agent-icon').textContent = a.scope==='user'?'◉':a.scope==='claude'?'✦':'⬡';
}

// ── Markdown renderer ─────────────────────────────────────────────────────────
function renderMarkdown(md){
  return md
    .replace(/\`\`\`(\w*)\n([\s\S]*?)\`\`\`/g,(_,l,c)=>\`<pre><code>\${escapeHtml(c.trimEnd())}</code></pre>\`)
    .replace(/\`([^\`]+)\`/g,'<code>$1</code>')
    .replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>')
    .replace(/^## (.+)$/gm,'<h2>$1</h2>')
    .replace(/^### (.+)$/gm,'<h3>$1</h3>')
    .replace(/^[-*] (.+)$/gm,'<li>$1</li>')
    .replace(/(<li>.*<\\/li>\\n?)+/g,m=>\`<ul>\${m}</ul>\`)
    .replace(/^> (.+)$/gm,'<blockquote>$1</blockquote>')
    .replace(/\\n\\n+/g,'</p><p>');
}

// ── Message handler ───────────────────────────────────────────────────────────
window.addEventListener('message', e => {
  const msg = e.data;
  const el = id => document.getElementById(id);
  switch(msg.command){
    case 'agentChanged':
      activeFilePath = msg.filePath;
      updateAgentStrip(msg);
      document.querySelectorAll('.agent-item').forEach(el => {
        el.classList.toggle('selected', el.dataset.path === msg.filePath);
      });
      break;
    case 'agentListUpdated':
      allAgents = msg.agents;
      const list = el('agent-list');
      const staticItem = list.querySelector('[onclick="openAgentFile()"]').parentNode;
      list.innerHTML = '';
      msg.agents.forEach(a => {
        const div = document.createElement('div');
        div.className = 'agent-item' + (a.isActive ? ' selected' : '');
        div.dataset.path = a.filePath;
        div.onclick = () => selectAgent(a.filePath);
        div.innerHTML = \`<div>
          <div class="agent-item-name">\${escapeHtml(a.name)}</div>
          <div class="agent-item-desc">\${escapeHtml(a.description)}</div>
        </div>
        <div class="agent-item-scope">
          <span class="scope-dot scope-\${a.scope}"></span>\${scopeLabel(a.scope)}
        </div>\`;
        list.appendChild(div);
      });
      const open = document.createElement('div');
      open.className = 'agent-item';
      open.style.borderTop = '1px solid var(--border)';
      open.onclick = openAgentFile;
      open.innerHTML = '<div class="agent-item-name" style="color:var(--accent)">Open agent file…</div>';
      list.appendChild(open);
      break;
    case 'startReview':
      rawMarkdown = '';
      el('empty-state').style.display = 'none';
      el('review-card').style.display = 'block';
      el('toolbar').style.display = 'none';
      el('progress').style.display = 'block';
      el('cursor').style.display = 'inline-block';
      el('output').innerHTML = '';
      el('card-title').textContent = \`📄 \${msg.fileName} (\${msg.lang}) via \${msg.agentName}\`;
      el('status-badge').textContent = 'Analysing…';
      el('status-badge').className = 'badge warn';
      break;
    case 'chunk':
      rawMarkdown += msg.text;
      el('output').innerHTML = renderMarkdown(rawMarkdown);
      window.scrollTo(0, document.body.scrollHeight);
      break;
    case 'done':
      el('progress').style.display = 'none';
      el('cursor').style.display = 'none';
      el('toolbar').style.display = 'flex';
      el('status-badge').textContent = 'Done';
      el('status-badge').className = 'badge ok';
      break;
    case 'error':
      el('progress').style.display = 'none';
      el('cursor').style.display = 'none';
      el('output').innerHTML += \`<blockquote>❌ <strong>Error:</strong> \${escapeHtml(msg.text)}</blockquote>\`;
      el('status-badge').textContent = 'Error';
      el('status-badge').className = 'badge';
      break;
  }
});

function openChat(){ vscode.postMessage({command:'openChat'}); }
function copyOutput(){ vscode.postMessage({command:'copyToClipboard', agentPath: rawMarkdown}); }
</script>
</body>
</html>`;
  }

  public dispose() {
    ReviewPanel.currentPanel = undefined;
    this._panel.dispose();
    for (const d of this._disposables) { d.dispose(); }
    this._disposables = [];
  }
}

// HTML helpers used in template literal above
function escapeHtml(s: string): string {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function escapeAttr(s: string): string {
  return s.replace(/'/g, "\\'").replace(/"/g, '&quot;');
}
function escapeJs(s: string): string {
  return s.replace(/\\/g,'\\\\').replace(/'/g,"\\'");
}
function scopeLabel(s: string): string {
  return s === 'workspace' ? 'Workspace' : s === 'user' ? 'User profile' : 'Claude';
}
