// ── Auth Guard ──
const token = localStorage.getItem('token');
const user = JSON.parse(localStorage.getItem('user') || 'null');

if (!token || !user || user.role !== 'student') {
  window.location.href = '/index.html';
}

document.getElementById('userAvatar').textContent = user.name.charAt(0).toUpperCase();
document.getElementById('userName').textContent = user.name;

function logout() {
  localStorage.clear();
  window.location.href = '/index.html';
}

// ── Toast ──
function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  const icons = { success: '✅', error: '❌', info: 'ℹ️' };
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.innerHTML = `<span>${icons[type]}</span> ${message}`;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.animation = 'slideOut 0.3s ease forwards';
    setTimeout(() => toast.remove(), 300);
  }, 4000);
}

// ── API Request ──
async function apiRequest(url, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
    ...options.headers
  };
  const response = await fetch(url, { ...options, headers });
  const data = await response.json();
  
  if (response.status === 401) {
    localStorage.clear();
    window.location.href = '/index.html';
    throw new Error('Session expired. Please login again.');
  }
  
  if (!response.ok) throw new Error(data.message || 'Request failed');
  return data;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ── Tabs ──
function showTab(tab) {
  document.getElementById('examsTab').style.display = tab === 'exams' ? 'block' : 'none';
  document.getElementById('resultsTab').style.display = tab === 'results' ? 'block' : 'none';
  document.getElementById('tabExams').classList.toggle('active', tab === 'exams');
  document.getElementById('tabResults').classList.toggle('active', tab === 'results');

  if (tab === 'results') loadResults();
}

// ── Server Clock Sync & Countdown Tracking ──
const EXAM_WINDOW_MS = 4 * 60 * 60 * 1000;
let loadedExams = [];
let syncedServerBaseMs = Date.now();
let syncedPerfBaseMs = performance.now();
const activeCountdowns = new Set();
let refreshTimerId = null;
let windowEndTimerId = null;

function syncServerClock(serverTimeIso) {
  if (!serverTimeIso) return;
  const serverMs = new Date(serverTimeIso).getTime();
  if (!Number.isNaN(serverMs)) {
    syncedServerBaseMs = serverMs;
    syncedPerfBaseMs = performance.now();
  }
}

function getSyncedNowMs() {
  return syncedServerBaseMs + (performance.now() - syncedPerfBaseMs);
}

function clearAllCountdowns() {
  activeCountdowns.forEach(id => clearInterval(id));
  activeCountdowns.clear();
  if (refreshTimerId) {
    clearTimeout(refreshTimerId);
    refreshTimerId = null;
  }
  if (windowEndTimerId) {
    clearTimeout(windowEndTimerId);
    windowEndTimerId = null;
  }
}

