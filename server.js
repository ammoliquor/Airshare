const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const QRCode = require('qrcode');
const archiver = require('archiver');
const { exec } = require('child_process');
const net = require('net');

// Helper to instantiate zip archive across archiver versions (v7 vs v8+)
function createZipArchive(options) {
  if (typeof archiver === 'function') {
    return archiver('zip', options);
  }
  if (archiver && archiver.ZipArchive) {
    return new archiver.ZipArchive(options);
  }
  throw new Error('Unsupported archiver module structure');
}

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({
  server,
  // Same Host/Origin rules as HTTP: other websites must not read or push the clipboard.
  verifyClient: ({ req }) => isAllowedHost(req.headers.host) && isSameOrigin(req.headers.origin, req.headers.host)
});

const PORT = Number(process.env.PORT) || 3000;
const CONFIG_FILE = path.join(__dirname, 'config.json');
const SHARED_FILES_MANIFEST = path.join(__dirname, 'shared_files.json');
// Incoming files are held here until the user saves them to the chosen PC folder.
const STAGING_DIR = path.resolve(path.join(__dirname, 'uploads'));

// Default download folder is the PC's native Downloads folder
function getDefaultDownloadDir() {
  const homeDownloads = path.join(os.homedir(), 'Downloads');
  if (fs.existsSync(homeDownloads)) {
    return homeDownloads;
  }
  return path.join(__dirname, 'uploads');
}

const DEFAULT_DOWNLOAD_DIR = getDefaultDownloadDir();

// Windows paths are case-insensitive: "C:\\...\\Xender" and "c:\\...\\xender" are the same folder.
// Comparing them with === made the Shared Files list vanish depending on how AirShare was launched.
function samePath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

// Make a client-supplied file name safe to write on Windows: no path parts, no characters
// Windows forbids (a ':' would silently write into a hidden NTFS alternate data stream),
// no reserved device names (CON, NUL, COM1...), no trailing dots/spaces.
function sanitizeFilename(name) {
  let clean = String(name || '').split(/[\\/]/).pop();
  clean = clean.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim();
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(clean)) clean = '_' + clean;
  if (!clean || clean === '.' || clean === '..') clean = 'file';
  // Keep names well under the Windows path limit, preserving the extension.
  if (clean.length > 180) {
    const ext = path.extname(clean).slice(0, 20);
    clean = clean.slice(0, 180 - ext.length) + ext;
  }
  return clean;
}

// Names handed out to uploads that are still being written, so two simultaneous
// uploads with the same name cannot both pick (and overwrite) the same file.
const reservedNames = new Set();

// Return a name that does not exist in dir yet: "name.ext", "name (1).ext", ...
function uniqueName(dir, name, useReservations = false) {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let finalName = name;
  let counter = 1;
  const taken = (n) => fs.existsSync(path.join(dir, n)) ||
    (useReservations && reservedNames.has(path.join(dir, n).toLowerCase()));
  while (taken(finalName)) {
    finalName = `${base} (${counter})${ext}`;
    counter++;
  }
  return finalName;
}

// Helper to ensure a directory exists synchronously
function ensureDirSync(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

// Load configuration or fall back to default
function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
      const data = JSON.parse(raw);
      if (data.downloadDir && typeof data.downloadDir === 'string') {
        const resolved = path.resolve(data.downloadDir.trim());
        const oldUploadsDir = path.resolve(path.join(__dirname, 'uploads'));
        // If config was still pointing to old project ./uploads folder, migrate to user's PC Downloads
        if (samePath(resolved, oldUploadsDir)) {
          ensureDirSync(DEFAULT_DOWNLOAD_DIR);
          return { downloadDir: DEFAULT_DOWNLOAD_DIR };
        }
        ensureDirSync(resolved);
        return { downloadDir: resolved };
      }
    }
  } catch (err) {
    console.warn('Could not read config.json, using default downloads directory:', err.message);
  }
  ensureDirSync(DEFAULT_DOWNLOAD_DIR);
  return { downloadDir: DEFAULT_DOWNLOAD_DIR };
}

