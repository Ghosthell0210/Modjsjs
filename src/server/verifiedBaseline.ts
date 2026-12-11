export interface DiagnosticReport {
  source: 'verified_baseline' | 'live_probe' | 'imported_json';
  checkedAt: string;
  host: string;
  connectivity: {
    reachable: boolean;
    protocol: string;
    note: string;
  };
  login: {
    getStatus: number | null;
    postStatus: number | null;
    loggedIn: boolean;
    hasLogintoken: boolean;
    hasRecaptcha: boolean;
    hasMoodleSessionCookie: boolean;
    hasSesskey: boolean;
    theme: string | null;
    useridDetected: boolean;
    useridSources: {
      navNotificationPopover: boolean;
      dataUseridAttr: boolean;
      profileLink: boolean;
      enviarMensajeTitle: boolean;
    };
  };
  mobileTokenEndpoint: {
    tokenAvailable: boolean;
    errorcode: string | null;
    error: string | null;
  };
  profileEdit: {
    accessible: boolean;
    status: number | null;
    hasDescriptionEditor: boolean;
    hasObjectTag: boolean;
    hasImagefile: boolean;
    qfFormName: string | null;
    submitButtonValue: string | null;
    maxbytes: number | null;
    areamaxbytes: number | null;
    maxfiles: number | null;
    acceptedTypes: string[];
    uploadRepoId: string | null;
    repositories: Array<{ id: string; name: string; type: string }>;
  };
  privateFiles: {
    accessible: boolean;
    status: number | null;
    message: string | null;
  };
  calendarManageSubscriptions: {
    accessible: boolean;
    status: number | null;
    hasFilepickerObject: boolean;
  };
  calendarEventForm: {
    accessible: boolean;
    fragmentSupported: boolean;
    classicFormSupported: boolean;
    editorType: string | null;
    qfFormName: string | null;
    maxbytes: number | null;
    areamaxbytes: number | null;
    acceptedTypes: string[];
    uploadRepoId: string | null;
    repositories: Array<{ id: string; name: string; type: string }>;
  };
}

export const VERIFIED_EVISA_BASELINE: DiagnosticReport = {
  source: 'verified_baseline',
  checkedAt: '2026-12-10T21:34:13-08:00',
  host: 'https://aula.uclv.edu.cu/',
  connectivity: {
    reachable: true,
    protocol: 'HTTPS IPv4 (152.206.3.53)',
    note: 'Inspección de solo lectura completada directamente contra EVISA sin modificar datos ni publicar archivos.',
  },
  login: {
    getStatus: 200,
    postStatus: 200,
    loggedIn: true,
    hasLogintoken: true,
    hasRecaptcha: false,
    hasMoodleSessionCookie: true,
    hasSesskey: true,
    theme: 'boost',
    useridDetected: true,
    useridSources: {
      navNotificationPopover: true,
      dataUseridAttr: true,
      profileLink: true,
      enviarMensajeTitle: false,
    },
  },
  mobileTokenEndpoint: {
    tokenAvailable: false,
    errorcode: 'enablewsdescription',
    error: 'Los servicios Web deben estar habilitados en las características avanzadas.',
  },
  profileEdit: {
    accessible: true,
    status: 200,
    hasDescriptionEditor: false,
    hasObjectTag: false,
    hasImagefile: true,
    qfFormName: '_qf__user_edit_form',
    submitButtonValue: 'Actualizar información personal',
    maxbytes: 524288000,
    areamaxbytes: -1,
    maxfiles: 1,
    acceptedTypes: ['.gif', '.jpe', '.jpeg', '.jpg', '.png'],
    uploadRepoId: '5',
    repositories: [
      { id: '4', name: 'Archivos recientes', type: 'recent' },
      { id: '5', name: 'Subir un archivo', type: 'upload' },
      { id: '6', name: 'Descargador de URL', type: 'url' },
      { id: '8', name: 'Wikimedia', type: 'wikimedia' },
    ],
  },
  privateFiles: {
    accessible: false,
    status: 404,
    message: 'Lo sentimos, pero Usted actualmente no tiene permisos para hacer eso (Gestionar archivos en las áreas de archivos privados propios)',
  },
  calendarManageSubscriptions: {
    accessible: true,
    status: 200,
    hasFilepickerObject: false,
  },
  calendarEventForm: {
    accessible: true,
    fragmentSupported: true,
    classicFormSupported: true,
    editorType: 'editor_tiny',
    qfFormName: '_qf__core_calendar_local_event_forms_create',
    maxbytes: 524288000,
    areamaxbytes: -1,
    acceptedTypes: [],
    uploadRepoId: '5',
    repositories: [
      { id: '1', name: 'Archivos incrustados', type: 'areafiles' },
      { id: '4', name: 'Archivos recientes', type: 'recent' },
      { id: '5', name: 'Subir un archivo', type: 'upload' },
      { id: '6', name: 'Descargador de URL', type: 'url' },
      { id: '8', name: 'Wikimedia', type: 'wikimedia' },
    ],
  },
};

