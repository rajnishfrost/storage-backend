const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
require('./config/env'); // .env switch + .env.<APP_ENV>

const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/users');
const roleRoutes = require('./routes/roles');
const fileRoutes = require('./routes/files');
const folderRoutes = require('./routes/folders');
const adminRoutes = require('./routes/admin');
const systemStorageRoutes = require('./routes/systemStorage');
const shareRoutes = require('./routes/shares');
const publicRoutes = require('./routes/public');
const trashRoutes = require('./routes/trash');
const { purgeExpired } = require('./utils/trash');

const app = express();

// Security middleware
// First-party origins only. Override with CORS_ORIGINS env (comma-separated) if needed.
const allowedOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',').map((o) => o.trim())
  : [
      'https://lackoff.com',
      'https://myhabits.lackoff.com',
      'https://storage.lackoff.com',
      'https://familytrees.lackoff.com',
      'https://rj.lackoff.com',
      'http://localhost:3000',
      'http://localhost:3001',
      'http://localhost:3002',
      'http://localhost:3003',
      'http://localhost:3004',
    ];
const corsOptions = {
  origin(origin, cb) {
    // allow non-browser callers (curl, server-to-server) that send no Origin
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    return cb(new Error(`CORS blocked: ${origin}`));
  },
  credentials: true,
};

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors(corsOptions));

// gzip JSON (folder listings of thousands of files shrink ~80% over the home
// uplink). Images, videos and other already-compressed types are skipped by
// compression's own filter, and so are byte-range (video) responses.
app.use(require('compression')({ threshold: 1024 }));
app.use(express.json({ limit: '50mb' })); // Increase JSON body limit
app.use(express.urlencoded({ extended: true, limit: '50mb' })); // Increase URL-encoded body limit

// Background media work waits while anyone is using the app (utils/activity.js).
app.use('/api', require('./utils/activity').trackActivity);

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/roles', roleRoutes);
app.use('/api/files', fileRoutes);
app.use('/api/folders', folderRoutes);
app.use('/api/admin/shares', require('./routes/adminShares'));
app.use('/api/admin', adminRoutes);
app.use('/api/system-storage', systemStorageRoutes);
app.use('/api/shares', shareRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/trash', trashRoutes);

// A week-long key for image/video URLs (utils/mediaKey.js).
app.get('/api/media-key', require('./middleware/validateExternalToken'), (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(require('./utils/mediaKey').issueMediaKey(req.user));
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'Cloud Storage API is running' });
});

// Database connection and server startup
const PORT = process.env.PORT || 5000;

const initializeApp = async () => {
  try {
    // Connect to MongoDB
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('MongoDB connected successfully');

    // Thumbnails ahead of time + video playback copies, in the background.
    // Set MEDIA_JOBS=off to disable (e.g. on a second dev copy).
    require('./utils/mediaJobs').startMediaJobs();

    // Create default roles if they don't exist
    const Role = require('./models/Role');

    const defaultRoles = [
      {
        name: 'super_admin',
        displayName: 'Super Admin',
        description: 'Full system access with all permissions',
        permissions: ['read_files', 'write_files', 'delete_files', 'manage_users', 'manage_roles', 'view_analytics', 'system_settings'],
        modules: ['user-management', 'ss-management', 'role-management'],
        isSystemRole: true
      },
      {
        name: 'admin',
        displayName: 'Admin',
        description: 'Administrative access with user management',
        permissions: ['read_files', 'write_files', 'delete_files', 'manage_users', 'view_analytics'],
        modules: ['user-management'],
        isSystemRole: true
      },
      {
        name: 'user',
        displayName: 'User',
        description: 'Standard user with basic file access',
        permissions: ['read_files', 'write_files', 'delete_files'],
        modules: [],
        isSystemRole: true
      }
    ];

    for (const roleData of defaultRoles) {
      const existingRole = await Role.findOne({ name: roleData.name });
      if (!existingRole) {
        await Role.create(roleData);
        console.log(`Created default role: ${roleData.displayName}`);
      }
    }

    // Migration: ensure existing system roles have modules field
    for (const roleData of defaultRoles) {
      await Role.updateOne(
        { name: roleData.name, $or: [{ modules: { $exists: false } }, { modules: { $size: 0 }, name: { $ne: 'user' } }] },
        { $set: { modules: roleData.modules } }
      );
    }

    // No Storage-only super admin: the one Lackoff super admin (lackoff.com/admin)
    // manages Storage too. Lackoff marks them on /api/auth/me, and
    // middleware/auth.js gives them full rights here.

    // Start server - bind to localhost only (reached via nginx reverse proxy)
    app.listen(PORT, '127.0.0.1', () => {
      console.log(`Server running on port ${PORT} (localhost only, behind nginx)`);
      console.log(`Local: http://localhost:${PORT}`);
    });

    // Delete anything that has been in Trash for more than 30 days:
    // once shortly after start-up, then every 6 hours.
    const runPurge = () =>
      purgeExpired()
        .then((n) => n && console.log(`[trash] Deleted ${n} expired item(s)`))
        .catch((err) => console.error('[trash] Purge failed:', err.message));
    setTimeout(runPurge, 60 * 1000);
    setInterval(runPurge, 6 * 60 * 60 * 1000);
  } catch (error) {
    console.error('Error initializing app:', error);
    process.exit(1);
  }
};

// Handle unhandled promise rejections
process.on('unhandledRejection', (err) => {
  console.error('Unhandled Rejection:', err);
  process.exit(1);
});

initializeApp();