let appConfig = loadConfig();

function getUploadsDir() {
  return appConfig.downloadDir;
}

function setUploadsDir(newPath) {
  const resolved = path.resolve(newPath.trim().replace(/^"|"$/g, ''));
  ensureDirSync(resolved);

  // Check write access by creating and deleting a temporary test file
  const testFile = path.join(resolved, `.airshare_write_test_${Date.now()}`);
  fs.writeFileSync(testFile, 'test');
  fs.unlinkSync(testFile);

  appConfig.downloadDir = resolved;
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(appConfig, null, 2), 'utf8');
  return resolved;
}

function resetUploadsDir() {
  ensureDirSync(DEFAULT_DOWNLOAD_DIR);
  appConfig.downloadDir = DEFAULT_DOWNLOAD_DIR;
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(appConfig, null, 2), 'utf8');
  return DEFAULT_DOWNLOAD_DIR;
}

// ==========================================
// SHARED FILES TRACKING
// Only files transferred via AirShare appear in the shared list.
// Existing files in the PC folder are NEVER exposed or deleted!
// ==========================================
function loadSharedFiles() {
  try {
    if (fs.existsSync(SHARED_FILES_MANIFEST)) {
      const data = JSON.parse(fs.readFileSync(SHARED_FILES_MANIFEST, 'utf8'));
      if (Array.isArray(data)) {
        // Entries from older versions pointed at user folders; only staged files are tracked now.
        return data.filter(item => item.folder && samePath(item.folder, STAGING_DIR));
      }
    }
  } catch (err) {
    console.warn('Could not read shared_files.json:', err.message);
  }
  return [];
}

function saveSharedFiles(files) {
  try {
    fs.writeFileSync(SHARED_FILES_MANIFEST, JSON.stringify(files, null, 2), 'utf8');
  } catch (err) {
    console.error('Error saving shared_files.json:', err);
  }
}

let sharedFilesList = loadSharedFiles();

// Drop list entries for a folder (files on disk are untouched). Used when switching
// folders so the Shared Files list only shows files sent after the switch.
function forgetSharedFilesIn(folder) {
  const target = path.resolve(folder);
  sharedFilesList = sharedFilesList.filter(
    (item) => !samePath(item.folder || target, target)
  );
  saveSharedFiles(sharedFilesList);
}

function registerSharedFile(filename, size, folder) {
  const targetFolder = path.resolve(folder || STAGING_DIR);
  // Remove existing entry if re-uploaded
  sharedFilesList = sharedFilesList.filter(
    (item) => !(item.name === filename && samePath(item.folder || targetFolder, targetFolder))
  );

  const entry = {
    name: filename,
    size: size,
    createdAt: new Date().toISOString(),
    folder: targetFolder
  };

  sharedFilesList.unshift(entry);
  saveSharedFiles(sharedFilesList);
  return entry;
}

function unregisterSharedFile(filename, folder) {
  const targetFolder = path.resolve(folder || STAGING_DIR);
  sharedFilesList = sharedFilesList.filter(
    (item) => !(item.name === filename && samePath(item.folder || targetFolder, targetFolder))
  );
  saveSharedFiles(sharedFilesList);
}

function getActiveSharedFiles() {
  const currentDir = path.resolve(STAGING_DIR);
  const active = [];
  let modified = false;

  for (const item of sharedFilesList) {
    const itemFolder = path.resolve(item.folder || currentDir);
    // Only return items belonging to current download directory
    if (samePath(itemFolder, currentDir)) {
      const filePath = path.join(currentDir, item.name);
      if (fs.existsSync(filePath)) {
        try {
          const stats = fs.statSync(filePath);
          if (stats.isFile()) {
            active.push({
              name: item.name,
              size: stats.size,
              createdAt: item.createdAt || stats.mtime,
              url: `/uploads/${encodeURIComponent(item.name)}`,
              folder: currentDir
            });
            continue;
          }
        } catch (e) {}
      }
      // File no longer exists on disk, mark for pruning
      modified = true;
    }
  }

  if (modified) {
    sharedFilesList = sharedFilesList.filter(item => {
      const itemFolder = path.resolve(item.folder || currentDir);
      if (samePath(itemFolder, currentDir)) {
        return fs.existsSync(path.join(currentDir, item.name));
      }
      return true;
    });
    saveSharedFiles(sharedFilesList);
  }

  return active;
}