export interface CodeComparisonItem {
  area: string;
  originalMethod: string;
  originalIssue: string;
  verifiedEvisaBehavior: string;
  fixedStrategy: string;
}

export const CODE_COMPARISON: CodeComparisonItem[] = [
  {
    area: 'Autenticación y Sesión',
    originalMethod: 'MoodleClient.login() / getUserData()',
    originalIssue:
      'No normaliza barra final en host, omite anchor, busca a[title="Enviar un mensaje"] (ausente en Boost) y getDirectUrl() lee self.data["token"] inexistente.',
    verifiedEvisaBehavior:
      'Tema boost expone M.cfg.sesskey y data-userid. EVISA bloquea /login/token.php (enablewsdescription), /webservice/pluginfile.php (accessexception), /user/managetoken.php (0 claves) y no emite claves para /tokenpluginfile.php.',
    fixedStrategy:
      'Normaliza URL, extrae logintoken/anchor reales, prioriza IPv4 y conserva los enlaces oficiales de aula.uclv.edu.cu intactos sin intermediarios.',
  },
  {
    area: 'Subida en Perfil',
    originalMethod: 'MoodleClient.upload_file_perfil()',
    originalIssue:
      'Crash inmediato por NameError (fileurl), busca <object> (ausente), envía _qf__user_files_form, omite campos obligatorios y manda "Guardar+cambios".',
    verifiedEvisaBehavior:
      'user/edit.php usa filemanager JS (sin <object>), no tiene description_editor, limita imagefile a 1 imagen (.gif/.jpe/.jpeg/.jpg/.png, 500 MB) y exige "Actualizar información personal".',
    fixedStrategy:
      'Extrae itemid/client_id/ctx_id desde el JS de imagefile, sube con repo_id=5, preserva todos los campos del perfil y redirige archivos no-imagen a Calendario.',
  },
  {
    area: 'Archivos Privados',
    originalMethod: 'MoodleClient.upload_file_draft()',
    originalIssue:
      'Asume acceso libre a /user/files.php y usa repo_id fijo 4 (que en EVISA es "Archivos recientes", no "Subir un archivo").',
    verifiedEvisaBehavior:
      '/user/files.php devuelve HTTP 404 para la cuenta ("no tiene permisos para gestionar archivos privados propios") y el repositorio de subida es repo_id=5.',
    fixedStrategy:
      'Detecta dinámicamente el repositorio type="upload" (repo_id=5) y verifica permisos de /user/files.php antes de intentar usarlo.',
  },
  {
    area: 'Subida en Calendario',
    originalMethod: 'upload_file_calendar() + createNewEvent() + draft_to_calendar.py',
    originalIssue:
      'Busca <object> en managesubscriptions.php (inexistente), hardcodea itemid 676908753/940353303 (los archivos quedan en draft y caducan), omite proxy y duplica eventos en main.py.',
    verifiedEvisaBehavior:
      'core_get_fragment (core_calendar/event_form) entrega TinyMCE con maxbytes=524288000 (500 MB), accepted_types=[], repo_id=5 y description[itemid] dinámico.',
    fixedStrategy:
      'Obtiene description[itemid] real de core_get_fragment, sube todas las partes al mismo itemid y crea un único evento vía core_calendar_submit_create_update_form.',
  },
  {
    area: 'Parseo JSON y Conteo',
    originalMethod: 'parsejson() y processUploadFiles()',
    originalIssue:
      'parsejson() parte el texto manualmente por comas y dos puntos rompiéndose ante mensajes de error; main.py calcula len(zipfile.files) (= 0) en lugar de len(mult_file.files).',
    verifiedEvisaBehavior:
      'repository_ajax.php y lib/ajax/service.php devuelven JSON estándar UTF-8 con campos "error" y "errorcode".',
    fixedStrategy:
      'Usa JSON estándar (json.loads / JSON.parse), aborta reintentos ante errores deterministas de límite/formato y corrige el conteo de partes.',
  },
];

