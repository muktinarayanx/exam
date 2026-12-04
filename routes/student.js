const express = require('express');
const Exam = require('../models/Exam');
const Result = require('../models/Result');
const User = require('../models/User');
const { authenticate, authorize } = require('../middleware/auth');
const { sendResultEmail } = require('../utils/mailer');

const router = express.Router();

// All routes require student role
router.use(authenticate, authorize('student'));

// Compute server-authoritative schedule state for an exam
function getExamScheduleState(exam, now = new Date(), graceMinutes = 0) {
  if (!exam.scheduledStart) {
    return { status: 'unscheduled', startTime: null, endTime: null };
  }

  const startTime = new Date(exam.scheduledStart);
  if (Number.isNaN(startTime.getTime())) {
    return { status: 'unscheduled', startTime: null, endTime: null };
  }

  const endTime = new Date(startTime.getTime() + (exam.duration + graceMinutes) * 60000);
  const nowMs = now.getTime();

  if (nowMs < startTime.getTime()) {
    return { status: 'scheduled', startTime, endTime };
  }
  if (nowMs > endTime.getTime()) {
    return { status: 'expired', startTime, endTime };
  }
  return { status: 'live', startTime, endTime };
}

// GET /api/student/exams — Get available and attempted exams for students
router.get('/exams', async (req, res) => {
  try {
    // Get all valid examiner IDs (only show exams from existing examiners)
    const validExaminers = await User.find({ role: 'examiner' }).select('_id');
    const validExaminerIds = validExaminers.map(e => e._id);

    // Get student's attempted exam results
    const results = await Result.find({ student: req.user._id }).select('exam _id');
    const attemptedMap = {};
    results.forEach(r => { attemptedMap[r.exam.toString()] = r._id.toString(); });
    const attemptedExamIds = results.map(r => r.exam);

    // Fetch active exams from valid examiners + any exams the student has attempted
    const exams = await Exam.find({
      $or: [
        { isActive: true, createdBy: { $in: validExaminerIds } },
        { _id: { $in: attemptedExamIds } }
      ]
    })
      .select('title description duration questions createdAt scheduledStart isActive')
      .sort({ createdAt: -1 });

    const now = new Date();

    const examsWithStatus = exams.map(exam => {
      // If exam is not active and not attempted, skip it
      if (!exam.isActive && !attemptedMap[exam._id.toString()]) {
        return null;
      }

      const schedule = getExamScheduleState(exam, now);

      return {
        _id: exam._id,
        title: exam.title,
        description: exam.description,
        duration: exam.duration,
        scheduledStart: schedule.startTime,
        questionCount: exam.questions.length,
        totalMarks: exam.questions.reduce((sum, q) => sum + (q.marks || 1), 0),
        createdAt: exam.createdAt,
        attempted: !!attemptedMap[exam._id.toString()],
        resultId: attemptedMap[exam._id.toString()] || null,
        status: attemptedMap[exam._id.toString()] ? 'attempted' : schedule.status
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

// GET /api/student/exams/:id — Get exam questions (without correct answers)
router.get('/exams/:id', async (req, res) => {
  try {
    const exam = await Exam.findOne({ _id: req.params.id, isActive: true });
    if (!exam) {
      return res.status(404).json({ message: 'Exam not found or not active.' });
    }

    // Enforce scheduled start time on the server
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

    // Check if already attempted
    const existingResult = await Result.findOne({ student: req.user._id, exam: exam._id });
    if (existingResult) {
      return res.status(400).json({ message: 'You have already attempted this exam.' });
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
      serverTime: now.toISOString(),
      questions: sanitizedQuestions
    });
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// POST /api/student/exams/:id/submit — Submit exam answers
router.post('/exams/:id/submit', async (req, res) => {
  console.log(`📝 Submit request from: ${req.user?.email} for exam: ${req.params.id}`);
  try {
    const studentAnswers = req.body.answers || []; // [{ questionId, selectedAnswer }]

    const exam = await Exam.findOne({ _id: req.params.id, isActive: true });
    if (!exam) {
      console.log(`❌ Exam not found or not active: ${req.params.id}`);
      return res.status(404).json({ message: 'Exam not found or not active.' });
    }

    // Enforce scheduled window for submission (5 min grace period after end)
    const now = new Date();
    const schedule = getExamScheduleState(exam, now, 5);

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
      return res.status(403).json({ message: 'Exam submission window has expired.' });
    }

    // Check if already attempted
    const existingResult = await Result.findOne({ student: req.user._id, exam: exam._id });
    if (existingResult) {
      console.log(`⚠️ Duplicate submission attempt by ${req.user.email} for exam ${exam.title}`);
      return res.status(400).json({ message: 'You have already attempted this exam.' });
    }

    // Grade the exam
    let score = 0;
    let totalMarks = 0;

    if (!exam.questions || exam.questions.length === 0) {
      return res.status(400).json({ message: 'This exam has no questions.' });
    }

    exam.questions.forEach(question => {
      const studentAnswer = studentAnswers.find(a => a.questionId === question._id.toString());
      totalMarks += (question.marks || 1);

      if (studentAnswer && studentAnswer.selectedAnswer === question.correctAnswer) {
        score += (question.marks || 1);
      }
    });

    const percentage = totalMarks > 0 ? Math.round((score / totalMarks) * 100) : 0;
    const passed = percentage >= 40;

    const result = await Result.create({
      student: req.user._id,
      exam: exam._id,
      answers: studentAnswers,
      score,
      totalMarks,
      percentage,
      passed
    });

    console.log(`✅ Exam submitted: ${req.user.email} scored ${score}/${totalMarks} (${percentage}%) on "${exam.title}"`);

    // Send email in background (non-blocking so result shows instantly)
    console.log(`📧 Sending result email to: ${req.user.email} (${req.user.name})`);
    sendResultEmail(
      req.user.email,
      req.user.name,
      exam.title,
      score,
      totalMarks,
      percentage,
      passed
    ).then(sent => {
      if (sent) console.log(`✅ Email sent to ${req.user.email}`);
      else console.error(`❌ Email send returned false for: ${req.user.email}`);
    }).catch(err => console.error(`❌ Email send failed for ${req.user.email}:`, err.message));

    res.json({
      message: 'Exam submitted successfully! Results will be emailed to you shortly.',
      result: {
        score,
        totalMarks,
        percentage,
        passed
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
    const results = await Result.find({ student: req.user._id })
      .populate('exam', 'title description duration')
      .sort({ createdAt: -1 });

    res.json(results);
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// GET /api/student/results/:id — Get detailed result
router.get('/results/:id', async (req, res) => {
  try {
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
