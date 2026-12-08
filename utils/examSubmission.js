const Attempt = require('../models/Attempt');
const Result = require('../models/Result');
const { sendResultEmail } = require('./mailer');

// Exam availability and submission window expires 4 hours after scheduledStart
const EXAM_WINDOW_MS = 4 * 60 * 60 * 1000;

/**
 * Compute server-authoritative schedule state for an exam.
 * @param {object} exam
 * @param {Date} now
 * @param {number} graceMs Optional grace period in ms after the 4-hour window ends
 */
function getExamScheduleState(exam, now = new Date(), graceMs = 0) {
  if (!exam || !exam.scheduledStart) {
    return { status: 'unscheduled', startTime: null, windowEndTime: null };
  }

  const startTime = new Date(exam.scheduledStart);
  if (Number.isNaN(startTime.getTime())) {
    return { status: 'unscheduled', startTime: null, windowEndTime: null };
  }

  const parsedWindowStart = exam.windowStart ? new Date(exam.windowStart) : startTime;
  const rawWindowStart = Number.isNaN(parsedWindowStart.getTime()) ? startTime : parsedWindowStart;
  const effectiveWindowStart = new Date(Math.max(startTime.getTime(), rawWindowStart.getTime()));
  const windowEndTime = new Date(effectiveWindowStart.getTime() + EXAM_WINDOW_MS);
  const cutoffMs = windowEndTime.getTime() + graceMs;
  const nowMs = now.getTime();

  if (nowMs < startTime.getTime()) {
    return { status: 'scheduled', startTime, windowEndTime };
  }
  if (nowMs > cutoffMs) {
    return { status: 'expired', startTime, windowEndTime };
  }
  return { status: 'live', startTime, windowEndTime };
}

/**
 * Normalize and deduplicate student answers against an exam's questions.
 */
function sanitizeAnswers(answers) {
  if (!Array.isArray(answers)) return [];
  const byQuestionId = new Map();
  for (const item of answers) {
    if (!item || !item.questionId) continue;
    const selected = Number(item.selectedAnswer);
    if (!Number.isInteger(selected) || selected < 0 || selected > 3) continue;
    byQuestionId.set(String(item.questionId), selected);
  }
  return Array.from(byQuestionId.entries()).map(([questionId, selectedAnswer]) => ({
    questionId,
    selectedAnswer
  }));
}

/**
 * Grade student answers against an exam's questions.
 */
function gradeExam(exam, studentAnswers) {
  const normalized = sanitizeAnswers(studentAnswers);
  const answerMap = new Map(normalized.map(a => [a.questionId, a.selectedAnswer]));

  let correctMarks = 0;
  let wrongMarks = 0;
  let totalMarks = 0;

  for (const question of exam.questions) {
    const marks = question.marks || 1;
    totalMarks += marks;
    const selected = answerMap.get(question._id.toString());
    if (selected !== undefined) {
      if (selected === question.correctAnswer) {
        correctMarks += marks;
      } else if (exam.negativeMarking) {
        wrongMarks += marks;
      }
    }
  }

  // Deduct 1/3 of question marks for wrong answers when negative marking is enabled
  const rawScore = correctMarks - (wrongMarks / 3);
  const score = Math.round(rawScore * 100) / 100;
  const percentage = totalMarks > 0 ? Math.round((score / totalMarks) * 100) : 0;
  const passed = percentage >= 40;

  return {
    sanitizedAnswers: normalized,
    score,
    totalMarks,
    percentage,
    passed
  };
}

/**
 * Persist a graded Result (idempotent against concurrent auto-submits) and remove any Attempt.
 */
async function createOrGetResult({ studentId, studentEmail, studentName, exam, answers, attemptNumber = 1 }) {
  const graded = gradeExam(exam, answers);

  let result;
  let alreadySubmitted = false;

  try {
    result = await Result.create({
      student: studentId,
      exam: exam._id,
      attemptNumber,
      answers: graded.sanitizedAnswers,
      score: graded.score,
      totalMarks: graded.totalMarks,
      percentage: graded.percentage,
      passed: graded.passed
    });
  } catch (err) {
    if (err && err.code === 11000) {
      result = await Result.findOne({ student: studentId, exam: exam._id, attemptNumber });
      alreadySubmitted = true;
    } else {
      throw err;
    }
  }

  await Attempt.deleteOne({ student: studentId, exam: exam._id });

  if (!alreadySubmitted && studentEmail) {
    console.log(`✅ Exam submitted: ${studentEmail} scored ${result.score}/${result.totalMarks} (${result.percentage}%) on "${exam.title}"`);
    sendResultEmail(
      studentEmail,
      studentName || 'Student',
      exam.title,
      result.score,
      result.totalMarks,
      result.percentage,
      result.passed
    ).then(sent => {
      if (sent) console.log(`📧 Result email handled for ${studentEmail}`);
      else console.error(`❌ Email send returned false for: ${studentEmail}`);
    }).catch(err => console.error(`❌ Email send failed for ${studentEmail}:`, err.message));
  }

  return { result, alreadySubmitted };
}

/**
 * Auto-submit any active attempts whose allowed time (or 4-hour window) has expired.
 */
async function finalizeExpiredAttempts(filter = {}) {
  const now = new Date();
  const expiredAttempts = await Attempt.find({
    ...filter,
    expiresAt: { $lte: now }
  })
    .populate('exam')
    .populate('student', 'name email');

  let finalizedCount = 0;

  for (const attempt of expiredAttempts) {
    try {
      if (!attempt.exam || !attempt.student || !attempt.exam.questions || attempt.exam.questions.length === 0) {
        await Attempt.deleteOne({ _id: attempt._id });
        continue;
      }

      const { alreadySubmitted } = await createOrGetResult({
        studentId: attempt.student._id,
        studentEmail: attempt.student.email,
        studentName: attempt.student.name,
        exam: attempt.exam,
        answers: attempt.answers || [],
        attemptNumber: attempt.attemptNumber || 1
      });

      if (!alreadySubmitted) {
        finalizedCount++;
      }
    } catch (err) {
      console.error(`❌ Failed to auto-submit expired attempt ${attempt._id}:`, err.message);
    }
  }

  return finalizedCount;
}

module.exports = {
  EXAM_WINDOW_MS,
  getExamScheduleState,
  sanitizeAnswers,
  gradeExam,
  createOrGetResult,
  finalizeExpiredAttempts
};
