import crypto from 'node:crypto';
import axios, { type AxiosRequestConfig } from 'axios';
import * as cheerio from 'cheerio';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import {
  escapeHtml,
  redactSensitiveText,
  sanitizeFilename,
  validateMoodleHost,
  validateProxyUrl,
} from './security.ts';
import type { DiagnosticReport } from './verifiedBaseline.ts';

export interface MoodleCredentials {
  host: string;
  username: string;
  password: string;
  proxyUrl?: string;
}

export interface UploadFileInput {
  name: string;
  buffer: Buffer;
  mimeType?: string;
}

export interface UploadedFileResult {
  name: string;
  size: number;
  draftUrl: string;
  persistentUrl: string;
}

export interface CalendarUploadResult {
  target: 'calendar';
  routedFromProfile?: boolean;
  notice?: string;
  eventId: number;
  eventName: string;
  eventUrl: string;
  itemid: string;
  files: UploadedFileResult[];
}

export interface ProfileUploadResult {
  target: 'perfil';
  routedFromProfile?: false;
  notice: string;
  itemid: string;
  profileUrl: string;
  files: UploadedFileResult[];
}

export interface TransferProgress {
  phase: 'upload' | 'download';
  fileName: string;
  partIndex: number;
  totalParts: number;
  loaded: number;
  total: number;
}

export class ProfileRestrictionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileRestrictionError';
  }
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function buildMultipartPayload(
  fields: Record<string, string>,
  fileField: { fieldName: string; fileName: string; contentType: string; buffer: Buffer }
): { body: Buffer; contentType: string } {
  const boundary = `----MoodleBotBoundary${crypto.randomBytes(12).toString('hex')}`;
  const chunks: Buffer[] = [];

  for (const [key, val] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`,
        'utf-8'
      )
    );
  }

  const safeName = sanitizeFilename(fileField.fileName).replace(/"/g, '_');
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.fieldName}"; filename="${safeName}"\r\nContent-Type: ${fileField.contentType || 'application/octet-stream'}\r\n\r\n`,
      'utf-8'
    )
  );
  chunks.push(fileField.buffer);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8'));

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function extractMCfg(html: string): Record<string, any> {
  const match = html.match(/M\.cfg\s*=\s*(\{[\s\S]*?\});/);
  if (!match) return {};
  try {
    return JSON.parse(match[1]);
  } catch {
    return {};
  }
}

function extractRepositoriesFromText(text: string): Array<{ id: string; name: string; type: string }> {
  const seen = new Map<string, { id: string; name: string; type: string }>();
  const regex = /"id"\s*:\s*"?(\d+)"?\s*,\s*"name"\s*:\s*"([^"]+)"[^}]*?"type"\s*:\s*"([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const id = m[1];
    if (!seen.has(id)) {
      seen.set(id, { id, name: m[2], type: m[3] });
    }
  }
  return Array.from(seen.values());
}

export class MoodleEvisaClient {
  public readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  private readonly proxyUrl?: string;
  private readonly cookies = new Map<string, string>();
  public sesskey = '';
  public userid = '';
  public theme = '';
  public homeContextId = '2';
  public loggedIn = false;

  constructor(creds: MoodleCredentials) {
    this.baseUrl = validateMoodleHost(creds.host);
    this.username = (creds.username || '').trim();
    this.password = creds.password || '';
    this.proxyUrl = validateProxyUrl(creds.proxyUrl);
  }

  private getProxyAgents(): { httpAgent?: any; httpsAgent?: any } {
    if (!this.proxyUrl) return {};
    if (this.proxyUrl.startsWith('socks')) {
      const agent = new SocksProxyAgent(this.proxyUrl);
      return { httpAgent: agent, httpsAgent: agent };
    }
    const agent = new HttpsProxyAgent(this.proxyUrl);
    return { httpAgent: agent, httpsAgent: agent };
  }

  private cookieHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  private storeSetCookies(setCookieHeaders?: string[] | string) {
    if (!setCookieHeaders) return;
    const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
    for (const raw of list) {
      const firstPart = raw.split(';')[0];
      const eqIdx = firstPart.indexOf('=');
      if (eqIdx > 0) {
        const name = firstPart.slice(0, eqIdx).trim();
        const value = firstPart.slice(eqIdx + 1).trim();
        if (value === 'deleted' || value === '') {
          this.cookies.delete(name);
        } else {
          this.cookies.set(name, value);
        }
      }
    }
  }