// Block DNS-rebinding and cross-site requests. AirShare is only ever reached by IP address
// or "localhost", so any other Host means a foreign domain resolving to this PC. And any
// request carrying an Origin from a different site (e.g. a hidden form on a web page open
// on the PC) is rejected, so other websites cannot drive the PC-only endpoints.
function isAllowedHost(hostHeader) {
  if (!hostHeader) return false;
  let hostname;
  try { hostname = new URL(`http://${hostHeader}`).hostname; } catch { return false; }
  hostname = hostname.replace(/^\[|\]$/g, '');
  return hostname === 'localhost' || net.isIP(hostname) !== 0;
}

function isSameOrigin(originHeader, hostHeader) {
  if (!originHeader) return true; // non-browser clients and same-origin GETs send none
  try {
    return new URL(originHeader).host === hostHeader;
  } catch {
    return false;
  }
}

app.use((req, res, next) => {
  if (!isAllowedHost(req.headers.host)) {
    return res.status(403).json({ error: 'Forbidden host' });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !isSameOrigin(req.headers.origin, req.headers.host)) {
    return res.status(403).json({ error: 'Cross-site request blocked' });
  }
  next();
});

// Middleware
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ limit: '100mb', extended: true }));

// Restrict PC-administration endpoints to requests originating from this machine.
// Uses the raw socket address (not req.ip / X-Forwarded-For) so it cannot be spoofed.
function localOnly(req, res, next) {
  const addr = req.socket.remoteAddress;
  if (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1') {
    return next();
  }
  res.status(403).json({ error: 'This action is only available from the PC running AirShare' });
}

// Dynamically serve ONLY files that were transferred via AirShare
app.use('/uploads', (req, res) => {
  // decodeURIComponent (not decodeURI) so names containing # , & + ; etc. resolve correctly.
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(req.path);
  } catch {
    return res.status(400).send('Malformed file link');
  }
  const safeFilename = path.basename(decodedPath);
  const currentDir = path.resolve(STAGING_DIR);

  // Security check: only allow serving files explicitly registered in AirShare!
  const activeFiles = getActiveSharedFiles();
  const isShared = activeFiles.some(f => f.name === safeFilename);

  if (!isShared) {
    return res.status(404).send('File not found or not shared');
  }

  const filePath = path.join(currentDir, safeFilename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).send('File not found');
  }

  res.sendFile(filePath, (err) => {
    if (err && !res.headersSent) {
      res.status(500).send('Error streaming file');
    }
  });
});

// Store clipboard content in memory
let sharedClipboard = '';

// Multer dynamic storage configuration
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = STAGING_DIR;
    ensureDirSync(dir);
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const name = uniqueName(STAGING_DIR, sanitizeFilename(file.originalname), true);
    const key = path.join(STAGING_DIR, name).toLowerCase();
    reservedNames.add(key);
    (req.reservedNames = req.reservedNames || []).push(key);
    cb(null, name);
  }
});

// defParamCharset utf8: browsers send file names as UTF-8; multer's default (latin1)
// turns "Café 🎵" into "CafÃ© ðµ".
const upload = multer({ storage, defParamCharset: 'utf8' });

function releaseReservations(req, res, next) {
  res.on('close', () => {
    (req.reservedNames || []).forEach((key) => reservedNames.delete(key));
  });
  next();
}

