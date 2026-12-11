import JSZip from 'jszip';

export interface PythonModuleFile {
  filename: string;
  title: string;
  description: string;
  content: string;
}

const MOODLE_CLIENT_PY = `import html as html_lib
import json
import os
import re
import urllib.parse
from datetime import datetime, timezone
from typing import Dict, List, Optional

import requests
from bs4 import BeautifulSoup


class ProfileRestrictionError(Exception):
    """Se lanza cuando la instancia Moodle restringe el formato o cantidad en Perfil."""


class MoodleEvisaClient:
    """Cliente Moodle verificado para aula.uclv.edu.cu (EVISA) y Moodle 4.x Boost."""

    def __init__(
        self,
        username: str,
        password: str,
        host: str = "https://aula.uclv.edu.cu/",
        proxy_url: Optional[str] = None,
    ):
        self.username = username.strip()
        self.password = password
        self.base_url = host.strip().rstrip("/") + "/"
        self.proxies = {"http": proxy_url, "https": proxy_url} if proxy_url else None

        self.session = requests.Session()
        self.session.headers.update(
            {
                "User-Agent": (
                    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
                )
            }
        )
        if self.proxies:
            self.session.proxies.update(self.proxies)

        self.sesskey = ""
        self.userid = ""
        self.theme = ""
        self.home_context_id = "2"
        self.logged_in = False

    @staticmethod
    def _extract_m_cfg(html: str) -> dict:
        match = re.search(r"M\\.cfg\\s*=\\s*(\\{.*?\\});", html, re.DOTALL)
        if not match:
            return {}
        try:
            return json.loads(match.group(1))
        except Exception:
            return {}

    @staticmethod
    def _extract_repositories(text: str) -> List[Dict[str, str]]:
        seen = {}
        pattern = re.compile(
            r'"id"\\s*:\\s*"?(\\d+)"?\\s*,\\s*"name"\\s*:\\s*"([^"]+)"[^}]*?"type"\\s*:\\s*"([^"]+)"'
        )
        for m in pattern.finditer(text):
            rid = m.group(1)
            if rid not in seen:
                seen[rid] = {"id": rid, "name": m.group(2), "type": m.group(3)}
        return list(seen.values())

    def login(self) -> bool:
        self.sesskey = ""
        self.userid = ""
        self.logged_in = False

        r_get = self.session.get(self.base_url + "login/index.php", timeout=30)
        r_get.raise_for_status()
        soup_get = BeautifulSoup(r_get.text, "html.parser")

        lt_el = soup_get.find("input", {"name": "logintoken"})
        anc_el = soup_get.find("input", {"name": "anchor"})
        payload = {
            "anchor": anc_el.get("value", "") if anc_el else "",
            "logintoken": lt_el.get("value", "") if lt_el else "",
            "username": self.username,
            "password": self.password,
            "rememberusername": "1",
        }

        r_post = self.session.post(self.base_url + "login/index.php", data=payload, timeout=30)
        r_post.raise_for_status()

        m_cfg = self._extract_m_cfg(r_post.text)
        soup_post = BeautifulSoup(r_post.text, "html.parser")

        self.sesskey = m_cfg.get("sesskey") or ""
        if not self.sesskey:
            sk_el = soup_post.find("input", {"name": "sesskey"})
            self.sesskey = sk_el.get("value", "") if sk_el else ""

        self.theme = m_cfg.get("theme", "")
        if m_cfg.get("contextid"):
            self.home_context_id = str(m_cfg["contextid"])

        nav_el = soup_post.find(id="nav-notification-popover-container")
        if nav_el and nav_el.has_attr("data-userid"):
            self.userid = str(nav_el["data-userid"])
        else:
            m_uid = re.search(r'data-userid="(\\d+)"', r_post.text) or re.search(
                r"/user/profile\\.php\\?id=(\\d+)", r_post.text
            )
            self.userid = m_uid.group(1) if m_uid else ""

        if "/login/index.php" in r_post.url or not self.sesskey:
            return False

        self.logged_in = True
        return True

    def logout(self) -> None:
        try:
            if self.sesskey:
                self.session.get(
                    f"{self.base_url}login/logout.php",
                    params={"sesskey": self.sesskey},
                    timeout=10,
                )
        except Exception:
            pass
        finally:
            self.logged_in = False
            self.sesskey = ""

    def _upload_to_ajax(
        self,
        file_path: str,
        repo_id: str,
        itemid: str,
        env: str,
        client_id: str,
        maxbytes: str,
        areamaxbytes: str,
        ctx_id: str,
    ) -> dict:
        filename = os.path.basename(file_path)
        size_bytes = os.path.getsize(file_path)
        max_num = int(maxbytes) if str(maxbytes).lstrip("-").isdigit() else 0
        if max_num > 0 and size_bytes > max_num:
            raise ValueError(f"El archivo '{filename}' ({size_bytes} B) excede maxbytes ({max_num} B).")

        data = {
            "title": filename,
            "author": self.username,
            "license": "unknown",
            "itemid": str(itemid),
            "repo_id": str(repo_id),
            "p": "",
            "page": "",
            "env": env,
            "sesskey": self.sesskey,
            "client_id": client_id,
            "maxbytes": str(maxbytes),
            "areamaxbytes": str(areamaxbytes),
            "ctx_id": str(ctx_id),
            "savepath": "/",
        }

        with open(file_path, "rb") as fh:
            resp = self.session.post(
                f"{self.base_url}repository/repository_ajax.php?action=upload",
                data=data,
                files={"repo_upload_file": (filename, fh)},
                timeout=120,
            )

        parsed = resp.json()
        if isinstance(parsed, dict) and parsed.get("error"):
            raise RuntimeError(f"Error Moodle en '{filename}': {parsed['error']}")
        if not isinstance(parsed, dict) or "url" not in parsed:
            raise RuntimeError(f"Respuesta inesperada de repository_ajax.php para '{filename}'.")
        return parsed

    def upload_file_perfil(
        self,
        file_paths: List[str],
        auto_fallback_calendar: bool = True,
        event_name: Optional[str] = None,
    ) -> dict:
        if not self.logged_in and not self.login():
            raise RuntimeError("No se pudo iniciar sesión en Moodle.")

        edit_url = (
            f"{self.base_url}user/edit.php?id={self.userid}&returnto=profile"
            if self.userid
            else f"{self.base_url}user/edit.php"
        )
        r_edit = self.session.get(edit_url, timeout=30)
        if "/login/index.php" in r_edit.url:
            if not self.login():
                raise RuntimeError("La sesión de Moodle expiró y no pudo renovarse.")
            r_edit = self.session.get(edit_url, timeout=30)
        r_edit.raise_for_status()
        html = r_edit.text
        soup = BeautifulSoup(html, "html.parser")

        repos = self._extract_repositories(html)
        upload_repo_id = next((r["id"] for r in repos if r["type"] == "upload"), "5")

        accepted_match = re.search(r'"accepted_types"\\s*:\\s*(\\[[^\\]]*\\])', html)
        accepted_exts = [".gif", ".jpe", ".jpeg", ".jpg", ".png"]
        if accepted_match:
            try:
                accepted_exts = [e.lower() for e in json.loads(accepted_match.group(1))]
            except Exception:
                pass

        has_desc_editor = "description_editor" in html
        first_ext = os.path.splitext(file_paths[0])[1].lower() if file_paths else ""
        is_single_valid_image = len(file_paths) == 1 and first_ext in accepted_exts

        if not has_desc_editor and not is_single_valid_image:
            reason = (
                f"EVISA solo admite 1 imagen ({', '.join(accepted_exts)}) en Perfil; "
                f"recibido '{os.path.basename(file_paths[0])}'."
            )
            if auto_fallback_calendar:
                cal_res = self.upload_file_calendar(
                    file_paths,
                    event_name=event_name or f"Respaldo {os.path.basename(file_paths[0])}",
                )
                cal_res["routed_from_profile"] = True
                cal_res["notice"] = reason + " Redirigido automáticamente a Calendario."
                return cal_res
            raise ProfileRestrictionError(reason)

        # Preservar todos los campos actuales del formulario para no perder datos de la cuenta
        form = soup.find("form", {"class": re.compile("mform")}) or soup
        form_data = []
        for el in form.find_all(["input", "select", "textarea"]):
            name = el.get("name")
            if not name or name in ("cancel", "submitbutton"):
                continue
            tag = el.name.lower()
            if tag == "input":
                itype = (el.get("type") or "text").lower()
                if itype in ("submit", "button", "file", "reset"):
                    continue
                if itype in ("checkbox", "radio") and not el.has_attr("checked"):
                    continue
                form_data.append((name, el.get("value", "")))
            elif tag == "textarea":
                form_data.append((name, el.get_text() or ""))
            elif tag == "select":
                opts = el.find_all("option", selected=True)
                if opts:
                    for opt in opts:
                        form_data.append((name, opt.get("value", opt.get_text())))
                else:
                    first_opt = el.find("option")
                    form_data.append((name, first_opt.get("value", "") if first_opt else ""))

        itemid = next((v for k, v in form_data if k == "imagefile" and v), "")
        if not itemid:
            m_it = re.search(r'"itemid"\\s*:\\s*(\\d+)', html)
            itemid = m_it.group(1) if m_it else ""

        client_id = (re.search(r'"client_id"\\s*:\\s*"([^"]+)"', html) or [None, "filemanager"])[1]
        maxbytes = (re.search(r'"maxbytes"\\s*:\\s*"?(-?\\d+)"?', html) or [None, "524288000"])[1]
        areamaxbytes = (re.search(r'"areamaxbytes"\\s*:\\s*"?(-?\\d+)"?', html) or [None, "-1"])[1]
        ctx_m = re.search(r'"context"\\s*:\\s*\\{"id"\\s*:\\s*(\\d+)', html)
        ctx_id = ctx_m.group(1) if ctx_m else self.home_context_id

        up = self._upload_to_ajax(
            file_paths[0],
            repo_id=upload_repo_id,
            itemid=itemid,
            env="filemanager",
            client_id=client_id,
            maxbytes=maxbytes,
            areamaxbytes=areamaxbytes,
            ctx_id=ctx_id,
        )

        submit_el = form.find(attrs={"name": "submitbutton"})
        submit_val = submit_el.get("value", "Actualizar información personal") if submit_el else "Actualizar información personal"

        # Actualizar imagefile, sesskey y submitbutton
        payload = [(k, v) for k, v in form_data if k not in ("imagefile", "sesskey")]
        payload.extend([("imagefile", itemid), ("sesskey", self.sesskey), ("submitbutton", submit_val)])

        r_save = self.session.post(f"{self.base_url}user/edit.php", data=payload, timeout=30)
        r_save.raise_for_status()

        profile_url = f"{self.base_url}user/profile.php?id={self.userid}"
        return {
            "target": "perfil",
            "profile_url": profile_url,
            "files": [{"name": up["file"], "draft_url": up["url"], "persistent_url": profile_url}],
        }

    def upload_file_calendar(
        self,
        file_paths: List[str],
        event_name: Optional[str] = None,
    ) -> dict:
        if not self.logged_in and not self.login():
            raise RuntimeError("No se pudo iniciar sesión en Moodle.")

        frag_url = f"{self.base_url}lib/ajax/service.php?sesskey={urllib.parse.quote(self.sesskey)}&info=core_get_fragment"
        frag_payload = [
            {
                "index": 0,
                "methodname": "core_get_fragment",
                "args": {
                    "component": "core_calendar",
                    "callback": "event_form",
                    "contextid": 1,
                    "args": [],
                },
            }
        ]
        r_frag = self.session.post(frag_url, json=frag_payload, timeout=30)
        r_frag.raise_for_status()
        frag_json = r_frag.json()
        if not isinstance(frag_json, list) or frag_json[0].get("error"):
            # Reintentar una vez si la sesión expiró
            if self.login():
                frag_url = f"{self.base_url}lib/ajax/service.php?sesskey={urllib.parse.quote(self.sesskey)}&info=core_get_fragment"
                r_frag = self.session.post(frag_url, json=frag_payload, timeout=30)
                r_frag.raise_for_status()
                frag_json = r_frag.json()
            if not isinstance(frag_json, list) or frag_json[0].get("error"):
                raise RuntimeError("No se pudo obtener core_calendar/event_form.")

        data_frag = frag_json[0]["data"]
        f_html = data_frag.get("html", "")
        f_js = data_frag.get("javascript", "")
        combined = f_html + "\\n" + f_js
        soup_frag = BeautifulSoup(f_html, "html.parser")

        itemid_el = soup_frag.find("input", {"name": "description[itemid]"})
        if not itemid_el or not itemid_el.get("value"):
            raise RuntimeError("No se encontró description[itemid] en el formulario de evento.")
        itemid = str(itemid_el["value"])

        qf_el = soup_frag.find("input", {"name": re.compile(r"^_qf__")})
        qf_name = qf_el["name"] if qf_el else "_qf__core_calendar_local_event_forms_create"

        uid_el = soup_frag.find("input", {"name": "userid"})
        form_uid = uid_el.get("value", self.userid) if uid_el else self.userid

        obj = soup_frag.find("object", {"type": "text/html"})
        ctx_id, maxbytes, areamaxbytes, client_id = "5378", "524288000", "-1", "tiny_editor"
        if obj and obj.get("data"):
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(obj["data"]).query)
            ctx_id = qs.get("ctx_id", [ctx_id])[0]
            maxbytes = qs.get("maxbytes", [maxbytes])[0]
            areamaxbytes = qs.get("areamaxbytes", [areamaxbytes])[0]
            client_id = qs.get("client_id", [client_id])[0]
        if client_id == "tiny_editor":
            m_cid = re.search(r'"client_id"\\s*:\\s*"([^"]+)"', combined)
            if m_cid:
                client_id = m_cid.group(1)

        repos = self._extract_repositories(combined)
        upload_repo_id = next((r["id"] for r in repos if r["type"] == "upload"), "5")

        # Subir todas las partes bajo el MISMO description[itemid]
        uploaded_parts = []
        for path in file_paths:
            up = self._upload_to_ajax(
                path,
                repo_id=upload_repo_id,
                itemid=itemid,
                env="editor",
                client_id=client_id,
                maxbytes=maxbytes,
                areamaxbytes=areamaxbytes,
                ctx_id=ctx_id,
            )
            uploaded_parts.append(up)

        title = event_name or (
            uploaded_parts[0]["file"]
            if len(uploaded_parts) == 1
            else f"{uploaded_parts[0]['file']} ({len(uploaded_parts)} partes)"
        )
        links_li = "".join(
            f'<li><a href="{html_lib.escape(p["url"], quote=True)}">{html_lib.escape(p["file"])}</a></li>'
            for p in uploaded_parts
        )
        desc_html = f"<p>Archivos adjuntos:</p><ul>{links_li}</ul>"

        now = datetime.now(timezone.utc)
        formdata = urllib.parse.urlencode(
            {
                "id": "0",
                "userid": form_uid,
                "modulename": "",
                "instance": "0",
                "visible": "1",
                "eventtype": "user",
                "sesskey": self.sesskey,
                qf_name: "1",
                "name": title,
                "timestart[day]": str(now.day),
                "timestart[month]": str(now.month),
                "timestart[year]": str(now.year),
                "timestart[hour]": str(now.hour),
                "timestart[minute]": str(now.minute),
                "description[text]": desc_html,
                "description[format]": "1",
                "description[itemid]": itemid,
                "location": "",
                "duration": "0",
            }
        )

        submit_url = (
            f"{self.base_url}lib/ajax/service.php?sesskey={urllib.parse.quote(self.sesskey)}"
            "&info=core_calendar_submit_create_update_form"
        )
        r_sub = self.session.post(
            submit_url,
            json=[
                {
                    "index": 0,
                    "methodname": "core_calendar_submit_create_update_form",
                    "args": {"formdata": formdata},
                }
            ],
            timeout=30,
        )
        r_sub.raise_for_status()
        sub_json = r_sub.json()
        if not isinstance(sub_json, list) or sub_json[0].get("error"):
            raise RuntimeError("Moodle rechazó la creación del evento en calendario.")

        event_data = sub_json[0]["data"]["event"]
        soup_desc = BeautifulSoup(event_data.get("description", ""), "html.parser")
        persistent_links = [a.get("href") for a in soup_desc.find_all("a") if a.get("href")]

        files_out = []
        for idx, part in enumerate(uploaded_parts):
            files_out.append(
                {
                    "name": part["file"],
                    "draft_url": part["url"],
                    "persistent_url": persistent_links[idx] if idx < len(persistent_links) else part["url"],
                }
            )

        return {
            "target": "calendar",
            "event_id": event_data.get("id"),
            "event_name": event_data.get("name", title),
            "event_url": event_data.get("viewurl", f"{self.base_url}calendar/view.php"),
            "files": files_out,
        }
`;

