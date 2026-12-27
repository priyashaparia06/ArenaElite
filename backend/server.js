const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
require('dotenv').config();

const app = express();

const allowedOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: allowedOrigins.length
      ? (origin, cb) => {
          if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
          return cb(new Error('Not allowed by CORS'));
        }
      : true,
    credentials: true,
  })
);
app.use(express.json());

// Cache Mongoose connection across serverless invocations
let cachedPromise = global._mongoosePromise;
async function connectDB() {
  if (mongoose.connection.readyState === 1) return mongoose.connection;
  if (!cachedPromise) {
    const uri = (process.env.MONGO_URI || '').trim();
    if (!uri) throw new Error('MONGO_URI is not configured');
    cachedPromise = mongoose
      .connect(uri, {
        serverSelectionTimeoutMS: 10000,
      })
      .catch((err) => {
        cachedPromise = null;
        global._mongoosePromise = null;
        throw err;
      });
    global._mongoosePromise = cachedPromise;
  }
  await cachedPromise;

  // Optional one-time seeding only when explicitly enabled
  if (process.env.AUTO_SEED === 'true' && !global._seededOnce) {
    global._seededOnce = true;
    try {
      const seedDatabase = require('./seed');
      const setupAllSports = require('./setup_all_sports_matches');
      const User = require('./models/User');
      const Match = require('./models/Match');
      const userCount = await User.countDocuments();
      if (userCount === 0) {
        console.log('Empty database detected. Auto-seeding...');
        await seedDatabase();
      }
      const matchCount = await Match.countDocuments();
      if (matchCount === 0) {
        console.log('No matches detected. Auto-seeding multi-sport live matches...');
        await setupAllSports();
      }
    } catch (e) {
      console.warn('Auto-seed check failed:', e.message);
    }
  }

  return mongoose.connection;
}

// Ensure DB is ready before hitting API/public routes
app.use(async (req, res, next) => {
  if (req.path === '/api/health') return next();
  try {
    await connectDB();
    next();
  } catch (err) {
    console.error('MongoDB connection error:', err.message);
    res.status(500).json({ message: 'Database connection failed' });
  }
});

// API Routes
app.use('/api/auth', require('./routes/authRoutes'));
app.use('/api/teams', require('./routes/teamRoutes'));
app.use('/api/admin', require('./routes/adminRoutes'));
app.use('/api/tournaments', require('./routes/tournamentRoutes'));
app.use('/api/matches', require('./routes/matchRoutes'));

// Public convenience endpoints for active sports and venues
app.get('/api/public/sports', async (req, res) => {
  try {
    const SportCategory = require('./models/SportCategory');
    const sports = await SportCategory.find({ isActive: true }).sort({ name: 1 });
    res.json(sports);
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch sports', error: err.message });
  }
});

app.get('/api/public/venues', async (req, res) => {
  try {
    const Venue = require('./models/Venue');
    const { district, sport } = req.query;
    const filter = { isActive: true };
    if (district) filter.district = new RegExp(district, 'i');
    if (sport) filter.supportedSports = sport.toUpperCase();
    const venues = await Venue.find(filter).sort({ district: 1, name: 1 });
    res.json(venues);
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch venues', error: err.message });
  }
});

// Health check
app.get('/api/health', async (req, res) => {
  let dbState = mongoose.connection.readyState;
  let dbError = null;
  try {
    await connectDB();
    dbState = mongoose.connection.readyState;
  } catch (err) {
    dbError = err.message;
  }
  res.json({
    status: 'ok',
    service: 'Arena Elite Backend',
    dbConnected: dbState === 1,
    ...(dbError ? { dbError } : {}),
    timestamp: new Date(),
  });
});

// Local development server only
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 5000;
  connectDB()
    .then(() => {
      console.log('MongoDB Connected via Mongoose');
      app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
    })
    .catch((err) => console.error('MongoDB connection error:', err));
}

module.exports = app;