// Find local IPv4 address
function getLocalIPAddress() {
  const interfaces = os.networkInterfaces();
  // Virtual adapters (WSL/Hyper-V "vEthernet", VMs, Docker, VPNs) are unreachable from a phone.
  const isVirtual = (name) => /vethernet|virtualbox|vmware|hyper-v|wsl|docker|vpn|tailscale|zerotier|hamachi|loopback/i.test(name);
  for (const name of Object.keys(interfaces)) {
    if (isVirtual(name)) continue;
    for (const iface of interfaces[name]) {
      // Skip internal (loopback) and non-IPv4 addresses
      if (iface.family === 'IPv4' && !iface.internal) {
        // Prefer Wi-Fi or Ethernet interfaces
        if (name.toLowerCase().includes('wi-fi') || name.toLowerCase().includes('ethernet') || name.toLowerCase().includes('wlan') || name.toLowerCase().includes('lan')) {
          return iface.address;
        }
      }
    }
  }
  // Fallback to first non-internal IPv4 if no Wi-Fi/Ethernet matches explicitly
  // (real adapters first, virtual ones only as a last resort).
  const names = Object.keys(interfaces).sort((a, b) => isVirtual(a) - isVirtual(b));
  for (const name of names) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}

const localIP = getLocalIPAddress();
const serverURL = `http://${localIP}:${PORT}`;

// Pre-generate and cache QR code Data URL for instant delivery on connection
let cachedQrDataURL = '';
QRCode.toDataURL(serverURL, { margin: 1, width: 250 }, (err, url) => {
  if (!err) cachedQrDataURL = url;
});

// Serve index.html with pre-injected initial state (0ms roundtrip instant rendering)
app.get('/', (req, res) => {
  const indexPath = path.join(__dirname, 'public', 'index.html');
  fs.readFile(indexPath, 'utf8', (err, html) => {
    if (err) {
      return res.status(500).send('Error loading AirShare interface');
    }

    const activeFiles = getActiveSharedFiles();
    const sorted = activeFiles.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const initialData = {
      files: sorted,
      clipboard: sharedClipboard,
      downloadDir: getUploadsDir(),
      defaultDir: DEFAULT_DOWNLOAD_DIR,
      isDefault: samePath(getUploadsDir(), DEFAULT_DOWNLOAD_DIR),
      serverURL: serverURL,
      qrDataURL: cachedQrDataURL
    };

    // Escape "<" (and JS line separators) so clipboard text or file names can never close
    // the <script> tag, and use a replacer function so "$&"-style text is inserted literally.
    const json = JSON.stringify(initialData)
      .replace(/</g, '\\u003c')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
    const injection = `<script>window.__INITIAL_DATA__ = ${json};</script>`;
    const modifiedHtml = html.replace('</head>', () => `${injection}\n</head>`);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(modifiedHtml);
  });
});

// Serve static assets with fast caching
app.use(express.static(path.join(__dirname, 'public'), {
  index: false // Prevent serving raw index.html without hydration data
}));

// WebSocket connection handling
const clients = new Set();

wss.on('connection', (ws) => {
  clients.add(ws);
  
  const sendInit = (qrUrl) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'init',
        data: {
          clipboard: sharedClipboard,
          serverURL: serverURL,
          qrDataURL: qrUrl || '',
          downloadDir: getUploadsDir(),
          defaultDir: DEFAULT_DOWNLOAD_DIR,
          isDefault: samePath(getUploadsDir(), DEFAULT_DOWNLOAD_DIR)
        }
      }));
    }
  };

  if (cachedQrDataURL) {
    sendInit(cachedQrDataURL);
  } else {
    QRCode.toDataURL(serverURL, { margin: 1, width: 250 }, (err, qrDataURL) => {
      if (!err) cachedQrDataURL = qrDataURL;
      sendInit(err ? '' : qrDataURL);
    });
  }

  ws.on('message', (message) => {
    try {
      const parsed = JSON.parse(message);
      
      // Broadcast events (upload progress, clipboard updates, new file alerts) to other clients
      if (parsed.type === 'progress' || parsed.type === 'clipboard_update' || parsed.type === 'transfer_start' || parsed.type === 'transfer_complete') {
        if (parsed.type === 'clipboard_update') {
          if (typeof parsed.text !== 'string') return; // ignore malformed updates
          sharedClipboard = parsed.text;
        }
        
        const msgStr = JSON.stringify(parsed);
        clients.forEach((client) => {
          if (client !== ws && client.readyState === WebSocket.OPEN) {
            client.send(msgStr);
          }
        });
      }
    } catch (e) {
      console.error('Error parsing WebSocket message:', e);
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
  });
});

