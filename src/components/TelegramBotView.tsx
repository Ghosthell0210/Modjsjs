import React, { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Play,
  Square,
  Trash2,
  ShieldCheck,
  AlertCircle,
  CheckCircle2,
  Terminal,
} from 'lucide-react';
import type { BotStatusResponse } from '../types/evisa.ts';

interface TelegramBotViewProps {
  botStatus: BotStatusResponse | null;
  onRefresh: () => Promise<void>;
}

export const TelegramBotView: React.FC<TelegramBotViewProps> = ({ botStatus, onRefresh }) => {
  const initializedRef = useRef(false);
  const [botToken, setBotToken] = useState('');
  const [defaultHost, setDefaultHost] = useState('https://aula.uclv.edu.cu/');
  const [defaultProxy, setDefaultProxy] = useState('');
  const [defaultMode, setDefaultMode] = useState<'calendar' | 'perfil'>('calendar');
  const [autoFallback, setAutoFallback] = useState(true);
  const [allowAllChats, setAllowAllChats] = useState(false);
  const [allowedIdsRaw, setAllowedIdsRaw] = useState('');

  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    if (botStatus && !initializedRef.current) {
      initializedRef.current = true;
      setDefaultHost(botStatus.config.defaultHost);
      setDefaultProxy(botStatus.config.defaultProxy);
      setDefaultMode(botStatus.config.defaultMode);
      setAutoFallback(botStatus.config.autoFallbackToCalendar);
      setAllowAllChats(botStatus.config.allowAllChats);
      setAllowedIdsRaw(botStatus.config.allowedChatIds.join(', '));
    }
  }, [botStatus]);

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      const allowedChatIds = allowedIdsRaw
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      const res = await fetch('/api/bot/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
          defaultHost,
          defaultProxy,
          defaultMode,
          autoFallbackToCalendar: autoFallback,
          allowAllChats,
          allowedChatIds,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'No se pudo guardar la configuración.');
      }
      setBotToken('');
      await onRefresh();
      setFeedback({ type: 'ok', text: 'Configuración aplicada en la memoria del servidor.' });
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Error guardando configuración.' });
    } finally {
      setSaving(false);
    }
  };

  const handleClearToken = async () => {
    setFeedback(null);
    const res = await fetch('/api/bot/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clearToken: true }),
    });
    if (res.ok) {
      await onRefresh();
      setFeedback({ type: 'ok', text: 'Token eliminado de la memoria del servidor.' });
    }
  };

  const handleToggleBot = async () => {
    setToggling(true);
    setFeedback(null);
    try {
      const endpoint = botStatus?.running ? '/api/bot/stop' : '/api/bot/start';
      const res = await fetch(endpoint, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Error cambiando el estado del bot.');
      }
      await onRefresh();
      setFeedback({
        type: 'ok',
        text: data.running ? 'Bot en línea esperando comandos de Telegram.' : 'Bot detenido.',
      });
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Fallo iniciando el bot.' });
    } finally {
      setToggling(false);
    }
  };

  const handleClearLogs = async () => {
    await fetch('/api/bot/clear-logs', { method: 'POST' });
    await onRefresh();
  };

  return (
    <div className="space-y-8">
      {/* Status Banner */}
      <section className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="p-2.5 bg-slate-100 rounded-md text-slate-700 shrink-0">
              <Bot className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-xl font-semibold text-slate-900">
                Motor Bot de Telegram (Subida Real EVISA)
              </h2>
              <p className="mt-1 text-sm text-slate-500">
                <span>
                  Estado: {botStatus?.running ? 'Activo en polling' : 'Detenido'}
                </span>
                <span className="mx-2" aria-hidden="true">·</span>
                <span>
                  Bot: {botStatus?.botUsername ? `@${botStatus.botUsername}` : 'Sin identificar'}
                </span>
                <span className="mx-2" aria-hidden="true">·</span>
                <span>
                  Token: {botStatus?.hasToken ? 'Configurado en servidor' : 'Pendiente'}
                </span>
                <span className="mx-2" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  Sesiones Moodle: {botStatus?.activeMoodleSessions ?? 0}
                </span>
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={toggling || (!botStatus?.running && !botStatus?.hasToken)}
            onClick={handleToggleBot}
            className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              botStatus?.running
                ? 'bg-red-600 hover:bg-red-700 text-white'
                : 'bg-blue-700 hover:bg-blue-800 text-white disabled:opacity-50'
            }`}
          >
            {botStatus?.running ? (
              <>
                <Square className="w-4 h-4" />
                Detener bot
              </>
            ) : (
              <>
                <Play className="w-4 h-4" />
                Iniciar bot
              </>
            )}
          </button>
        </div>

        {botStatus?.lastError && (
          <div className="mt-4 p-3 rounded-md bg-red-50 border border-red-200 text-xs text-red-700 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>Último error del bot: {botStatus.lastError}</span>
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
        {/* Config Form */}
        <section className="bg-white border border-slate-200 rounded-lg p-6">
          <h3 className="text-base font-semibold text-slate-900">
            Configuración Segura del Bot
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            El token de BotFather y las contraseñas enviadas por{' '}
            <code className="font-mono">/login</code> solo residen en la memoria del servidor.
          </p>

          <form onSubmit={handleSaveConfig} className="mt-5 space-y-4">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-medium text-slate-700">
                  Token de BotFather (TELEGRAM_BOT_TOKEN)
                </label>
                {botStatus?.hasToken && (
                  <button
                    type="button"
                    onClick={handleClearToken}
                    className="text-xs text-red-600 hover:underline"
                  >
                    Limpiar token
                  </button>
                )}
              </div>
              <input
                type="password"
                value={botToken}
                onChange={(e) => setBotToken(e.target.value)}
                placeholder={
                  botStatus?.hasToken
                    ? 'Token ya cargado en servidor (dejar vacío para conservar)'
                    : '123456789:ABCdef...'
                }
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Host Moodle predeterminado
                </label>
                <input
                  type="url"
                  value={defaultHost}
                  onChange={(e) => setDefaultHost(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Modo de subida predeterminado
                </label>
                <select
                  value={defaultMode}
                  onChange={(e) => setDefaultMode(e.target.value as 'calendar' | 'perfil')}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  <option value="calendar">Calendario (cualquier formato)</option>
                  <option value="perfil">Perfil (solo imágenes)</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Proxy HTTP / SOCKS5 predeterminado (opcional)
              </label>
              <input
                type="text"
                value={defaultProxy}
                onChange={(e) => setDefaultProxy(e.target.value)}
                placeholder="socks5h://host:puerto (vacío = conexión directa)"
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Chat IDs de Telegram autorizados (separados por coma)
              </label>
              <input
                type="text"
                value={allowedIdsRaw}
                onChange={(e) => setAllowedIdsRaw(e.target.value)}
                disabled={allowAllChats}
                placeholder="Ej. 123456789, 987654321"
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md disabled:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-2 pt-1">
              <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoFallback}
                  onChange={(e) => setAutoFallback(e.target.checked)}
                  className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                />
                <span>
                  Redirigir automáticamente a Calendario si se envía un archivo no-imagen en modo Perfil
                </span>
              </label>

              <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={allowAllChats}
                  onChange={(e) => setAllowAllChats(e.target.checked)}
                  className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
                />
                <span>
                  Permitir cualquier Chat ID (solo para pruebas rápidas; cada usuario usa su propio /login)
                </span>
              </label>
            </div>

            {feedback && (
              <div
                className={`p-3 rounded-md border text-xs flex items-center gap-2 ${
                  feedback.type === 'ok'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-red-50 border-red-200 text-red-700'
                }`}
              >
                {feedback.type === 'ok' ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 shrink-0" />
                )}
                <span>{feedback.text}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <ShieldCheck className="w-4 h-4" />
              {saving ? 'Guardando...' : 'Guardar configuración'}
            </button>
          </form>
        </section>

        {/* Commands Cheat Sheet */}
        <section className="bg-white border border-slate-200 rounded-lg p-6">
          <div className="flex items-center gap-2">
            <Terminal className="w-4 h-4 text-blue-700" />
            <h3 className="text-base font-semibold text-slate-900">
              Comandos Disponibles en Telegram
            </h3>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Flujo verificado para sesiones seguras y agrupación de partes en un único evento.
          </p>

          <dl className="mt-5 divide-y divide-slate-100 text-sm">
            <div className="py-2.5 flex flex-col sm:flex-row sm:justify-between gap-1">
              <dt className="font-mono text-xs font-medium text-blue-700">
                /login usuario contraseña
              </dt>
              <dd className="text-xs text-slate-600">
                Inicia sesión en EVISA, la guarda como cuenta predeterminada en .env y borra el mensaje.
              </dd>
            </div>
            <div className="py-2.5 flex flex-col sm:flex-row sm:justify-between gap-1">
              <dt className="font-mono text-xs font-medium text-blue-700">
                /mode calendar | perfil
              </dt>
              <dd className="text-xs text-slate-600">
                Alterna entre Calendario (universal) y Perfil (avatares).
              </dd>
            </div>
            <div className="py-2.5 flex flex-col sm:flex-row sm:justify-between gap-1">
              <dt className="font-mono text-xs font-medium text-blue-700">
                /bundle Nombre del evento
              </dt>
              <dd className="text-xs text-slate-600">
                Abre un lote para acumular múltiples archivos o partes.
              </dd>
            </div>
            <div className="py-2.5 flex flex-col sm:flex-row sm:justify-between gap-1">
              <dt className="font-mono text-xs font-medium text-blue-700">/publish</dt>
              <dd className="text-xs text-slate-600">
                Publica todas las partes del lote en un único evento.
              </dd>
            </div>
            <div className="py-2.5 flex flex-col sm:flex-row sm:justify-between gap-1">
              <dt className="font-mono text-xs font-medium text-blue-700">/descargar &lt;url&gt;</dt>
              <dd className="text-xs text-slate-600">
                Inicia sesión en EVISA, descarga con progreso y envía el archivo al chat.
              </dd>
            </div>
            <div className="py-2.5 flex flex-col sm:flex-row sm:justify-between gap-1">
              <dt className="font-mono text-xs font-medium text-blue-700">
                /proxy &lt;url|off&gt;
              </dt>
              <dd className="text-xs text-slate-600">Configura o desactiva proxy HTTP/SOCKS.</dd>
            </div>
            <div className="py-2.5 flex flex-col sm:flex-row sm:justify-between gap-1">
              <dt className="font-mono text-xs font-medium text-blue-700">
                /actualizar · /actualiza · /update
              </dt>
              <dd className="text-xs text-slate-600">
                Sincroniza con GitHub (enlaza automáticamente si falta .git tras subir el ZIP) y reinicia si hay cambios.
              </dd>
            </div>
            <div className="py-2.5 flex flex-col sm:flex-row sm:justify-between gap-1">
              <dt className="font-mono text-xs font-medium text-blue-700">/status · /logout</dt>
              <dd className="text-xs text-slate-600">
                Consulta estado actual o cierra sesión y elimina la cuenta predeterminada.
              </dd>
            </div>
          </dl>

          <div className="mt-4 pt-4 border-t border-slate-100 text-xs text-slate-500 space-y-1.5">
            <p>
              Bot API estándar limita a 20 MB entrada / 50 MB salida. Descarga el paquete Python para
              PluggedHost e ingresa tu API_ID y API_HASH para subir y descargar hasta 2 GB por MTProto
              acelerado (<code className="font-mono">cryptg</code> + conexiones paralelas), usando la
              carpeta local del bot y división por rangos sin duplicar partes en disco.
            </p>
            <p>
              EVISA deshabilita todos los tokens web (<code className="font-mono">login/token.php</code>,{' '}
              <code className="font-mono">managetoken.php</code> y <code className="font-mono">tokenpluginfile.php</code>).
              El bot mantiene intactos los enlaces de <code className="font-mono">aula.uclv.edu.cu</code> sin
              intermediarios para descargar sin gastar megas manteniendo tu sesión iniciada en el navegador o ADM.
            </p>
          </div>
        </section>
      </div>

      {/* Activity Table */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-slate-900">
              Registro Sanitizado de Actividad del Bot
            </h3>
            <p className="text-xs text-slate-500">
              Todas las contraseñas, cookies y tokens se redactan automáticamente antes de mostrarse.
            </p>
          </div>
          <button
            type="button"
            onClick={handleClearLogs}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Limpiar registro
          </button>
        </div>

        {!botStatus?.logs.length ? (
          <div className="py-12 px-6 text-center text-sm text-slate-500">
            No hay eventos registrados todavía. Configura el token e inicia el bot para recibir
            comandos y archivos desde Telegram.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                  <th className="py-2.5 px-6">Hora</th>
                  <th className="py-2.5 px-4">Chat ID</th>
                  <th className="py-2.5 px-4">Nivel</th>
                  <th className="py-2.5 px-6">Detalle</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {botStatus.logs.map((entry) => (
                  <tr key={entry.id} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-6 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                      {new Date(entry.timestamp).toLocaleTimeString('es-ES')}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-slate-700">
                      {entry.chatId}
                    </td>
                    <td
                      className={`py-2.5 px-4 font-medium whitespace-nowrap ${
                        entry.level === 'error'
                          ? 'text-red-700'
                          : entry.level === 'warning'
                          ? 'text-amber-700'
                          : entry.level === 'success'
                          ? 'text-emerald-700'
                          : 'text-slate-600'
                      }`}
                    >
                      {entry.level}
                    </td>
                    <td className="py-2.5 px-6 text-slate-700">{entry.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