const MAIN_BOT_PY = `import os
import sys
import tempfile
import threading
from typing import Optional
from dotenv import load_dotenv
from telegram import Update
from telegram.ext import Application, CommandHandler, ContextTypes, MessageHandler, filters

from MoodleClient import MoodleEvisaClient, ProfileRestrictionError

load_dotenv()

USER_SESSIONS = {}
DEFAULT_MOODLE = {"client": None, "username": None}


def ask_console(prompt_text: str, default: str = "", strip_quotes: bool = False) -> str:
    print(prompt_text, end="", flush=True)
    try:
        val = input().strip()
    except EOFError:
        val = ""
    if strip_quotes and val:
        val = val.strip('"').strip("'").strip()
    return val if val else default


def save_env_config(token: str, host: str, proxy: str, allowed_ids: str) -> None:
    lines = [
        f"TELEGRAM_BOT_TOKEN={token}",
        f"AULA_HOST={host}",
        f"AULA_PROXY={proxy}",
        f"ALLOWED_CHAT_IDS={allowed_ids}",
    ]
    with open(".env", "w", encoding="utf-8") as fh:
        fh.write("\\n".join(lines) + "\\n")


def prompt_moodle_login_console(host: str, proxy: Optional[str]) -> None:
    print("\\n--- Iniciar sesión en Moodle desde consola ---", flush=True)
    user = ask_console("Escribe el USUARIO de Moodle y presiona Enter: ")
    if not user:
        print("  -> Cancelado: no escribiste ningún usuario.\\n", flush=True)
        return
    print(f"  -> Usuario ingresado: {user}", flush=True)
    password = ask_console(
        f"Escribe la CONTRASEÑA de Moodle para '{user}' (solo memoria, no se guarda): "
    )
    if not password:
        print("  -> Cancelado: contraseña vacía.\\n", flush=True)
        return
    print("  -> Conectando con Moodle...", flush=True)
    try:
        client = MoodleEvisaClient(user, password, host=host, proxy_url=proxy)
        if client.login():
            DEFAULT_MOODLE["client"] = client
            DEFAULT_MOODLE["username"] = user
            print(
                f"  -> Sesión Moodle iniciada para '{user}' (tema: {client.theme or 'moodle'}).\\n",
                flush=True,
            )
        else:
            print("  -> Moodle rechazó las credenciales.\\n", flush=True)
    except Exception as exc:
        print(f"  -> Error conectando con Moodle: {exc}\\n", flush=True)


def interactive_console_setup() -> str:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    host = os.environ.get("AULA_HOST", "https://aula.uclv.edu.cu/").strip() or "https://aula.uclv.edu.cu/"
    proxy = os.environ.get("AULA_PROXY", "").strip()
    allowed = os.environ.get("ALLOWED_CHAT_IDS", "").strip()

    if token and os.environ.get("CONSOLE_SETUP") != "1":
        return token

    print("\\n============================================================", flush=True)
    print(" CONFIGURACION DE CREDENCIALES EN CONSOLA (PluggedHost)", flush=True)
    print(" Escribe cada dato cuando se solicite y presiona Enter.", flush=True)
    print("============================================================\\n", flush=True)

    while not token:
        token = ask_console(
            "[1/5] Escribe el TOKEN del Bot de Telegram (obtenido en @BotFather): ",
            strip_quotes=True,
        )
        if not token:
            print("  -> El token es obligatorio para arrancar el bot.", flush=True)
    print("  -> Token de Telegram recibido correctamente (no se muestra por seguridad).", flush=True)

    host_in = ask_console(
        f"[2/5] Escribe la URL de Moodle [Enter para '{host}']: ",
        default=host,
        strip_quotes=True,
    )
    host = host_in.rstrip("/") + "/"
    print(f"  -> Host Moodle configurado: {host}", flush=True)

    proxy_in = ask_console(
        "[3/5] Escribe el Proxy HTTP o SOCKS5 [Enter si es conexión directa]: ",
        default=proxy,
        strip_quotes=True,
    )
    proxy = proxy_in
    print(f"  -> Proxy configurado: {proxy if proxy else 'Conexión directa'}", flush=True)

    allowed_in = ask_console(
        "[4/5] Escribe los Chat IDs autorizados separados por coma [Enter para todos]: ",
        default=allowed,
    )
    allowed = allowed_in
    print(f"  -> Chats permitidos: {allowed if allowed else 'Cualquier chat'}", flush=True)

    os.environ["TELEGRAM_BOT_TOKEN"] = token
    os.environ["AULA_HOST"] = host
    os.environ["AULA_PROXY"] = proxy
    os.environ["ALLOWED_CHAT_IDS"] = allowed

    want_moodle = ask_console(
        "[5/5] ¿Quieres escribir ahora tu usuario y contraseña de Moodle en consola? (s/N): ",
        default="n",
    ).lower()
    if want_moodle in ("s", "si", "sí", "y", "yes"):
        prompt_moodle_login_console(host, proxy or None)
    else:
        print("  -> Omitido. Podrás iniciar sesión luego en Telegram con /login o escribiendo 'login' aquí.", flush=True)

    save_env = ask_console(
        "[Guardar] ¿Guardar token, host, proxy y chats en .env para próximos reinicios? "
        "(La contraseña de Moodle NUNCA se guarda) (S/n): ",
        default="s",
    ).lower()
    if save_env in ("s", "si", "sí", "y", "yes"):
        save_env_config(token, host, proxy, allowed)
        print("  -> Configuración guardada en .env.\\n", flush=True)

    return token


def console_command_listener() -> None:
    print(
        "------------------------------------------------------------\\n"
        "Consola interactiva lista. Comandos disponibles aquí:\\n"
        "  login  -> Escribir usuario y contraseña de Moodle ahora\\n"
        "  estado -> Ver host, proxy y sesión Moodle activa\\n"
        "  config -> Volver a pedir Token/Host/Proxy y guardar .env\\n"
        "------------------------------------------------------------",
        flush=True,
    )
    while True:
        try:
            cmd = input().strip().lower()
        except EOFError:
            break
        except Exception:
            break

        if not cmd:
            continue
        host = os.environ.get("AULA_HOST", "https://aula.uclv.edu.cu/")
        proxy = os.environ.get("AULA_PROXY") or None
        if cmd == "login":
            prompt_moodle_login_console(host, proxy)
        elif cmd == "estado":
            logged = bool(DEFAULT_MOODLE["client"] and DEFAULT_MOODLE["client"].logged_in)
            print(
                f"Host: {host} | Proxy: {proxy or 'Directo'} | "
                f"Sesión consola: {DEFAULT_MOODLE['username'] if logged else 'Inactiva'}",
                flush=True,
            )
        elif cmd == "config":
            old_tok = os.environ.get("TELEGRAM_BOT_TOKEN", "")
            os.environ["CONSOLE_SETUP"] = "1"
            new_tok = interactive_console_setup()
            os.environ.pop("CONSOLE_SETUP", None)
            if new_tok != old_tok:
                print(
                    "  -> Cambiaste el Token de Telegram. Reinicia el servidor en PluggedHost para aplicarlo.",
                    flush=True,
                )
        else:
            print("Comando de consola no reconocido. Usa: login, estado o config.", flush=True)


def parse_allowed_ids() -> set:
    raw = os.environ.get("ALLOWED_CHAT_IDS", "").strip()
    if not raw:
        return set()
    return {item.strip() for item in raw.split(",") if item.strip()}


def is_authorized(chat_id: int) -> bool:
    allowed_ids = parse_allowed_ids()
    if not allowed_ids:
        return True
    return str(chat_id) in allowed_ids


def get_cfg(chat_id: int) -> dict:
    if chat_id not in USER_SESSIONS:
        USER_SESSIONS[chat_id] = {
            "host": os.environ.get("AULA_HOST", "https://aula.uclv.edu.cu/"),
            "proxy": os.environ.get("AULA_PROXY") or None,
            "mode": "calendar",
            "client": None,
            "username": None,
            "bundle_name": None,
            "bundle_files": [],
        }
    return USER_SESSIONS[chat_id]


def resolve_client(cfg: dict):
    if cfg["client"] and cfg["client"].logged_in:
        return cfg["client"], cfg["username"]
    if DEFAULT_MOODLE["client"] and DEFAULT_MOODLE["client"].logged_in:
        return DEFAULT_MOODLE["client"], DEFAULT_MOODLE["username"]
    return None, None


async def cmd_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update.effective_chat.id):
        await update.message.reply_text(f"Acceso restringido. Tu Chat ID es: {update.effective_chat.id}")
        return
    await update.message.reply_text(
        "Bot EVISA (aula.uclv.edu.cu)\\n"
        "/login <usuario> <pass> - Iniciar sesión (borra el mensaje)\\n"
        "/logout - Cerrar sesión\\n"
        "/mode <calendar|perfil> - Elegir destino\\n"
        "/bundle <nombre> - Agrupar partes en 1 evento\\n"
        "/publish - Publicar lote en Calendario\\n"
        "/cancel - Cancelar lote pendiente\\n"
        "/host <url> - Cambiar host Moodle\\n"
        "/proxy <url|off> - Proxy HTTP/SOCKS5 opcional\\n"
        "/status - Ver estado actual"
    )


async def cmd_host(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update.effective_chat.id):
        return
    cfg = get_cfg(update.effective_chat.id)
    if not context.args:
        await update.message.reply_text(f"Host actual: {cfg['host']}")
        return
    cfg["host"] = context.args[0].strip().rstrip("/") + "/"
    cfg["client"] = None
    await update.message.reply_text(f"Host actualizado a: {cfg['host']}")


async def cmd_proxy(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update.effective_chat.id):
        return
    cfg = get_cfg(update.effective_chat.id)
    val = context.args[0].strip() if context.args else ""
    if not val or val.lower() == "off":
        cfg["proxy"] = None
        await update.message.reply_text("Proxy desactivado.")
        return
    cfg["proxy"] = val
    await update.message.reply_text("Proxy configurado correctamente.")


async def cmd_login(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update.effective_chat.id):
        return
    cfg = get_cfg(update.effective_chat.id)
    try:
        await update.message.delete()
    except Exception:
        pass

    if len(context.args) < 2:
        await update.effective_chat.send_message("Uso: /login <usuario> <contraseña>")
        return

    username = context.args[0]
    password = " ".join(context.args[1:])
    client = MoodleEvisaClient(username, password, host=cfg["host"], proxy_url=cfg["proxy"])
    try:
        if client.login():
            cfg["client"] = client
            cfg["username"] = username
            await update.effective_chat.send_message(
                f"Sesión iniciada como {username} (tema: {client.theme or 'moodle'})."
            )
        else:
            await update.effective_chat.send_message("Credenciales rechazadas por Moodle.")
    except Exception as exc:
        await update.effective_chat.send_message(f"Error al iniciar sesión: {exc}")


async def cmd_logout(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update.effective_chat.id):
        return
    cfg = get_cfg(update.effective_chat.id)
    if cfg["client"]:
        cfg["client"].logout()
    cfg["client"] = None
    cfg["username"] = None
    cfg["bundle_files"] = []
    cfg["bundle_name"] = None
    await update.message.reply_text("Sesión cerrada correctamente.")


async def cmd_mode(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update.effective_chat.id):
        return
    cfg = get_cfg(update.effective_chat.id)
    mode = (context.args[0] if context.args else "").lower()
    if mode not in ("calendar", "perfil"):
        await update.message.reply_text("Usa: /mode calendar o /mode perfil")
        return
    cfg["mode"] = mode
    await update.message.reply_text(f"Modo activo: {mode}")


async def cmd_bundle(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update.effective_chat.id):
        return
    cfg = get_cfg(update.effective_chat.id)
    name = " ".join(context.args).strip()
    if not name:
        await update.message.reply_text("Uso: /bundle <nombre_del_evento>")
        return
    cfg["bundle_name"] = name
    cfg["bundle_files"] = []
    await update.message.reply_text(f"Lote '{name}' abierto. Envía los archivos y luego /publish.")


async def cmd_cancel(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update.effective_chat.id):
        return
    cfg = get_cfg(update.effective_chat.id)
    for p in cfg["bundle_files"]:
        if os.path.exists(p):
            os.remove(p)
    cfg["bundle_files"] = []
    cfg["bundle_name"] = None
    await update.message.reply_text("Lote cancelado.")


async def cmd_status(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update.effective_chat.id):
        return
    cfg = get_cfg(update.effective_chat.id)
    client, active_user = resolve_client(cfg)
    await update.message.reply_text(
        f"Host: {cfg['host']}\\n"
        f"Sesión Moodle: {'Activa (' + str(active_user) + ')' if client else 'Inactiva'}\\n"
        f"Modo: {cfg['mode']}\\n"
        f"Lote pendiente: {cfg['bundle_name'] or 'Ninguno'} ({len(cfg['bundle_files'])} partes)"
    )


async def cmd_publish(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update.effective_chat.id):
        return
    cfg = get_cfg(update.effective_chat.id)
    client, _ = resolve_client(cfg)
    if not client:
        await update.message.reply_text("Primero inicia sesión con /login o desde la consola.")
        return
    if not cfg["bundle_files"]:
        await update.message.reply_text("No hay archivos pendientes en el lote.")
        return

    files = list(cfg["bundle_files"])
    title = cfg["bundle_name"] or os.path.basename(files[0])
    cfg["bundle_files"] = []
    cfg["bundle_name"] = None

    await update.message.reply_text(f"Subiendo y agrupando {len(files)} partes en un único evento...")
    try:
        res = client.upload_file_calendar(files, event_name=title)
        links = "\\n".join(f"- {f['name']}: {f['persistent_url']}" for f in res["files"])
        await update.message.reply_text(
            f"Evento único creado (ID {res['event_id']}): {res['event_name']}\\n{links}"
        )
    except Exception as exc:
        await update.message.reply_text(f"Error publicando lote: {exc}")
    finally:
        for p in files:
            if os.path.exists(p):
                os.remove(p)


async def handle_file(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update.effective_chat.id):
        return
    cfg = get_cfg(update.effective_chat.id)
    client, _ = resolve_client(cfg)
    if not client:
        await update.message.reply_text("Primero inicia sesión con /login o desde la consola.")
        return

    doc = (
        update.message.document
        or update.message.video
        or update.message.audio
        or (update.message.photo[-1] if update.message.photo else None)
    )
    if not doc:
        return

    file_size = getattr(doc, "file_size", 0) or 0
    if file_size > 20 * 1024 * 1024:
        await update.message.reply_text(
            "Telegram Bot API limita la descarga estándar a 20 MB por archivo. "
            "Divide el archivo en partes <= 20 MB y agrúpalas con /bundle y /publish."
        )
        return

    tg_file = await context.bot.get_file(doc.file_id)
    fname = getattr(doc, "file_name", None) or f"archivo_{update.message.message_id}.jpg"
    tmp_path = os.path.join(tempfile.gettempdir(), os.path.basename(fname))
    await tg_file.download_to_drive(tmp_path)

    if cfg["bundle_name"]:
        cfg["bundle_files"].append(tmp_path)
        await update.message.reply_text(
            f"Parte {len(cfg['bundle_files'])} añadida al lote '{cfg['bundle_name']}'. Usa /publish para finalizar."
        )
        return

    try:
        if cfg["mode"] == "perfil":
            res = client.upload_file_perfil([tmp_path], auto_fallback_calendar=True)
        else:
            res = client.upload_file_calendar([tmp_path])
        links = "\\n".join(f"- {f['name']}: {f['persistent_url']}" for f in res["files"])
        await update.message.reply_text(f"Subida completada ({res['target']}):\\n{links}")
    except ProfileRestrictionError as err:
        await update.message.reply_text(str(err))
    except Exception as exc:
        await update.message.reply_text(f"Error en subida: {exc}")
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)


def main():
    token = interactive_console_setup()
    if not token:
        print("ERROR: Falta TELEGRAM_BOT_TOKEN.", flush=True)
        sys.exit(1)

    listener = threading.Thread(target=console_command_listener, daemon=True)
    listener.start()

    app = Application.builder().token(token).build()
    app.add_handler(CommandHandler(["start", "help"], cmd_start))
    app.add_handler(CommandHandler("host", cmd_host))
    app.add_handler(CommandHandler("proxy", cmd_proxy))
    app.add_handler(CommandHandler("login", cmd_login))
    app.add_handler(CommandHandler("logout", cmd_logout))
    app.add_handler(CommandHandler("mode", cmd_mode))
    app.add_handler(CommandHandler("bundle", cmd_bundle))
    app.add_handler(CommandHandler("cancel", cmd_cancel))
    app.add_handler(CommandHandler("status", cmd_status))
    app.add_handler(CommandHandler("publish", cmd_publish))
    app.add_handler(
        MessageHandler(filters.Document.ALL | filters.PHOTO | filters.VIDEO | filters.AUDIO, handle_file)
    )
    print("Bot EVISA iniciado en modo polling...", flush=True)
    app.run_polling()


if __name__ == "__main__":
    main()
`;