// Broadcast helper for HTTP endpoints
function broadcast(data) {
  const msgStr = JSON.stringify(data);
  clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msgStr);
    }
  });
}

// REST API endpoints

// Get list of shared files (only files transferred via AirShare!)
app.get('/api/files', (req, res) => {
  const activeFiles = getActiveSharedFiles();
  const sorted = activeFiles.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json(sorted);
});

// Download all files as a single ZIP archive (only includes shared files!)
app.get('/api/files/download-all', (req, res) => {
  const currentDir = path.resolve(STAGING_DIR);
  const activeFiles = getActiveSharedFiles();

  if (activeFiles.length === 0) {
    return res.status(404).send('No files available to download');
  }

  const dateStr = new Date().toISOString().slice(0, 10);
  const zipFilename = `AirShare_${dateStr}.zip`;

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);

  const archive = createZipArchive({
    zlib: { level: 1 } // Fast compression optimized for local Wi-Fi transfer speeds
  });

  archive.on('error', (archErr) => {
    console.error('Archiver error:', archErr);
    if (!res.headersSent) {
      res.status(500).send('Error creating ZIP archive');
    } else {
      res.destroy(archErr); // end the download as failed instead of leaving it hanging
    }
  });

  req.on('close', () => {
    archive.abort();
  });

  archive.pipe(res);

  for (const fileItem of activeFiles) {
    const filePath = path.join(currentDir, fileItem.name);
    if (fs.existsSync(filePath)) {
      archive.file(filePath, { name: fileItem.name });
    }
  }

  archive.finalize();
});

// Upload endpoint
app.post('/api/upload', releaseReservations, upload.array('files'), (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: 'No files uploaded' });
  }

  const currentDir = path.resolve(STAGING_DIR);
  const uploadedFiles = req.files.map(file => {
    registerSharedFile(file.filename, file.size, currentDir);
    return {
      name: file.filename,
      size: file.size,
      createdAt: new Date(),
      url: `/uploads/${encodeURIComponent(file.filename)}`
    };
  });

  // Broadcast to all clients that new files have been uploaded
  broadcast({
    type: 'files_uploaded',
    files: uploadedFiles
  });

  res.json({ success: true, files: uploadedFiles });
});

// Add local file by path endpoint
app.post('/api/add-by-path', localOnly, (req, res) => {
  let { filepath } = req.body || {};
  if (!filepath || typeof filepath !== 'string') {
    return res.status(400).json({ error: 'Filepath is required' });
  }

  // Clean the path (remove leading/trailing quotes)
  filepath = filepath.trim().replace(/^"|"$/g, '');

  if (!fs.existsSync(filepath)) {
    return res.status(404).json({ error: 'File not found on local machine' });
  }

  try {
    const stats = fs.statSync(filepath);
    if (!stats.isFile()) {
      return res.status(400).json({ error: 'Specified path is a directory, not a file' });
    }

    const currentDir = path.resolve(STAGING_DIR);
    ensureDirSync(currentDir);
    const finalName = uniqueName(currentDir, sanitizeFilename(path.basename(filepath)), true);
    const finalDestination = path.join(currentDir, finalName);

    // Copy the file to download folder
    fs.copyFileSync(filepath, finalDestination);

    const statsNew = fs.statSync(finalDestination);
    registerSharedFile(finalName, statsNew.size, currentDir);
    const newFile = {
      name: finalName,
      size: statsNew.size,
      createdAt: statsNew.mtime,
      url: `/uploads/${encodeURIComponent(finalName)}`
    };

    // Broadcast update
    broadcast({
      type: 'files_uploaded',
      files: [newFile]
    });

    res.json({ success: true, file: newFile });
  } catch (err) {
    console.error('Error importing file by path:', err);
    res.status(500).json({ error: 'Failed to copy file: ' + err.message });
  }
});

