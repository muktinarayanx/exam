// ── Auth Guard ──
const token = localStorage.getItem('token');
const user = JSON.parse(localStorage.getItem('user') || 'null');

if (!token || !user || user.role !== 'student') {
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

// ── API Request (with timeout) ──
async function apiRequest(url, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
    ...options.headers
  };

  // 30-second timeout to prevent infinite loading
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30000);

  try {
    const response = await fetch(url, { ...options, headers, signal: controller.signal });
    clearTimeout(timeoutId);
    const data = await response.json();
    
    if (response.status === 401) {
      localStorage.clear();
      window.location.href = '/index.html';
      throw new Error('Session expired. Please login again.');
    }
    
    if (!response.ok) {
      const error = new Error(data.message || 'Request failed');
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') {
      throw new Error('Request timed out. Please check your connection and try again.');
    }
    throw err;
  }
}

// ── State ──
let examData = null;
let answers = {};
let timerInterval = null;
let waitInterval = null;
let waitRetryTimeout = null;
let saveDebounceTimeout = null;
let examDeadlineMs = null;
let timeRemaining = 0;
let isSubmitting = false; // Prevent double submissions
let syncedServerBaseMs = Date.now();
let syncedPerfBaseMs = performance.now();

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

function clearWaitTimers() {
  if (waitInterval) {
    clearInterval(waitInterval);
    waitInterval = null;
  }
  if (waitRetryTimeout) {
    clearTimeout(waitRetryTimeout);
    waitRetryTimeout = null;
  }
}

function setSubmitButtonsVisibility(visible) {
  const submitBtn = document.getElementById('submitBtn');
  if (submitBtn) submitBtn.style.display = visible ? '' : 'none';
  document.querySelectorAll('[onclick="confirmSubmit()"]').forEach(btn => {
    btn.style.display = visible ? '' : 'none';
  });
}

// ── Get exam ID from URL ──
const urlParams = new URLSearchParams(window.location.search);
const examId = urlParams.get('id');

if (!examId) {
  window.location.href = '/student-dashboard.html';
}

// ── Load Exam ──
async function loadExam() {
  clearWaitTimers();
  try {
    examData = await apiRequest(`/api/student/exams/${examId}`);
    syncServerClock(examData.serverTime);
    setSubmitButtonsVisibility(true);
    const titleText = (examData.maxAttempts || 1) > 1
      ? `${examData.title} (Attempt ${examData.attemptNumber || 1}/${examData.maxAttempts})`
      : examData.title;
    document.getElementById('examTitle').textContent = titleText;
    document.title = `Exam: ${examData.title}`;

    // Restore any previously saved answers when resuming an attempt
    answers = {};
    if (Array.isArray(examData.savedAnswers)) {
      examData.savedAnswers.forEach(a => {
        if (a && a.questionId !== undefined && a.selectedAnswer !== undefined) {
          answers[a.questionId] = a.selectedAnswer;
        }
      });
    }

    renderQuestions();
    applySavedSelections();
    updateProgress();

    const deadlineMs = examData.attemptExpiresAt
      ? new Date(examData.attemptExpiresAt).getTime()
      : (getSyncedNowMs() + examData.duration * 60000);
    startTimer(deadlineMs);
  } catch (err) {
    if (err.status === 400 && err.data && err.data.autoSubmitted && err.data.resultId) {
      showToast(err.message, 'info');
      setTimeout(() => {
        window.location.href = `/results.html?id=${err.data.resultId}`;
      }, 1500);
      return;
    }
    if (err.status === 403 && err.data && err.data.scheduledStart) {
      renderWaitingScreen(err.data);
      return;
    }
    showToast(err.message, 'error');
    setTimeout(() => {
      window.location.href = '/student-dashboard.html';
    }, 2000);
  }
}