export const ENDPOINT_REFERENCE = [
  {
    step: '01. Inicio de sesión',
    method: 'GET / POST',
    endpoint: '/login/index.php',
    parameters: 'anchor, logintoken, username, password, rememberusername=1',
    response: 'Cookie MoodleSession + redirección a /my/ con M.cfg.sesskey y data-userid',
  },
  {
    step: '02. Verificación de Tokens Web',
    method: 'GET',
    endpoint: '/login/token.php · /user/managetoken.php · /tokenpluginfile.php',
    parameters: 'service=moodle_mobile_app / core_files / claves de seguridad',
    response: 'EVISA deshabilita servicios web y claves (enablewsdescription / tabla vacía); las descargas requieren sesión en aula.uclv.edu.cu',
  },
  {
    step: '03. Formulario de Evento (Calendario)',
    method: 'POST',
    endpoint: '/lib/ajax/service.php?sesskey={sk}&info=core_get_fragment',
    parameters: 'component="core_calendar", callback="event_form", contextid=1',
    response: 'HTML + JS con description[itemid], ctx_id, client_id, maxbytes=524288000 y repo_id=5',
  },
  {
    step: '04. Subida al Borrador AJAX',
    method: 'POST',
    endpoint: '/repository/repository_ajax.php?action=upload',
    parameters: 'multipart: repo_upload_file, repo_id=5, itemid, env, sesskey, client_id, maxbytes, areamaxbytes=-1, ctx_id, savepath=/',
    response: 'JSON { url: ".../draftfile.php/...", id, file } o { error }',
  },
  {
    step: '05. Publicar Evento Único (Calendario)',
    method: 'POST',
    endpoint: '/lib/ajax/service.php?sesskey={sk}&info=core_calendar_submit_create_update_form',
    parameters: 'formdata URL-encoded: _qf__core_calendar_local_event_forms_create=1, eventtype=user, name, timestart[...], description[text], description[format]=1, description[itemid]',
    response: 'JSON con data.event.description conteniendo URLs persistentes pluginfile.php/.../calendar/event_description/{eventid}/...',
  },
  {
    step: '06. Guardar Avatar (Perfil)',
    method: 'GET / POST',
    endpoint: '/user/edit.php?id={userid}&returnto=profile',
    parameters: '_qf__user_edit_form=1, todos los campos actuales del usuario, imagefile={itemid}, submitbutton="Actualizar información personal"',
    response: 'Redirección 303 a /user/profile.php (solo imágenes .gif/.jpe/.jpeg/.jpg/.png, máx 1)',
  },
];