// Delete specific file endpoint
app.delete('/api/files/:filename', (req, res) => {
  const filename = path.basename(req.params.filename);
  const currentDir = path.resolve(STAGING_DIR);
  const filePath = path.join(currentDir, filename);

  unregisterSharedFile(filename, currentDir);
  
  if (fs.existsSync(filePath)) {
    fs.unlink(filePath, (err) => {
      if (err) {
        return res.status(500).json({ error: 'Failed to delete file' });
      }
      broadcast({ type: 'file_deleted', filename });
      res.json({ success: true });
    });
  } else {
    broadcast({ type: 'file_deleted', filename });
    res.json({ success: true });
  }
});

// Clear shared files endpoint: empties the Shared Files list and discards the held
// (unsaved) copies. Files already saved to a PC folder are never touched.
app.post('/api/files/clear', (req, res) => {
  const activeFiles = getActiveSharedFiles();

  activeFiles.forEach((file) => {
    try {
      fs.unlinkSync(path.join(STAGING_DIR, file.name));
    } catch (err) {
      console.warn(`Could not remove held file ${file.name}:`, err.message);
    }
  });

  forgetSharedFilesIn(STAGING_DIR);

  broadcast({
    type: 'files_uploaded',
    files: []
  });

  res.json({ success: true, count: activeFiles.length });
});

// Save held files into the currently selected PC folder (PC only).
// Body: { name } to save one file, or { all: true } to save every shared file.
app.post('/api/files/save', localOnly, (req, res) => {
  const { name, all } = req.body || {};
  const active = getActiveSharedFiles();
  const targets = all ? active : active.filter(f => f.name === name);

  if (targets.length === 0) {
    return res.status(404).json({ error: 'File not found in Shared Files' });
  }

  const destDir = path.resolve(getUploadsDir());
  const saved = [];
  try {
    ensureDirSync(destDir);
    for (const file of targets) {
      const finalName = uniqueName(destDir, file.name);
      const dest = path.join(destDir, finalName);
      fs.copyFileSync(path.join(STAGING_DIR, file.name), dest);
      saved.push({ name: file.name, savedAs: finalName });
    }
    res.json({ success: true, folder: destDir, saved });
  } catch (err) {
    console.error('Error saving files to folder:', err);
    res.status(500).json({ error: 'Failed to save: ' + err.message, saved });
  }
});

// Configuration API endpoints (PC Download folder settings)
app.get('/api/config', (req, res) => {
  res.json({
    downloadDir: getUploadsDir(),
    defaultDir: DEFAULT_DOWNLOAD_DIR,
    isDefault: samePath(getUploadsDir(), DEFAULT_DOWNLOAD_DIR)
  });
});

app.post('/api/config', localOnly, (req, res) => {
  const { downloadDir } = req.body || {};
  if (!downloadDir || typeof downloadDir !== 'string' || downloadDir.trim() === '') {
    return res.status(400).json({ error: 'Folder path is required' });
  }

  try {
    const updated = setUploadsDir(downloadDir);
    broadcast({
      type: 'config_update',
      downloadDir: updated,
      defaultDir: DEFAULT_DOWNLOAD_DIR,
      isDefault: samePath(updated, DEFAULT_DOWNLOAD_DIR)
    });
    // Also broadcast files_uploaded so file lists refresh on all connected devices
    broadcast({
      type: 'files_uploaded',
      files: []
    });
    res.json({
      success: true,
      downloadDir: updated,
      isDefault: samePath(updated, DEFAULT_DOWNLOAD_DIR)
    });
  } catch (err) {
    console.error('Failed to change download folder:', err);
    res.status(400).json({ error: 'Invalid or inaccessible directory: ' + err.message });
  }
});

app.post('/api/config/reset', localOnly, (req, res) => {
  try {
    const updated = resetUploadsDir();
    broadcast({
      type: 'config_update',
      downloadDir: updated,
      defaultDir: DEFAULT_DOWNLOAD_DIR,
      isDefault: true
    });
    broadcast({
      type: 'files_uploaded',
      files: []
    });
    res.json({
      success: true,
      downloadDir: updated,
      isDefault: true
    });
  } catch (err) {
    console.error('Failed to reset download folder:', err);
    res.status(500).json({ error: 'Failed to reset directory: ' + err.message });
  }
});

