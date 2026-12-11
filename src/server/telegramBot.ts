import crypto from 'node:crypto';
import axios from 'axios';
import {
  MoodleEvisaClient,
  ProfileRestrictionError,
  type CalendarUploadResult,
  type ProfileUploadResult,
  type UploadFileInput,
} from './moodleClient.ts';
import {
  redactSensitiveText,
  sanitizeFilename,
  validateMoodleHost,
  validateProxyUrl,
} from './security.ts';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function renderProgressText(
  title: string,
  fileName: string,
  loaded: number,
  total: number,
  startedAtMs: number
): string {
  const elapsed = Math.max(0.05, (Date.now() - startedAtMs) / 1000);
  const speed = Math.round(loaded / elapsed);
  let stats = `${formatBytes(loaded)} · ${formatBytes(speed)}/s`;
  if (total > 0) {
    const pct = Math.min(100, Math.round((loaded * 100) / total));
    const filled = Math.round((pct / 100) * 12);
    const bar = '█'.repeat(filled) + '░'.repeat(12 - filled);
    stats = `[${bar}] ${pct}% · ${formatBytes(loaded)} / ${formatBytes(total)} · ${formatBytes(speed)}/s`;
  }
  return `${title}\nArchivo: ${fileName}\n${stats}`;
}

export interface BotActivityEntry {
  id: string;
  timestamp: string;
  chatId: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

export interface BotPublicConfig {
  defaultHost: string;
  defaultProxy: string;
  defaultMode: 'calendar' | 'perfil';
  autoFallbackToCalendar: boolean;
  allowedChatIds: string[];
  allowAllChats: boolean;
}

interface PendingBatchItem {
  fileId: string;
  fileName: string;
  mimeType?: string;
}

interface ChatSessionState {
  host: string;
  proxyUrl?: string;
  mode: 'calendar' | 'perfil';
  username?: string;
  client?: MoodleEvisaClient;
  batchEventName?: string;
  pendingBatch: PendingBatchItem[];
}

export class TelegramBotEngine {
  private botToken: string = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  private botUsername: string | null = null;
  private running = false;
  private pollingAbort: AbortController | null = null;
  private updateOffset = 0;
  private lastError: string | null = null;

  private config: BotPublicConfig = {
    defaultHost: process.env.AULA_HOST || 'https://aula.uclv.edu.cu/',
    defaultProxy: '',
    defaultMode: 'calendar',
    autoFallbackToCalendar: true,
    allowedChatIds: [],
    allowAllChats: false,
  };

  private readonly chatSessions = new Map<string, ChatSessionState>();
  private readonly downloadLinks = new Map<string, string>();
  private readonly logs: BotActivityEntry[] = [];

  private registerDownloadLink(url: string): string {
    const id = crypto.randomBytes(5).toString('hex');
    this.downloadLinks.set(id, url);
    if (this.downloadLinks.size > 500) {
      const oldest = this.downloadLinks.keys().next().value;
      if (oldest) this.downloadLinks.delete(oldest);
    }
    return id;
  }