  private async request(
    method: 'GET' | 'POST',
    urlOrPath: string,
    options?: {
      data?: any;
      headers?: Record<string, string>;
      timeoutMs?: number;
      responseType?: 'text' | 'arraybuffer' | 'stream';
      onUploadProgress?: (loaded: number, total: number) => void;
      onDownloadProgress?: (loaded: number, total: number) => void;
    }
  ): Promise<{ status: number; finalUrl: string; data: any; headers: Record<string, any> }> {
    let currentUrl = urlOrPath.startsWith('http')
      ? urlOrPath
      : new URL(urlOrPath.replace(/^\//, ''), this.baseUrl).toString();
    let currentMethod = method;
    let currentData = options?.data;
    let currentHeaders = { ...(options?.headers || {}) };
    const agents = this.getProxyAgents();

    for (let hop = 0; hop < 8; hop++) {
      const parsedTarget = new URL(currentUrl);
      const baseParsed = new URL(this.baseUrl);
      if (parsedTarget.host !== baseParsed.host) {
        throw new Error(`Redirección bloqueada hacia host externo (${parsedTarget.host}).`);
      }

      const config: AxiosRequestConfig = {
        method: currentMethod,
        url: currentUrl,
        data: currentData,
        timeout: options?.timeoutMs ?? 30000,
        maxRedirects: 0,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        responseType: options?.responseType ?? 'text',
        validateStatus: () => true,
        ...agents,
        onUploadProgress: options?.onUploadProgress
          ? (evt) => {
              options.onUploadProgress!(evt.loaded, evt.total || 0);
            }
          : undefined,
        onDownloadProgress: options?.onDownloadProgress
          ? (evt) => {
              options.onDownloadProgress!(evt.loaded, evt.total || 0);
            }
          : undefined,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          ...(this.cookies.size > 0 ? { Cookie: this.cookieHeader() } : {}),
          ...currentHeaders,
        },
      };

      const resp = await axios.request(config);
      this.storeSetCookies(resp.headers['set-cookie']);

      if ([301, 302, 303, 307, 308].includes(resp.status) && resp.headers.location) {
        if (options?.responseType === 'stream' && resp.data?.destroy) {
          resp.data.destroy();
        }
        const nextUrl = new URL(resp.headers.location, currentUrl).toString();
        currentUrl = nextUrl;
        if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && currentMethod === 'POST')) {
          currentMethod = 'GET';
          currentData = undefined;
          delete currentHeaders['Content-Type'];
          delete currentHeaders['content-type'];
        }
        continue;
      }

      return {
        status: resp.status,
        finalUrl: currentUrl,
        data: resp.data,
        headers: resp.headers,
      };
    }

