import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import {
  getOrCreateUser,
  getUserFiles,
  upsertUserFile,
  deleteUserFiles,
  createAuditLog,
  getUserAuditLogs,
} from './src/db/users.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  // Same-origin API; no cross-origin access by default.
  app.use(express.json({ limit: '10mb' }));

  // Sync user and fetch vault files
  app.get('/api/vault/files', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const email = req.user!.email || 'user@skvault.io';
      const userRecord = await getOrCreateUser(uid, email);
      const files = await getUserFiles(userRecord.id);
      res.json({ user: userRecord, files });
    } catch (error: any) {
      console.error('Failed to fetch vault files:', error);
      res.status(500).json({ error: 'Failed to fetch vault files' });
    }
  });

  // Upsert a vault file
  app.post('/api/vault/files', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const email = req.user!.email || 'user@skvault.io';
      const userRecord = await getOrCreateUser(uid, email);
      const body = req.body;
      const fields = ['id', 'name', 'size', 'date', 'category', 'retention', 'retentionColor', 'icon'];
      if (!body || fields.some(k => typeof body[k] !== 'string' || body[k].length > 1024 || !body[k].length) ||
          !Number.isSafeInteger(body.sizeBytes) || body.sizeBytes < 0 ||
          !Number.isSafeInteger(body.timestamp) || body.timestamp < 0 ||
          (body.thumb !== null && (typeof body.thumb !== 'string' || body.thumb.length > 2000000)) ||
          ['checksum', 'mimeType'].some(k => body[k] != null && (typeof body[k] !== 'string' || body[k].length > 1024))) {
        return res.status(400).json({ error: 'Invalid file metadata' });
      }
      const file = await upsertUserFile(userRecord.id, body);
      await createAuditLog(userRecord.id, 'FILE_PRESERVED', `Preserved file ${req.body.name}`);
      res.json({ file });
    } catch (error: any) {
      console.error('Failed to save vault file:', error);
      res.status(500).json({ error: 'Failed to save vault file' });
    }
  });

  // Bulk delete vault files
  app.delete('/api/vault/files', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const email = req.user!.email || 'user@skvault.io';
      const userRecord = await getOrCreateUser(uid, email);
      const { fileIds } = req.body;
      if (!Array.isArray(fileIds) || fileIds.length > 100 || fileIds.some(id => typeof id !== 'string' || !id.length || id.length > 1024)) return res.status(400).json({ error: 'Invalid file IDs' });
      if (fileIds.length > 0) {
        await deleteUserFiles(userRecord.id, fileIds);
        await createAuditLog(
          userRecord.id,
          'BULK_DELETE',
          `Deleted ${fileIds.length} item(s) from vault`
        );
      }
      res.json({ success: true });
    } catch (error: any) {
      console.error('Failed to delete vault files:', error);
      res.status(500).json({ error: 'Failed to delete vault files' });
    }
  });

  // Fetch audit logs
  app.get('/api/vault/audit', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const email = req.user!.email || 'user@skvault.io';
      const userRecord = await getOrCreateUser(uid, email);
      const logs = await getUserAuditLogs(userRecord.id);
      res.json({ logs });
    } catch (error: any) {
      console.error('Failed to load audit logs:', error);
      res.status(500).json({ error: 'Failed to load audit logs' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
