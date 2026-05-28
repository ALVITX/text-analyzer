'use strict';

// ── Config ────────────────────────────────────────────────────────────────────
const API = window.location.hostname === 'localhost'
  ? 'http://localhost:8000'
  : `http://${window.location.hostname}:8000`;

// ── DOM refs ──────────────────────────────────────────────────────────────────
const textInput   = document.getElementById('textInput');
const charCount   = document.getElementById('charCount');
const analyzeBtn  = document.getElementById('analyzeBtn');
const sampleBtn   = document.getElementById('sampleBtn');
const tasksCard   = document.getElementById('tasksCard');
const pipeline    = document.getElementById('pipeline');
const resultsGrid = document.getElementById('resultsGrid');
const workersList = document.getElementById('workersList');
const logsEl      = document.getElementById('logsEl');
const statusDot   = document.getElementById('systemStatus');
const statusLabel = document.getElementById('systemStatusLabel');

// ── State ──────────────────────────────────────────────────────────────────────
let currentSSE  = null;
let dashTimer   = null;
let taskMap     = {};   // task_id → { type, status }

// ── Sample text ────────────────────────────────────────────────────────────────
const SAMPLE = `Artificial intelligence is transforming the way humans interact with technology.
Machine learning algorithms can now process vast amounts of data to identify patterns and make decisions.
Natural language processing enables computers to understand and generate human language with remarkable accuracy.
Deep learning neural networks have achieved unprecedented performance on tasks like image recognition and translation.
These advances raise important questions about the future of work, privacy, and human creativity.
The development of AI systems requires careful consideration of ethical principles and societal impact.
Researchers are exploring new architectures that can reason, plan, and learn from limited data.
The intersection of AI and medicine promises to accelerate drug discovery and personalize patient care.
Open-source communities are democratizing access to powerful models and tools previously reserved for large corporations.
As AI becomes more capable, collaboration between humans and machines may redefine what it means to be intelligent.`;

// ── Helpers ────────────────────────────────────────────────────────────────────
function ts() {
  return new Date().toLocaleTimeString('en-US', { hour12: false });
}

function addLog(msg, cls = 'info') {
  const el = document.createElement('div');
  el.className = `log-entry log-${cls}`;
  el.innerHTML = `<span class="log-time">${ts()}</span> <span class="log-msg">${msg}</span>`;
  logsEl.appendChild(el);
  logsEl.scrollTop = logsEl.scrollHeight;
  // keep last 80 entries
  while (logsEl.children.length > 80) logsEl.removeChild(logsEl.firstChild);
}

function wordCount(str) {
  return str.trim() ? str.trim().split(/\s+/).length : 0;
}

function typeLabel(t) {
  return { word_count: 'Word Count', top_words: 'Top Words', keywords: 'Keywords' }[t] || t;
}
function typeIcon(t) {
  return { word_count: 'Σ', top_words: '⟁', keywords: '◉' }[t] || '●';
}

// ── char counter ────────────────────────────────────────────────────────────
textInput.addEventListener('input', () => {
  const c = textInput.value.length;
  const w = wordCount(textInput.value);
  charCount.textContent = `${c} chars · ${w} words`;
});

sampleBtn.addEventListener('click', () => {
  textInput.value = SAMPLE;
  textInput.dispatchEvent(new Event('input'));
});

// ── System health check ──────────────────────────────────────────────────────
async function checkHealth() {
  try {
    const r = await fetch(`${API}/health`, { signal: AbortSignal.timeout(3000) });
    if (r.ok) {
      statusDot.className = 'status-dot ok';
      statusLabel.textContent = 'System online';
    } else throw new Error();
  } catch {
    statusDot.className = 'status-dot err';
    statusLabel.textContent = 'API unreachable';
  }
}
checkHealth();
setInterval(checkHealth, 15000);

// ── Dashboard polling ─────────────────────────────────────────────────────────
async function pollDashboard() {
  try {
    const r  = await fetch(`${API}/workers/status`);
    const data = await r.json();
    renderWorkers(data.workers);
    renderQueues(data.queues);
  } catch { /* silent */ }
}