// Windows Folder Browser Dialog endpoint
app.post('/api/config/browse-folder', localOnly, (req, res) => {
  if (os.platform() !== 'win32') {
    return res.status(400).json({ error: 'Folder browser dialog is only supported on Windows' });
  }

  const current = getUploadsDir().replace(/'/g, "''");
  const psScript = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$dialog.Description = 'Select AirShare Download / Storage Folder'",
    `$dialog.SelectedPath = '${current}'`,
    '$dialog.ShowNewFolderButton = $true',
    'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {',
    '  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '  Write-Output $dialog.SelectedPath',
    '}'
  ].join('\n');

  const b64 = Buffer.from(psScript, 'utf16le').toString('base64');
  exec(`powershell -NoProfile -EncodedCommand ${b64}`, { encoding: 'utf8' }, (err, stdout) => {
    if (err) {
      console.warn('Folder picker dialog closed with notice:', err.message);
      return res.json({ cancelled: true });
    }
    const selected = stdout ? stdout.trim() : '';
    if (!selected) {
      return res.json({ cancelled: true });
    }
    res.json({ success: true, selectedPath: selected });
  });
});

// Clipboard endpoints
app.get('/api/clipboard', (req, res) => {
  res.json({ text: sharedClipboard });
});

app.post('/api/clipboard', (req, res) => {
  const { text } = req.body || {};
  sharedClipboard = typeof text === 'string' ? text : '';
  broadcast({
    type: 'clipboard_update',
    text: sharedClipboard
  });
  res.json({ success: true });
});

// Open local folder endpoint (reveals active download folder in Explorer)
app.post('/api/open-folder', localOnly, (req, res) => {
  const currentDir = getUploadsDir();
  const winPath = currentDir.replace(/\//g, '\\');
  exec(`explorer.exe "${winPath}"`, (err) => {
    if (err) {
      console.warn('explorer.exe exited with code/warning:', err.message);
    }
    res.json({ success: true, path: currentDir });
  });
});

// Errors thrown by routes or middleware (e.g. a failed upload) come back as JSON the app can
// show, never as an HTML stack trace. Multer removes partially written files on error.
app.use((err, req, res, next) => {
  console.error('Request error:', err.message);
  if (res.headersSent) return res.destroy(err);
  const status = err.status || err.statusCode || (err.name === 'MulterError' ? 400 : 500);
  res.status(status).json({ error: err.message || 'Unexpected server error' });
});

// Handle server errors (e.g. EADDRINUSE)
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n[ERROR] Port ${PORT} is already in use by another process.`);
    console.error(`Please close any existing AirShare or node instances using port ${PORT} and try again.\n`);
  } else {
    console.error('\n[ERROR] Server error:', err.message, '\n');
  }
  process.exit(1);
});

// Start Server
server.listen(PORT, () => {
  console.clear();
  console.log('===================================================');
  console.log('       🚀 LOCAL HIGH-SPEED FILE TRANSFER 🚀        ');
  console.log('===================================================');
  console.log(`\nServer Running on PC!`);
  console.log(`Local Access:    http://localhost:${PORT}`);
  console.log(`Network Access:  ${serverURL}`);
  console.log(`Download Folder: ${getUploadsDir()}`);
  console.log('\nScan this QR code with your phone (on same Wi-Fi) to connect:');
  
  QRCode.toString(serverURL, { type: 'terminal', small: true }, (err, qr) => {
    if (err) {
      console.log('Could not generate QR code in terminal:', err.message);
    } else {
      console.log(qr);
    }
    console.log('===================================================');
    console.log('Press Ctrl+C to stop the server.');
  });

  // Automatically open browser on PC (AIRSHARE_NO_BROWSER=1 skips this, e.g. for tests)
  if (!process.env.AIRSHARE_NO_BROWSER) {
    exec(`start http://localhost:${PORT}`);
  }
});