    throw new Error('Demasiadas redirecciones al comunicarse con Moodle.');
  }

  public async login(): Promise<void> {
    if (!this.username || !this.password) {
      throw new Error('Se requieren usuario y contraseña para iniciar sesión en Moodle.');
    }

    this.cookies.clear();
    this.sesskey = '';
    this.userid = '';
    this.loggedIn = false;

    const getLogin = await this.request('GET', 'login/index.php');
    if (getLogin.status >= 400) {
      throw new Error(`No se pudo acceder al formulario de login (HTTP ${getLogin.status}).`);
    }

    const $get = cheerio.load(String(getLogin.data));
    const logintoken = ($get('input[name="logintoken"]').attr('value') || '').trim();
    const anchor = ($get('input[name="anchor"]').attr('value') || '').trim();

    const body = new URLSearchParams({
      anchor,
      logintoken,
      username: this.username,
      password: this.password,
      rememberusername: '1',
    });

    const postLogin = await this.request('POST', 'login/index.php', {
      data: body.toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    const html = String(postLogin.data);
    const $post = cheerio.load(html);
    const mCfg = extractMCfg(html);

    this.sesskey =
      (typeof mCfg.sesskey === 'string' && mCfg.sesskey) ||
      ($post('input[name="sesskey"]').attr('value') || '').trim();
    this.theme = typeof mCfg.theme === 'string' ? mCfg.theme : '';
    if (mCfg.contextid) {
      this.homeContextId = String(mCfg.contextid);
    }

    const navUid = $post('#nav-notification-popover-container').attr('data-userid') || '';
    const anyDataUid = html.match(/data-userid="(\d+)"/)?.[1] || '';
    const profileUid = html.match(/\/user\/profile\.php\?id=(\d+)/)?.[1] || '';
    this.userid = navUid || anyDataUid || profileUid || '';

    const stillOnLogin = postLogin.finalUrl.includes('/login/index.php');
    if (stillOnLogin || !this.sesskey) {
      const errText = $post('.loginerrors, .alert-danger').first().text().trim();
      throw new Error(
        errText
          ? redactSensitiveText(`Autenticación rechazada por Moodle: ${errText}`, [this.password])
          : 'Credenciales inválidas o sesión no iniciada en Moodle.'
      );
    }

    this.loggedIn = true;
  }

  public async logout(): Promise<void> {
    try {
      if (this.sesskey) {
        await this.request('GET', `login/logout.php?sesskey=${encodeURIComponent(this.sesskey)}`, {
          timeoutMs: 10000,
        });
      }
    } catch {
      // Ignore logout errors during cleanup
    } finally {
      this.cookies.clear();
      this.sesskey = '';
      this.loggedIn = false;
    }
  }

  public async diagnoseReadOnly(): Promise<DiagnosticReport> {
    const getLogin = await this.request('GET', 'login/index.php');
    const $get = cheerio.load(String(getLogin.data));
    const hasLogintoken = $get('input[name="logintoken"]').length > 0;
    const hasRecaptcha = String(getLogin.data).toLowerCase().includes('recaptcha');

    await this.login();

    const homeCheck = await this.request('GET', 'my/');
    const homeHtml = String(homeCheck.data);
    const $home = cheerio.load(homeHtml);

    // 1. Mobile token endpoint (read-only check; never store/return token)
    let mobileTokenEndpoint: DiagnosticReport['mobileTokenEndpoint'] = {
      tokenAvailable: false,
      errorcode: null,
      error: null,
    };
    try {
      const qs = new URLSearchParams({
        service: 'moodle_mobile_app',
        username: this.username,
        password: this.password,
      });
      const tokRes = await this.request('GET', `login/token.php?${qs.toString()}`);
      const tokJson = JSON.parse(String(tokRes.data));
      mobileTokenEndpoint = {
        tokenAvailable: typeof tokJson.token === 'string' && tokJson.token.length > 0,
        errorcode: tokJson.errorcode || null,
        error: tokJson.error || null,
      };
    } catch (err: any) {
      mobileTokenEndpoint.error = redactSensitiveText(err?.message || 'Error consultando token.php', [this.password]);
    }

    // 2. Profile edit page (GET only)
    const editPath = this.userid ? `user/edit.php?id=${encodeURIComponent(this.userid)}&returnto=profile` : 'user/edit.php';
    const editRes = await this.request('GET', editPath);
    const editHtml = String(editRes.data);
    const $edit = cheerio.load(editHtml);
    const profRepos = extractRepositoriesFromText(editHtml);
    const profMaxbytesMatch = editHtml.match(/"maxbytes"\s*:\s*"?(-?\d+)"?/);
    const profAreamaxMatch = editHtml.match(/"areamaxbytes"\s*:\s*"?(-?\d+)"?/);
    const profMaxfilesMatch = editHtml.match(/"maxfiles"\s*:\s*(-?\d+)/);
    const profAcceptedMatch = editHtml.match(/"accepted_types"\s*:\s*(\[[^\]]*\])/);
    let profAccepted: string[] = ['.gif', '.jpe', '.jpeg', '.jpg', '.png'];
    if (profAcceptedMatch) {
      try {
        profAccepted = JSON.parse(profAcceptedMatch[1]);
      } catch {
        // keep default
      }
    }
    const qfProf = $edit('input[name^="_qf__"]').first().attr('name') || null;
    const submitBtnVal = $edit('input[name="submitbutton"], button[name="submitbutton"]').first().attr('value') || null;

    // 3. Private files page (GET only)
    const filesRes = await this.request('GET', 'user/files.php');
    let privateFilesMsg: string | null = null;
    if (filesRes.status !== 200) {
      const $f = cheerio.load(String(filesRes.data));
      privateFilesMsg = $f('.errormessage, .alert-danger').first().text().trim() || `HTTP ${filesRes.status}`;
    }

    // 4. Calendar managesubscriptions (GET only)
    const subRes = await this.request('GET', 'calendar/managesubscriptions.php');
    const $sub = cheerio.load(String(subRes.data));

    // 5. Calendar event form fragment (POST read-only core_get_fragment)
    let calFragAccessible = false;
    let calEditorType: string | null = null;
    let calQfForm: string | null = null;
    let calMaxbytes: number | null = 524288000;
    let calAreamaxbytes: number | null = -1;
    let calAccepted: string[] = [];
    let calRepos: Array<{ id: string; name: string; type: string }> = [];

    try {
      const fragRes = await this.request(
        'POST',
        `lib/ajax/service.php?sesskey=${encodeURIComponent(this.sesskey)}&info=core_get_fragment`,
        {
          data: JSON.stringify([
            {
              index: 0,
              methodname: 'core_get_fragment',
              args: {
                component: 'core_calendar',
                callback: 'event_form',
                contextid: 1,
                args: [],
              },
            },
          ]),
          headers: { 'Content-Type': 'application/json' },
        }
      );
      const parsed = JSON.parse(String(fragRes.data));
      const entry = Array.isArray(parsed) ? parsed[0] : null;
      if (entry && !entry.error && entry.data) {
        calFragAccessible = true;
        const fragHtml = String(entry.data.html || '');
        const fragJs = String(entry.data.javascript || '');
        const combined = `${fragHtml}\n${fragJs}`;
        const $frag = cheerio.load(fragHtml);
        calQfForm = $frag('input[name^="_qf__"]').first().attr('name') || null;
        calEditorType = fragJs.includes('editor_tiny')
          ? 'editor_tiny'
          : fragJs.includes('editor_atto')
          ? 'editor_atto'
          : null;
        calRepos = extractRepositoriesFromText(combined);
        const objData = $frag('object[type="text/html"]').first().attr('data') || '';
        if (objData) {
          const objUrl = new URL(objData, this.baseUrl);
          if (objUrl.searchParams.get('maxbytes')) {
            calMaxbytes = Number(objUrl.searchParams.get('maxbytes'));
          }
          if (objUrl.searchParams.get('areamaxbytes')) {
            calAreamaxbytes = Number(objUrl.searchParams.get('areamaxbytes'));
          }
        }
      }
    } catch {
      calFragAccessible = false;
    }

    const calClassicRes = await this.request('GET', 'calendar/event.php?action=new');
    await this.logout();

    return {
      source: 'live_probe',
      checkedAt: new Date().toISOString(),
      host: this.baseUrl,
      connectivity: {
        reachable: true,
        protocol: this.proxyUrl ? 'HTTPS vía proxy configurado' : 'HTTPS directo',
        note: 'Diagnóstico en vivo de solo lectura completado sin modificar datos de la cuenta ni publicar archivos.',
      },
      login: {
        getStatus: getLogin.status,
        postStatus: homeCheck.status,
        loggedIn: true,
        hasLogintoken,
        hasRecaptcha,
        hasMoodleSessionCookie: true,
        hasSesskey: Boolean(this.sesskey),
        theme: this.theme || null,
        useridDetected: Boolean(this.userid),
        useridSources: {
          navNotificationPopover: $home('#nav-notification-popover-container[data-userid]').length > 0,
          dataUseridAttr: /data-userid="\d+"/.test(homeHtml),
          profileLink: /\/user\/profile\.php\?id=\d+/.test(homeHtml),
          enviarMensajeTitle: homeHtml.includes('title="Enviar un mensaje"'),
        },
      },
      mobileTokenEndpoint,
      profileEdit: {
        accessible: editRes.status === 200,
        status: editRes.status,
        hasDescriptionEditor: editHtml.includes('description_editor'),
        hasObjectTag: $edit('object[type="text/html"]').length > 0,
        hasImagefile: $edit('input[name="imagefile"]').length > 0,
        qfFormName: qfProf,
        submitButtonValue: submitBtnVal,
        maxbytes: profMaxbytesMatch ? Number(profMaxbytesMatch[1]) : null,
        areamaxbytes: profAreamaxMatch ? Number(profAreamaxMatch[1]) : null,
        maxfiles: profMaxfilesMatch ? Number(profMaxfilesMatch[1]) : null,
        acceptedTypes: profAccepted,
        uploadRepoId: profRepos.find((r) => r.type === 'upload')?.id || '5',
        repositories: profRepos,
      },
      privateFiles: {
        accessible: filesRes.status === 200,
        status: filesRes.status,
        message: privateFilesMsg,
      },
      calendarManageSubscriptions: {
        accessible: subRes.status === 200,
        status: subRes.status,
        hasFilepickerObject: $sub('object[type="text/html"]').length > 0,
      },
      calendarEventForm: {
        accessible: calFragAccessible || calClassicRes.status === 200,
        fragmentSupported: calFragAccessible,
        classicFormSupported: calClassicRes.status === 200,
        editorType: calEditorType,
        qfFormName: calQfForm,
        maxbytes: calMaxbytes,
        areamaxbytes: calAreamaxbytes,
        acceptedTypes: calAccepted,
        uploadRepoId: calRepos.find((r) => r.type === 'upload')?.id || '5',
        repositories: calRepos,
      },
    };
  }

  private async uploadToAjaxRepository(params: {
    file: UploadFileInput;
    repoId: string;
    itemid: string;
    env: string;
    clientId: string;
    maxbytes: string;
    areamaxbytes: string;
    ctxId: string;
    partIndex?: number;
    totalParts?: number;
    onProgress?: (info: TransferProgress) => void;
  }): Promise<{ url: string; file: string; id: string }> {
    const safeName = sanitizeFilename(params.file.name);
    const maxBytesNum = Number(params.maxbytes);
    if (maxBytesNum > 0 && params.file.buffer.length > maxBytesNum) {
      throw new Error(
        `El archivo "${safeName}" (${params.file.buffer.length} B) excede el límite del servidor (${maxBytesNum} B).`
      );
    }

    const multipart = buildMultipartPayload(
      {
        title: safeName,
        author: this.username,
        license: 'unknown',
        itemid: params.itemid,
        repo_id: params.repoId,
        p: '',
        page: '',
        env: params.env,
        sesskey: this.sesskey,
        client_id: params.clientId,
        maxbytes: params.maxbytes,
        areamaxbytes: params.areamaxbytes,
        ctx_id: params.ctxId,
        savepath: '/',
      },
      {
        fieldName: 'repo_upload_file',
        fileName: safeName,
        contentType: params.file.mimeType || 'application/octet-stream',
        buffer: params.file.buffer,
      }
    );

    const res = await this.request('POST', 'repository/repository_ajax.php?action=upload', {
      data: multipart.body,
      headers: {
        'Content-Type': multipart.contentType,
        'Content-Length': String(multipart.body.length),
      },
      timeoutMs: 300000,
      onUploadProgress: params.onProgress
        ? (loaded, total) => {
            params.onProgress!({
              phase: 'upload',
              fileName: safeName,
              partIndex: params.partIndex ?? 1,
              totalParts: params.totalParts ?? 1,
              loaded: Math.min(loaded, params.file.buffer.length),
              total: total > 0 ? Math.min(total, params.file.buffer.length) : params.file.buffer.length,
            });
          }
        : undefined,
    });

    let json: any;
    try {
      json = JSON.parse(String(res.data));
    } catch {
      throw new Error(`Respuesta no JSON de repository_ajax.php (HTTP ${res.status}).`);
    }

    if (json?.error) {
      throw new Error(`Moodle rechazó la subida de "${safeName}": ${json.error}`);
    }
    if (!json?.url) {
      throw new Error(`Moodle no devolvió la URL de borrador para "${safeName}".`);
    }

    return {
      url: String(json.url),
      file: String(json.file || safeName),
      id: String(json.id || params.itemid),
    };
  }

  public async uploadProfileFiles(
    files: UploadFileInput[],
    options?: {
      autoFallbackToCalendar?: boolean;
      eventName?: string;
      onProgress?: (info: TransferProgress) => void;
    }
  ): Promise<ProfileUploadResult | CalendarUploadResult> {
    if (!this.loggedIn) {
      await this.login();
    }
    if (!files.length) {
      throw new Error('Debes proporcionar al menos un archivo.');
    }

    const editPath = this.userid
      ? `user/edit.php?id=${encodeURIComponent(this.userid)}&returnto=profile`
      : 'user/edit.php';
    const editRes = await this.request('GET', editPath);
    if (editRes.status !== 200) {
      throw new Error(`No se pudo abrir user/edit.php (HTTP ${editRes.status}).`);
    }

    const html = String(editRes.data);
    const $ = cheerio.load(html);
    const repos = extractRepositoriesFromText(html);
    const uploadRepoId = repos.find((r) => r.type === 'upload')?.id || '5';

    // Extract accepted_types & limits for imagefile from JS initializer
    const acceptedMatch = html.match(/"accepted_types"\s*:\s*(\[[^\]]*\])/);
    let acceptedExts = ['.gif', '.jpe', '.jpeg', '.jpg', '.png'];
    if (acceptedMatch) {
      try {
        acceptedExts = JSON.parse(acceptedMatch[1]).map((e: string) => e.toLowerCase());
      } catch {
        // default
      }
    }

    const hasDescriptionEditor = html.includes('description_editor');
    const firstExt = `.${sanitizeFilename(files[0].name).split('.').pop()?.toLowerCase() || ''}`;
    const isSingleValidImage = files.length === 1 && acceptedExts.includes(firstExt);

    if (!hasDescriptionEditor && !isSingleValidImage) {
      const reason =
        files.length > 1
          ? `EVISA limita el perfil a 1 sola imagen (recibidos ${files.length} archivos).`
          : `EVISA solo admite imágenes (${acceptedExts.join(', ')}) en Perfil; "${sanitizeFilename(files[0].name)}" no es un formato admitido.`;
      if (options?.autoFallbackToCalendar) {
        const calResult = await this.uploadCalendarBundle(files, {
          eventName: options.eventName || `Respaldo ${sanitizeFilename(files[0].name)}`,
          onProgress: options.onProgress,
        });
        return {
          ...calResult,
          routedFromProfile: true,
          notice: `${reason} Redirigido automáticamente a Calendario (evento único agrupado).`,
        };
      }
      throw new ProfileRestrictionError(reason);
    }

    // Collect ALL existing form fields so we never wipe firstname/lastname/email/etc.
    const formEl = $('form.mform').first();
    const formFields = new URLSearchParams();
    formEl.find('input, select, textarea').each((_, el) => {
      const tag = el.tagName.toLowerCase();
      const name = $(el).attr('name');
      if (!name || name === 'cancel' || name === 'submitbutton') return;

      if (tag === 'input') {
        const type = ($(el).attr('type') || 'text').toLowerCase();
        if (type === 'submit' || type === 'button' || type === 'file' || type === 'reset') return;
        if ((type === 'checkbox' || type === 'radio') && !$(el).is(':checked')) return;
        formFields.append(name, $(el).attr('value') ?? '');
      } else if (tag === 'textarea') {
        formFields.append(name, $(el).text() ?? '');
      } else if (tag === 'select') {
        const isMultiple = $(el).attr('multiple') !== undefined;
        const selected = $(el).find('option:selected');
        if (isMultiple) {
          selected.each((__, opt) => {
            formFields.append(name, $(opt).attr('value') ?? $(opt).text());
          });
        } else {
          const val = selected.first().attr('value') ?? $(el).find('option').first().attr('value') ?? '';
          formFields.append(name, val);
        }
      }
    });

    const itemid =
      formFields.get('imagefile') ||
      html.match(/"itemid"\s*:\s*(\d+)/)?.[1] ||
      '';
    const clientId = html.match(/"client_id"\s*:\s*"([^"]+)"/)?.[1] || 'filemanager';
    const maxbytes = html.match(/"maxbytes"\s*:\s*"?(-?\d+)"?/)?.[1] || '524288000';
    const areamaxbytes = html.match(/"areamaxbytes"\s*:\s*"?(-?\d+)"?/)?.[1] || '-1';
    const ctxId =
      html.match(/"context"\s*:\s*\{"id"\s*:\s*(\d+)/)?.[1] ||
      html.match(/"ctx_id"\s*:\s*"?(\d+)"?/)?.[1] ||
      this.homeContextId;

    if (!itemid) {
      throw new Error('No se encontró el itemid del gestor de imagen de perfil en user/edit.php.');
    }

    const uploaded = await this.uploadToAjaxRepository({
      file: files[0],
      repoId: uploadRepoId,
      itemid,
      env: 'filemanager',
      clientId,
      maxbytes,
      areamaxbytes,
      ctxId,
      partIndex: 1,
      totalParts: 1,
      onProgress: options?.onProgress,
    });

    const submitValue =
      formEl.find('input[name="submitbutton"], button[name="submitbutton"]').first().attr('value') ||
      'Actualizar información personal';
    formFields.set('imagefile', itemid);
    formFields.set('sesskey', this.sesskey);
    formFields.set('submitbutton', submitValue);

    const saveRes = await this.request('POST', 'user/edit.php', {
      data: formFields.toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    const profileUrl = new URL(`user/profile.php?id=${encodeURIComponent(this.userid)}`, this.baseUrl).toString();
    const profPage = await this.request('GET', profileUrl);
    const $prof = cheerio.load(String(profPage.data));
    const userPicture =
      $prof('img.userpicture').first().attr('src') ||
      uploaded.url;

    if (saveRes.status >= 400) {
      throw new Error(`Error al guardar el perfil en Moodle (HTTP ${saveRes.status}).`);
    }

    return {
      target: 'perfil',
      itemid,
      profileUrl,
      notice: 'Imagen de perfil actualizada correctamente preservando los datos de la cuenta.',
      files: [
        {
          name: uploaded.file,
          size: files[0].buffer.length,
          draftUrl: uploaded.url,
          persistentUrl: userPicture,
        },
      ],
    };
  }

  public async uploadCalendarBundle(
    files: UploadFileInput[],
    options?: {
      eventName?: string;
      eventDescription?: string;
      date?: Date;
      onProgress?: (info: TransferProgress) => void;
    }
  ): Promise<CalendarUploadResult> {
    if (!this.loggedIn) {
      await this.login();
    }
    if (!files.length) {
      throw new Error('Debes proporcionar al menos un archivo para subir al calendario.');
    }

    // 1. Fetch real calendar event form fragment (core_get_fragment)
    const fragRes = await this.request(
      'POST',
      `lib/ajax/service.php?sesskey=${encodeURIComponent(this.sesskey)}&info=core_get_fragment`,
      {
        data: JSON.stringify([
          {
            index: 0,
            methodname: 'core_get_fragment',
            args: {
              component: 'core_calendar',
              callback: 'event_form',
              contextid: 1,
              args: [],
            },
          },
        ]),
        headers: { 'Content-Type': 'application/json' },
      }
    );

    const fragJson = JSON.parse(String(fragRes.data));
    const entry = Array.isArray(fragJson) ? fragJson[0] : null;
    if (!entry || entry.error || !entry.data) {
      throw new Error(
        `No se pudo obtener el formulario de evento en Moodle: ${entry?.exception?.message || 'error desconocido'}`
      );
    }

    const fragHtml = String(entry.data.html || '');
    const fragJs = String(entry.data.javascript || '');
    const combined = `${fragHtml}\n${fragJs}`;
    const $frag = cheerio.load(fragHtml);

    const itemid = ($frag('input[name="description[itemid]"]').attr('value') || '').trim();
    if (!itemid) {
      throw new Error('Moodle no devolvió description[itemid] en el formulario de evento.');
    }

    const qfInputName = $frag('input[name^="_qf__"]').first().attr('name') || '_qf__core_calendar_local_event_forms_create';
    const formUserId = ($frag('input[name="userid"]').attr('value') || this.userid || '').trim();
    const objData = $frag('object[type="text/html"]').first().attr('data') || '';

    let ctxId = '5378';
    let maxbytes = '524288000';
    let areamaxbytes = '-1';
    let clientId = 'tiny_editor';

    if (objData) {
      const objUrl = new URL(objData, this.baseUrl);
      ctxId = objUrl.searchParams.get('ctx_id') || ctxId;
      maxbytes = objUrl.searchParams.get('maxbytes') || maxbytes;
      areamaxbytes = objUrl.searchParams.get('areamaxbytes') || areamaxbytes;
      clientId = objUrl.searchParams.get('client_id') || clientId;
    } else {
      ctxId = combined.match(/"ctx_id"\s*:\s*"?(\d+)"?/)?.[1] || this.homeContextId || ctxId;
      maxbytes = combined.match(/"maxbytes"\s*:\s*"?(-?\d+)"?/)?.[1] || maxbytes;
      clientId = combined.match(/"client_id"\s*:\s*"([^"]+)"/)?.[1] || clientId;
    }

    const repos = extractRepositoriesFromText(combined);
    const uploadRepoId = repos.find((r) => r.type === 'upload')?.id || '5';

    // 2. Upload ALL files/parts using the EXACT same description[itemid]
    const draftUploads: Array<{ name: string; size: number; draftUrl: string }> = [];
    for (let idx = 0; idx < files.length; idx++) {
      const file = files[idx];
      const up = await this.uploadToAjaxRepository({
        file,
        repoId: uploadRepoId,
        itemid,
        env: 'editor',
        clientId,
        maxbytes,
        areamaxbytes,
        ctxId,
        partIndex: idx + 1,
        totalParts: files.length,
        onProgress: options?.onProgress,
      });
      draftUploads.push({
        name: up.file,
        size: file.buffer.length,
        draftUrl: up.url,
      });
    }

    // 3. Build single event HTML description referencing all uploaded draft parts
    const eventName =
      (options?.eventName || '').trim() ||
      (draftUploads.length === 1
        ? draftUploads[0].name
        : `${draftUploads[0].name} (${draftUploads.length} partes)`);

    const linksHtml = draftUploads
      .map((f) => `<li><a href="${escapeHtml(f.draftUrl)}">${escapeHtml(f.name)}</a></li>`)
      .join('');
    const introHtml = options?.eventDescription
      ? `<p>${escapeHtml(options.eventDescription)}</p>`
      : '';
    const descriptionHtml = `${introHtml}<p>Archivos adjuntos:</p><ul>${linksHtml}</ul>`;

    const when = options?.date || new Date();
    const formParams = new URLSearchParams({
      id: '0',
      userid: formUserId,
      modulename: '',
      instance: '0',
      visible: '1',
      eventtype: 'user',
      sesskey: this.sesskey,
      [qfInputName]: '1',
      name: eventName,
      'timestart[day]': String(when.getUTCDate()),
      'timestart[month]': String(when.getUTCMonth() + 1),
      'timestart[year]': String(when.getUTCFullYear()),
      'timestart[hour]': String(when.getUTCHours()),
      'timestart[minute]': String(when.getUTCMinutes()),
      'description[text]': descriptionHtml,
      'description[format]': '1',
      'description[itemid]': itemid,
      location: '',
      duration: '0',
    });

    // 4. Submit single event creation via core_calendar_submit_create_update_form
    const submitRes = await this.request(
      'POST',
      `lib/ajax/service.php?sesskey=${encodeURIComponent(this.sesskey)}&info=core_calendar_submit_create_update_form`,
      {
        data: JSON.stringify([
          {
            index: 0,
            methodname: 'core_calendar_submit_create_update_form',
            args: { formdata: formParams.toString() },
          },
        ]),
        headers: { 'Content-Type': 'application/json' },
      }
    );

    const submitJson = JSON.parse(String(submitRes.data));
    const submitEntry = Array.isArray(submitJson) ? submitJson[0] : null;
    if (!submitEntry || submitEntry.error || !submitEntry.data?.event) {
      const msg =
        submitEntry?.exception?.message ||
        submitEntry?.data?.validationerror ||
        'Moodle no confirmó la creación del evento.';
      throw new Error(`Error creando evento en calendario: ${msg}`);
    }

    const eventObj = submitEntry.data.event;
    const $desc = cheerio.load(String(eventObj.description || ''));
    const persistentUrls: string[] = [];
    $desc('a[href]').each((_, a) => {
      const href = ($desc(a).attr('href') || '').trim();
      if (href) persistentUrls.push(href);
    });

    const resultFiles: UploadedFileResult[] = draftUploads.map((du, idx) => ({
      name: du.name,
      size: du.size,
      draftUrl: du.draftUrl,
      persistentUrl: persistentUrls[idx] || du.draftUrl,
    }));

    return {
      target: 'calendar',
      eventId: Number(eventObj.id),
      eventName: String(eventObj.name || eventName),
      eventUrl:
        String(eventObj.viewurl || '') ||
        new URL(`calendar/view.php?view=day&time=${eventObj.timestart || ''}`, this.baseUrl).toString(),
      itemid,
      files: resultFiles,
    };
  }

  private parseDownloadHeaders(fileUrl: string, headers: Record<string, any>) {
    const parsedTarget = new URL(fileUrl);
    const disposition = String(headers['content-disposition'] || '');
    const matchName = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";\n]+)"?/i);
    const rawName = matchName
      ? decodeURIComponent(matchName[1])
      : decodeURIComponent(parsedTarget.pathname.split('/').pop() || 'archivo');
    const lenNum = Number(headers['content-length'] || 0);
    return {
      contentType: String(headers['content-type'] || 'application/octet-stream'),
      contentLength: Number.isFinite(lenNum) && lenNum > 0 ? lenNum : 0,
      fileName: sanitizeFilename(rawName),
    };
  }

  public async downloadAuthenticatedFile(
    fileUrl: string,
    onProgress?: (loaded: number, total: number, fileName: string) => void
  ): Promise<{
    buffer: Buffer;
    contentType: string;
    fileName: string;
  }> {
    const parsedTarget = new URL(fileUrl);
    const parsedBase = new URL(this.baseUrl);
    if (parsedTarget.host !== parsedBase.host) {
      throw new Error('Solo se permite descargar archivos pertenecientes al host Moodle configurado.');
    }
    if (!this.loggedIn) {
      await this.login();
    }

    const guessedName = sanitizeFilename(
      decodeURIComponent(parsedTarget.pathname.split('/').pop() || 'archivo')
    );

    let res = await this.request('GET', fileUrl, {
      responseType: 'arraybuffer',
      timeoutMs: 300000,
      onDownloadProgress: onProgress
        ? (loaded, total) => onProgress(loaded, total, guessedName)
        : undefined,
    });

    // If session expired and Moodle redirected to login page, log in again and retry once
    if (res.finalUrl.includes('/login/index.php')) {
      await this.login();
      res = await this.request('GET', fileUrl, {
        responseType: 'arraybuffer',
        timeoutMs: 300000,
        onDownloadProgress: onProgress
          ? (loaded, total) => onProgress(loaded, total, guessedName)
          : undefined,
      });
    }

    if (res.finalUrl.includes('/login/index.php')) {
      throw new Error('Moodle solicitó inicio de sesión válido para descargar este archivo.');
    }
    if (res.status >= 400) {
      throw new Error(`Error descargando archivo desde Moodle (HTTP ${res.status}).`);
    }

    const meta = this.parseDownloadHeaders(fileUrl, res.headers);
    return {
      buffer: Buffer.from(res.data),
      contentType: meta.contentType,
      fileName: meta.fileName,
    };
  }

  public async downloadAuthenticatedStream(fileUrl: string): Promise<{
    stream: NodeJS.ReadableStream;
    contentType: string;
    contentLength: number;
    fileName: string;
  }> {
    const parsedTarget = new URL(fileUrl);
    const parsedBase = new URL(this.baseUrl);
    if (parsedTarget.host !== parsedBase.host) {
      throw new Error('Solo se permite descargar archivos pertenecientes al host Moodle configurado.');
    }
    if (!this.loggedIn) {
      await this.login();
    }

    let res = await this.request('GET', fileUrl, {
      responseType: 'stream',
      timeoutMs: 300000,
    });

    if (res.finalUrl.includes('/login/index.php')) {
      if (res.data?.destroy) res.data.destroy();
      await this.login();
      res = await this.request('GET', fileUrl, {
        responseType: 'stream',
        timeoutMs: 300000,
      });
    }

    if (res.finalUrl.includes('/login/index.php')) {
      if (res.data?.destroy) res.data.destroy();
      throw new Error('Moodle solicitó inicio de sesión válido para descargar este archivo.');
    }
    if (res.status >= 400) {
      if (res.data?.destroy) res.data.destroy();
      throw new Error(`Error descargando archivo desde Moodle (HTTP ${res.status}).`);
    }

    const meta = this.parseDownloadHeaders(fileUrl, res.headers);
    return {
      stream: res.data as NodeJS.ReadableStream,
      contentType: meta.contentType,
      contentLength: meta.contentLength,
      fileName: meta.fileName,
    };
  }
}