function renderWaitingScreen(data) {
  syncServerClock(data.serverTime);
  setSubmitButtonsVisibility(false);

  const startMs = new Date(data.scheduledStart).getTime();
  const title = data.examTitle || 'Scheduled Exam';
  document.getElementById('examTitle').textContent = title;
  document.title = `Waiting: ${title}`;
  document.getElementById('timerDisplay').textContent = 'Locked';

  const container = document.getElementById('questionsContainer');
  container.innerHTML = `
    <div class="card" style="max-width: 560px; margin: 48px auto; text-align: center; padding: 40px 28px;">
      <div style="font-size: 3rem; margin-bottom: 16px;">⏳</div>
      <h2 style="margin-bottom: 8px;">Exam Has Not Started Yet</h2>
      <p style="color: var(--text-secondary); margin-bottom: 16px;">
        <strong>${escapeHtml(title)}</strong> is scheduled to start at:<br>
        <span style="color: var(--text-primary); font-weight: 600;">${new Date(startMs).toLocaleString()}</span>
      </p>
      <div id="waitCountdown" style="font-family: var(--font-heading); font-size: 1.5rem; font-weight: 700; color: var(--accent-purple); margin: 20px 0;">
        Checking server time...
      </div>
      <p style="color: var(--text-muted); font-size: 0.85rem; margin-bottom: 24px;">
        This page will unlock automatically when the scheduled start time arrives.
      </p>
      <button class="btn btn-ghost" onclick="goToDashboard()">← Back to Dashboard</button>
    </div>
  `;

  const update = () => {
    const countdownEl = document.getElementById('waitCountdown');
    if (!countdownEl) return;

    const diff = startMs - getSyncedNowMs();
    if (diff <= 0) {
      clearWaitTimers();
      countdownEl.textContent = '🔴 Exam is LIVE! Loading questions...';
      waitRetryTimeout = setTimeout(() => loadExam(), 500);
      return;
    }

    const totalSecs = Math.ceil(diff / 1000);
    const hours = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    const secs = totalSecs % 60;
    countdownEl.textContent = `Starts in ${hours > 0 ? `${hours}h ` : ''}${mins}m ${secs}s`;
  };

  update();
  if (startMs - getSyncedNowMs() > 0) {
    waitInterval = setInterval(update, 1000);
  }
}

function renderQuestions() {
  const container = document.getElementById('questionsContainer');
  container.innerHTML = examData.questions.map((q, i) => `
    <div class="question-card" id="qcard-${q._id}">
      <div style="margin-bottom: 16px;">
        <span class="question-marks">${q.marks || 1} mark${(q.marks || 1) > 1 ? 's' : ''}</span>
        <span class="question-number">${i + 1}</span>
        <span class="question-text">${escapeHtml(q.questionText)}</span>
      </div>
      ${q.questionImage ? `<div style="margin-bottom: 16px;"><img src="${q.questionImage}" style="max-width: 100%; max-height: 300px; border-radius: 8px; border: 1px solid var(--border-glass);"></div>` : ''}
      <div class="options-list">
        ${q.options.map((opt, j) => `
          <div class="option-item" onclick="selectOption('${q._id}', ${j}, this)" id="opt-${q._id}-${j}">
            <div class="option-indicator"></div>
            <span>${escapeHtml(opt)}</span>
          </div>
        `).join('')}
      </div>
    </div>
  `).join('');
}

function applySavedSelections() {
  Object.entries(answers).forEach(([questionId, optionIndex]) => {
    const card = document.getElementById(`qcard-${questionId}`);
    const opt = document.getElementById(`opt-${questionId}-${optionIndex}`);
    if (card && opt) {
      card.classList.add('answered');
      opt.classList.add('selected');
    }
  });
}

function getFormattedAnswers() {
  return Object.entries(answers).map(([questionId, selectedAnswer]) => ({
    questionId,
    selectedAnswer
  }));
}

async function persistAnswers(useKeepalive = false) {
  if (!examData || isSubmitting) return;
  try {
    await fetch(`/api/student/exams/${examId}/answers`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ answers: getFormattedAnswers() }),
      keepalive: useKeepalive
    });
  } catch (_) {
    // Best-effort background save; final submit still sends full answers
  }
}

function scheduleAnswerSave() {
  if (saveDebounceTimeout) clearTimeout(saveDebounceTimeout);
  saveDebounceTimeout = setTimeout(() => {
    saveDebounceTimeout = null;
    persistAnswers(false);
  }, 250);
}

function selectOption(questionId, optionIndex, element) {
  answers[questionId] = optionIndex;

  // Update UI
  const card = document.getElementById(`qcard-${questionId}`);
  card.classList.add('answered');
  card.querySelectorAll('.option-item').forEach(opt => opt.classList.remove('selected'));
  element.classList.add('selected');

  updateProgress();
  scheduleAnswerSave();
}

function updateProgress() {
  const total = examData.questions.length;
  const answered = Object.keys(answers).length;
  const pct = Math.round((answered / total) * 100);

  document.getElementById('progressBar').style.width = `${pct}%`;
  document.getElementById('answeredCount').textContent = `${answered}/${total} answered`;
}

// ── Timer (wall-clock synced so background tabs still auto-submit on time) ──
function checkExamDeadline() {
  if (!examDeadlineMs || isSubmitting) return;

  const remaining = Math.ceil((examDeadlineMs - getSyncedNowMs()) / 1000);
  if (remaining <= 0) {
    timeRemaining = 0;
    updateTimerDisplay();
    clearInterval(timerInterval);
    timerInterval = null;
    showToast('Time is up! Auto-submitting...', 'info');
    submitExam(true);
    return;
  }

  if (remaining !== timeRemaining) {
    timeRemaining = remaining;
    updateTimerDisplay();

    // Visual warnings
    const timer = document.getElementById('timer');
    if (timeRemaining <= 60) {
      timer.className = 'timer danger';
    } else if (timeRemaining <= 300) {
      timer.className = 'timer warning';
    }
  }
}