function renderWorkers(workers) {
  if (!workers || workers.length === 0) {
    workersList.innerHTML = '<div class="dash-empty">No active workers detected</div>';
    return;
  }
  const now = Date.now() / 1000;
  workersList.innerHTML = '';
  workers.forEach(w => {
    const alive = (now - parseFloat(w.last_seen || 0)) < 20;
    const state = !alive ? 'dead' : w.status === 'busy' ? 'busy' : 'idle';
    const badge = { dead: 'OFFLINE', busy: 'BUSY', idle: 'IDLE' }[state];
    const task  = w.current_task && w.current_task.length > 8
      ? `${w.current_task.substring(0, 8)}…`
      : (w.current_task || '—');

    const row = document.createElement('div');
    row.className = `worker-row ${state}`;
    row.innerHTML = `
      <span class="w-dot"></span>
      <div class="w-info">
        <div class="w-id">${w.worker_id || '—'}</div>
        <div class="w-task">task: ${task}</div>
      </div>
      <span class="w-badge">${badge}</span>`;
    workersList.appendChild(row);
  });
}

function renderQueues(queues) {
  if (!queues) return;
  const max = Math.max(1, ...Object.values(queues));
  ['word_count', 'top_words', 'keywords'].forEach(t => {
    const n = queues[t] || 0;
    document.getElementById(`qn-${t}`).textContent  = n;
    document.getElementById(`qb-${t}`).style.width = `${Math.round((n / max) * 100)}%`;
  });
}

// Start dashboard poll
dashTimer = setInterval(pollDashboard, 2000);
pollDashboard();

