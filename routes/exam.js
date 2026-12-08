const express = require('express');
const Exam = require('../models/Exam');
const Result = require('../models/Result');
const Attempt = require('../models/Attempt');
const { authenticate, authorize } = require('../middleware/auth');
const { finalizeExpiredAttempts } = require('../utils/examSubmission');

const router = express.Router();

// All routes require examiner role
router.use(authenticate, authorize('examiner'));

// Validate exam payload and parse scheduledStart
function validateExamPayload({ title, description, duration, questions, scheduledStart, maxAttempts, negativeMarking }) {
  if (!title || !duration || !scheduledStart || !questions || questions.length === 0) {
    return { error: 'Title, duration, scheduled start time, and at least one question are required.' };
  }

  const parsedStart = new Date(scheduledStart);
  if (Number.isNaN(parsedStart.getTime())) {
    return { error: 'Invalid scheduled start time.' };
  }

  const parsedMaxAttempts = maxAttempts === undefined || maxAttempts === '' || maxAttempts === null
    ? 1
    : Number(maxAttempts);
  if (!Number.isInteger(parsedMaxAttempts) || parsedMaxAttempts < 1) {
    return { error: 'Allowed attempts must be a whole number of at least 1.' };
  }

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!q.questionText || !q.options || q.options.length !== 4 || q.correctAnswer === undefined) {
      return { error: `Question ${i + 1} is invalid. Needs text, 4 options, and a correct answer.` };
    }
  }

  return {
    data: {
      title,
      description: description || '',
      duration,
      scheduledStart: parsedStart,
      maxAttempts: parsedMaxAttempts,
      negativeMarking: Boolean(negativeMarking),
      questions
    }
  };
}

// POST /api/exams — Create a new exam
router.post('/', async (req, res) => {
  try {
    const validation = validateExamPayload(req.body);
    if (validation.error) {
      return res.status(400).json({ message: validation.error });
    }

    const exam = await Exam.create({
      ...validation.data,
      windowStart: validation.data.scheduledStart,
      createdBy: req.user._id
    });

    res.status(201).json({ message: 'Exam created successfully!', exam });
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// GET /api/exams — Get all exams by this examiner
router.get('/', async (req, res) => {
  try {
    const exams = await Exam.find({ createdBy: req.user._id })
      .select('-questions.correctAnswer')
      .sort({ createdAt: -1 });

    res.json(exams);
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// GET /api/exams/:id — Get exam details (with correct answers for examiner)
router.get('/:id', async (req, res) => {
  try {
    const exam = await Exam.findOne({ _id: req.params.id, createdBy: req.user._id });
    if (!exam) {
      return res.status(404).json({ message: 'Exam not found.' });
    }
    res.json(exam);
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// GET /api/exams/:id/results — Get all results for an exam
router.get('/:id/results', async (req, res) => {
  try {
    const exam = await Exam.findOne({ _id: req.params.id, createdBy: req.user._id });
    if (!exam) {
      return res.status(404).json({ message: 'Exam not found.' });
    }

    await finalizeExpiredAttempts({ exam: req.params.id });

    const results = await Result.find({ exam: req.params.id })
      .populate('student', 'name email')
      .sort({ percentage: -1, createdAt: -1 });

    res.json({
      exam: {
        title: exam.title,
        id: exam._id,
        maxAttempts: exam.maxAttempts || 1,
        negativeMarking: !!exam.negativeMarking
      },
      results
    });
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// PUT /api/exams/:id — Update an existing exam
router.put('/:id', async (req, res) => {
  try {
    const exam = await Exam.findOne({ _id: req.params.id, createdBy: req.user._id });
    if (!exam) {
      return res.status(404).json({ message: 'Exam not found.' });
    }

    const validation = validateExamPayload(req.body);
    if (validation.error) {
      return res.status(400).json({ message: validation.error });
    }

    await finalizeExpiredAttempts({ exam: exam._id });

    const now = new Date();
    const startMs = validation.data.scheduledStart.getTime();
    const isFutureStart = startMs > now.getTime();

    if (isFutureStart) {
      // Clear any stale in-progress attempts from an earlier run so they cannot auto-submit before the new start time
      await Attempt.deleteMany({ exam: exam._id });
    }

    // Renew the 4-hour exam window from now when editing an already-started/expired exam,
    // or from the scheduled start time if edited to a future start time.
    const renewedWindowStart = isFutureStart ? validation.data.scheduledStart : now;

    Object.assign(exam, validation.data, { windowStart: renewedWindowStart });
    await exam.save();

    res.json({
      message: isFutureStart
        ? 'Exam updated! It will start at the scheduled time and remain open for 4 hours.'
        : 'Exam updated and 4-hour window renewed!',
      exam
    });
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// PUT /api/exams/:id/toggle — Toggle exam active status
router.put('/:id/toggle', async (req, res) => {
  try {
    const exam = await Exam.findOne({ _id: req.params.id, createdBy: req.user._id });
    if (!exam) {
      return res.status(404).json({ message: 'Exam not found.' });
    }

    if (!exam.isActive && !exam.scheduledStart) {
      return res.status(400).json({
        message: 'Please edit this exam to set a scheduled start time before activating it.'
      });
    }

    exam.isActive = !exam.isActive;
    await exam.save({ validateModifiedOnly: true });

    res.json({ message: `Exam ${exam.isActive ? 'activated' : 'deactivated'}.`, isActive: exam.isActive });
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

// DELETE /api/exams/:id — Delete an exam
router.delete('/:id', async (req, res) => {
  try {
    const exam = await Exam.findOneAndDelete({ _id: req.params.id, createdBy: req.user._id });
    if (!exam) {
      return res.status(404).json({ message: 'Exam not found.' });
    }

    // Also delete all results and active attempts for this exam
    await Result.deleteMany({ exam: req.params.id });
    await Attempt.deleteMany({ exam: req.params.id });

    res.json({ message: 'Exam deleted successfully.' });
  } catch (err) {
    res.status(500).json({ message: 'Server error.', error: err.message });
  }
});

module.exports = router;
