const mongoose = require('mongoose');
const Result = require('../models/Result');

const connectDB = async () => {
  try {
    const conn = await mongoose.connect(process.env.MONGODB_URI);
    console.log(`✅ MongoDB Atlas connected: ${conn.connection.host}`);

    // Backfill legacy results and sync indexes so multi-attempt unique index replaces old (student, exam) index
    try {
      await Result.updateMany(
        { attemptNumber: { $exists: false } },
        { $set: { attemptNumber: 1 } }
      );
      await Result.syncIndexes();
    } catch (idxErr) {
      console.warn(`⚠️ Result index sync warning: ${idxErr.message}`);
    }
  } catch (err) {
    console.error(`❌ MongoDB connection error: ${err.message}`);
  }
};

module.exports = connectDB;
