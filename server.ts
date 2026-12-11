import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import {
  MoodleEvisaClient,
  ProfileRestrictionError,
  type UploadFileInput,
} from './src/server/moodleClient.ts';
import { buildPythonPackageZip, getPythonPackageFiles } from './src/server/pythonExporter.ts';
import { redactSensitiveText, sanitizeFilename, validateMoodleHost } from './src/server/security.ts';
import { telegramBot } from './src/server/telegramBot.ts';
import {
  CODE_COMPARISON,
  ENDPOINT_REFERENCE,
  normalizeImportedDiagnostic,
  VERIFIED_EVISA_BASELINE,
  type DiagnosticReport,
} from './src/server/verifiedBaseline.ts';

const PORT = 3000;

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 100 * 1024 * 1024,
      files: 20,
    },
  });

  let activeDiagnostic: DiagnosticReport = VERIFIED_EVISA_BASELINE;

  // Baseline + verified research endpoints
  app.get('/api/research', (_req, res) => {
    res.json({
      diagnostic: activeDiagnostic,
      comparison: CODE_COMPARISON,
      endpoints: ENDPOINT_REFERENCE,
    });
  });

  // Live read-only diagnostic probe
  app.post('/api/diagnose/live', async (req, res) => {
    const { host, username, password, proxyUrl } = req.body || {};
    if (!username || !password) {
      res.status(400).json({ error: 'Se requieren usuario y contraseña para el sondeo de solo lectura.' });
      return;
    }

    let client: MoodleEvisaClient | null = null;
    try {
      client = new MoodleEvisaClient({
        host: host || 'https://aula.uclv.edu.cu/',
        username: String(username),
        password: String(password),
        proxyUrl: proxyUrl ? String(proxyUrl) : undefined,
      });
      const report = await client.diagnoseReadOnly();
      activeDiagnostic = report;
      res.json({ diagnostic: report });
    } catch (err: any) {
      const safeErr = redactSensitiveText(err?.message || 'Error ejecutando diagnóstico en vivo.', [
        String(password),
      ]);
      res.status(400).json({ error: safeErr });
    } finally {
      if (client?.loggedIn) {
        await client.logout();
      }
    }
  });

  // Import sanitized JSON from diagnostico_fase1.py
  app.post('/api/diagnose/import', (req, res) => {
    try {
      const normalized = normalizeImportedDiagnostic(req.body?.report ?? req.body);
      activeDiagnostic = normalized;
      res.json({ diagnostic: normalized });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'No se pudo procesar el JSON importado.' });
    }
  });

  app.post('/api/diagnose/reset', (_req, res) => {
    activeDiagnostic = VERIFIED_EVISA_BASELINE;
    res.json({ diagnostic: activeDiagnostic });
  });

  const uploadProgressMap = new Map<
    string,
    {
      phase: string;
      fileName: string;
      partIndex: number;
      totalParts: number;
      loaded: number;
      total: number;
      done: boolean;
    }
  >();

  app.get('/api/upload/progress/:id', (req, res) => {
    const entry = uploadProgressMap.get(String(req.params.id || ''));
    res.json(
      entry || {
        phase: 'waiting',
        fileName: '',
        partIndex: 0,
        totalParts: 0,
        loaded: 0,
        total: 0,
        done: false,
      }
    );
  });

  // Real authorized upload endpoint (Calendar single-event bundle or Profile adaptive)
  app.post('/api/upload', upload.array('files', 20), async (req, res) => {
    const {
      host,
      username,
      password,
      proxyUrl,
      target,
      eventName,
      eventDescription,
      autoFallbackToCalendar,
      uploadId,
    } = req.body || {};

    const trackId = typeof uploadId === 'string' && uploadId.trim() ? uploadId.trim() : '';
    const uploadedFiles = (req.files as Express.Multer.File[]) || [];
    if (!username || !password) {
      res.status(400).json({ error: 'Debes indicar usuario y contraseña de Moodle.' });
      return;
    }
    if (!uploadedFiles.length) {
      res.status(400).json({ error: 'Selecciona al menos un archivo para subir.' });
      return;
    }

    const inputs: UploadFileInput[] = uploadedFiles.map((f) => ({
      name: sanitizeFilename(f.originalname),
      buffer: f.buffer,
      mimeType: f.mimetype,
    }));

    const onProgress = trackId
      ? (info: {
          phase: 'upload' | 'download';
          fileName: string;
          partIndex: number;
          totalParts: number;
          loaded: number;
          total: number;
        }) => {
          uploadProgressMap.set(trackId, {
            phase: info.phase,
            fileName: info.fileName,
            partIndex: info.partIndex,
            totalParts: info.totalParts,
            loaded: info.loaded,
            total: info.total,
            done: false,
          });
        }
      : undefined;

    if (trackId) {
      uploadProgressMap.set(trackId, {
        phase: 'login',
        fileName: inputs[0].name,
        partIndex: 1,
        totalParts: inputs.length,
        loaded: 0,
        total: inputs[0].buffer.length,
        done: false,
      });
    }

    let client: MoodleEvisaClient | null = null;
    try {
      client = new MoodleEvisaClient({
        host: host || 'https://aula.uclv.edu.cu/',
        username: String(username),
        password: String(password),
        proxyUrl: proxyUrl ? String(proxyUrl) : undefined,
      });
      await client.login();

      const result =
        target === 'perfil'
          ? await client.uploadProfileFiles(inputs, {
              autoFallbackToCalendar: autoFallbackToCalendar !== 'false',
              eventName: eventName ? String(eventName) : undefined,
              onProgress,
            })
          : await client.uploadCalendarBundle(inputs, {
              eventName: eventName ? String(eventName) : undefined,
              eventDescription: eventDescription ? String(eventDescription) : undefined,
              onProgress,
            });

      if (trackId) {
        uploadProgressMap.set(trackId, {
          phase: 'done',
          fileName: inputs[inputs.length - 1].name,
          partIndex: inputs.length,
          totalParts: inputs.length,
          loaded: 1,
          total: 1,
          done: true,
        });
        setTimeout(() => uploadProgressMap.delete(trackId), 15000);
      }

      res.json({ result });
    } catch (err: any) {
      if (trackId) uploadProgressMap.delete(trackId);
      const status = err instanceof ProfileRestrictionError ? 422 : 400;
      const safeErr = redactSensitiveText(err?.message || 'Error ejecutando la subida en Moodle.', [
        String(password),
      ]);
      res.status(status).json({ error: safeErr });
    } finally {
      if (client?.loggedIn) {
        await client.logout();
      }
    }
  });

  // Authenticated streaming file download helper (since login/token.php is disabled on EVISA)
  app.post('/api/download-proxy', async (req, res) => {
    const { host, username, password, proxyUrl, fileUrl } = req.body || {};
    if (!username || !password || !fileUrl) {
      res.status(400).json({ error: 'Faltan parámetros requeridos para la descarga autenticada.' });
      return;
    }

    let client: MoodleEvisaClient | null = null;
    try {
      const normalizedHost = validateMoodleHost(host || 'https://aula.uclv.edu.cu/');
      client = new MoodleEvisaClient({
        host: normalizedHost,
        username: String(username),
        password: String(password),
        proxyUrl: proxyUrl ? String(proxyUrl) : undefined,
      });
      const file = await client.downloadAuthenticatedStream(String(fileUrl));
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`);
      if (file.contentLength > 0) {
        res.setHeader('Content-Length', String(file.contentLength));
      }

      await new Promise<void>((resolve, reject) => {
        file.stream.on('error', reject);
        res.on('close', resolve);
        file.stream.on('end', resolve);
        file.stream.pipe(res);
      });
    } catch (err: any) {
      const safeErr = redactSensitiveText(err?.message || 'No se pudo descargar el archivo.', [
        String(password),
      ]);
      if (!res.headersSent) {
        res.status(400).json({ error: safeErr });
      }
    } finally {
      if (client?.loggedIn) {
        await client.logout();
      }
    }
  });

  // Telegram Bot control API
  app.get('/api/bot/status', (_req, res) => {
    res.json(telegramBot.getStatus());
  });

  app.post('/api/bot/config', (req, res) => {
    try {
      telegramBot.updateConfig(req.body || {});
      res.json(telegramBot.getStatus());
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Configuración inválida.' });
    }
  });

  app.post('/api/bot/start', async (_req, res) => {
    try {
      await telegramBot.start();
      res.json(telegramBot.getStatus());
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'No se pudo iniciar el bot.' });
    }
  });

  app.post('/api/bot/stop', (_req, res) => {
    telegramBot.stop();
    res.json(telegramBot.getStatus());
  });

  app.post('/api/bot/clear-logs', (_req, res) => {
    telegramBot.clearLogs();
    res.json(telegramBot.getStatus());
  });

  // Python corrected package export
  app.get('/api/python/files', (_req, res) => {
    res.json({ files: getPythonPackageFiles() });
  });

  app.get('/api/python/download.zip', async (_req, res) => {
    try {
      const zipBuffer = await buildPythonPackageZip();
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="evisa_telegram_bot_corregido.zip"');
      res.send(zipBuffer);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Error generando archivo ZIP.' });
    }
  });

  // Ensure API errors (including multer file limits) return JSON
  app.use('/api', (err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = err?.code === 'LIMIT_FILE_SIZE' || err?.code === 'LIMIT_FILE_COUNT' ? 413 : 400;
    const message =
      err?.code === 'LIMIT_FILE_SIZE'
        ? 'El archivo supera el límite máximo permitido por carga (100 MB en consola web).'
        : err?.message || 'Error procesando la solicitud.';
    res.status(status).json({ error: message });
  });

  // Vite dev middleware or static dist serving
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build not found');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`EVISA Moodle & Telegram Bot server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
