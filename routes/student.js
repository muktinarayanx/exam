const express = require('express');
const Exam = require('../models/Exam');
const Result = require('../models/Result');
const Attempt = require('../models/Attempt');
const User = require('../models/User');
const { authenticate, authorize } = require('../middleware/auth');
const {
  getExamScheduleState,
  sanitizeAnswers,
  createOrGetResult,
  finalizeExpiredAttempts
} = require('../utils/examSubmission');

const router = express.Router();

// All routes require student role
router.use(authenticate, authorize('student'));

// GET /api/student/exams — Get available and attempted exams for students
router.get('/exams', async (req, res) => {
  try {
    // Auto-submit any expired active attempts for this student first
    await finalizeExpiredAttempts({ student: req.user._id });

    // Get all valid examiner IDs (only show exams from existing examiners)
    const validExaminers = await User.find({ role: 'examiner' }).select('_id');
    const validExaminerIds = validExaminers.map(e => e._id);

    // Get student's attempted exam results (latest first)
    const results = await Result.find({ student: req.user._id })
      .select('exam _id attemptNumber createdAt')
      .sort({ createdAt: -1 });
    const resultsByExam = {};
    results.forEach(r => {
      const key = r.exam.toString();
      if (!resultsByExam[key]) resultsByExam[key] = [];
      resultsByExam[key].push(r);
    });
    const attemptedExamIds = results.map(r => r.exam);

    // Get student's active in-progress attempts
    const activeAttempts = await Attempt.find({ student: req.user._id }).select('exam expiresAt');
    const attemptMap = {};
    activeAttempts.forEach(a => { attemptMap[a.exam.toString()] = a; });

    // Fetch active exams from valid examiners + any exams the student has attempted
    const exams = await Exam.find({
      $or: [
        { isActive: true, createdBy: { $in: validExaminerIds } },
        { _id: { $in: attemptedExamIds } }
      ]
    })
      .select('title description duration questions createdAt scheduledStart windowStart isActive maxAttempts negativeMarking')
      .sort({ createdAt: -1 });

    const now = new Date();

    const examsWithStatus = exams.map(exam => {
      const examIdStr = exam._id.toString();
      const examResults = resultsByExam[examIdStr] || [];
      const attemptsUsed = examResults.length;
      const maxAttempts = exam.maxAttempts || 1;
      const remainingAttempts = Math.max(0, maxAttempts - attemptsUsed);
      const latestResultId = examResults[0] ? examResults[0]._id.toString() : null;

      // If exam is not active and not attempted, skip it
      if (!exam.isActive && attemptsUsed === 0) {
        return null;
      }

      const schedule = getExamScheduleState(exam, now);
      const activeAttempt = attemptMap[examIdStr] || null;

      let status = schedule.status;
      if (remainingAttempts === 0) {
        status = 'attempted';
      } else if (attemptsUsed > 0 && (!exam.isActive || schedule.status === 'expired')) {
        status = 'attempted';
      }

      return {
        _id: exam._id,
        title: exam.title,
        description: exam.description,
        duration: exam.duration,
        scheduledStart: schedule.startTime,
        windowEnd: schedule.windowEndTime,
        questionCount: exam.questions.length,
        totalMarks: exam.questions.reduce((sum, q) => sum + (q.marks || 1), 0),
        createdAt: exam.createdAt,
        attempted: attemptsUsed > 0,
        attemptsUsed,
        maxAttempts,
        negativeMarking: !!exam.negativeMarking,
        remainingAttempts,
        inProgress: !!activeAttempt && remainingAttempts > 0 && schedule.status === 'live' && exam.isActive,
        attemptExpiresAt: activeAttempt ? activeAttempt.expiresAt : null,
        latestResultId,
        resultId: latestResultId,
        status
      };
    }).filter(Boolean); // Remove null entries

    res.json({
      serverTime: now.toISOString(),
      exams: examsWithStatus
    });
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// GET /api/student/exams/:id — Get exam questions (without correct answers) and start/resume attempt
router.get('/exams/:id', async (req, res) => {
  try {
    const exam = await Exam.findOne({ _id: req.params.id, isActive: true });
    if (!exam) {
      return res.status(404).json({ message: 'Exam not found or not active.' });
    }

    // Enforce scheduled start time and 4-hour availability window on the server
    const now = new Date();
    const schedule = getExamScheduleState(exam, now);

    if (schedule.status === 'unscheduled') {
      return res.status(403).json({
        message: 'Exam start time has not been scheduled yet.',
        serverTime: now.toISOString()
      });
    }
    if (schedule.status === 'scheduled') {
      return res.status(403).json({
        message: 'Exam has not started yet.',
        examTitle: exam.title,
        scheduledStart: schedule.startTime.toISOString(),
        serverTime: now.toISOString()
      });
    }
    if (schedule.status === 'expired') {
      return res.status(403).json({
        message: 'Exam window has expired. You can no longer take this exam.',
        serverTime: now.toISOString()
      });
    }

    const maxAttempts = exam.maxAttempts || 1;
    const completedCount = await Result.countDocuments({ student: req.user._id, exam: exam._id });

    // Find existing attempt or create one with server-enforced deadline
    let attempt = await Attempt.findOne({ student: req.user._id, exam: exam._id });
    if (attempt) {
      if (now.getTime() >= new Date(attempt.expiresAt).getTime()) {
        const { result } = await createOrGetResult({
          studentId: req.user._id,
          studentEmail: req.user.email,
          studentName: req.user.name,
          exam,
          answers: attempt.answers || [],
          attemptNumber: attempt.attemptNumber || (completedCount + 1)
        });
        return res.status(400).json({
          message: 'Your exam time expired and your answers were auto-submitted.',
          autoSubmitted: true,
          resultId: result._id
        });
      }
    } else {
      if (completedCount >= maxAttempts) {
        return res.status(400).json({
          message: maxAttempts === 1
            ? 'You have already attempted this exam.'
            : `You have used all ${maxAttempts} allowed attempts for this exam.`
        });
      }

      const attemptEndMs = now.getTime() + exam.duration * 60000;
      const expiresAt = new Date(Math.min(attemptEndMs, schedule.windowEndTime.getTime()));
      const attemptNumber = completedCount + 1;

      try {
        attempt = await Attempt.findOneAndUpdate(
          { student: req.user._id, exam: exam._id },
          {
            $setOnInsert: {
              student: req.user._id,
              exam: exam._id,
              startedAt: now,
              expiresAt,
              attemptNumber,
              answers: []
            }
          },
          { upsert: true, new: true }
        );
      } catch (upsertErr) {
        if (upsertErr && upsertErr.code === 11000) {
          attempt = await Attempt.findOne({ student: req.user._id, exam: exam._id });
        } else {
          throw upsertErr;
        }
      }
    }

    // Strip correct answers
    const sanitizedQuestions = exam.questions.map(q => ({
      _id: q._id,
      questionText: q.questionText,
      questionImage: q.questionImage || '',
      options: q.options,
      marks: q.marks
    }));

    res.json({
      _id: exam._id,
      title: exam.title,
      description: exam.description,
      duration: exam.duration,
      scheduledStart: schedule.startTime,
      windowEnd: schedule.windowEndTime,
      attemptStartedAt: attempt.startedAt,
      attemptExpiresAt: attempt.expiresAt,
      attemptNumber: attempt.attemptNumber || (completedCount + 1),
      maxAttempts,
      negativeMarking: !!exam.negativeMarking,
      serverTime: now.toISOString(),
      savedAnswers: (attempt.answers || []).map(a => ({
        questionId: String(a.questionId),
        selectedAnswer: a.selectedAnswer
      })),
      questions: sanitizedQuestions
    });
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// PUT /api/student/exams/:id/answers — Auto-save student answers during active attempt
router.put('/exams/:id/answers', async (req, res) => {
  try {
    const exam = await Exam.findOne({ _id: req.params.id, isActive: true });
    if (!exam) {
      return res.status(404).json({ message: 'Exam not found or not active.' });
    }

    const attempt = await Attempt.findOne({ student: req.user._id, exam: exam._id });
    if (!attempt) {
      return res.status(400).json({ message: 'No active attempt found.' });
    }

    const attemptResult = await Result.findOne({
      student: req.user._id,
      exam: exam._id,
      attemptNumber: attempt.attemptNumber || 1
    });
    if (attemptResult) {
      return res.status(400).json({ message: 'Exam already submitted.' });
    }

    const now = new Date();
    const schedule = getExamScheduleState(exam, now, 15000);
    if (schedule.status !== 'live' || now.getTime() > new Date(attempt.expiresAt).getTime() + 15000) {
      return res.status(403).json({ message: 'Exam time has expired.' });
    }

    const sanitized = sanitizeAnswers(req.body.answers);
    await Attempt.updateOne({ _id: attempt._id }, { $set: { answers: sanitized } });

    res.json({ ok: true, serverTime: now.toISOString() });
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// POST /api/student/exams/:id/submit — Submit exam answers
router.post('/exams/:id/submit', async (req, res) => {
  console.log(`📝 Submit request from: ${req.user?.email} for exam: ${req.params.id}`);
  try {
    const studentAnswers = req.body.answers;
    const isAutoSubmit = !!req.body.autoSubmit;

    const exam = await Exam.findOne({ _id: req.params.id, isActive: true });
    if (!exam) {
      console.log(`❌ Exam not found or not active: ${req.params.id}`);
      return res.status(404).json({ message: 'Exam not found or not active.' });
    }

    if (!exam.questions || exam.questions.length === 0) {
      return res.status(400).json({ message: 'This exam has no questions.' });
    }

    const maxAttempts = exam.maxAttempts || 1;
    const attempt = await Attempt.findOne({ student: req.user._id, exam: exam._id });
    const completedResults = await Result.find({ student: req.user._id, exam: exam._id }).sort({ attemptNumber: -1 });

    let attemptNumber;
    if (attempt) {
      attemptNumber = attempt.attemptNumber || (completedResults.length + 1);
      const existingForAttempt = completedResults.find(r => (r.attemptNumber || 1) === attemptNumber);
      if (existingForAttempt) {
        if (isAutoSubmit) {
          return res.json({
            message: 'Exam auto-submitted! Results will be emailed to you shortly.',
            result: {
              score: existingForAttempt.score,
              totalMarks: existingForAttempt.totalMarks,
              percentage: existingForAttempt.percentage,
              passed: existingForAttempt.passed,
              attemptNumber,
              maxAttempts,
              resultId: existingForAttempt._id
            }
          });
        }
        return res.status(400).json({ message: 'This attempt has already been submitted.' });
      }
    } else {
      if (completedResults.length >= maxAttempts) {
        if (isAutoSubmit && completedResults.length > 0) {
          const latest = completedResults[0];
          return res.json({
            message: 'Exam auto-submitted! Results will be emailed to you shortly.',
            result: {
              score: latest.score,
              totalMarks: latest.totalMarks,
              percentage: latest.percentage,
              passed: latest.passed,
              attemptNumber: latest.attemptNumber || 1,
              maxAttempts,
              resultId: latest._id
            }
          });
        }
        console.log(`⚠️ Max attempts reached by ${req.user.email} for exam ${exam.title}`);
        return res.status(400).json({
          message: maxAttempts === 1
            ? 'You have already attempted this exam.'
            : `You have used all ${maxAttempts} allowed attempts for this exam.`
        });
      }
      attemptNumber = completedResults.length + 1;
    }

    const now = new Date();
    // Allow 2-minute network grace only for an in-flight submission from an active attempt
    const graceMs = attempt ? 2 * 60 * 1000 : 0;
    const schedule = getExamScheduleState(exam, now, graceMs);

    if (schedule.status === 'unscheduled') {
      return res.status(403).json({ message: 'Exam start time has not been scheduled yet.' });
    }
    if (schedule.status === 'scheduled') {
      return res.status(403).json({
        message: 'Exam has not started yet.',
        scheduledStart: schedule.startTime.toISOString(),
        serverTime: now.toISOString()
      });
    }
    if (schedule.status === 'expired') {
      if (attempt) {
        // Finalize pre-expiry saved answers rather than discarding the student's work
        const { result } = await createOrGetResult({
          studentId: req.user._id,
          studentEmail: req.user.email,
          studentName: req.user.name,
          exam,
          answers: attempt.answers || [],
          attemptNumber
        });
        return res.json({
          message: 'Exam submission window closed; your saved answers were auto-submitted.',
          result: {
            score: result.score,
            totalMarks: result.totalMarks,
            percentage: result.percentage,
            passed: result.passed,
            attemptNumber,
            maxAttempts,
            resultId: result._id
          }
        });
      }
      return res.status(403).json({ message: 'Exam submission window has expired.' });
    }

    // Within 4-hour window: use submitted answers unless the attempt deadline passed >2 min ago
    const withinAttemptGrace = !attempt || now.getTime() <= new Date(attempt.expiresAt).getTime() + 2 * 60 * 1000;
    const answersToGrade = withinAttemptGrace
      ? (Array.isArray(studentAnswers) ? studentAnswers : (attempt ? attempt.answers : []))
      : (attempt.answers || []);

    const { result } = await createOrGetResult({
      studentId: req.user._id,
      studentEmail: req.user.email,
      studentName: req.user.name,
      exam,
      answers: answersToGrade,
      attemptNumber
    });

    res.json({
      message: isAutoSubmit
        ? 'Time expired! Exam auto-submitted. Results will be emailed to you shortly.'
        : 'Exam submitted successfully! Results will be emailed to you shortly.',
      result: {
        score: result.score,
        totalMarks: result.totalMarks,
        percentage: result.percentage,
        passed: result.passed,
        attemptNumber,
        maxAttempts,
        resultId: result._id
      }
    });
  } catch (err) {
    console.error(`❌ Submit error for ${req.user?.email}:`, err.message);
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// GET /api/student/results — Get all results for this student
router.get('/results', async (req, res) => {
  try {
    await finalizeExpiredAttempts({ student: req.user._id });

    const results = await Result.find({ student: req.user._id })
      .populate('exam', 'title description duration maxAttempts')
      .sort({ createdAt: -1 });

    res.json(results);
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// GET /api/student/results/:id — Get detailed result
router.get('/results/:id', async (req, res) => {
  try {
    await finalizeExpiredAttempts({ student: req.user._id });

    const result = await Result.findOne({ _id: req.params.id, student: req.user._id })
      .populate('exam');

    if (!result) {
      return res.status(404).json({ message: 'Result not found.' });
    }

    res.json(result);
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

module.exports = router;
