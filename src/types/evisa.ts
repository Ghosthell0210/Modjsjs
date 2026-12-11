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

export interface CodeComparisonItem {
  area: string;
  originalMethod: string;
  originalIssue: string;
  verifiedEvisaBehavior: string;
  fixedStrategy: string;
}

export interface EndpointReferenceItem {
  step: string;
  method: string;
  endpoint: string;
  parameters: string;
  response: string;
}

export interface BotActivityEntry {
  id: string;
  timestamp: string;
  chatId: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

export interface BotStatusResponse {
  hasToken: boolean;
  running: boolean;
  botUsername: string | null;
  lastError: string | null;
  activeMoodleSessions: number;
  config: {
    defaultHost: string;
    defaultProxy: string;
    defaultMode: 'calendar' | 'perfil';
    autoFallbackToCalendar: boolean;
    allowedChatIds: string[];
    allowAllChats: boolean;
  };
  logs: BotActivityEntry[];
}

export interface UploadedFileResult {
  name: string;
  size: number;
  draftUrl: string;
  persistentUrl: string;
}

export interface UploadResult {
  target: 'calendar' | 'perfil';
  routedFromProfile?: boolean;
  notice?: string;
  eventId?: number;
  eventName?: string;
  eventUrl?: string;
  profileUrl?: string;
  itemid: string;
  files: UploadedFileResult[];
}

export interface PythonModuleFile {
  filename: string;
  title: string;
  description: string;
  content: string;
}