export function normalizeImportedDiagnostic(raw: unknown): DiagnosticReport {
  if (!raw || typeof raw !== 'object') {
    throw new Error('El archivo JSON no tiene una estructura válida.');
  }
  const obj = raw as Record<string, any>;

  // Support either our native DiagnosticReport shape or diagnostico_fase1.py JSON shape
  if (obj.login && obj.profileEdit && obj.calendarEventForm) {
    return {
      ...(obj as DiagnosticReport),
      source: 'imported_json',
      checkedAt: obj.checkedAt || new Date().toISOString(),
    };
  }

  const login = obj.login || obj.login_post || {};
  const loginGet = obj.login_get || {};
  const mobile = obj.mobile_token_endpoint || obj.mobile_token || {};
  const prof = obj.profile_edit || obj.user_edit || {};
  const priv = obj.private_files || obj.user_files || {};
  const calSub = obj.calendar_managesubscriptions || {};
  const calFrag = (obj.calendar_event_fragment || (obj.calendar_event && obj.calendar_event.fragment) || {}) as Record<string, any>;

  const profRepos: Array<{ id: string; name: string; type: string }> = [];
  if (Array.isArray(prof.repositories_detected)) {
    for (const grp of prof.repositories_detected) {
      if (Array.isArray(grp)) {
        for (const r of grp) {
          profRepos.push({ id: String(r.repo_id ?? r.id ?? ''), name: String(r.name ?? ''), type: String(r.type ?? '') });
        }
      }
    }
  }
  const profUploadRepo = profRepos.find((r) => r.type === 'upload')?.id || '5';

  const calRepos: Array<{ id: string; name: string; type: string }> = [];
  if (Array.isArray(calFrag.repositories_detected)) {
    for (const grp of calFrag.repositories_detected) {
      if (Array.isArray(grp)) {
        for (const r of grp) {
          calRepos.push({ id: String(r.repo_id ?? r.id ?? ''), name: String(r.name ?? ''), type: String(r.type ?? '') });
        }
      }
    }
  }
  const calUploadRepo = calRepos.find((r) => r.type === 'upload')?.id || profUploadRepo || '5';

  const calObj = Array.isArray(calFrag.objects) && calFrag.objects[0] ? calFrag.objects[0] : {};
  const profFm = Array.isArray(prof.filemanager_configs) && prof.filemanager_configs[0] ? prof.filemanager_configs[0] : {};

  return {
    source: 'imported_json',
    checkedAt: new Date().toISOString(),
    host: String(obj.host || 'https://aula.uclv.edu.cu/'),
    connectivity: {
      reachable: Boolean(login.logged_in ?? (loginGet.status === 200)),
      protocol: 'JSON importado localmente',
      note: 'Capacidades calibradas a partir del reporte JSON generado por diagnostico_fase1.py.',
    },
    login: {
      getStatus: login.get_status ?? loginGet.status ?? 200,
      postStatus: login.post_status ?? login.status ?? 200,
      loggedIn: Boolean(login.logged_in),
      hasLogintoken: Boolean(login.has_logintoken ?? loginGet.has_logintoken ?? true),
      hasRecaptcha: Boolean(login.has_recaptcha ?? loginGet.has_recaptcha ?? false),
      hasMoodleSessionCookie: Boolean(login.has_MoodleSession_cookie ?? true),
      hasSesskey: Boolean(login.has_sesskey ?? true),
      theme: login.theme || null,
      useridDetected: Boolean(login.userid_detected ?? true),
      useridSources: {
        navNotificationPopover: Boolean(login.userid_sources?.nav_notification_popover ?? login.nav_notification_has_data_userid),
        dataUseridAttr: Boolean(login.userid_sources?.data_userid_attr ?? true),
        profileLink: Boolean(login.userid_sources?.profile_link ?? true),
        enviarMensajeTitle: Boolean(login.has_enviar_mensaje_title ?? false),
      },
    },
    mobileTokenEndpoint: {
      tokenAvailable: Boolean(mobile.token_available),
      errorcode: mobile.errorcode || null,
      error: mobile.error || null,
    },
    profileEdit: {
      accessible: (prof.status ?? 200) === 200,
      status: prof.status ?? 200,
      hasDescriptionEditor: Boolean(prof.has_description_editor),
      hasObjectTag: Array.isArray(prof.objects) && prof.objects.length > 0,
      hasImagefile: Boolean(prof.has_imagefile ?? true),
      qfFormName: Array.isArray(prof.qf_inputs) && prof.qf_inputs[0] ? prof.qf_inputs[0] : '_qf__user_edit_form',
      submitButtonValue: Array.isArray(prof.submitbutton_values) && prof.submitbutton_values[0] ? prof.submitbutton_values[0] : 'Actualizar información personal',
      maxbytes: profFm.maxbytes ? Number(profFm.maxbytes) : 524288000,
      areamaxbytes: profFm.areamaxbytes !== undefined ? Number(profFm.areamaxbytes) : -1,
      maxfiles: profFm.maxfiles !== undefined ? Number(profFm.maxfiles) : 1,
      acceptedTypes: Array.isArray(profFm.accepted_types) ? profFm.accepted_types : ['.gif', '.jpe', '.jpeg', '.jpg', '.png'],
      uploadRepoId: profUploadRepo,
      repositories: profRepos,
    },
    privateFiles: {
      accessible: (priv.status ?? 404) === 200,
      status: priv.status ?? null,
      message: priv.msg || priv.error || null,
    },
    calendarManageSubscriptions: {
      accessible: (calSub.status ?? 200) === 200,
      status: calSub.status ?? 200,
      hasFilepickerObject: Array.isArray(calSub.objects) && calSub.objects.length > 0,
    },
    calendarEventForm: {
      accessible: !calFrag.error,
      fragmentSupported: !calFrag.error,
      classicFormSupported: true,
      editorType: 'editor_tiny',
      qfFormName: Array.isArray(calFrag.qf_inputs) && calFrag.qf_inputs[0] ? calFrag.qf_inputs[0] : '_qf__core_calendar_local_event_forms_create',
      maxbytes: calObj.maxbytes ? Number(calObj.maxbytes) : 524288000,
      areamaxbytes: calObj.areamaxbytes !== undefined ? Number(calObj.areamaxbytes) : -1,
      acceptedTypes: Array.isArray(calObj.accepted_types) ? calObj.accepted_types : [],
      uploadRepoId: calUploadRepo,
      repositories: calRepos,
    },
  };
}