const REQUIREMENTS_TXT = `requests>=2.31.0
beautifulsoup4>=4.12.2
python-telegram-bot>=20.7
python-dotenv>=1.0.1
PySocks>=1.7.1
`;

const ENV_EXAMPLE_PY = `TELEGRAM_BOT_TOKEN=
AULA_HOST=https://aula.uclv.edu.cu/
AULA_PROXY=
ALLOWED_CHAT_IDS=
`;

const README_MD = `# Bot de Telegram para Moodle EVISA (aula.uclv.edu.cu)

## Despliegue rápido en PluggedHost (Panel Pterodactyl)
1. Crea un servidor **Python** en PluggedHost.
2. Sube el contenido de este ZIP (\`main.py\`, \`MoodleClient.py\`, \`requirements.txt\`) al directorio raíz mediante **File Manager** o **SFTP**.
3. En **Startup**, asegúrate de que el archivo principal de arranque sea \`main.py\` (PluggedHost instalará \`requirements.txt\` automáticamente).
4. Inicia el servidor: **la consola te pedirá paso a paso** el Token de Telegram, el host de Moodle, el proxy (opcional), los Chat IDs y, si lo deseas, tu usuario y contraseña de Moodle (solo en memoria).
5. También puedes escribir \`login\`, \`estado\` o \`config\` directamente en la consola de PluggedHost en cualquier momento mientras el bot está encendido.
`;