// ── Load Available Exams ──
async function loadExams() {
  try {
    const data = await apiRequest('/api/student/exams');
    syncServerClock(data.serverTime);
    const exams = Array.isArray(data) ? data : (data.exams || []);
    loadedExams = exams;
    clearAllCountdowns();

    const grid = document.getElementById('examsGrid');

    const available = exams.filter(e => e.status === 'live' || e.status === 'scheduled').length;
    const completed = exams.filter(e => e.attempted).length;
    document.getElementById('statAvailable').textContent = available;
    document.getElementById('statCompleted').textContent = completed;

    if (exams.length === 0) {
      grid.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">📝</div>
          <h3>No exams available</h3>
          <p>Check back later for new exams.</p>
        </div>
      `;
      return;
    }

    grid.innerHTML = exams.map(exam => {
      // Badge based on status
      let badgeHtml = '';
      switch (exam.status) {
        case 'attempted':
          badgeHtml = '<span class="badge badge-attempted">Completed</span>';
          break;
        case 'scheduled':
          badgeHtml = '<span class="badge badge-purple">🕐 Scheduled</span>';
          break;
        case 'live':
          badgeHtml = '<span class="badge badge-active" style="animation: pulse 2s infinite;">🔴 LIVE</span>';
          break;
        case 'expired':
          badgeHtml = '<span class="badge badge-inactive">Expired</span>';
          break;
        case 'unscheduled':
          badgeHtml = '<span class="badge badge-inactive">Not Scheduled</span>';
          break;
        default:
          badgeHtml = '<span class="badge badge-active">Available</span>';
      }

      // Scheduled time info (4-hour availability/submission window from scheduledStart)
      let scheduleInfo = '';
      if (exam.scheduledStart) {
        const startTime = new Date(exam.scheduledStart);
        const endTime = exam.windowEnd ? new Date(exam.windowEnd) : new Date(startTime.getTime() + EXAM_WINDOW_MS);
        scheduleInfo = `
          <span class="exam-meta-item">🕐 Starts: ${startTime.toLocaleString()}</span>
          <span class="exam-meta-item">🏁 Window Ends: ${endTime.toLocaleString()}</span>
        `;
      }

      // Footer action based on status
      let footerHtml = '';
      const attemptsUsed = exam.attemptsUsed || 0;
      const maxAttempts = exam.maxAttempts || 1;
      const latestResultId = exam.latestResultId || exam.resultId;

      switch (exam.status) {
        case 'attempted':
          footerHtml = `<span style="color: var(--text-muted); font-size: 0.85rem;">${maxAttempts > 1 ? `Used ${attemptsUsed}/${maxAttempts} attempts` : 'Already attempted'}</span>
               ${latestResultId ? `<a href="/results.html?id=${latestResultId}" class="btn btn-ghost btn-sm">📋 Review Answers</a>` : ''}`;
          break;
        case 'scheduled':
          footerHtml = `<span style="color: var(--accent-purple); font-size: 0.85rem;" id="countdown-${exam._id}">⏳ Starting soon...</span>`;
          break;
        case 'live': {
          const actionLabel = exam.inProgress
            ? `🔴 Resume Attempt ${attemptsUsed + 1} →`
            : (attemptsUsed > 0
              ? `🔄 Retake (${attemptsUsed}/${maxAttempts}) →`
              : '🔴 Start Now →');
          footerHtml = `<button class="btn btn-primary btn-sm" onclick="startExam('${exam._id}')">${actionLabel}</button>
               ${attemptsUsed > 0 && latestResultId ? `<a href="/results.html?id=${latestResultId}" class="btn btn-ghost btn-sm">📋 Last Result</a>` : ''}`;
          break;
        }
        case 'expired':
          footerHtml = `<span style="color: var(--text-muted); font-size: 0.85rem;">⏰ Exam window has ended</span>`;
          break;
        case 'unscheduled':
          footerHtml = `<span style="color: var(--text-muted); font-size: 0.85rem;">⏳ Waiting for start time</span>`;
          break;
        default:
          footerHtml = `<button class="btn btn-primary btn-sm" onclick="startExam('${exam._id}')">Start Exam →</button>`;
      }

      return `
        <div class="card" ${exam.status === 'expired' ? 'style="opacity: 0.6;"' : ''}>
          <div class="card-header">
            <div>
              <div class="card-title">${escapeHtml(exam.title)}</div>
              <div class="card-subtitle">${exam.description ? escapeHtml(exam.description) : 'No description'}</div>
            </div>
            ${badgeHtml}
          </div>
          <div class="exam-meta">
            <span class="exam-meta-item">⏱ ${exam.duration} min</span>
            <span class="exam-meta-item">❓ ${exam.questionCount} questions</span>
            <span class="exam-meta-item">📝 ${exam.totalMarks} marks</span>
            <span class="exam-meta-item">🔄 ${attemptsUsed}/${maxAttempts} ${maxAttempts === 1 ? 'attempt' : 'attempts'}</span>
            ${exam.negativeMarking ? '<span class="exam-meta-item" style="color: var(--accent-orange);">⚠️ -1/3 Negative Marking</span>' : ''}
            ${scheduleInfo}
          </div>
          <div class="card-footer">
            ${footerHtml}
          </div>
        </div>
      `;
    }).join('');

    // Start server-synced countdowns for scheduled exams
    exams.filter(e => e.status === 'scheduled' && e.scheduledStart).forEach(exam => {
      startCountdown(exam._id, new Date(exam.scheduledStart));
    });

    // Refresh dashboard once the earliest live exam's 4-hour window (or active attempt) ends
    const nextExpiryDelays = exams
      .filter(e => e.status === 'live')
      .map(e => {
        const endMs = e.inProgress && e.attemptExpiresAt
          ? new Date(e.attemptExpiresAt).getTime()
          : (e.windowEnd ? new Date(e.windowEnd).getTime() : null);
        return endMs ? endMs - getSyncedNowMs() : null;
      })
      .filter(d => d !== null && d > 0 && d <= 2147483000);

    if (nextExpiryDelays.length > 0) {
      const soonestMs = Math.min(...nextExpiryDelays) + 1000;
      windowEndTimerId = setTimeout(() => {
        windowEndTimerId = null;
        loadExams();
      }, soonestMs);
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ── Countdown Timer (synced with server time) ──
function startCountdown(examId, startTime) {
  const el = document.getElementById(`countdown-${examId}`);
  if (!el) return;

  const startMs = startTime.getTime();
  let intervalId = null;

  const update = () => {
    const diff = startMs - getSyncedNowMs();

    if (diff <= 0) {
      if (intervalId) {
        clearInterval(intervalId);
        activeCountdowns.delete(intervalId);
      }
      el.innerHTML = '🔴 Exam is LIVE! Refreshing...';
      if (!refreshTimerId) {
        refreshTimerId = setTimeout(() => {
          refreshTimerId = null;
          loadExams();
        }, 500);
      }
      return;
    }

    const totalSecs = Math.ceil(diff / 1000);
    const hours = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    const secs = totalSecs % 60;

    let timeStr = '';
    if (hours > 0) timeStr += `${hours}h `;
    timeStr += `${mins}m ${secs}s`;

    el.textContent = `⏳ Starts in ${timeStr}`;
  };

  update();
  if (startMs - getSyncedNowMs() > 0) {
    intervalId = setInterval(update, 1000);
    activeCountdowns.add(intervalId);
  }
}

// ── Start Exam ──
function startExam(examId) {
  const exam = loadedExams.find(e => e._id === examId);
  if (exam && exam.scheduledStart) {
    const startMs = new Date(exam.scheduledStart).getTime();
    const endMs = exam.windowEnd ? new Date(exam.windowEnd).getTime() : (startMs + EXAM_WINDOW_MS);
    const nowMs = getSyncedNowMs();

    if (nowMs < startMs) {
      showToast(`Exam has not started yet. It starts at ${new Date(startMs).toLocaleString()}.`, 'error');
      loadExams();
      return;
    }
    if (nowMs > endMs) {
      showToast('Exam submission window has expired.', 'error');
      loadExams();
      return;
    }
  }

  if (exam && exam.inProgress) {
    window.location.href = `/take-exam.html?id=${examId}`;
    return;
  }

  const confirmMsg = exam && exam.negativeMarking
    ? 'Are you ready to start this exam? The timer will begin immediately.\n\n⚠️ Note: Negative marking is enabled (-1/3 of question marks per wrong answer).'
    : 'Are you ready to start this exam? The timer will begin immediately.';

  if (confirm(confirmMsg)) {
    window.location.href = `/take-exam.html?id=${examId}`;
  }
}

// ── Load Results ──
async function loadResults() {
  try {
    const results = await apiRequest('/api/student/results');
    const container = document.getElementById('resultsContainer');

    if (results.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">📊</div>
          <h3>No results yet</h3>
          <p>Take an exam to see your results here.</p>
        </div>
      `;
      return;
    }

    // Update stats
    const avgScore = Math.round(results.reduce((s, r) => s + r.percentage, 0) / results.length);
    const passRate = Math.round((results.filter(r => r.passed).length / results.length) * 100);
    document.getElementById('statAvgScore').textContent = `${avgScore}%`;
    document.getElementById('statPassRate').textContent = `${passRate}%`;

    container.innerHTML = `
      <table class="results-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Exam</th>
            <th>Attempt</th>
            <th>Score</th>
            <th>Percentage</th>
            <th>Status</th>
            <th>Date</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${results.map((r, i) => `
            <tr>
              <td>${i + 1}</td>
              <td style="font-weight: 500;">${escapeHtml(r.exam?.title || 'Unknown')}</td>
              <td>#${r.attemptNumber || 1}</td>
              <td>${r.score}/${r.totalMarks}</td>
              <td style="font-weight: 600;">${r.percentage}%</td>
              <td><span class="badge ${r.passed ? 'badge-passed' : 'badge-failed'}">${r.passed ? 'Passed' : 'Failed'}</span></td>
              <td style="color: var(--text-muted);">${new Date(r.createdAt).toLocaleDateString()}</td>
              <td><a href="/results.html?id=${r._id}" class="btn btn-ghost btn-sm">View Details</a></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ── Init ──
loadExams();