// ── Analyze ─────────────────────────────────────────────────────────────────
analyzeBtn.addEventListener('click', async () => {
  const text = textInput.value.trim();
  if (!text) { addLog('No text provided', 'err'); return; }

  // Cleanup previous SSE
  if (currentSSE) { currentSSE.close(); currentSSE = null; }

  analyzeBtn.disabled = true;
  analyzeBtn.querySelector('.btn-text').textContent = 'Sending…';
  taskMap = {};

  try {
    const res  = await fetch(`${API}/task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const data = await res.json();
    addLog(`Parent task ${data.parent_id.substring(0, 8)}… created`, 'info');

    // Build pipeline UI
    buildPipeline(data.tasks);

    // Reset result cards
    tasksCard.style.display   = 'block';
    resultsGrid.style.display = 'grid';
    resetResults();

    // Start SSE stream
    streamResults(data.parent_id, data.tasks);

  } catch (e) {
    addLog(`Error: ${e.message}`, 'err');
    analyzeBtn.disabled = false;
    analyzeBtn.querySelector('.btn-text').textContent = 'Analyze Text';
  }
});

// ── Pipeline UI ───────────────────────────────────────────────────────────────
function buildPipeline(tasks) {
  pipeline.innerHTML = '';
  tasks.forEach(({ task_id, type }) => {
    taskMap[task_id] = { type, status: 'pending' };
    const el = document.createElement('div');
    el.className = 'pipe-task pending';
    el.id        = `pipe-${task_id}`;
    el.innerHTML = `
      <div class="pipe-icon">${typeIcon(type)}</div>
      <div class="pipe-type">${typeLabel(type)}</div>
      <span class="pipe-status pending">pending</span>
      <div class="pipe-worker"></div>`;
    pipeline.appendChild(el);
  });
}

function updatePipeTask(task_id, status, worker_id) {
  const el = document.getElementById(`pipe-${task_id}`);
  if (!el) return;
  el.className = `pipe-task ${status}`;
  el.querySelector('.pipe-status').className = `pipe-status ${status}`;
  el.querySelector('.pipe-status').textContent = status;
  if (worker_id) el.querySelector('.pipe-worker').textContent = worker_id;
}

// ── SSE stream ────────────────────────────────────────────────────────────────
function streamResults(parentId, tasks) {
  analyzeBtn.querySelector('.btn-text').textContent = 'Processing…';

  const es = new EventSource(`${API}/stream/${parentId}`);
  currentSSE = es;

  es.onmessage = ({ data: raw }) => {
    const ev = JSON.parse(raw);

    if (ev.status === 'all_done') {
      addLog('All tasks completed ✓', 'ok');
      es.close();
      analyzeBtn.disabled = false;
      analyzeBtn.querySelector('.btn-text').textContent = 'Analyze Text';
      return;
    }
    if (ev.error) {
      addLog(`Error: ${ev.error}`, 'err');
      return;
    }

    const { task_id, type, status, result, worker_id } = ev;
    updatePipeTask(task_id, status, worker_id);

    const logCls = status === 'completed' ? 'ok' : status === 'error' ? 'err' : 'busy';
    addLog(`[${type}] → ${status}${worker_id ? ' · ' + worker_id : ''}`, logCls);

    if (status === 'completed' && result) {
      try {
        renderResult(type, JSON.parse(result), worker_id);
      } catch {}
    }
    if (status === 'error' && result) {
      renderError(type, JSON.parse(result));
    }
  };

  es.onerror = () => {
    addLog('SSE connection closed', 'info');
    es.close();
    analyzeBtn.disabled = false;
    analyzeBtn.querySelector('.btn-text').textContent = 'Analyze Text';
  };
}

// ── Result rendering ──────────────────────────────────────────────────────────
function resetResults() {
  ['word_count', 'top_words', 'keywords'].forEach(t => {
    document.getElementById(`res-${t}`).classList.remove('done');
    document.getElementById(`wk-${t}`).textContent = '—';
    document.getElementById(`rb-${t}`).innerHTML = `
      <div class="skeleton-lines">
        <div class="sk"></div><div class="sk"></div><div class="sk short"></div>
      </div>`;
  });
}

function renderResult(type, data, worker_id) {
  const card = document.getElementById(`res-${type}`);
  card.classList.add('done');
  document.getElementById(`wk-${type}`).textContent = worker_id || '—';

  const body = document.getElementById(`rb-${type}`);

  if (type === 'word_count') {
    const rows = [
      ['total_words', 'Total Words'],
      ['unique_words', 'Unique Words'],
      ['sentences', 'Sentences'],
      ['content_words', 'Content Words'],
      ['avg_word_length', 'Avg Word Length'],
      ['chars', 'Characters'],
    ];
    body.innerHTML = `<div class="stat-grid">${rows.map(([k, label]) => `
      <div class="stat-item">
        <div class="stat-val">${data[k] ?? '—'}</div>
        <div class="stat-key">${label}</div>
      </div>`).join('')}</div>`;
  }

  if (type === 'top_words') {
    const words = data.top_words || [];
    const maxPct = words.length ? words[0].pct : 1;
    body.innerHTML = `
      <div class="bar-chart">
        ${words.map(({ word, count, pct }) => `
          <div class="bar-row">
            <span class="bar-word">${word}</span>
            <div class="bar-track">
              <div class="bar-fill" style="width:${Math.round(pct / maxPct * 100)}%"></div>
            </div>
            <span class="bar-pct">${count}</span>
          </div>`).join('')}
      </div>
      <div style="margin-top:.75rem;font-family:var(--font-mono);font-size:.7rem;color:var(--text-3)">
        Vocabulary richness: <span style="color:var(--accent)">${data.vocabulary_richness}%</span>
      </div>`;
  }

  if (type === 'keywords') {
    const kws  = data.keywords || [];
    const maxS = kws.length ? kws[0].score : 1;
    const colors = ['var(--accent)', 'var(--green)', 'var(--purple)', 'var(--yellow)'];
    body.innerHTML = `
      <div class="kw-chips">
        ${kws.map(({ word, score }, i) => {
          const c = colors[i % colors.length];
          const opacity = 0.4 + 0.6 * (score / maxS);
          return `<span class="kw-chip" style="border-color:${c};color:${c};opacity:${opacity.toFixed(2)}">${word}</span>`;
        }).join('')}
      </div>
      <div class="kw-summary-label">EXTRACTIVE SUMMARY</div>
      <div class="kw-summary">${data.summary || '—'}</div>`;
  }
}

function renderError(type, data) {
  const body = document.getElementById(`rb-${type}`);
  body.innerHTML = `<div style="color:var(--red);font-family:var(--font-mono);font-size:.75rem">✗ ${data.error || 'Unknown error'}</div>`;
}