  private addLog(chatId: string, level: BotActivityEntry['level'], message: string, secrets: string[] = []) {
    const cleanMsg = redactSensitiveText(message, [this.botToken, ...secrets]);
    this.logs.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      chatId,
      level,
      message: cleanMsg,
    });
    if (this.logs.length > 100) {
      this.logs.length = 100;
    }
  }

  public getStatus() {
    return {
      hasToken: Boolean(this.botToken),
      running: this.running,
      botUsername: this.botUsername,
      lastError: this.lastError,
      config: { ...this.config },
      activeMoodleSessions: Array.from(this.chatSessions.values()).filter((s) => s.client?.loggedIn).length,
      logs: [...this.logs],
    };
  }

  public clearLogs() {
    this.logs.length = 0;
  }

  public updateConfig(patch: {
    botToken?: string;
    clearToken?: boolean;
    defaultHost?: string;
    defaultProxy?: string;
    defaultMode?: 'calendar' | 'perfil';
    autoFallbackToCalendar?: boolean;
    allowedChatIds?: string[];
    allowAllChats?: boolean;
  }) {
    if (patch.clearToken) {
      if (this.running) {
        this.stop();
      }
      this.botToken = '';
      this.botUsername = null;
    } else if (typeof patch.botToken === 'string' && patch.botToken.trim()) {
      this.botToken = patch.botToken.trim();
      this.botUsername = null;
    }

    if (typeof patch.defaultHost === 'string' && patch.defaultHost.trim()) {
      this.config.defaultHost = validateMoodleHost(patch.defaultHost);
    }
    if (typeof patch.defaultProxy === 'string') {
      this.config.defaultProxy = validateProxyUrl(patch.defaultProxy) || '';
    }
    if (patch.defaultMode === 'calendar' || patch.defaultMode === 'perfil') {
      this.config.defaultMode = patch.defaultMode;
    }
    if (typeof patch.autoFallbackToCalendar === 'boolean') {
      this.config.autoFallbackToCalendar = patch.autoFallbackToCalendar;
    }
    if (Array.isArray(patch.allowedChatIds)) {
      this.config.allowedChatIds = patch.allowedChatIds
        .map((id) => String(id).trim())
        .filter((id) => /^-?\d+$/.test(id));
    }
    if (typeof patch.allowAllChats === 'boolean') {
      this.config.allowAllChats = patch.allowAllChats;
    }

    this.addLog('system', 'info', 'Configuración del bot actualizada.');
  }

  private async tgCall<T = any>(
    method: string,
    payload?: Record<string, any>,
    signal?: AbortSignal
  ): Promise<T> {
    if (!this.botToken) {
      throw new Error('No hay token de Telegram configurado.');
    }
    const url = `https://api.telegram.org/bot${this.botToken}/${method}`;
    const res = await axios.post(url, payload || {}, {
      timeout: method === 'getUpdates' ? 35000 : 20000,
      signal,
      validateStatus: () => true,
    });
    if (!res.data?.ok) {
      const desc = res.data?.description || `Error HTTP ${res.status} en Telegram API`;
      throw new Error(redactSensitiveText(desc, [this.botToken]));
    }
    return res.data.result as T;
  }

  public async start(): Promise<void> {
    if (this.running) return;
    if (!this.botToken) {
      throw new Error('Configura primero el token de Telegram (TELEGRAM_BOT_TOKEN o desde el panel).');
    }

    this.lastError = null;
    const me = await this.tgCall<{ username?: string; first_name?: string }>('getMe');
    this.botUsername = me.username || me.first_name || 'Bot';
    this.running = true;
    this.pollingAbort = new AbortController();
    this.addLog('system', 'success', `Bot @${this.botUsername} iniciado en modo polling.`);

    void this.pollLoop(this.pollingAbort.signal);
  }

  public stop(): void {
    this.running = false;
    if (this.pollingAbort) {
      this.pollingAbort.abort();
      this.pollingAbort = null;
    }
    for (const session of this.chatSessions.values()) {
      if (session.client?.loggedIn) {
        void session.client.logout();
      }
    }
    this.chatSessions.clear();
    this.addLog('system', 'info', 'Bot detenido y sesiones Moodle cerradas.');
  }

  private async pollLoop(signal: AbortSignal) {
    while (this.running && !signal.aborted) {
      try {
        const updates = await this.tgCall<any[]>(
          'getUpdates',
          {
            offset: this.updateOffset,
            timeout: 25,
            allowed_updates: ['message', 'callback_query'],
          },
          signal
        );

        for (const upd of updates) {
          this.updateOffset = Math.max(this.updateOffset, Number(upd.update_id) + 1);
          if (upd.message) {
            await this.handleMessage(upd.message).catch((err) => {
              const chatId = String(upd.message?.chat?.id || 'unknown');
              this.addLog(chatId, 'error', err?.message || 'Error procesando mensaje.');
            });
          } else if (upd.callback_query) {
            await this.handleCallbackQuery(upd.callback_query).catch((err) => {
              const chatId = String(upd.callback_query?.message?.chat?.id || 'unknown');
              this.addLog(chatId, 'error', err?.message || 'Error procesando botón.');
            });
          }
        }
      } catch (err: any) {
        if (signal.aborted || err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED') {
          break;
        }
        const msg = redactSensitiveText(err?.message || 'Error en polling de Telegram', [this.botToken]);
        this.lastError = msg;
        this.addLog('system', 'error', msg);
        await new Promise((resolve) => setTimeout(resolve, 4000));
      }
    }
  }

  private isChatAuthorized(chatId: string): boolean {
    if (this.config.allowAllChats) return true;
    return this.config.allowedChatIds.includes(chatId);
  }

  private getOrCreateSession(chatId: string): ChatSessionState {
    let existing = this.chatSessions.get(chatId);
    if (!existing) {
      existing = {
        host: this.config.defaultHost,
        proxyUrl: this.config.defaultProxy || undefined,
        mode: this.config.defaultMode,
        pendingBatch: [],
      };
      this.chatSessions.set(chatId, existing);
    }
    return existing;
  }

  private async sendText(
    chatId: string,
    text: string,
    replyMarkup?: Record<string, any>
  ): Promise<number> {
    const res = await this.tgCall<{ message_id: number }>('sendMessage', {
      chat_id: chatId,
      text: redactSensitiveText(text, [this.botToken]),
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    return res.message_id;
  }

  private async editText(
    chatId: string,
    messageId: number,
    text: string,
    replyMarkup?: Record<string, any>
  ): Promise<void> {
    await this.tgCall('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: redactSensitiveText(text, [this.botToken]),
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    }).catch(() => {});
  }

  private createProgressUpdater(chatId: string, messageId: number) {
    let lastTs = 0;
    let lastText = '';
    let inFlight = false;
    let closed = false;

    return {
      close: () => {
        closed = true;
      },
      push: (text: string, force = false) => {
        if (closed || text === lastText) return;
        const now = Date.now();
        if (!force && (now - lastTs < 1800 || inFlight)) return;
        lastTs = now;
        lastText = text;
        inFlight = true;
        void this.editText(chatId, messageId, text).finally(() => {
          inFlight = false;
        });
      },
    };
  }

  private async sendDocumentWithProgress(
    chatId: string,
    fileName: string,
    buffer: Buffer,
    contentType: string,
    caption: string,
    onProgress: (loaded: number, total: number) => void
  ): Promise<void> {
    const boundary = `----TgBotDoc${crypto.randomBytes(12).toString('hex')}`;
    const safeName = sanitizeFilename(fileName).replace(/"/g, '_');
    const prefix = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${safeName}"\r\nContent-Type: ${contentType || 'application/octet-stream'}\r\n\r\n`,
      'utf-8'
    );
    const suffix = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8');
    const body = Buffer.concat([prefix, buffer, suffix]);
    const url = `https://api.telegram.org/bot${this.botToken}/sendDocument`;
    const res = await axios.post(url, body, {
      timeout: 300000,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(body.length),
      },
      validateStatus: () => true,
      onUploadProgress: (evt) => {
        onProgress(Math.min(evt.loaded, buffer.length), buffer.length);
      },
    });
    if (!res.data?.ok) {
      const desc = res.data?.description || `Error HTTP ${res.status} enviando documento.`;
      throw new Error(redactSensitiveText(desc, [this.botToken]));
    }
  }

  private async downloadTelegramFile(
    fileId: string,
    fallbackName: string,
    onProgress?: (loaded: number, total: number, fileName: string) => void
  ): Promise<UploadFileInput> {
    const fileMeta = await this.tgCall<{ file_path?: string; file_size?: number }>('getFile', {
      file_id: fileId,
    });
    if (!fileMeta.file_path) {
      throw new Error('Telegram no devolvió la ruta del archivo.');
    }
    const safeName = sanitizeFilename(fallbackName || fileMeta.file_path.split('/').pop() || 'archivo');
    const totalExpected = Number(fileMeta.file_size || 0);
    const url = `https://api.telegram.org/file/bot${this.botToken}/${fileMeta.file_path}`;
    const res = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: 180000,
      onDownloadProgress: onProgress
        ? (evt) => {
            onProgress(evt.loaded, evt.total || totalExpected, safeName);
          }
        : undefined,
    });
    return {
      name: safeName,
      buffer: Buffer.from(res.data),
    };
  }

  private buildUploadResponse(result: ProfileUploadResult | CalendarUploadResult): {
    text: string;
    replyMarkup: Record<string, any>;
  } {
    const inline_keyboard = result.files.slice(0, 8).map((f) => [
      {
        text: `⬇️ Descargar ${f.name.slice(0, 28)}`,
        callback_data: `dl:${this.registerDownloadLink(f.persistentUrl)}`,
      },
    ]);

    if (result.target === 'perfil') {
      const f = result.files[0];
      return {
        text: [
          'Subida completada en Perfil (EVISA)',
          result.notice,
          `Archivo: ${f.name}`,
          `Perfil: ${result.profileUrl}`,
          `Recurso: ${f.persistentUrl}`,
          '',
          'Pulsa el botón o usa /descargar <url> para bajar con sesión autenticada.',
        ].join('\n'),
        replyMarkup: { inline_keyboard },
      };
    }

    const lines = [
      `Evento único publicado en Calendario (ID ${result.eventId})`,
      result.routedFromProfile && result.notice ? `Aviso: ${result.notice}` : null,
      `Evento: ${result.eventName}`,
      `URL del evento: ${result.eventUrl}`,
      `Archivos agrupados (${result.files.length}):`,
      ...result.files.map((f, idx) => `${idx + 1}. ${f.name}\n   ${f.persistentUrl}`),
      '',
      'Pulsa un botón o pega cualquier enlace de EVISA (/descargar <url>) para bajar con sesión autenticada.',
    ].filter(Boolean);

    return {
      text: lines.join('\n'),
      replyMarkup: { inline_keyboard },
    };
  }

  private async processMoodleDownload(chatId: string, fileUrl: string, session: ChatSessionState) {
    if (!session.client || !session.client.loggedIn) {
      await this.sendText(chatId, 'Primero inicia sesión en Moodle con: /login usuario contraseña');
      return;
    }

    const msgId = await this.sendText(chatId, 'Iniciando sesión/descarga autenticada desde EVISA...');
    const updater = this.createProgressUpdater(chatId, msgId);
    const dlStart = Date.now();

    try {
      const downloaded = await session.client.downloadAuthenticatedFile(
        fileUrl,
        (loaded, total, fileName) => {
          updater.push(
            renderProgressText('1/2 Descargando desde EVISA (sesión autenticada)...', fileName, loaded, total, dlStart),
            total > 0 && loaded >= total
          );
        }
      );

      if (downloaded.buffer.length > 50 * 1024 * 1024) {
        updater.close();
        await this.editText(
          chatId,
          msgId,
          `Descargado desde EVISA (${formatBytes(downloaded.buffer.length)}), supera el límite de 50 MB de Bot API estándar. Usa el bot Python en PluggedHost con API_ID/API_HASH para hasta 2 GB.`
        );
        return;
      }

      const upStart = Date.now();
      await this.sendDocumentWithProgress(
        chatId,
        downloaded.fileName,
        downloaded.buffer,
        downloaded.contentType,
        `Descargado desde EVISA: ${downloaded.fileName} (${formatBytes(downloaded.buffer.length)})`,
        (loaded, total) => {
          updater.push(
            renderProgressText('2/2 Enviando archivo a Telegram...', downloaded.fileName, loaded, total, upStart),
            total > 0 && loaded >= total
          );
        }
      );

      updater.close();
      await this.editText(
        chatId,
        msgId,
        `Descarga completada: ${downloaded.fileName} (${formatBytes(downloaded.buffer.length)})`
      );
      this.addLog(chatId, 'success', `Descarga autenticada enviada a Telegram: ${downloaded.fileName}`);
    } catch (err: any) {
      updater.close();
      const errMsg = err?.message || 'Error descargando desde EVISA.';
      this.addLog(chatId, 'error', errMsg);
      await this.editText(chatId, msgId, `Error descargando desde EVISA: ${errMsg}`);
    }
  }

  private async handleCallbackQuery(query: any) {
    const chatId = String(query.message?.chat?.id || '');
    const data = String(query.data || '');
    if (!chatId) return;

    if (!this.isChatAuthorized(chatId)) {
      await this.tgCall('answerCallbackQuery', {
        callback_query_id: query.id,
        text: 'No autorizado.',
        show_alert: true,
      }).catch(() => {});
      return;
    }

    if (data.startsWith('dl:')) {
      const sid = data.slice(3);
      const url = this.downloadLinks.get(sid);
      if (!url) {
        await this.tgCall('answerCallbackQuery', {
          callback_query_id: query.id,
          text: 'Enlace expirado. Usa /descargar <url>.',
          show_alert: true,
        }).catch(() => {});
        return;
      }
      await this.tgCall('answerCallbackQuery', {
        callback_query_id: query.id,
        text: 'Iniciando descarga autenticada...',
      }).catch(() => {});
      const session = this.getOrCreateSession(chatId);
      await this.processMoodleDownload(chatId, url, session);
    }
  }

  private async handleMessage(msg: any) {
    const chatId = String(msg.chat?.id || '');
    if (!chatId) return;

    if (!this.isChatAuthorized(chatId)) {
      this.addLog(chatId, 'warning', `Mensaje bloqueado de chat no autorizado (${chatId}).`);
      await this.sendText(
        chatId,
        `Acceso no autorizado. Añade tu Chat ID (${chatId}) en la lista de permitidos desde la consola.`
      );
      return;
    }

    const session = this.getOrCreateSession(chatId);
    const text = typeof msg.text === 'string' ? msg.text.trim() : '';

    if (text.startsWith('/')) {
      await this.handleCommand(chatId, msg.message_id, text, session);
      return;
    }

    // Check if user pasted a Moodle EVISA link directly
    const urlMatch = text.match(/https?:\/\/aula\.uclv\.edu\.cu\/[^\s<>"']+/i);
    if (urlMatch && !msg.document && !msg.photo && !msg.video && !msg.audio) {
      await this.processMoodleDownload(chatId, urlMatch[0], session);
      return;
    }

    // Check incoming media/document
    let fileId: string | undefined;
    let fileName = 'archivo';
    let fileSize = 0;

    if (msg.document) {
      fileId = msg.document.file_id;
      fileName = msg.document.file_name || 'documento';
      fileSize = Number(msg.document.file_size || 0);
    } else if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      const largest = msg.photo[msg.photo.length - 1];
      fileId = largest.file_id;
      fileName = `imagen_${msg.message_id}.jpg`;
      fileSize = Number(largest.file_size || 0);
    } else if (msg.video) {
      fileId = msg.video.file_id;
      fileName = msg.video.file_name || `video_${msg.message_id}.mp4`;
      fileSize = Number(msg.video.file_size || 0);
    } else if (msg.audio) {
      fileId = msg.audio.file_id;
      fileName = msg.audio.file_name || `audio_${msg.message_id}.mp3`;
      fileSize = Number(msg.audio.file_size || 0);
    }

    if (!fileId) {
      await this.sendText(chatId, 'Envía un archivo, un enlace de aula.uclv.edu.cu o usa /help.');
      return;
    }

    if (!session.client || !session.client.loggedIn) {
      await this.sendText(chatId, 'Primero inicia sesión con: /login usuario contraseña');
      return;
    }

    // Telegram Bot API standard download cap is 20 MB
    if (fileSize > 20 * 1024 * 1024) {
      await this.sendText(
        chatId,
        'Telegram Bot API limita la descarga estándar a 20 MB por archivo. Usa el bot Python de PluggedHost con API_ID/API_HASH para subir hasta 2 GB o divide en partes.'
      );
      return;
    }

    if (session.batchEventName) {
      session.pendingBatch.push({
        fileId,
        fileName: sanitizeFilename(fileName),
      });
      this.addLog(
        chatId,
        'info',
        `Archivo "${sanitizeFilename(fileName)}" añadido al lote "${session.batchEventName}" (${session.pendingBatch.length} en cola).`
      );
      await this.sendText(
        chatId,
        `Parte ${session.pendingBatch.length} agregada al lote "${session.batchEventName}": ${sanitizeFilename(fileName)}.\nEnvía más archivos o usa /publish para crear un único evento con todos.`
      );
      return;
    }

    const safeFileName = sanitizeFilename(fileName);
    const statusMsgId = await this.sendText(chatId, `1/2 Descargando de Telegram: ${safeFileName}...`);
    const updater = this.createProgressUpdater(chatId, statusMsgId);

    try {
      const dlStart = Date.now();
      const fileInput = await this.downloadTelegramFile(fileId, fileName, (loaded, total, name) => {
        updater.push(
          renderProgressText('1/2 Descargando de Telegram...', name, loaded, total, dlStart),
          total > 0 && loaded >= total
        );
      });

      const upStart = Date.now();
      const onUploadProgress = (info: { fileName: string; partIndex: number; totalParts: number; loaded: number; total: number }) => {
        updater.push(
          renderProgressText(
            info.totalParts > 1 ? `2/2 Subiendo a EVISA (${info.partIndex}/${info.totalParts})...` : '2/2 Subiendo a EVISA...',
            info.fileName,
            info.loaded,
            info.total,
            upStart
          ),
          info.total > 0 && info.loaded >= info.total
        );
      };

      let result: ProfileUploadResult | CalendarUploadResult;
      if (session.mode === 'perfil') {
        result = await session.client.uploadProfileFiles([fileInput], {
          autoFallbackToCalendar: this.config.autoFallbackToCalendar,
          eventName: fileInput.name,
          onProgress: onUploadProgress,
        });
      } else {
        result = await session.client.uploadCalendarBundle([fileInput], {
          eventName: fileInput.name,
          onProgress: onUploadProgress,
        });
      }

      updater.close();
      this.addLog(chatId, 'success', `Subida completada (${result.target}): ${fileInput.name}`);
      const summary = this.buildUploadResponse(result);
      await this.editText(chatId, statusMsgId, summary.text, summary.replyMarkup);
    } catch (err: any) {
      updater.close();
      const errMsg = err instanceof ProfileRestrictionError ? err.message : err?.message || 'Error en subida.';
      this.addLog(chatId, 'error', errMsg);
      await this.editText(chatId, statusMsgId, `Error en subida: ${errMsg}`);
    }
  }

  private async handleCommand(
    chatId: string,
    messageId: number,
    rawText: string,
    session: ChatSessionState
  ) {
    const parts = rawText.split(/\s+/);
    const cmd = parts[0].split('@')[0].toLowerCase();

    if (cmd === '/start' || cmd === '/help') {
      await this.sendText(
        chatId,
        [
          'Bot de Subida Real EVISA (aula.uclv.edu.cu)',
          '',
          'Comandos disponibles:',
          '/login <usuario> <contraseña> — Inicia sesión en Moodle (se borra el mensaje por seguridad)',
          '/logout — Cierra la sesión activa en Moodle',
          '/proxy <url|off> — Configura o desactiva proxy HTTP/SOCKS',
          '/mode <calendar|perfil> — Selecciona el destino de subida',
          '/bundle <nombre_evento> — Inicia un lote multiparte para agrupar en un solo evento',
          '/publish — Sube todas las partes del lote en un único evento de calendario',
          '/descargar <url> — Descarga autenticada desde pluginfile.php con progreso',
          '/cancel — Cancela el lote pendiente',
          '/status — Muestra estado de la sesión',
          '',
          'También puedes pegar directamente un enlace de aula.uclv.edu.cu para descargarlo.',
        ].join('\n')
      );
      return;
    }

    if (cmd === '/host') {
      const target = parts[1] || '';
      try {
        session.host = validateMoodleHost(target);
        session.client = undefined;
        await this.sendText(chatId, `Host actualizado a: ${session.host}`);
      } catch (err: any) {
        await this.sendText(chatId, err.message);
      }
      return;
    }

    if (cmd === '/proxy') {
      const raw = parts[1] || '';
      if (!raw || raw.toLowerCase() === 'off') {
        session.proxyUrl = undefined;
        await this.sendText(chatId, 'Proxy desactivado.');
        return;
      }
      try {
        session.proxyUrl = validateProxyUrl(raw);
        await this.sendText(chatId, 'Proxy configurado correctamente.');
      } catch (err: any) {
        await this.sendText(chatId, err.message);
      }
      return;
    }

    if (cmd === '/login') {
      // Attempt to delete the message containing password immediately
      void this.tgCall('deleteMessage', { chat_id: chatId, message_id: messageId }).catch(() => {});
      const username = parts[1] || '';
      const password = parts.slice(2).join(' ');
      if (!username || !password) {
        await this.sendText(chatId, 'Uso: /login <usuario> <contraseña>');
        return;
      }
      try {
        const client = new MoodleEvisaClient({
          host: session.host,
          username,
          password,
          proxyUrl: session.proxyUrl,
        });
        await client.login();
        session.client = client;
        session.username = username;
        this.addLog(chatId, 'success', `Sesión Moodle iniciada para usuario "${username}" en ${session.host}.`, [
          password,
        ]);
        await this.sendText(
          chatId,
          `Sesión iniciada correctamente como "${username}" (tema: ${client.theme || 'moodle'}).`
        );
      } catch (err: any) {
        const cleanErr = redactSensitiveText(err?.message || 'Error de autenticación.', [password]);
        this.addLog(chatId, 'error', cleanErr, [password]);
        await this.sendText(chatId, `No se pudo iniciar sesión: ${cleanErr}`);
      }
      return;
    }

    if (cmd === '/logout') {
      if (session.client) {
        await session.client.logout();
      }
      session.client = undefined;
      session.username = undefined;
      session.pendingBatch = [];
      session.batchEventName = undefined;
      this.addLog(chatId, 'info', 'Sesión Moodle cerrada por comando /logout.');
      await this.sendText(chatId, 'Sesión Moodle cerrada y credenciales limpiadas de memoria.');
      return;
    }

    if (cmd === '/mode') {
      const m = (parts[1] || '').toLowerCase();
      if (m !== 'calendar' && m !== 'perfil') {
        await this.sendText(chatId, 'Modos válidos: /mode calendar o /mode perfil');
        return;
      }
      session.mode = m;
      await this.sendText(
        chatId,
        m === 'perfil'
          ? 'Modo cambiado a Perfil (solo imágenes .jpg/.png/.gif; otros formatos se redirigen a Calendario si el respaldo automático está activo).'
          : 'Modo cambiado a Calendario (cualquier formato hasta 500 MB).'
      );
      return;
    }

    if (cmd === '/bundle') {
      const eventName = parts.slice(1).join(' ').trim();
      if (!eventName) {
        await this.sendText(chatId, 'Uso: /bundle <nombre_del_evento>');
        return;
      }
      session.batchEventName = eventName;
      session.pendingBatch = [];
      await this.sendText(
        chatId,
        `Lote "${eventName}" iniciado. Envía todas las partes o archivos y luego ejecuta /publish para subirlos en un único evento.`
      );
      return;
    }

    if (cmd === '/cancel') {
      session.batchEventName = undefined;
      session.pendingBatch = [];
      await this.sendText(chatId, 'Lote cancelado.');
      return;
    }

    if (cmd === '/download' || cmd === '/descargar') {
      const url = parts[1] || '';
      if (!url) {
        await this.sendText(chatId, 'Uso: /descargar <url_de_aula_uclv>');
        return;
      }
      await this.processMoodleDownload(chatId, url, session);
      return;
    }

    if (cmd === '/publish') {
      if (!session.client || !session.client.loggedIn) {
        await this.sendText(chatId, 'Primero inicia sesión con /login.');
        return;
      }
      if (!session.pendingBatch.length) {
        await this.sendText(chatId, 'No hay archivos en el lote actual. Envía archivos o inicia un lote con /bundle <nombre>.');
        return;
      }

      const batchName = session.batchEventName || session.pendingBatch[0].fileName;
      const items = [...session.pendingBatch];
      session.batchEventName = undefined;
      session.pendingBatch = [];

      const statusMsgId = await this.sendText(chatId, `Descargando y agrupando ${items.length} archivos...`);
      const updater = this.createProgressUpdater(chatId, statusMsgId);

      try {
        const downloaded: UploadFileInput[] = [];
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const dlStart = Date.now();
          downloaded.push(
            await this.downloadTelegramFile(item.fileId, item.fileName, (loaded, total, name) => {
              updater.push(
                renderProgressText(`Descargando de Telegram (${i + 1}/${items.length})...`, name, loaded, total, dlStart),
                total > 0 && loaded >= total
              );
            })
          );
        }

        const upStart = Date.now();
        const result = await session.client.uploadCalendarBundle(downloaded, {
          eventName: batchName,
          onProgress: (info) => {
            updater.push(
              renderProgressText(
                `Subiendo a EVISA (${info.partIndex}/${info.totalParts})...`,
                info.fileName,
                info.loaded,
                info.total,
                upStart
              ),
              info.total > 0 && info.loaded >= info.total
            );
          },
        });
        updater.close();
        this.addLog(
          chatId,
          'success',
          `Evento único "${result.eventName}" publicado con ${result.files.length} partes.`
        );
        const summary = this.buildUploadResponse(result);
        await this.editText(chatId, statusMsgId, summary.text, summary.replyMarkup);
      } catch (err: any) {
        updater.close();
        const cleanErr = err?.message || 'Error publicando el lote.';
        this.addLog(chatId, 'error', cleanErr);
        await this.editText(chatId, statusMsgId, `Error al publicar lote: ${cleanErr}`);
      }
      return;
    }

    if (cmd === '/status') {
      await this.sendText(
        chatId,
        [
          `Host: ${session.host}`,
          `Sesión Moodle: ${session.client?.loggedIn ? `Activa (${session.username})` : 'Inactiva'}`,
          `Modo: ${session.mode}`,
          `Lote pendiente: ${session.batchEventName ? `${session.batchEventName} (${session.pendingBatch.length} partes)` : 'Ninguno'}`,
        ].join('\n')
      );
      return;
    }

    await this.sendText(chatId, 'Comando no reconocido. Usa /help para ver la lista de comandos.');
  }
}

export const telegramBot = new TelegramBotEngine();