export function getPythonPackageFiles(): PythonModuleFile[] {
  return [
    {
      filename: 'MoodleClient.py',
      title: 'Cliente Moodle EVISA Verificado',
      description:
        'Implementación reparada con repo_id=5, core_get_fragment, evento único agrupado y preservación de campos en user/edit.php.',
      content: MOODLE_CLIENT_PY,
    },
    {
      filename: 'main.py',
      title: 'Bot de Telegram (PluggedHost / Python 3.10+)',
      description:
        'Incluye soporte .env, /login (borra credenciales), /mode, /bundle, /publish en evento único, /host, /proxy y /status.',
      content: MAIN_BOT_PY,
    },
    {
      filename: 'requirements.txt',
      title: 'Dependencias Python',
      description: 'Instalación automática en PluggedHost / Pterodactyl incluyendo python-dotenv y PySocks.',
      content: REQUIREMENTS_TXT,
    },
    {
      filename: '.env.example',
      title: 'Plantilla de Variables',
      description: 'Variables de entorno opcionales para PluggedHost si no usas la pestaña Startup.',
      content: ENV_EXAMPLE_PY,
    },
    {
      filename: 'README.md',
      title: 'Guía de Despliegue en PluggedHost',
      description: 'Pasos exactos para subir y arrancar el bot en PluggedHost.',
      content: README_MD,
    },
  ];
}

export async function buildPythonPackageZip(): Promise<Buffer> {
  const zip = new JSZip();
  for (const mod of getPythonPackageFiles()) {
    zip.file(mod.filename, mod.content);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}
