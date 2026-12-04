const mongoose = require('mongoose');

const attemptSchema = new mongoose.Schema({
  student: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  exam: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Exam',
    required: true
  },
  startedAt: {
    type: Date,
    required: true
  },
  expiresAt: {
    type: Date,
    required: true
  },
  attemptNumber: {
    type: Number,
    default: 1,
    min: 1
  },
  answers: [{
    questionId: mongoose.Schema.Types.ObjectId,
    selectedAnswer: Number
  }]
}, { timestamps: true });

// One active attempt per student per exam
attemptSchema.index({ student: 1, exam: 1 }, { unique: true });
attemptSchema.index({ expiresAt: 1 });

module.exports = mongoose.model('Attempt', attemptSchema);