function startTimer(deadlineMs) {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
  examDeadlineMs = deadlineMs;
  checkExamDeadline();
  if (!isSubmitting) {
    timerInterval = setInterval(checkExamDeadline, 500);
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && examData && !isSubmitting) {
    checkExamDeadline();
  }
});

function updateTimerDisplay() {
  const min = Math.floor(timeRemaining / 60);
  const sec = timeRemaining % 60;
  document.getElementById('timerDisplay').textContent =
    `${min.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`;
}

// ── Submit ──
function confirmSubmit() {
  if (isSubmitting || !examData) return; // Prevent opening modal before load or during submission

  const total = examData.questions.length;
  const answered = Object.keys(answers).length;

  document.getElementById('confirmAnswered').textContent = answered;
  document.getElementById('confirmTotal').textContent = total;
  document.getElementById('confirmModal').classList.add('active');
}

function closeConfirmModal() {
  document.getElementById('confirmModal').classList.remove('active');
}

// Helper to set all submit buttons state
function setSubmitButtonsState(disabled, text) {
  const submitBtn = document.getElementById('submitBtn');
  submitBtn.disabled = disabled;
  submitBtn.textContent = text;
  // Also disable/enable the header submit button
  document.querySelectorAll('[onclick="confirmSubmit()"]').forEach(btn => {
    btn.disabled = disabled;
    if (disabled) btn.style.opacity = '0.5';
    else btn.style.opacity = '1';
  });
}

async function submitExam(isAuto = false) {
  // Prevent double submissions
  if (isSubmitting) return;
  isSubmitting = true;

  clearInterval(timerInterval);
  timerInterval = null;
  if (saveDebounceTimeout) {
    clearTimeout(saveDebounceTimeout);
    saveDebounceTimeout = null;
  }
  closeConfirmModal();
  setSubmitButtonsState(true, 'Submitting...');

  try {
    const formattedAnswers = getFormattedAnswers();

    const data = await apiRequest(`/api/student/exams/${examId}/submit`, {
      method: 'POST',
      body: JSON.stringify({ answers: formattedAnswers, autoSubmit: isAuto })
    });

    // Show result modal
    const result = data.result;
    if (!result) {
      throw new Error('Invalid response from server. Please contact your examiner.');
    }

    const attemptLine = (result.maxAttempts || 1) > 1
      ? `<p style="color: var(--text-secondary); margin-top: 12px; font-size: 0.9rem;">Attempt ${result.attemptNumber || 1} of ${result.maxAttempts}</p>`
      : '';

    const resultContent = document.getElementById('resultContent');
    resultContent.innerHTML = `
      <div style="font-size: 3rem; margin-bottom: 16px;">${result.passed ? '🎉' : '😔'}</div>
      <div class="result-score">${result.percentage}%</div>
      <div class="result-status ${result.passed ? 'passed' : 'failed'}">
        ${result.passed ? 'PASSED' : 'FAILED'}
      </div>
      ${attemptLine}
      <div class="result-details" style="margin-top: 24px;">
        <div class="result-detail-item">
          <div class="result-detail-value">${result.score}</div>
          <div class="result-detail-label">Score</div>
        </div>
        <div class="result-detail-item">
          <div class="result-detail-value">${result.totalMarks}</div>
          <div class="result-detail-label">Total Marks</div>
        </div>
        <div class="result-detail-item">
          <div class="result-detail-value">${result.percentage}%</div>
          <div class="result-detail-label">Percentage</div>
        </div>
      </div>
      <p style="color: var(--text-muted); margin-top: 24px; font-size: 0.85rem;">
        📧 Results will be emailed to <strong>${user.email}</strong> shortly
      </p>
    `;

    document.getElementById('resultModal').classList.add('active');
  } catch (err) {
    isSubmitting = false; // Allow retry on error
    showToast(err.message || 'Submission failed. Please try again.', 'error');
    setSubmitButtonsState(false, 'Submit Exam');
  }
}

function goToDashboard() {
  window.location.href = '/student-dashboard.html';
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// Flush pending answers when leaving/closing page so server auto-submit has latest answers
window.addEventListener('pagehide', () => {
  if (examData && !isSubmitting && !document.getElementById('resultModal').classList.contains('active')) {
    persistAnswers(true);
  }
});

// Warn before leaving
window.addEventListener('beforeunload', (e) => {
  if (examData && !isSubmitting && !document.getElementById('resultModal').classList.contains('active')) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// ── Init ──
loadExam();
