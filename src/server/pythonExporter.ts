import JSZip from 'jszip';

export interface PythonModuleFile {
  filename: string;
  title: string;
  description: string;
  content: string;
}

const MOODLE_CLIENT_PY = `import html as html_lib
import http.client
import json
import os
import re
import shutil
import socket
import tempfile
import threading
import time
import urllib.parse
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from typing import Callable, Dict, List, Optional, Tuple

import requests
from bs4 import BeautifulSoup
from requests.adapters import HTTPAdapter


def _enable_ipv4_preference() -> None:
    """Prioriza IPv4 cuando existen registros A y AAAA (evita timeouts IPv6 en aula.uclv.edu.cu)."""
    if getattr(socket, "_evisa_ipv4_patched", False):
        return
    orig_getaddrinfo = socket.getaddrinfo

    def _ipv4_first_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
        res = orig_getaddrinfo(host, port, family, type, proto, flags)
        if family == 0:
            v4 = [item for item in res if item[0] == socket.AF_INET]
            if v4:
                return v4
        return res

    socket.getaddrinfo = _ipv4_first_getaddrinfo
    socket._evisa_ipv4_patched = True


def _enable_high_throughput_http() -> None:
    """Amplía blocksize de http.client de 8 KB a 512 KB y activa TCP_NODELAY para acelerar subidas HTTPS."""
    if not getattr(http.client.HTTPConnection, "_evisa_fast_patched", False):
        orig_init = http.client.HTTPConnection.__init__

        def _fast_http_init(self, *args, **kwargs):
            orig_init(self, *args, **kwargs)
            if getattr(self, "blocksize", 8192) < 524288:
                self.blocksize = 524288

        http.client.HTTPConnection.__init__ = _fast_http_init
        http.client.HTTPConnection._evisa_fast_patched = True

    try:
        import urllib3.connection as u3conn

        opts = list(getattr(u3conn.HTTPConnection, "default_socket_options", []))
        if (socket.IPPROTO_TCP, socket.TCP_NODELAY, 1) not in opts:
            opts.append((socket.IPPROTO_TCP, socket.TCP_NODELAY, 1))
        if (socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1) not in opts:
            opts.append((socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1))
        u3conn.HTTPConnection.default_socket_options = opts
    except Exception:
        pass


class ProfileRestrictionError(Exception):
    """Se lanza cuando la instancia Moodle restringe el formato o cantidad en Perfil."""


LOCAL_TMP_DIR = os.path.abspath(os.path.join(os.getcwd(), ".evisa_tmp"))


def get_evisa_temp_dir() -> str:
    """Usa carpeta local del bot (.evisa_tmp) para evitar el /tmp limitado en PluggedHost."""
    os.makedirs(LOCAL_TMP_DIR, exist_ok=True)
    try:
        local_free = shutil.disk_usage(LOCAL_TMP_DIR).free
        sys_tmp = tempfile.gettempdir()
        if os.path.abspath(sys_tmp) != LOCAL_TMP_DIR and os.path.exists(sys_tmp):
            sys_free = shutil.disk_usage(sys_tmp).free
            if local_free < 256 * 1024 * 1024 and sys_free > local_free * 2:
                return sys_tmp
    except Exception:
        pass
    return LOCAL_TMP_DIR


def cleanup_evisa_temp_dir() -> None:
    """Limpia archivos temporales huérfanos en la carpeta local y partes antiguas en /tmp."""
    for folder in (LOCAL_TMP_DIR, tempfile.gettempdir()):
        if not folder or not os.path.isdir(folder):
            continue
        try:
            for name in os.listdir(folder):
                full = os.path.join(folder, name)
                if not os.path.isfile(full):
                    continue
                if folder == LOCAL_TMP_DIR or ".part" in name:
                    try:
                        os.remove(full)
                    except Exception:
                        pass
        except Exception:
            pass


def check_free_space(required_bytes: int, target_dir: Optional[str] = None) -> None:
    """Verifica espacio libre antes de descargar para evitar [Errno 28] a mitad del proceso."""
    if not required_bytes or required_bytes <= 0:
        return
    folder = target_dir or get_evisa_temp_dir()
    os.makedirs(folder, exist_ok=True)
    try:
        free_bytes = shutil.disk_usage(folder).free
    except Exception:
        return
    margin = 8 * 1024 * 1024
    if free_bytes < required_bytes + margin:
        free_mb = free_bytes / (1024 * 1024)
        need_mb = (required_bytes + margin) / (1024 * 1024)
        raise RuntimeError(
            f"Espacio insuficiente en PluggedHost ({free_mb:.1f} MB libres, se necesitan {need_mb:.1f} MB)."
        )


class ProgressMultipartReader:
    """Flujo multipart/form-data por bloques y rangos de bytes (cero copias al dividir)."""

    def __init__(
        self,
        fields: Dict[str, str],
        field_name: str,
        file_path: str,
        filename: str,
        content_type: str = "application/octet-stream",
        callback: Optional[Callable[[int, int], None]] = None,
        offset: int = 0,
        part_length: Optional[int] = None,
    ):
        self.boundary = f"----EvisaBoundary{uuid.uuid4().hex}"
        safe_name = filename.replace('"', "_").replace("\\r", "").replace("\\n", "")
        parts = []
        for k, v in fields.items():
            parts.append(
                (
                    f'--{self.boundary}\\r\\n'
                    f'Content-Disposition: form-data; name="{k}"\\r\\n\\r\\n'
                    f"{v}\\r\\n"
                ).encode("utf-8")
            )
        parts.append(
            (
                f'--{self.boundary}\\r\\n'
                f'Content-Disposition: form-data; name="{field_name}"; filename="{safe_name}"\\r\\n'
                f"Content-Type: {content_type}\\r\\n\\r\\n"
            ).encode("utf-8")
        )
        self.prefix = b"".join(parts)
        self.suffix = f"\\r\\n--{self.boundary}--\\r\\n".encode("utf-8")
        actual_size = os.path.getsize(file_path)
        self.offset = max(0, int(offset))
        if part_length is None:
            self.file_size = max(0, actual_size - self.offset)
        else:
            self.file_size = max(0, min(int(part_length), actual_size - self.offset))
        self._prefix_len = len(self.prefix)
        self._body_end = self._prefix_len + self.file_size
        self.total_len = self._body_end + len(self.suffix)
        self.fh = open(file_path, "rb")
        if self.offset > 0:
            self.fh.seek(self.offset)
        self.pos = 0
        self.sent_file = 0
        self._last_cb_sent = 0
        self.callback = callback
        if self.callback and self.file_size == 0:
            self.callback(0, 0)

    @property
    def content_type(self) -> str:
        return f"multipart/form-data; boundary={self.boundary}"

    def __len__(self) -> int:
        return self.total_len

    def _emit_progress(self, force: bool = False) -> None:
        if not self.callback:
            return
        if force or self.sent_file - self._last_cb_sent >= 262144:
            self._last_cb_sent = self.sent_file
            self.callback(self.sent_file, self.file_size)

    def read(self, size: int = -1) -> bytes:
        if size is None or size < 0:
            size = 524288
        # Ruta rápida sin copias bytearray mientras se lee el cuerpo binario del archivo
        if self._prefix_len <= self.pos < self._body_end:
            file_rem = self._body_end - self.pos
            chunk = self.fh.read(min(size, file_rem))
            if not chunk:
                return b""
            self.pos += len(chunk)
            self.sent_file += len(chunk)
            self._emit_progress(force=(self.sent_file >= self.file_size))
            return chunk

        out = bytearray()
        while len(out) < size:
            rem = size - len(out)
            if self.pos < self._prefix_len:
                chunk = self.prefix[self.pos : self.pos + rem]
                out.extend(chunk)
                self.pos += len(chunk)
            elif self.pos < self._body_end:
                file_rem = self._body_end - self.pos
                chunk = self.fh.read(min(rem, file_rem))
                if not chunk:
                    break
                out.extend(chunk)
                self.pos += len(chunk)
                self.sent_file += len(chunk)
                self._emit_progress(force=(self.sent_file >= self.file_size))
            elif self.pos < self.total_len:
                s_idx = self.pos - self._body_end
                chunk = self.suffix[s_idx : s_idx + rem]
                out.extend(chunk)
                self.pos += len(chunk)
            else:
                break
        return bytes(out)

    def close(self) -> None:
        try:
            self.fh.close()
        except Exception:
            pass


def build_upload_slices(
    file_path: str,
    max_part_bytes: int = 490 * 1024 * 1024,
    display_name: Optional[str] = None,
) -> List[Tuple[str, str, int, int]]:
    """Calcula segmentos [offset, length] sin duplicar el archivo en disco."""
    size = os.path.getsize(file_path)
    base_name = os.path.basename(display_name) if display_name else os.path.basename(file_path)
    if max_part_bytes <= 0 or size <= max_part_bytes:
        return [(file_path, base_name, 0, size)]

    slices: List[Tuple[str, str, int, int]] = []
    offset = 0
    part_num = 1
    while offset < size:
        chunk_len = min(max_part_bytes, size - offset)
        slices.append((file_path, f"{base_name}.part{part_num:03d}", offset, chunk_len))
        offset += chunk_len
        part_num += 1
    return slices


class MoodleEvisaClient:
    """Cliente Moodle verificado para aula.uclv.edu.cu (EVISA) y Moodle 4.x Boost."""

    def __init__(
        self,
        username: str,
        password: str,
        host: str = "https://aula.uclv.edu.cu/",
        proxy_url: Optional[str] = None,
    ):
        _enable_ipv4_preference()
        _enable_high_throughput_http()
        self.username = username.strip()
        self.password = password
        self.base_url = host.strip().rstrip("/") + "/"
        self.proxies = {"http": proxy_url, "https": proxy_url} if proxy_url else None

        self.session = self._create_tuned_session()
        if self.proxies:
            self.session.proxies.update(self.proxies)

        self.sesskey = ""
        self.userid = ""
        self.theme = ""
        self.home_context_id = "2"
        self.logged_in = False

    def _create_tuned_session(self) -> requests.Session:
        class _FastHTTPAdapter(HTTPAdapter):
            def init_poolmanager(self, connections, maxsize, block=False, **pool_kwargs):
                try:
                    return super().init_poolmanager(
                        connections, maxsize, block=block, blocksize=524288, **pool_kwargs
                    )
                except TypeError:
                    return super().init_poolmanager(connections, maxsize, block=block, **pool_kwargs)

            def proxy_manager_for(self, proxy, **proxy_kwargs):
                try:
                    return super().proxy_manager_for(proxy, blocksize=524288, **proxy_kwargs)
                except TypeError:
                    return super().proxy_manager_for(proxy, **proxy_kwargs)

        try:
            from urllib3.util.retry import Retry

            try:
                retry_cfg = Retry(
                    total=2,
                    connect=2,
                    read=1,
                    backoff_factor=1.0,
                    allowed_methods=frozenset(["GET", "HEAD"]),
                    raise_on_status=False,
                )
            except TypeError:
                retry_cfg = Retry(
                    total=2,
                    connect=2,
                    read=1,
                    backoff_factor=1.0,
                    method_whitelist=frozenset(["GET", "HEAD"]),
                    raise_on_status=False,
                )
        except Exception:
            retry_cfg = 2

        sess = requests.Session()
        adapter = _FastHTTPAdapter(pool_connections=8, pool_maxsize=8, max_retries=retry_cfg)
        sess.mount("https://", adapter)
        sess.mount("http://", adapter)
        sess.headers.update(
            {
                "User-Agent": (
                    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
                )
            }
        )
        return sess

    def _clone_worker_session(self) -> requests.Session:
        worker = self._create_tuned_session()
        worker.headers.update(self.session.headers)
        if self.session.proxies:
            worker.proxies.update(self.session.proxies)
        worker.cookies.update(self.session.cookies.get_dict())
        return worker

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

        last_exc: Optional[Exception] = None
        r_post = None
        for attempt in range(2):
            try:
                r_get = self.session.get(self.base_url + "login/index.php", timeout=(30, 120))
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

                r_post = self.session.post(
                    self.base_url + "login/index.php", data=payload, timeout=(30, 120)
                )
                r_post.raise_for_status()
                break
            except (requests.exceptions.Timeout, requests.exceptions.ConnectionError) as exc:
                last_exc = exc
                if attempt == 0:
                    time.sleep(1.5)
                    continue
                raise

        if r_post is None and last_exc is not None:
            raise last_exc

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
        progress_cb: Optional[Callable[[int, int], None]] = None,
        upload_filename: Optional[str] = None,
        offset: int = 0,
        part_length: Optional[int] = None,
        session_override: Optional[requests.Session] = None,
    ) -> dict:
        filename = upload_filename or os.path.basename(file_path)
        size_bytes = part_length if part_length is not None else os.path.getsize(file_path)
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

        sess = session_override or self.session
        reader = ProgressMultipartReader(
            fields=data,
            field_name="repo_upload_file",
            file_path=file_path,
            filename=filename,
            callback=progress_cb,
            offset=offset,
            part_length=part_length,
        )
        try:
            resp = sess.post(
                f"{self.base_url}repository/repository_ajax.php?action=upload",
                data=reader,
                headers={
                    "Content-Type": reader.content_type,
                    "Content-Length": str(len(reader)),
                },
                timeout=(45, 900),
            )
        finally:
            reader.close()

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
        progress_cb: Optional[Callable[[int, int, str, int, int], None]] = None,
        display_name: Optional[str] = None,
    ) -> dict:
        if not self.logged_in and not self.login():
            raise RuntimeError("No se pudo iniciar sesión en Moodle.")

        edit_url = (
            f"{self.base_url}user/edit.php?id={self.userid}&returnto=profile"
            if self.userid
            else f"{self.base_url}user/edit.php"
        )
        def _get_edit_page():
            for attempt in range(2):
                try:
                    return self.session.get(edit_url, timeout=(30, 120))
                except (requests.exceptions.Timeout, requests.exceptions.ConnectionError):
                    if attempt == 0:
                        time.sleep(1.5)
                        continue
                    raise

        r_edit = _get_edit_page()
        if "/login/index.php" in r_edit.url:
            if not self.login():
                raise RuntimeError("La sesión de Moodle expiró y no pudo renovarse.")
            r_edit = _get_edit_page()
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
        first_ext = os.path.splitext(display_name or file_paths[0])[1].lower() if file_paths else ""
        is_single_valid_image = len(file_paths) == 1 and first_ext in accepted_exts
        clean_first = os.path.basename(display_name) if display_name else os.path.basename(file_paths[0])

        if not has_desc_editor and not is_single_valid_image:
            reason = (
                f"EVISA solo admite 1 imagen ({', '.join(accepted_exts)}) en Perfil; "
                f"recibido '{clean_first}'."
            )
            if auto_fallback_calendar:
                cal_res = self.upload_file_calendar(
                    file_paths,
                    event_name=event_name or f"Respaldo {clean_first}",
                    progress_cb=progress_cb,
                    display_names=[clean_first] if len(file_paths) == 1 else None,
                )
                cal_res["routed_from_profile"] = True
                cal_res["notice"] = reason + " Redirigido automáticamente a Calendario."
                return cal_res
            raise ProfileRestrictionError(reason)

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

        fname = clean_first
        up = self._upload_to_ajax(
            file_paths[0],
            repo_id=upload_repo_id,
            itemid=itemid,
            env="filemanager",
            client_id=client_id,
            maxbytes=maxbytes,
            areamaxbytes=areamaxbytes,
            ctx_id=ctx_id,
            progress_cb=(lambda s, t: progress_cb(1, 1, fname, s, t)) if progress_cb else None,
            upload_filename=fname,
        )

        submit_el = form.find(attrs={"name": "submitbutton"})
        submit_val = submit_el.get("value", "Actualizar información personal") if submit_el else "Actualizar información personal"

        payload = [(k, v) for k, v in form_data if k not in ("imagefile", "sesskey")]
        payload.extend([("imagefile", itemid), ("sesskey", self.sesskey), ("submitbutton", submit_val)])

        r_save = self.session.post(f"{self.base_url}user/edit.php", data=payload, timeout=(30, 180))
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
        progress_cb: Optional[Callable[[int, int, str, int, int], None]] = None,
        display_names: Optional[List[str]] = None,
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
        def _post_fragment(url: str):
            for attempt in range(2):
                try:
                    resp = self.session.post(url, json=frag_payload, timeout=(30, 120))
                    resp.raise_for_status()
                    return resp.json()
                except (requests.exceptions.Timeout, requests.exceptions.ConnectionError):
                    if attempt == 0:
                        time.sleep(1.5)
                        continue
                    raise

        frag_url = f"{self.base_url}lib/ajax/service.php?sesskey={urllib.parse.quote(self.sesskey)}&info=core_get_fragment"
        frag_json = _post_fragment(frag_url)
        if not isinstance(frag_json, list) or frag_json[0].get("error"):
            if self.login():
                frag_url = f"{self.base_url}lib/ajax/service.php?sesskey={urllib.parse.quote(self.sesskey)}&info=core_get_fragment"
                frag_json = _post_fragment(frag_url)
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

        max_num = int(maxbytes) if str(maxbytes).lstrip("-").isdigit() else 524288000
        safe_part_limit = min(max_num, 490 * 1024 * 1024) if max_num > 0 else 490 * 1024 * 1024

        # Dividir lógicamente archivos > límite EVISA sin crear copias extra en disco
        slices: List[Tuple[str, str, int, int]] = []
        for idx_path, path in enumerate(file_paths):
            dname = display_names[idx_path] if display_names and idx_path < len(display_names) else None
            slices.extend(build_upload_slices(path, safe_part_limit, display_name=dname))

        total_parts = len(slices)
        if total_parts <= 1:
            path, part_name, offset, part_len = slices[0]
            single_res = None
            for attempt in range(2):
                try:
                    single_res = self._upload_to_ajax(
                        path,
                        repo_id=upload_repo_id,
                        itemid=itemid,
                        env="editor",
                        client_id=client_id,
                        maxbytes=maxbytes,
                        areamaxbytes=areamaxbytes,
                        ctx_id=ctx_id,
                        progress_cb=(
                            (lambda s, t, n=part_name: progress_cb(1, 1, n, s, t))
                            if progress_cb
                            else None
                        ),
                        upload_filename=part_name,
                        offset=offset,
                        part_length=part_len,
                    )
                    break
                except (requests.exceptions.Timeout, requests.exceptions.ConnectionError):
                    if attempt == 1:
                        raise
                    time.sleep(2.0)
            uploaded_parts = [single_res]
        else:
            max_workers = min(3, total_parts)
            total_bytes_all = sum(s[3] for s in slices)
            part_sent = [0] * total_parts
            completed_count = 0
            progress_lock = threading.Lock()
            results_by_idx: Dict[int, dict] = {}
            label_title = event_name or slices[0][1]

            def _upload_part(idx: int, item_slice: Tuple[str, str, int, int]) -> Tuple[int, dict]:
                nonlocal completed_count
                s_path, s_name, s_off, s_len = item_slice

                def _on_part_progress(sent: int, _part_total: int) -> None:
                    if not progress_cb:
                        return
                    with progress_lock:
                        part_sent[idx] = sent
                        agg = sum(part_sent)
                        active_num = min(total_parts, completed_count + 1)
                    progress_cb(active_num, total_parts, label_title, agg, total_bytes_all)

                worker_sess = self._clone_worker_session()
                try:
                    for attempt in range(2):
                        try:
                            res_up = self._upload_to_ajax(
                                s_path,
                                repo_id=upload_repo_id,
                                itemid=itemid,
                                env="editor",
                                client_id=client_id,
                                maxbytes=maxbytes,
                                areamaxbytes=areamaxbytes,
                                ctx_id=ctx_id,
                                progress_cb=_on_part_progress if progress_cb else None,
                                upload_filename=s_name,
                                offset=s_off,
                                part_length=s_len,
                                session_override=worker_sess,
                            )
                            with progress_lock:
                                part_sent[idx] = s_len
                                completed_count += 1
                            return idx, res_up
                        except requests.RequestException:
                            if attempt == 1:
                                raise
                            with progress_lock:
                                part_sent[idx] = 0
                            time.sleep(2.0)
                finally:
                    try:
                        worker_sess.close()
                    except Exception:
                        pass

            with ThreadPoolExecutor(max_workers=max_workers) as pool:
                futures = [pool.submit(_upload_part, i, sl) for i, sl in enumerate(slices)]
                for fut in as_completed(futures):
                    p_idx, p_res = fut.result()
                    results_by_idx[p_idx] = p_res

            uploaded_parts = [results_by_idx[i] for i in range(total_parts)]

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
            timeout=(30, 180),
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

    def download_authenticated_file(
        self,
        file_url: str,
        dest_dir: Optional[str] = None,
        progress_cb: Optional[Callable[[int, int, str], None]] = None,
    ) -> dict:
        """Inicia sesión automáticamente si hace falta y descarga desde pluginfile.php por stream."""
        parsed_target = urllib.parse.urlparse(file_url)
        parsed_base = urllib.parse.urlparse(self.base_url)
        if parsed_target.netloc.lower() != parsed_base.netloc.lower():
            raise ValueError("Solo se permite descargar enlaces pertenecientes a aula.uclv.edu.cu.")

        if not self.logged_in and not self.login():
            raise RuntimeError("No se pudo iniciar sesión en Moodle antes de descargar.")

        resp = self.session.get(file_url, stream=True, timeout=(45, 600), allow_redirects=True)
        if "/login/index.php" in resp.url:
            resp.close()
            if not self.login():
                raise RuntimeError("La sesión de Moodle expiró y no pudo renovarse para descargar.")
            resp = self.session.get(file_url, stream=True, timeout=(45, 600), allow_redirects=True)

        if "/login/index.php" in resp.url:
            resp.close()
            raise RuntimeError("Moodle redirigió al login; verifica credenciales o permisos del archivo.")
        if resp.status_code >= 400:
            code = resp.status_code
            resp.close()
            raise RuntimeError(f"Error descargando archivo desde Moodle (HTTP {code}).")

        disposition = resp.headers.get("content-disposition", "")
        match_name = re.search(r'filename\\*?=(?:UTF-8\\x27\\x27)?"?([^";\\n]+)"?', disposition, re.IGNORECASE)
        raw_name = (
            urllib.parse.unquote(match_name.group(1))
            if match_name
            else urllib.parse.unquote(os.path.basename(parsed_target.path) or "archivo_evisa")
        )
        safe_name = os.path.basename(raw_name.strip()) or "archivo_evisa"

        total_bytes = int(resp.headers.get("content-length") or 0)
        target_dir = dest_dir or get_evisa_temp_dir()
        os.makedirs(target_dir, exist_ok=True)
        try:
            check_free_space(total_bytes, target_dir)
        except Exception:
            resp.close()
            raise
        dest_path = os.path.join(target_dir, f"{uuid.uuid4().hex[:8]}_{safe_name}")

        downloaded = 0
        try:
            with open(dest_path, "wb") as fh:
                for chunk in resp.iter_content(chunk_size=262144):
                    if not chunk:
                        continue
                    fh.write(chunk)
                    downloaded += len(chunk)
                    if progress_cb:
                        progress_cb(downloaded, total_bytes, safe_name)
        except Exception:
            if os.path.exists(dest_path):
                os.remove(dest_path)
            raise
        finally:
            resp.close()

        return {
            "file_path": dest_path,
            "file_name": safe_name,
            "size": downloaded,
            "content_type": resp.headers.get("content-type", "application/octet-stream"),
        }
`;

const MAIN_BOT_PY = `import asyncio
import hashlib
import inspect
import logging
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
from typing import AsyncGenerator, Awaitable, BinaryIO, Callable, Dict, List, Optional, Tuple, Union

import requests
from dotenv import load_dotenv

from MoodleClient import (
    MoodleEvisaClient,
    ProfileRestrictionError,
    check_free_space,
    cleanup_evisa_temp_dir,
    get_evisa_temp_dir,
)

load_dotenv()

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(line_buffering=True)
except Exception:
    pass

FIXED_HOST = "https://aula.uclv.edu.cu/"
USER_SESSIONS: Dict[int, dict] = {}
DEFAULT_MOODLE: dict = {"client": None, "username": None}
DOWNLOAD_LINKS: Dict[str, str] = {}
MOODLE_URL_RE = re.compile(r"https?://aula\\.uclv\\.edu\\.cu/[^\\s<>\\x22\\x27]+", re.IGNORECASE)
RESTART_REQUESTED = False
BOT_STOP_CALLBACK: Optional[Callable[[], None]] = None


def ask_console(prompt_text: str, default: str = "", strip_quotes: bool = False) -> str:
    # Imprimir SIEMPRE con salto de línea y flush=True para que PluggedHost
    # muestre claramente qué está pidiendo ANTES de que escribas.
    print(f"\\n{prompt_text}", flush=True)
    sys.stdout.flush()
    line = sys.stdin.readline()
    val = line.strip() if line else ""
    if strip_quotes and val:
        val = val.strip('"').strip("'").strip()
    return val if val else default


def format_size(num_bytes: int) -> str:
    if num_bytes < 1024:
        return f"{num_bytes} B"
    if num_bytes < 1024 * 1024:
        return f"{num_bytes / 1024:.1f} KB"
    if num_bytes < 1024 * 1024 * 1024:
        return f"{num_bytes / (1024 * 1024):.2f} MB"
    return f"{num_bytes / (1024 * 1024 * 1024):.2f} GB"


def render_progress_text(
    title: str,
    file_name: str,
    current: int,
    total: int,
    started_at: float,
    extra: str = "",
) -> str:
    elapsed = max(0.05, time.monotonic() - started_at)
    speed = int(current / elapsed)
    if total > 0:
        pct = min(100, int((current * 100) / total))
        filled = int((pct / 100) * 12)
        bar = "█" * filled + "░" * (12 - filled)
        stat = f"[{bar}] {pct}% · {format_size(current)} / {format_size(total)} · {format_size(speed)}/s"
    else:
        stat = f"{format_size(current)} · {format_size(speed)}/s"
    parts = [title, f"Archivo: {file_name}", stat]
    if extra:
        parts.append(extra)
    return "\\n".join(parts)


def register_download_link(url: str) -> str:
    short_id = uuid.uuid4().hex[:10]
    DOWNLOAD_LINKS[short_id] = url
    if len(DOWNLOAD_LINKS) > 500:
        oldest = next(iter(DOWNLOAD_LINKS))
        DOWNLOAD_LINKS.pop(oldest, None)
    return short_id


def save_env_config(token: str, api_id: str, api_hash: str, allowed_ids: str) -> None:
    lines = [
        f"TELEGRAM_BOT_TOKEN={token}",
        f"TELEGRAM_API_ID={api_id}",
        f"TELEGRAM_API_HASH={api_hash}",
        f"ALLOWED_CHAT_IDS={allowed_ids}",
    ]
    for opt_key in ("AULA_PROXY", "MOODLE_USERNAME", "MOODLE_PASSWORD", "GITHUB_REPO_URL"):
        val = os.environ.get(opt_key, "").strip()
        if val:
            lines.append(f"{opt_key}={val}")
    with open(".env", "w", encoding="utf-8") as fh:
        fh.write("\\n".join(lines) + "\\n")


def persist_env_vars(updates: Dict[str, str]) -> None:
    for k, v in updates.items():
        if v:
            os.environ[k] = v
        else:
            os.environ.pop(k, None)

    if not os.path.exists(".env"):
        tok = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
        if not tok:
            return
        save_env_config(
            tok,
            os.environ.get("TELEGRAM_API_ID", "").strip(),
            os.environ.get("TELEGRAM_API_HASH", "").strip(),
            os.environ.get("ALLOWED_CHAT_IDS", "").strip(),
        )
        return

    try:
        with open(".env", "r", encoding="utf-8") as fh:
            lines = fh.read().splitlines()
        keys_to_set = set(updates.keys())
        new_lines = [ln for ln in lines if not any(ln.startswith(f"{k}=") for k in keys_to_set)]
        for k, v in updates.items():
            if v:
                new_lines.append(f"{k}={v}")
        with open(".env", "w", encoding="utf-8") as fh:
            fh.write("\\n".join(new_lines) + "\\n")
    except Exception:
        pass


def install_requirements_if_present() -> str:
    if not os.path.isfile("requirements.txt"):
        return "Sin requirements.txt."
    cmds = []
    if os.path.isdir(".local") or os.getcwd().startswith("/home/container"):
        cmds.append([sys.executable, "-m", "pip", "install", "-U", "--prefix", ".local", "-r", "requirements.txt"])
    cmds.append([sys.executable, "-m", "pip", "install", "-U", "-r", "requirements.txt"])
    last_err = ""
    for cmd in cmds:
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180, check=False)
            if proc.returncode == 0:
                return "Dependencias actualizadas."
            lines = (proc.stderr or proc.stdout or "").strip().splitlines()
            last_err = lines[-1][:140] if lines else ""
        except Exception as exc:
            last_err = str(exc)[:140]
    return f"Aviso pip: {last_err or 'error desconocido'}"


class MissingRepoUrlError(RuntimeError):
    """Se lanza cuando falta .git y no hay URL de repositorio configurada."""


def _normalize_git_url(raw_url: str) -> str:
    val = (raw_url or "").strip().strip('"').strip("'").strip()
    if not val:
        return ""
    if not val.startswith(("http://", "https://", "git@", "ssh://")) and "/" in val:
        val = f"https://github.com/{val.lstrip('/')}"
    return val


def _build_auth_git_url(clean_url: str) -> str:
    token = (os.environ.get("GIT_TOKEN") or os.environ.get("ACCESS_TOKEN") or "").strip()
    if not token or not clean_url.startswith("https://"):
        return clean_url
    host_part = clean_url.split("://", 1)[1].split("/", 1)[0]
    if "@" in host_part:
        return clean_url
    git_user = (os.environ.get("GIT_USERNAME") or os.environ.get("USERNAME") or "x-access-token").strip()
    if git_user in ("container", "root"):
        git_user = "x-access-token"
    creds = f"{urllib.parse.quote(git_user, safe='')}:{urllib.parse.quote(token, safe='')}"
    return clean_url.replace("https://", f"https://{creds}@", 1)


def _snapshot_local_runtime() -> Dict[str, bytes]:
    saved: Dict[str, bytes] = {}
    for fname in (".env", "evisa_mtproto_bot.session", "evisa_mtproto_bot.session-journal"):
        if os.path.isfile(fname):
            try:
                with open(fname, "rb") as fh:
                    saved[fname] = fh.read()
            except Exception:
                pass
    return saved


def _restore_local_runtime(saved: Dict[str, bytes]) -> None:
    for fname, raw in saved.items():
        try:
            with open(fname, "wb") as fh:
                fh.write(raw)
        except Exception:
            pass


def _resolve_repo_url_from_env() -> str:
    for key in ("GITHUB_REPO_URL", "GIT_ADDRESS", "GIT_REPO", "REPO_URL", "GIT_URL"):
        val = _normalize_git_url(os.environ.get(key, ""))
        if val:
            return val
    return ""


def _run_git(args: List[str], cwd: Optional[str] = None, timeout: int = 60) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def _detect_remote_branch(cwd: Optional[str] = None) -> str:
    env_branch = (os.environ.get("GIT_BRANCH") or os.environ.get("BRANCH") or "").strip()
    if env_branch:
        return env_branch
    sym = _run_git(["ls-remote", "--symref", "origin", "HEAD"], cwd=cwd, timeout=30)
    if sym.returncode == 0 and sym.stdout:
        m = re.search(r"ref:\\s+refs/heads/([^\\s]+)\\s+HEAD", sym.stdout)
        if m:
            return m.group(1)
    for candidate in ("main", "master"):
        chk = _run_git(["rev-parse", "--verify", f"origin/{candidate}"], cwd=cwd, timeout=15)
        if chk.returncode == 0:
            return candidate
    return "main"


def pull_pluggedhost_repo(repo_url_override: str = "") -> dict:
    if not shutil.which("git"):
        raise RuntimeError("El binario 'git' no está disponible en este contenedor.")

    repo_dir = os.getcwd()
    if not os.path.isdir(os.path.join(repo_dir, ".git")):
        for entry in os.listdir(repo_dir):
            sub = os.path.join(repo_dir, entry)
            if os.path.isdir(sub) and os.path.isdir(os.path.join(sub, ".git")) and os.path.isfile(os.path.join(sub, "main.py")):
                repo_dir = sub
                break

    explicit_clean = _normalize_git_url(repo_url_override)

    if not os.path.isdir(os.path.join(repo_dir, ".git")):
        clean_url = explicit_clean or _resolve_repo_url_from_env()
        if not clean_url:
            raise MissingRepoUrlError(
                "No se encontró .git ni la URL del repositorio (GIT_ADDRESS/GITHUB_REPO_URL). "
                "Usa '/actualizar https://github.com/tu-usuario/tu-repo' en Telegram o 'actualiza' en consola."
            )

        auth_url = _build_auth_git_url(clean_url)
        snapshot = _snapshot_local_runtime()
        try:
            init_p = _run_git(["init"], cwd=repo_dir, timeout=20)
            if init_p.returncode != 0:
                raise RuntimeError(init_p.stderr.strip() or init_p.stdout.strip() or "git init falló.")

            has_origin = _run_git(["remote", "get-url", "origin"], cwd=repo_dir, timeout=10).returncode == 0
            rem_cmd = ["remote", "set-url", "origin", auth_url] if has_origin else ["remote", "add", "origin", auth_url]
            rem_p = _run_git(rem_cmd, cwd=repo_dir, timeout=15)
            if rem_p.returncode != 0:
                raise RuntimeError("No se pudo configurar el remoto origin en Git.")

            fetch_p = _run_git(["fetch", "origin"], cwd=repo_dir, timeout=90)
            if fetch_p.returncode != 0:
                raise RuntimeError(fetch_p.stderr.strip() or fetch_p.stdout.strip() or "git fetch falló.")

            branch = _detect_remote_branch(cwd=repo_dir)
            chk_p = _run_git(["checkout", "-B", branch, f"origin/{branch}", "--force"], cwd=repo_dir, timeout=45)
            if chk_p.returncode != 0:
                raise RuntimeError(chk_p.stderr.strip() or chk_p.stdout.strip() or f"No existe la rama '{branch}'.")

            if auth_url == clean_url:
                _run_git(["remote", "set-url", "origin", clean_url], cwd=repo_dir, timeout=10)
        finally:
            _restore_local_runtime(snapshot)

        if explicit_clean:
            persist_env_vars({"GITHUB_REPO_URL": clean_url})
        pip_note = install_requirements_if_present()
        return {
            "updated": True,
            "detail": f"Repositorio enlazado desde GitHub (rama '{branch}').",
            "pip_note": pip_note,
        }

    if explicit_clean:
        _run_git(["remote", "set-url", "origin", _build_auth_git_url(explicit_clean)], cwd=repo_dir, timeout=15)
        persist_env_vars({"GITHUB_REPO_URL": explicit_clean})

    before_sha = _run_git(["rev-parse", "HEAD"], cwd=repo_dir, timeout=10).stdout.strip()
    snapshot = _snapshot_local_runtime()
    try:
        proc = _run_git(["pull", "--ff-only"], cwd=repo_dir, timeout=60)
        out = (proc.stdout or "").strip()
        err = (proc.stderr or "").strip()
        if proc.returncode != 0:
            low_err = (err + "\\n" + out).lower()
            if any(k in low_err for k in ("overwritten", "fast-forward", "divergent", "untracked", "local changes")):
                fetch_p = _run_git(["fetch", "origin"], cwd=repo_dir, timeout=90)
                if fetch_p.returncode != 0:
                    raise RuntimeError(fetch_p.stderr.strip() or fetch_p.stdout.strip() or "git fetch falló.")
                cur_branch = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], cwd=repo_dir, timeout=10).stdout.strip()
                if not cur_branch or cur_branch == "HEAD":
                    cur_branch = _detect_remote_branch(cwd=repo_dir)
                reset_p = _run_git(["reset", "--hard", f"origin/{cur_branch}"], cwd=repo_dir, timeout=45)
                if reset_p.returncode != 0:
                    raise RuntimeError(reset_p.stderr.strip() or reset_p.stdout.strip() or "git reset falló.")
                out = f"Sincronizado con origin/{cur_branch}."
            else:
                raise RuntimeError(err or out or "git pull falló.")
    finally:
        _restore_local_runtime(snapshot)

    after_sha = _run_git(["rev-parse", "HEAD"], cwd=repo_dir, timeout=10).stdout.strip()
    low = out.lower()
    unchanged = (before_sha and after_sha and before_sha == after_sha) or (
        "already up to date" in low or "already up-to-date" in low or "ya está actualizado" in low
    )
    if unchanged and not explicit_clean:
        return {
            "updated": False,
            "detail": out or "El repositorio ya está al día.",
            "pip_note": "",
        }
    if unchanged and explicit_clean:
        return {
            "updated": False,
            "detail": "Repositorio enlazado y ya actualizado al último commit.",
            "pip_note": "",
        }

    pip_note = install_requirements_if_present()
    return {
        "updated": True,
        "detail": out[:280] if out else "Cambios descargados correctamente.",
        "pip_note": pip_note,
    }


def set_default_moodle_account(client: MoodleEvisaClient, username: str, password: str, persist: bool = True) -> None:
    DEFAULT_MOODLE["client"] = client
    DEFAULT_MOODLE["username"] = username
    os.environ["MOODLE_USERNAME"] = username
    os.environ["MOODLE_PASSWORD"] = password
    if persist:
        persist_env_vars({"MOODLE_USERNAME": username, "MOODLE_PASSWORD": password})


def clear_default_moodle_account() -> None:
    DEFAULT_MOODLE["client"] = None
    DEFAULT_MOODLE["username"] = None
    persist_env_vars({"MOODLE_USERNAME": "", "MOODLE_PASSWORD": ""})


def auto_login_default_moodle() -> None:
    if DEFAULT_MOODLE["client"] and DEFAULT_MOODLE["client"].logged_in:
        return
    user = os.environ.get("MOODLE_USERNAME", "").strip()
    password = os.environ.get("MOODLE_PASSWORD", "")
    if not user or not password:
        return
    proxy = os.environ.get("AULA_PROXY", "").strip() or None
    print(f"-> Iniciando sesión Moodle predeterminada para '{user}'...", flush=True)
    try:
        client = MoodleEvisaClient(user, password, host=FIXED_HOST, proxy_url=proxy)
        if client.login():
            DEFAULT_MOODLE["client"] = client
            DEFAULT_MOODLE["username"] = user
            print(f"-> Cuenta Moodle predeterminada lista: '{user}'.", flush=True)
        else:
            print("-> Aviso: la cuenta Moodle predeterminada en .env fue rechazada.", flush=True)
    except Exception as exc:
        print(f"-> Aviso conectando cuenta Moodle predeterminada: {exc}", flush=True)


def prompt_moodle_login_console(proxy: Optional[str], ask_save_default: bool = True) -> None:
    print("\\n--- Iniciar sesión en Moodle (https://aula.uclv.edu.cu/) ---", flush=True)
    user = ask_console("Escribe tu USUARIO de Moodle y presiona Enter:")
    if not user:
        print("-> Cancelado: no escribiste ningún usuario.\\n", flush=True)
        return
    print(f"-> Usuario recibido: {user}", flush=True)
    password = ask_console(
        f"Escribe la CONTRASEÑA de Moodle para '{user}' y presiona Enter:"
    )
    if not password:
        print("-> Cancelado: contraseña vacía.\\n", flush=True)
        return
    print("-> Conectando con https://aula.uclv.edu.cu/ ...", flush=True)
    try:
        client = MoodleEvisaClient(user, password, host=FIXED_HOST, proxy_url=proxy)
        if client.login():
            persist_now = False
            if ask_save_default:
                ans = ask_console(
                    "¿Guardar esta cuenta Moodle como predeterminada en .env para iniciar sesión automáticamente al arrancar? (S/n):",
                    default="s",
                ).lower()
                persist_now = ans in ("s", "si", "sí", "y", "yes")
            set_default_moodle_account(client, user, password, persist=persist_now)
            print(
                f"-> Sesión Moodle iniciada para '{user}' (tema: {client.theme or 'moodle'})."
                + (" Guardada como predeterminada.\\n" if persist_now else "\\n"),
                flush=True,
            )
        else:
            print("-> Moodle rechazó las credenciales.\\n", flush=True)
    except Exception as exc:
        print(f"-> Error conectando con Moodle: {exc}\\n", flush=True)


def interactive_console_setup() -> tuple:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    api_id = os.environ.get("TELEGRAM_API_ID", "").strip()
    api_hash = os.environ.get("TELEGRAM_API_HASH", "").strip()
    allowed = os.environ.get("ALLOWED_CHAT_IDS", "").strip()
    proxy = os.environ.get("AULA_PROXY", "").strip()

    if token and os.environ.get("CONSOLE_SETUP") != "1":
        return token, api_id, api_hash

    print("\\n============================================================", flush=True)
    print(" CONFIGURACIÓN EN CONSOLA - BOT EVISA (aula.uclv.edu.cu)", flush=True)
    print(" Lee cada pregunta y escribe tu respuesta cuando aparezca.", flush=True)
    print(" El proxy se configura dentro de Telegram con /proxy.", flush=True)
    print("============================================================", flush=True)

    while not token:
        token = ask_console(
            "[1/5] Escribe el TOKEN del Bot de Telegram (de @BotFather) y presiona Enter:",
            strip_quotes=True,
        )
        if not token:
            print("-> El token es obligatorio para arrancar el bot.", flush=True)
    print("-> Token de Telegram recibido correctamente (no se muestra por seguridad).", flush=True)

    while True:
        api_id_in = ask_console(
            "[2/5] Para subir y descargar hasta 2 GB, escribe tu API_ID numérico (de my.telegram.org), o presiona Enter para modo normal (20/50 MB):",
            default=api_id,
            strip_quotes=True,
        )
        if not api_id_in or api_id_in.isdigit():
            api_id = api_id_in
            break
        print("-> El API_ID debe ser solo números (ej. 12345678).", flush=True)

    if api_id:
        while not api_hash:
            api_hash = ask_console(
                "[3/5] Escribe tu API_HASH (de my.telegram.org) y presiona Enter:",
                default=api_hash,
                strip_quotes=True,
            )
            if not api_hash:
                print("-> Si ingresaste API_ID, el API_HASH es obligatorio para activar modo 2 GB.", flush=True)
        print(f"-> Modo MTProto 2 GB activado (API_ID: {api_id}).", flush=True)
    else:
        api_hash = ""
        print("-> Modo Bot API estándar (hasta 20 MB entrada / 50 MB salida).", flush=True)

    allowed = ask_console(
        "[4/5] Escribe los Chat IDs autorizados separados por coma (o presiona Enter para permitir todos):",
        default=allowed,
    )
    print(f"-> Chats permitidos: {allowed if allowed else 'Cualquier chat'}", flush=True)

    os.environ["TELEGRAM_BOT_TOKEN"] = token
    os.environ["TELEGRAM_API_ID"] = api_id
    os.environ["TELEGRAM_API_HASH"] = api_hash
    os.environ["ALLOWED_CHAT_IDS"] = allowed

    want_moodle = ask_console(
        "[5/5] ¿Quieres configurar ahora tu cuenta Moodle predeterminada? Escribe 's' para sí o presiona Enter para omitir (s/N):",
        default="n",
    ).lower()
    if want_moodle in ("s", "si", "sí", "y", "yes"):
        prompt_moodle_login_console(proxy or None, ask_save_default=False)
    else:
        print("-> Omitido. Podrás guardarla luego en Telegram con /login o escribiendo 'login' aquí.", flush=True)

    save_env = ask_console(
        "[Guardar] ¿Guardar configuración y cuenta Moodle predeterminada en .env para no volver a escribirla al reiniciar? Escribe 's' o 'n' y presiona Enter (S/n):",
        default="s",
    ).lower()
    if save_env in ("s", "si", "sí", "y", "yes"):
        save_env_config(token, api_id, api_hash, allowed)
        print("-> Configuración guardada en .env.\\n", flush=True)

    return token, api_id, api_hash


def console_command_listener() -> None:
    print(
        "------------------------------------------------------------\\n"
        "Consola interactiva lista. Comandos disponibles aquí:\\n"
        "  login     -> Escribir usuario y contraseña de Moodle ahora\\n"
        "  estado    -> Ver modo (2 GB o estándar) y sesión Moodle activa\\n"
        "  config    -> Volver a configurar Token / API_ID / API_HASH / Chats\\n"
        "  actualiza -> Actualizar el repositorio desde GitHub (o 'update <url>')\\n"
        "------------------------------------------------------------",
        flush=True,
    )
    while True:
        try:
            line = sys.stdin.readline()
            if not line:
                break
            raw_cmd = line.strip()
            cmd = raw_cmd.lower()
        except Exception:
            break

        if not cmd:
            continue
        proxy = os.environ.get("AULA_PROXY") or None
        if cmd == "login":
            prompt_moodle_login_console(proxy)
        elif cmd == "estado":
            logged = bool(DEFAULT_MOODLE["client"] and DEFAULT_MOODLE["client"].logged_in)
            mt_on = bool(os.environ.get("TELEGRAM_API_ID") and os.environ.get("TELEGRAM_API_HASH"))
            print(
                f"Host fijo: {FIXED_HOST} | "
                f"Modo Telegram: {'MTProto hasta 2 GB' if mt_on else 'Bot API estándar'} | "
                f"Sesión consola: {DEFAULT_MOODLE['username'] if logged else 'Inactiva'}",
                flush=True,
            )
        elif cmd in ("update", "actualizar", "actualiza") or cmd.startswith(("update ", "actualizar ", "actualiza ")):
            parts = raw_cmd.split(maxsplit=1)
            repo_arg = parts[1].strip() if len(parts) > 1 else ""
            print("-> Actualizando repositorio en PluggedHost...", flush=True)
            try:
                try:
                    info = pull_pluggedhost_repo(repo_arg)
                except MissingRepoUrlError:
                    entered = ask_console(
                        "No se detectó .git ni GIT_ADDRESS en el servidor. Pega la URL de tu repo GitHub (o Enter para cancelar):",
                        strip_quotes=True,
                    )
                    if not entered:
                        print("-> Actualización cancelada.\\n", flush=True)
                        continue
                    info = pull_pluggedhost_repo(entered)

                if not info["updated"]:
                    print(f"-> {info['detail']}", flush=True)
                    continue
                print(f"-> {info['detail']} | {info['pip_note']}", flush=True)
                global RESTART_REQUESTED
                RESTART_REQUESTED = True
                if BOT_STOP_CALLBACK:
                    BOT_STOP_CALLBACK()
                else:
                    os.execv(sys.executable, [sys.executable, *sys.argv])
                break
            except Exception as exc:
                print(f"-> Error ejecutando actualización GitHub: {exc}", flush=True)
        elif cmd == "config":
            old_tok = os.environ.get("TELEGRAM_BOT_TOKEN", "")
            old_api = os.environ.get("TELEGRAM_API_ID", "")
            old_hash = os.environ.get("TELEGRAM_API_HASH", "")
            os.environ["CONSOLE_SETUP"] = "1"
            new_tok, new_api, new_hash = interactive_console_setup()
            os.environ.pop("CONSOLE_SETUP", None)
            if (new_tok, new_api, new_hash) != (old_tok, old_api, old_hash):
                print(
                    "-> Cambiaste credenciales de Telegram/API. Reinicia el servidor en PluggedHost para aplicarlas.",
                    flush=True,
                )
        else:
            print("Comando de consola no reconocido. Usa: login, estado, config o actualiza.", flush=True)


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
            "host": FIXED_HOST,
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


class ThrottledProgressUpdater:
    """Actualiza el mensaje de progreso en Telegram sin exceder límites de frecuencia."""

    def __init__(self, loop: asyncio.AbstractEventLoop, edit_fn):
        self.loop = loop
        self.edit_fn = edit_fn
        self.last_ts = 0.0
        self.last_text = ""
        self.in_flight = False
        self.closed = False

    def close(self) -> None:
        self.closed = True

    async def _do_edit(self, text: str) -> None:
        if self.closed:
            self.in_flight = False
            return
        try:
            await self.edit_fn(text)
        except Exception:
            pass
        finally:
            self.in_flight = False

    def push(self, text: str, force: bool = False) -> None:
        if self.closed:
            return
        now = time.monotonic()
        if text == self.last_text:
            return
        if not force and (now - self.last_ts < 2.0 or self.in_flight):
            return
        self.last_ts = now
        self.last_text = text
        self.in_flight = True
        asyncio.run_coroutine_threadsafe(self._do_edit(text), self.loop)

    async def push_async(self, text: str, force: bool = False) -> None:
        if self.closed:
            return
        now = time.monotonic()
        if text == self.last_text:
            return
        if not force and (now - self.last_ts < 2.0 or self.in_flight):
            return
        self.last_ts = now
        self.last_text = text
        self.in_flight = True
        await self._do_edit(text)


# ==============================================================================
# ACELERACIÓN MTPROTO (DESCARGA Y SUBIDA PARALELA MULTI-CONEXIÓN)
# ==============================================================================
class _FastDownloadSender:
    def __init__(self, client, sender, file_loc, offset: int, limit: int, stride: int, count: int) -> None:
        self.sender = sender
        self.client = client
        from telethon.tl.functions.upload import GetFileRequest
        self.request = GetFileRequest(file_loc, offset=offset, limit=limit)
        self.stride = stride
        self.remaining = count

    async def next(self) -> Optional[bytes]:
        if not self.remaining:
            return None
        result = await self.client._call(self.sender, self.request)
        self.remaining -= 1
        self.request.offset += self.stride
        return result.bytes

    def disconnect(self) -> Awaitable[None]:
        return self.sender.disconnect()


class _FastUploadSender:
    def __init__(self, client, sender, file_id: int, part_count: int, big: bool, index: int, stride: int, loop) -> None:
        self.client = client
        self.sender = sender
        self.part_count = part_count
        from telethon.tl.functions.upload import SaveBigFilePartRequest, SaveFilePartRequest
        if big:
            self.request = SaveBigFilePartRequest(file_id, index, part_count, b"")
        else:
            self.request = SaveFilePartRequest(file_id, index, b"")
        self.stride = stride
        self.previous: Optional[asyncio.Task] = None
        self.loop = loop

    async def next(self, data: bytes) -> None:
        if self.previous:
            await self.previous
        self.previous = self.loop.create_task(self._send_part(data))

    async def _send_part(self, data: bytes) -> None:
        self.request.bytes = data
        await self.client._call(self.sender, self.request)
        self.request.file_part += self.stride

    async def disconnect(self) -> None:
        if self.previous:
            await self.previous
        await self.sender.disconnect()


class _ParallelTransferrer:
    def __init__(self, client, dc_id: Optional[int] = None) -> None:
        self.client = client
        self.loop = asyncio.get_running_loop()
        self.dc_id = dc_id or self.client.session.dc_id
        self.auth_key = (
            None if dc_id and self.client.session.dc_id != dc_id else self.client.session.auth_key
        )
        self.senders: List[Union[_FastDownloadSender, _FastUploadSender]] = []
        self.upload_ticker = 0

    async def _cleanup(self) -> None:
        if self.senders:
            await asyncio.gather(*[s.disconnect() for s in self.senders], return_exceptions=True)
            self.senders = []

    @staticmethod
    def _get_connection_count(file_size: int, max_count: int = 8, full_size: int = 64 * 1024 * 1024) -> int:
        if file_size >= full_size:
            return max_count
        return max(2, min(max_count, math.ceil((file_size / full_size) * max_count)))

    async def _create_sender(self):
        from telethon.network import MTProtoSender
        from telethon.tl.alltlobjects import LAYER
        from telethon.tl.functions import InvokeWithLayerRequest
        from telethon.tl.functions.auth import ExportAuthorizationRequest, ImportAuthorizationRequest

        dc = await self.client._get_dc(self.dc_id)
        sender = MTProtoSender(self.auth_key, loggers=self.client._log)
        await sender.connect(
            self.client._connection(
                dc.ip_address,
                dc.port,
                dc.id,
                loggers=self.client._log,
                proxy=self.client._proxy,
            )
        )
        if not self.auth_key:
            auth = await self.client(ExportAuthorizationRequest(self.dc_id))
            self.client._init_request.query = ImportAuthorizationRequest(id=auth.id, bytes=auth.bytes)
            req = InvokeWithLayerRequest(LAYER, self.client._init_request)
            await sender.send(req)
            self.client._init_request.query = None
            self.auth_key = sender.auth_key
        return sender

    async def download_to_file(self, doc, out: BinaryIO, progress_cb=None) -> None:
        from telethon import utils

        size = doc.size
        dc_id, location = utils.get_input_location(doc)
        self.dc_id = dc_id or self.client.session.dc_id
        self.auth_key = (
            None if dc_id and self.client.session.dc_id != dc_id else self.client.session.auth_key
        )
        connections = self._get_connection_count(size)
        part_size = 512 * 1024
        part_count = math.ceil(size / part_size)
        connections = max(1, min(connections, part_count))
        minimum, remainder = divmod(part_count, connections)

        def get_count() -> int:
            nonlocal remainder
            if remainder > 0:
                remainder -= 1
                return minimum + 1
            return minimum

        try:
            first = _FastDownloadSender(
                self.client, await self._create_sender(), location, 0, part_size, connections * part_size, get_count()
            )
            others = await asyncio.gather(
                *[
                    self._create_dl_sender(location, i, part_size, connections * part_size, get_count())
                    for i in range(1, connections)
                ]
            )
            self.senders = [first, *others]

            part = 0
            written = 0
            while part < part_count:
                tasks = [self.loop.create_task(s.next()) for s in self.senders]
                for task in tasks:
                    data = await task
                    if data is None:
                        continue
                    if not data:
                        raise RuntimeError("Respuesta vacía inesperada desde Telegram DC")
                    out.write(data)
                    written += len(data)
                    part += 1
                    if progress_cb:
                        res = progress_cb(min(written, size), size)
                        if inspect.isawaitable(res):
                            await res
        finally:
            await self._cleanup()

    async def _create_dl_sender(self, location, index: int, part_size: int, stride: int, count: int):
        return _FastDownloadSender(
            self.client, await self._create_sender(), location, index * part_size, part_size, stride, count
        )

    async def upload_from_file(self, file_path: str, file_name: str, progress_cb=None):
        from telethon import helpers, utils
        from telethon.tl.types import InputFile, InputFileBig

        file_size = os.path.getsize(file_path)
        file_id = helpers.generate_random_long()
        connections = self._get_connection_count(file_size)
        part_size = max(512, utils.get_appropriated_part_size(file_size)) * 1024
        part_count = (file_size + part_size - 1) // part_size
        connections = max(1, min(connections, part_count))
        is_large = file_size > 10 * 1024 * 1024
        hash_md5 = hashlib.md5()

        try:
            first = _FastUploadSender(
                self.client, await self._create_sender(), file_id, part_count, is_large, 0, connections, self.loop
            )
            others = await asyncio.gather(
                *[
                    self._create_ul_sender(file_id, part_count, is_large, i, connections)
                    for i in range(1, connections)
                ]
            )
            self.senders = [first, *others]

            sent = 0
            with open(file_path, "rb") as fh:
                while True:
                    chunk = fh.read(part_size)
                    if not chunk:
                        break
                    if not is_large:
                        hash_md5.update(chunk)
                    await self.senders[self.upload_ticker].next(chunk)
                    self.upload_ticker = (self.upload_ticker + 1) % len(self.senders)
                    sent += len(chunk)
                    if progress_cb:
                        res = progress_cb(sent, file_size)
                        if inspect.isawaitable(res):
                            await res
        finally:
            await self._cleanup()

        if is_large:
            return InputFileBig(file_id, part_count, file_name)
        return InputFile(file_id, part_count, file_name, hash_md5.hexdigest())

    async def _create_ul_sender(self, file_id: int, part_count: int, big: bool, index: int, stride: int):
        return _FastUploadSender(
            self.client, await self._create_sender(), file_id, part_count, big, index, stride, self.loop
        )


async def fast_download_message_media(client, message, dest_path: str, progress_cb=None) -> str:
    doc = getattr(message, "document", None)
    if doc and getattr(doc, "size", 0) >= 2 * 1024 * 1024:
        try:
            transfer = _ParallelTransferrer(client, getattr(doc, "dc_id", None))
            with open(dest_path, "wb") as fh:
                await transfer.download_to_file(doc, fh, progress_cb=progress_cb)
            return dest_path
        except Exception as exc:
            logging.getLogger("telethon").warning("Fallback a download_media estándar: %s", exc)
            if os.path.exists(dest_path):
                try:
                    os.remove(dest_path)
                except Exception:
                    pass
    return await message.download_media(file=dest_path, progress_callback=progress_cb)


async def fast_send_file(client, chat_id: int, file_path: str, file_name: str, caption: str, progress_cb=None) -> None:
    fsize = os.path.getsize(file_path)
    if fsize >= 2 * 1024 * 1024:
        try:
            transfer = _ParallelTransferrer(client)
            input_file = await transfer.upload_from_file(file_path, file_name, progress_cb=progress_cb)
            await client.send_file(chat_id, input_file, caption=caption, force_document=True)
            return
        except Exception as exc:
            logging.getLogger("telethon").warning("Fallback a send_file estándar: %s", exc)
    await client.send_file(
        chat_id,
        file_path,
        caption=caption,
        force_document=True,
        progress_callback=progress_cb,
    )


# ==============================================================================
# MODO A: TELETHON MTPROTO (HASTA 2 GB CON API_ID + API_HASH)
# ==============================================================================
async def run_telethon_bot(bot_token: str, api_id: int, api_hash: str) -> None:
    from telethon import Button, TelegramClient, events

    try:
        import cryptg  # noqa: F401
        print("Aceleración MTProto cryptg: ACTIVA", flush=True)
    except Exception:
        print("Aceleración MTProto cryptg: inactiva (ejecuta pip install cryptg para máxima velocidad)", flush=True)

    mt_client = TelegramClient("evisa_mtproto_bot", api_id, api_hash)
    await mt_client.start(bot_token=bot_token)
    loop = asyncio.get_running_loop()

    global BOT_STOP_CALLBACK
    BOT_STOP_CALLBACK = lambda: loop.call_soon_threadsafe(lambda: asyncio.create_task(mt_client.disconnect()))

    async def send_upload_result(chat_id: int, res: dict, status_msg):
        buttons = []
        lines = []
        for idx, f in enumerate(res["files"], start=1):
            short_id = register_download_link(f["persistent_url"])
            lines.append(f"{idx}. {f['name']}\\n{f['persistent_url']}")
            buttons.append([Button.inline(f"⬇️ Descargar {f['name'][:28]}", data=f"dl:{short_id}".encode("utf-8"))])

        if res["target"] == "perfil":
            header = f"Subida completada en Perfil (EVISA)\\nPerfil: {res['profile_url']}"
        else:
            header = f"Evento único publicado (ID {res['event_id']}): {res['event_name']}"
        text = (
            header
            + "\\n\\n"
            + "\\n".join(lines)
            + "\\n\\nEnlace oficial directo de EVISA (sin intermediarios para no gastar megas). "
            "EVISA tiene deshabilitados los tokens web: inicia sesión una vez en tu navegador o navegador de ADM en aula.uclv.edu.cu para descarga directa, o usa /descargar <url>."
        )
        await status_msg.edit(text, buttons=buttons[:8], link_preview=False)

    async def process_moodle_download(chat_id: int, file_url: str, status_msg):
        cfg = get_cfg(chat_id)
        client, _ = resolve_client(cfg)
        if not client:
            await status_msg.edit("Primero inicia sesión en Moodle con /login <usuario> <contraseña> o desde la consola.")
            return

        updater = ThrottledProgressUpdater(loop, lambda txt: status_msg.edit(txt))
        dl_start = time.monotonic()

        def on_dl_progress(loaded: int, total: int, fname: str):
            force = total > 0 and loaded >= total
            updater.push(
                render_progress_text("1/2 Descargando desde EVISA (sesión autenticada)...", fname, loaded, total, dl_start),
                force=force,
            )

        downloaded_path = None
        try:
            dl_info = await asyncio.to_thread(
                client.download_authenticated_file,
                file_url,
                get_evisa_temp_dir(),
                on_dl_progress,
            )
            downloaded_path = dl_info["file_path"]
            fname = dl_info["file_name"]
            fsize = dl_info["size"]

            if fsize > 2000 * 1024 * 1024:
                await status_msg.edit(f"Archivo descargado ({format_size(fsize)}), supera el límite de 2 GB de Telegram.")
                return

            up_start = time.monotonic()

            async def on_tg_upload(sent: int, total: int):
                force = total > 0 and sent >= total
                await updater.push_async(
                    render_progress_text("2/2 Enviando archivo a Telegram (hasta 2 GB)...", fname, sent, total, up_start),
                    force=force,
                )

            await fast_send_file(
                mt_client,
                chat_id,
                downloaded_path,
                fname,
                caption=f"Descargado desde EVISA: {fname} ({format_size(fsize)})",
                progress_cb=on_tg_upload,
            )
            updater.close()
            await status_msg.edit(f"Descarga y envío completados: {fname} ({format_size(fsize)})")
        except Exception as exc:
            updater.close()
            await status_msg.edit(f"Error descargando desde EVISA: {exc}")
        finally:
            if downloaded_path and os.path.exists(downloaded_path):
                try:
                    os.remove(downloaded_path)
                except Exception:
                    pass

    @mt_client.on(events.CallbackQuery(pattern=b"^dl:"))
    async def on_dl_button(event):
        if not is_authorized(event.chat_id):
            await event.answer("No autorizado.", alert=True)
            return
        short_id = event.data.decode("utf-8", errors="ignore").split(":", 1)[1]
        url = DOWNLOAD_LINKS.get(short_id)
        if not url:
            await event.answer("Enlace expirado. Usa /descargar <url>.", alert=True)
            return
        await event.answer("Iniciando descarga autenticada...")
        status_msg = await mt_client.send_message(event.chat_id, "Iniciando sesión/descarga desde EVISA...")
        await process_moodle_download(event.chat_id, url, status_msg)

    @mt_client.on(events.NewMessage())
    async def on_message(event):
        if not event.message or event.out:
            return
        chat_id = event.chat_id
        if not is_authorized(chat_id):
            await event.reply(f"Acceso restringido. Tu Chat ID es: {chat_id}")
            return

        cfg = get_cfg(chat_id)
        raw_text = (event.raw_text or "").strip()

        # Comandos de texto
        if raw_text.startswith("/"):
            parts = raw_text.split()
            cmd = parts[0].split("@")[0].lower()

            if cmd in ("/start", "/help"):
                await event.reply(
                    "Bot EVISA (https://aula.uclv.edu.cu/) — Modo 2 GB (MTProto)\\n"
                    "/login <usuario> <pass> - Iniciar sesión (borra el mensaje)\\n"
                    "/logout - Cerrar sesión\\n"
                    "/mode <calendar|perfil> - Elegir destino\\n"
                    "/bundle <nombre> - Agrupar partes en 1 evento\\n"
                    "/publish - Publicar lote en Calendario\\n"
                    "/cancel - Cancelar lote pendiente\\n"
                    "/descargar <url> - Descarga autenticada desde EVISA\\n"
                    "/proxy <url|off> - Proxy HTTP/SOCKS5 en el bot\\n"
                    "/actualizar - Actualizar el repositorio en PluggedHost (git pull)\\n"
                    "/status - Ver estado actual\\n\\n"
                    "También puedes pegar directamente un enlace de aula.uclv.edu.cu para descargarlo con progreso."
                )
                return

            if cmd in ("/actualizar", "/update", "/actualiza"):
                repo_arg = parts[1].strip() if len(parts) > 1 else ""
                status_msg = await event.reply("Actualizando repositorio en PluggedHost...")
                try:
                    info = await asyncio.to_thread(pull_pluggedhost_repo, repo_arg)
                    if not info["updated"]:
                        await status_msg.edit(info["detail"])
                        return
                    await status_msg.edit(
                        f"Repositorio actualizado:\\n{info['detail']}\\n{info['pip_note']}\\n\\n"
                        "Reiniciando el bot para aplicar los cambios..."
                    )
                    global RESTART_REQUESTED
                    RESTART_REQUESTED = True
                    await mt_client.disconnect()
                except Exception as exc:
                    await status_msg.edit(f"Error actualizando: {exc}")
                return

            if cmd == "/proxy":
                val = parts[1].strip() if len(parts) > 1 else ""
                active_client = cfg["client"] or DEFAULT_MOODLE["client"]
                if not val or val.lower() == "off":
                    cfg["proxy"] = None
                    if active_client:
                        active_client.session.proxies.clear()
                    await event.reply("Proxy desactivado (conexión directa).")
                else:
                    cfg["proxy"] = val
                    if active_client:
                        active_client.session.proxies.update({"http": val, "https": val})
                    await event.reply("Proxy configurado correctamente en el bot.")
                return

            if cmd == "/login":
                try:
                    await event.delete()
                except Exception:
                    pass
                login_parts = raw_text.split(maxsplit=2)
                if len(login_parts) < 3:
                    await mt_client.send_message(chat_id, "Uso: /login <usuario> <contraseña>")
                    return
                username, password = login_parts[1], login_parts[2]
                client = MoodleEvisaClient(username, password, host=FIXED_HOST, proxy_url=cfg["proxy"])
                try:
                    ok = await asyncio.to_thread(client.login)
                    if ok:
                        cfg["client"] = client
                        cfg["username"] = username
                        set_default_moodle_account(client, username, password, persist=True)
                        await mt_client.send_message(
                            chat_id,
                            f"Sesión iniciada y guardada como cuenta predeterminada: {username} (tema: {client.theme or 'moodle'}). "
                            "Ya no tendrás que volver a iniciar sesión al reiniciar.",
                        )
                    else:
                        await mt_client.send_message(chat_id, "Credenciales rechazadas por Moodle.")
                except Exception as exc:
                    await mt_client.send_message(chat_id, f"Error al iniciar sesión: {exc}")
                return

            if cmd == "/logout":
                if cfg["client"]:
                    await asyncio.to_thread(cfg["client"].logout)
                elif DEFAULT_MOODLE["client"]:
                    await asyncio.to_thread(DEFAULT_MOODLE["client"].logout)
                cfg["client"] = None
                cfg["username"] = None
                cfg["bundle_files"] = []
                cfg["bundle_name"] = None
                clear_default_moodle_account()
                await event.reply("Sesión cerrada y cuenta predeterminada eliminada.")
                return

            if cmd == "/mode":
                mode = parts[1].lower() if len(parts) > 1 else ""
                if mode not in ("calendar", "perfil"):
                    await event.reply("Usa: /mode calendar o /mode perfil")
                    return
                cfg["mode"] = mode
                await event.reply(f"Modo activo: {mode}")
                return

            if cmd == "/bundle":
                name = raw_text.split(maxsplit=1)[1].strip() if len(parts) > 1 else ""
                if not name:
                    await event.reply("Uso: /bundle <nombre_del_evento>")
                    return
                cfg["bundle_name"] = name
                cfg["bundle_files"] = []
                await event.reply(f"Lote '{name}' abierto. Envía los archivos (hasta 2 GB) y luego /publish.")
                return

            if cmd == "/cancel":
                for p in cfg["bundle_files"]:
                    if isinstance(p, str) and os.path.exists(p):
                        os.remove(p)
                cfg["bundle_files"] = []
                cfg["bundle_name"] = None
                await event.reply("Lote cancelado.")
                return

            if cmd == "/status":
                client, active_user = resolve_client(cfg)
                await event.reply(
                    f"Host: {FIXED_HOST}\\n"
                    f"Modo Telegram: MTProto (hasta 2 GB)\\n"
                    f"Proxy: {'Configurado' if cfg['proxy'] else 'Directo'}\\n"
                    f"Sesión Moodle: {'Activa (' + str(active_user) + ')' if client else 'Inactiva'}\\n"
                    f"Destino: {cfg['mode']}\\n"
                    f"Lote pendiente: {cfg['bundle_name'] or 'Ninguno'} ({len(cfg['bundle_files'])} archivos)"
                )
                return

            if cmd in ("/download", "/descargar"):
                url = parts[1].strip() if len(parts) > 1 else ""
                if not url:
                    await event.reply("Uso: /descargar <url_de_aula_uclv>")
                    return
                status_msg = await event.reply("Preparando descarga autenticada desde EVISA...")
                await process_moodle_download(chat_id, url, status_msg)
                return

            if cmd == "/publish":
                client, _ = resolve_client(cfg)
                if not client:
                    await event.reply("Primero inicia sesión con /login o desde la consola.")
                    return
                if not cfg["bundle_files"]:
                    await event.reply("No hay archivos pendientes en el lote.")
                    return

                queued_msgs = list(cfg["bundle_files"])
                title = cfg["bundle_name"] or "Lote EVISA"
                cfg["bundle_files"] = []
                cfg["bundle_name"] = None

                status_msg = await event.reply(f"Iniciando descarga y subida de {len(queued_msgs)} archivos...")
                updater = ThrottledProgressUpdater(loop, lambda txt: status_msg.edit(txt))
                local_paths: List[str] = []
                local_names: List[str] = []
                try:
                    for idx, item in enumerate(queued_msgs, start=1):
                        if isinstance(item, str):
                            local_paths.append(item)
                            local_names.append(os.path.basename(item))
                            continue
                        fname = os.path.basename((item.file.name if item.file else None) or f"parte_{idx}")
                        dl_start = time.monotonic()

                        async def on_tg_dl(rec: int, tot: int, i=idx, n=fname, s=dl_start):
                            force = tot > 0 and rec >= tot
                            await updater.push_async(
                                render_progress_text(
                                    f"Descargando de Telegram ({i}/{len(queued_msgs)})...", n, rec, tot, s
                                ),
                                force=force,
                            )

                        item_size = (item.file.size if item.file else 0) or 0
                        tmp_dir = get_evisa_temp_dir()
                        check_free_space(item_size, tmp_dir)
                        dest = os.path.join(tmp_dir, f"{uuid.uuid4().hex[:6]}_{fname}")
                        saved = await fast_download_message_media(mt_client, item, dest, progress_cb=on_tg_dl)
                        local_paths.append(saved)
                        local_names.append(fname)

                    up_start = time.monotonic()

                    def on_ev_up(part_idx: int, total_parts: int, fname: str, sent: int, total: int):
                        force = total > 0 and sent >= total
                        label = (
                            f"2/2 Subiendo a EVISA ({min(3, total_parts)} hilos · {total_parts} partes)..."
                            if total_parts > 1
                            else "2/2 Subiendo a EVISA..."
                        )
                        updater.push(
                            render_progress_text(label, fname, sent, total, up_start),
                            force=force,
                        )

                    res = await asyncio.to_thread(
                        client.upload_file_calendar, local_paths, title, on_ev_up, local_names
                    )
                    updater.close()
                    await send_upload_result(chat_id, res, status_msg)
                except Exception as exc:
                    updater.close()
                    await status_msg.edit(f"Error publicando lote: {exc}")
                finally:
                    for p in local_paths:
                        if p and os.path.exists(p):
                            try:
                                os.remove(p)
                            except Exception:
                                pass
                return

        # Enlace directo de EVISA pegado en el chat -> descargar con sesión Moodle
        url_match = MOODLE_URL_RE.search(raw_text)
        if url_match and not event.message.media:
            status_msg = await event.reply("Enlace EVISA detectado. Iniciando sesión y descarga...")
            await process_moodle_download(chat_id, url_match.group(0), status_msg)
            return

        # Archivo / multimedia recibido (hasta 2 GB via MTProto)
        if event.message.media:
            client, _ = resolve_client(cfg)
            if not client:
                await event.reply("Primero inicia sesión con /login o desde la consola.")
                return

            fsize = (event.message.file.size if event.message.file else 0) or 0
            if fsize > 2000 * 1024 * 1024:
                await event.reply("El límite máximo de Telegram es 2 GB por archivo.")
                return

            if cfg["bundle_name"]:
                cfg["bundle_files"].append(event.message)
                fname = (event.message.file.name if event.message.file else None) or f"archivo_{event.message.id}"
                await event.reply(
                    f"Archivo #{len(cfg['bundle_files'])} agregado al lote '{cfg['bundle_name']}': {fname}. Usa /publish cuando termines."
                )
                return

            fname = (
                (event.message.file.name if event.message.file else None)
                or f"archivo_{event.message.id}{(event.message.file.ext if event.message.file and event.message.file.ext else '.bin')}"
            )
            fname = os.path.basename(fname)
            status_msg = await event.reply(f"1/2 Preparando descarga desde Telegram: {fname} ({format_size(fsize)})")
            updater = ThrottledProgressUpdater(loop, lambda txt: status_msg.edit(txt))
            tmp_dir = get_evisa_temp_dir()
            tmp_path = os.path.join(tmp_dir, f"{uuid.uuid4().hex[:6]}_{fname}")

            try:
                check_free_space(fsize, tmp_dir)
                dl_start = time.monotonic()

                async def on_tg_dl(rec: int, tot: int):
                    force = tot > 0 and rec >= tot
                    await updater.push_async(
                        render_progress_text("1/2 Descargando de Telegram (MTProto 2 GB)...", fname, rec, tot, dl_start),
                        force=force,
                    )

                saved_path = await fast_download_message_media(
                    mt_client, event.message, tmp_path, progress_cb=on_tg_dl
                )
                up_start = time.monotonic()

                def on_ev_up(part_idx: int, total_parts: int, part_name: str, sent: int, total: int):
                    force = total > 0 and sent >= total
                    label = (
                        f"2/2 Subiendo a EVISA ({min(3, total_parts)} hilos · {total_parts} partes)..."
                        if total_parts > 1
                        else "2/2 Subiendo a EVISA..."
                    )
                    updater.push(
                        render_progress_text(label, part_name, sent, total, up_start),
                        force=force,
                    )

                if cfg["mode"] == "perfil":
                    res = await asyncio.to_thread(
                        client.upload_file_perfil, [saved_path], True, fname, on_ev_up, fname
                    )
                else:
                    res = await asyncio.to_thread(
                        client.upload_file_calendar, [saved_path], fname, on_ev_up, [fname]
                    )
                updater.close()
                await send_upload_result(chat_id, res, status_msg)
            except ProfileRestrictionError as err:
                updater.close()
                await status_msg.edit(str(err))
            except Exception as exc:
                updater.close()
                await status_msg.edit(f"Error procesando archivo: {exc}")
            finally:
                if os.path.exists(tmp_path):
                    try:
                        os.remove(tmp_path)
                    except Exception:
                        pass

    print("Bot EVISA iniciado en modo MTProto (Telethon hasta 2 GB)...", flush=True)
    await mt_client.run_until_disconnected()


# ==============================================================================
# MODO B: PYTHON-TELEGRAM-BOT ESTÁNDAR (SIN API_ID / API_HASH)
# ==============================================================================
def run_ptb_bot(bot_token: str) -> None:
    from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update
    from telegram.ext import (
        Application,
        CallbackQueryHandler,
        CommandHandler,
        ContextTypes,
        MessageHandler,
        filters,
    )

    def stream_download_tg_file(download_url: str, dest_path: str, file_name: str, progress_cb) -> None:
        resp = requests.get(download_url, stream=True, timeout=(30, 300))
        resp.raise_for_status()
        total = int(resp.headers.get("content-length") or 0)
        loaded = 0
        try:
            with open(dest_path, "wb") as fh:
                for chunk in resp.iter_content(chunk_size=262144):
                    if not chunk:
                        continue
                    fh.write(chunk)
                    loaded += len(chunk)
                    progress_cb(loaded, total, file_name)
        finally:
            resp.close()

    async def send_upload_summary(status_msg, res: dict):
        buttons = []
        lines = []
        for idx, f in enumerate(res["files"], start=1):
            sid = register_download_link(f["persistent_url"])
            lines.append(f"{idx}. {f['name']}\\n{f['persistent_url']}")
            buttons.append([InlineKeyboardButton(f"⬇️ Descargar {f['name'][:28]}", callback_data=f"dl:{sid}")])
        header = (
            f"Subida completada en Perfil (EVISA)\\nPerfil: {res['profile_url']}"
            if res["target"] == "perfil"
            else f"Evento único publicado (ID {res['event_id']}): {res['event_name']}"
        )
        text = (
            header
            + "\\n\\n"
            + "\\n".join(lines)
            + "\\n\\nEnlace oficial directo de EVISA (sin intermediarios para no gastar megas). "
            "EVISA tiene deshabilitados los tokens web: mantén tu sesión iniciada una vez en tu navegador o ADM, o usa /descargar <url>."
        )
        await status_msg.edit_text(
            text,
            reply_markup=InlineKeyboardMarkup(buttons[:8]),
            disable_web_page_preview=True,
        )

    async def process_ptb_download(chat_id: int, file_url: str, status_msg, context: ContextTypes.DEFAULT_TYPE):
        cfg = get_cfg(chat_id)
        client, _ = resolve_client(cfg)
        if not client:
            await status_msg.edit_text("Primero inicia sesión en Moodle con /login <usuario> <contraseña> o desde la consola.")
            return

        loop = asyncio.get_running_loop()
        updater = ThrottledProgressUpdater(loop, lambda txt: status_msg.edit_text(txt))
        dl_start = time.monotonic()

        def on_dl(loaded: int, total: int, fname: str):
            updater.push(
                render_progress_text("1/2 Descargando desde EVISA (sesión autenticada)...", fname, loaded, total, dl_start),
                force=(total > 0 and loaded >= total),
            )

        downloaded_path = None
        try:
            dl_info = await asyncio.to_thread(
                client.download_authenticated_file, file_url, get_evisa_temp_dir(), on_dl
            )
            downloaded_path = dl_info["file_path"]
            fname = dl_info["file_name"]
            fsize = dl_info["size"]

            if fsize > 50 * 1024 * 1024:
                await status_msg.edit_text(
                    f"Descargado desde EVISA ({format_size(fsize)}), pero el modo Bot API sin API_ID/API_HASH limita envíos a 50 MB.\\n"
                    "Configura API_ID y API_HASH con 'config' en PluggedHost para enviar hasta 2 GB."
                )
                return

            await status_msg.edit_text(f"2/2 Enviando '{fname}' ({format_size(fsize)}) a Telegram...")
            with open(downloaded_path, "rb") as fh:
                await context.bot.send_document(
                    chat_id=chat_id,
                    document=fh,
                    filename=fname,
                    caption=f"Descargado desde EVISA: {fname} ({format_size(fsize)})",
                )
            updater.close()
            await status_msg.edit_text(f"Descarga completada: {fname} ({format_size(fsize)})")
        except Exception as exc:
            updater.close()
            await status_msg.edit_text(f"Error descargando desde EVISA: {exc}")
        finally:
            if downloaded_path and os.path.exists(downloaded_path):
                try:
                    os.remove(downloaded_path)
                except Exception:
                    pass

    async def cmd_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
        if not is_authorized(update.effective_chat.id):
            await update.message.reply_text(f"Acceso restringido. Tu Chat ID es: {update.effective_chat.id}")
            return
        await update.message.reply_text(
            "Bot EVISA (https://aula.uclv.edu.cu/) — Modo Bot API estándar\\n"
            "/login <usuario> <pass> - Iniciar sesión (borra el mensaje)\\n"
            "/logout - Cerrar sesión\\n"
            "/mode <calendar|perfil> - Elegir destino\\n"
            "/bundle <nombre> - Agrupar partes en 1 evento\\n"
            "/publish - Publicar lote en Calendario\\n"
            "/cancel - Cancelar lote pendiente\\n"
            "/descargar <url> - Descarga autenticada desde EVISA\\n"
            "/proxy <url|off> - Proxy HTTP/SOCKS5 en el bot\\n"
            "/actualizar - Actualizar el repositorio en PluggedHost (git pull)\\n"
            "/status - Ver estado actual"
        )

    async def cmd_update(update: Update, context: ContextTypes.DEFAULT_TYPE):
        if not is_authorized(update.effective_chat.id):
            return
        repo_arg = context.args[0].strip() if context.args else ""
        status_msg = await update.message.reply_text("Actualizando repositorio en PluggedHost...")
        try:
            info = await asyncio.to_thread(pull_pluggedhost_repo, repo_arg)
            if not info["updated"]:
                await status_msg.edit_text(info["detail"])
                return
            await status_msg.edit_text(
                f"Repositorio actualizado:\\n{info['detail']}\\n{info['pip_note']}\\n\\n"
                "Reiniciando el bot para aplicar los cambios..."
            )
            global RESTART_REQUESTED
            RESTART_REQUESTED = True
            context.application.stop_running()
        except Exception as exc:
            await status_msg.edit_text(f"Error actualizando: {exc}")

    async def cmd_proxy(update: Update, context: ContextTypes.DEFAULT_TYPE):
        if not is_authorized(update.effective_chat.id):
            return
        cfg = get_cfg(update.effective_chat.id)
        val = context.args[0].strip() if context.args else ""
        active_client = cfg["client"] or DEFAULT_MOODLE["client"]
        if not val or val.lower() == "off":
            cfg["proxy"] = None
            if active_client:
                active_client.session.proxies.clear()
            await update.message.reply_text("Proxy desactivado (conexión directa).")
            return
        cfg["proxy"] = val
        if active_client:
            active_client.session.proxies.update({"http": val, "https": val})
        await update.message.reply_text("Proxy configurado correctamente en el bot.")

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
        client = MoodleEvisaClient(username, password, host=FIXED_HOST, proxy_url=cfg["proxy"])
        try:
            if await asyncio.to_thread(client.login):
                cfg["client"] = client
                cfg["username"] = username
                set_default_moodle_account(client, username, password, persist=True)
                await update.effective_chat.send_message(
                    f"Sesión iniciada y guardada como cuenta predeterminada: {username} (tema: {client.theme or 'moodle'}). "
                    "Ya no tendrás que volver a iniciar sesión al reiniciar."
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
            await asyncio.to_thread(cfg["client"].logout)
        elif DEFAULT_MOODLE["client"]:
            await asyncio.to_thread(DEFAULT_MOODLE["client"].logout)
        cfg["client"] = None
        cfg["username"] = None
        cfg["bundle_files"] = []
        cfg["bundle_name"] = None
        clear_default_moodle_account()
        await update.message.reply_text("Sesión cerrada y cuenta predeterminada eliminada.")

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
        for item in cfg["bundle_files"]:
            p = item[0] if isinstance(item, tuple) else item
            if isinstance(p, str) and os.path.exists(p):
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
            f"Host: {FIXED_HOST}\\n"
            f"Modo Telegram: Bot API estándar (20 MB entrada / 50 MB salida)\\n"
            f"Proxy: {'Configurado' if cfg['proxy'] else 'Directo'}\\n"
            f"Sesión Moodle: {'Activa (' + str(active_user) + ')' if client else 'Inactiva'}\\n"
            f"Destino: {cfg['mode']}\\n"
            f"Lote pendiente: {cfg['bundle_name'] or 'Ninguno'} ({len(cfg['bundle_files'])} partes)"
        )

    async def cmd_download(update: Update, context: ContextTypes.DEFAULT_TYPE):
        if not is_authorized(update.effective_chat.id):
            return
        url = context.args[0].strip() if context.args else ""
        if not url:
            await update.message.reply_text("Uso: /descargar <url_de_aula_uclv>")
            return
        status_msg = await update.message.reply_text("Preparando descarga autenticada desde EVISA...")
        await process_ptb_download(update.effective_chat.id, url, status_msg, context)

    async def on_callback(update: Update, context: ContextTypes.DEFAULT_TYPE):
        q = update.callback_query
        if not q:
            return
        chat_id = q.message.chat.id
        if not is_authorized(chat_id):
            await q.answer("No autorizado.", show_alert=True)
            return
        sid = (q.data or "").split(":", 1)[1] if ":" in (q.data or "") else ""
        url = DOWNLOAD_LINKS.get(sid)
        if not url:
            await q.answer("Enlace expirado. Usa /descargar <url>.", show_alert=True)
            return
        await q.answer("Iniciando descarga autenticada...")
        status_msg = await context.bot.send_message(chat_id, "Iniciando sesión/descarga desde EVISA...")
        await process_ptb_download(chat_id, url, status_msg, context)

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

        raw_items = list(cfg["bundle_files"])
        files = [item[0] if isinstance(item, tuple) else item for item in raw_items]
        names = [
            item[1] if isinstance(item, tuple) else os.path.basename(item) for item in raw_items
        ]
        title = cfg["bundle_name"] or names[0]
        cfg["bundle_files"] = []
        cfg["bundle_name"] = None

        status_msg = await update.message.reply_text(f"Subiendo y agrupando {len(files)} partes...")
        loop = asyncio.get_running_loop()
        updater = ThrottledProgressUpdater(loop, lambda txt: status_msg.edit_text(txt))
        up_start = time.monotonic()

        def on_ev_up(part_idx: int, total_parts: int, fname: str, sent: int, total: int):
            force = total > 0 and sent >= total
            label = (
                f"Subiendo a EVISA ({min(3, total_parts)} hilos · {total_parts} partes)..."
                if total_parts > 1
                else "Subiendo a EVISA..."
            )
            updater.push(
                render_progress_text(label, fname, sent, total, up_start),
                force=force,
            )

        try:
            res = await asyncio.to_thread(client.upload_file_calendar, files, title, on_ev_up, names)
            updater.close()
            await send_upload_summary(status_msg, res)
        except Exception as exc:
            updater.close()
            await status_msg.edit_text(f"Error publicando lote: {exc}")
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
                "Sin API_ID/API_HASH, Bot API limita la descarga a 20 MB. "
                "Configura API_ID y API_HASH con 'config' en PluggedHost para subir hasta 2 GB."
            )
            return

        tg_file = await context.bot.get_file(doc.file_id)
        fname = os.path.basename(getattr(doc, "file_name", None) or f"archivo_{update.message.message_id}.jpg")
        tmp_dir = get_evisa_temp_dir()
        tmp_path = os.path.join(tmp_dir, f"{uuid.uuid4().hex[:6]}_{fname}")
        dl_url = tg_file.file_path if tg_file.file_path.startswith("http") else f"https://api.telegram.org/file/bot{bot_token}/{tg_file.file_path}"

        status_msg = await update.message.reply_text(f"1/2 Descargando de Telegram: {fname}...")
        loop = asyncio.get_running_loop()
        updater = ThrottledProgressUpdater(loop, lambda txt: status_msg.edit_text(txt))
        dl_start = time.monotonic()

        def on_tg_dl(loaded: int, total: int, name: str):
            updater.push(
                render_progress_text("1/2 Descargando de Telegram...", name, loaded, total, dl_start),
                force=(total > 0 and loaded >= total),
            )

        try:
            check_free_space(file_size, tmp_dir)
            await asyncio.to_thread(stream_download_tg_file, dl_url, tmp_path, fname, on_tg_dl)
        except Exception as exc:
            updater.close()
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
            await status_msg.edit_text(f"Error descargando de Telegram: {exc}")
            return

        if cfg["bundle_name"]:
            cfg["bundle_files"].append((tmp_path, fname))
            await status_msg.edit_text(
                f"Parte {len(cfg['bundle_files'])} añadida al lote '{cfg['bundle_name']}'. Usa /publish para finalizar."
            )
            return

        up_start = time.monotonic()

        def on_ev_up(part_idx: int, total_parts: int, part_name: str, sent: int, total: int):
            force = total > 0 and sent >= total
            label = (
                f"2/2 Subiendo a EVISA ({min(3, total_parts)} hilos · {total_parts} partes)..."
                if total_parts > 1
                else "2/2 Subiendo a EVISA..."
            )
            updater.push(
                render_progress_text(label, part_name, sent, total, up_start),
                force=force,
            )

        try:
            if cfg["mode"] == "perfil":
                res = await asyncio.to_thread(client.upload_file_perfil, [tmp_path], True, fname, on_ev_up, fname)
            else:
                res = await asyncio.to_thread(client.upload_file_calendar, [tmp_path], fname, on_ev_up, [fname])
            updater.close()
            await send_upload_summary(status_msg, res)
        except ProfileRestrictionError as err:
            updater.close()
            await status_msg.edit_text(str(err))
        except Exception as exc:
            updater.close()
            await status_msg.edit_text(f"Error en subida: {exc}")
        finally:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)

    async def handle_text_url(update: Update, context: ContextTypes.DEFAULT_TYPE):
        if not is_authorized(update.effective_chat.id):
            return
        text = (update.message.text or "").strip()
        m = MOODLE_URL_RE.search(text)
        if not m:
            return
        status_msg = await update.message.reply_text("Enlace EVISA detectado. Iniciando sesión y descarga...")
        await process_ptb_download(update.effective_chat.id, m.group(0), status_msg, context)

    async def _on_ptb_post_init(application):
        ptb_loop = asyncio.get_running_loop()
        global BOT_STOP_CALLBACK
        BOT_STOP_CALLBACK = lambda: ptb_loop.call_soon_threadsafe(application.stop_running)

    app = Application.builder().token(bot_token).post_init(_on_ptb_post_init).build()
    app.add_handler(CommandHandler(["start", "help"], cmd_start))
    app.add_handler(CommandHandler("proxy", cmd_proxy))
    app.add_handler(CommandHandler(["actualizar", "update", "actualiza"], cmd_update))
    app.add_handler(CommandHandler("login", cmd_login))
    app.add_handler(CommandHandler("logout", cmd_logout))
    app.add_handler(CommandHandler("mode", cmd_mode))
    app.add_handler(CommandHandler("bundle", cmd_bundle))
    app.add_handler(CommandHandler("cancel", cmd_cancel))
    app.add_handler(CommandHandler("status", cmd_status))
    app.add_handler(CommandHandler(["download", "descargar"], cmd_download))
    app.add_handler(CommandHandler("publish", cmd_publish))
    app.add_handler(CallbackQueryHandler(on_callback, pattern=r"^dl:"))
    app.add_handler(MessageHandler(filters.Document.ALL | filters.PHOTO | filters.VIDEO | filters.AUDIO, handle_file))
    app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, handle_text_url))
    print("Bot EVISA iniciado en modo polling (Bot API estándar)...", flush=True)
    app.run_polling()


def main():
    global RESTART_REQUESTED, BOT_STOP_CALLBACK
    RESTART_REQUESTED = False
    BOT_STOP_CALLBACK = None

    cleanup_evisa_temp_dir()
    token, api_id, api_hash = interactive_console_setup()
    if not token:
        print("ERROR: Falta TELEGRAM_BOT_TOKEN.", flush=True)
        sys.exit(1)

    auto_login_default_moodle()

    listener = threading.Thread(target=console_command_listener, daemon=True)
    listener.start()

    if api_id and api_hash and api_id.isdigit():
        asyncio.run(run_telethon_bot(token, int(api_id), api_hash))
    else:
        run_ptb_bot(token)

    if RESTART_REQUESTED:
        print("\\n-> Reiniciando proceso del bot tras actualización desde GitHub...", flush=True)
        sys.stdout.flush()
        os.execv(sys.executable, [sys.executable, *sys.argv])


if __name__ == "__main__":
    main()
`;

const REQUIREMENTS_TXT = `requests>=2.32.0
beautifulsoup4>=4.12.3
python-telegram-bot>=21.6
telethon>=1.37.0
cryptg>=0.6.1
python-dotenv>=1.0.1
PySocks>=1.7.1
`;

const ENV_EXAMPLE_PY = `TELEGRAM_BOT_TOKEN=
TELEGRAM_API_ID=
TELEGRAM_API_HASH=
ALLOWED_CHAT_IDS=
MOODLE_USERNAME=
MOODLE_PASSWORD=
GITHUB_REPO_URL=
`;

const README_MD = `# Bot de Telegram para Moodle EVISA (aula.uclv.edu.cu)

## Despliegue rápido en PluggedHost (Panel Pterodactyl)
1. Crea un servidor **Python** en PluggedHost.
2. Sube y extrae este ZIP (\`main.py\`, \`MoodleClient.py\`, \`requirements.txt\`) en \`/home/container/\`.
3. En **Startup**, asegúrate de que el archivo principal de arranque sea \`main.py\` (PluggedHost instalará \`requirements.txt\` automáticamente, incluyendo \`telethon\` y \`cryptg\` para transferencias rápidas de hasta **2 GB**).
4. Inicia el servidor: **la consola te mostrará primero cada pregunta**:
   - \`TELEGRAM_BOT_TOKEN\` (de @BotFather)
   - \`TELEGRAM_API_ID\` y \`TELEGRAM_API_HASH\` (opcionales, de my.telegram.org, para habilitar descargas y subidas paralelas de hasta **2 GB**)
   - \`ALLOWED_CHAT_IDS\` y tu cuenta Moodle predeterminada (\`MOODLE_USERNAME\` / \`MOODLE_PASSWORD\` en \`.env\`)
5. **Cuenta Moodle predeterminada**: Si inicias sesión en consola o con \`/login usuario contraseña\`, el bot la guarda como predeterminada en \`.env\` y vuelve a iniciar sesión automáticamente en cada reinicio. Usa \`/logout\` para quitarla.
6. **Descargas y subidas rápidas sin llenar el disco**: Incluye \`cryptg>=0.6.1\` (Python 3.14), transferencias paralelas MTProto, bloques HTTPS de **512 KB** (\`TCP_NODELAY\` y lectura directa sin copias) para subir archivos únicos < 490 MB intactos, subida paralela de hasta **3 partes simultáneas** para > 490 MB o \`/bundle\`, y almacenamiento temporal en \`.evisa_tmp\`.
7. **Enlaces directos sin consumo de megas**: EVISA deshabilita todos los tokens web nativos (\`login/token.php\`, \`webservice/pluginfile.php\`, \`user/managetoken.php\` y claves \`tokenpluginfile.php\`). Por ello el bot conserva intactos los enlaces \`https://aula.uclv.edu.cu/pluginfile.php/...\` sin pasar por intermediarios. Inicia sesión una vez en tu navegador o navegador interno de ADM para descargar directo desde \`.cu\`, o usa \`/descargar <url>\` / botón inline si prefieres recibir el archivo en Telegram.
8. **Actualización en PluggedHost**: Ejecuta \`/actualizar\` (o \`/actualiza\` / \`/update\`) en Telegram, o \`actualiza\` / \`update\` en la consola. Si subiste el proyecto en ZIP y falta \`.git\`, detecta automáticamente \`GIT_ADDRESS\` / \`GITHUB_REPO_URL\` del servidor (o puedes pasar \`/actualizar <url_repo>\` una sola vez), enlaza el repositorio sin borrar tu \`.env\` ni sesión, instala dependencias y reinicia el bot.
9. Incluye preferencia automática **IPv4** en \`MoodleClient.py\` para evitar bloqueos/timeouts IPv6 contra \`aula.uclv.edu.cu\`.
`;

export function getPythonPackageFiles(): PythonModuleFile[] {
  return [
    {
      filename: 'MoodleClient.py',
      title: 'Cliente Moodle EVISA Verificado',
      description:
        'Incluye bloques HTTPS de 512 KB, subida paralela de hasta 3 partes, preferencia IPv4, carpeta local y división > 490 MB sin copias extra.',
      content: MOODLE_CLIENT_PY,
    },
    {
      filename: 'main.py',
      title: 'Bot de Telegram (PluggedHost · Hasta 2 GB MTProto Acelerado)',
      description:
        'Cuenta Moodle predeterminada en .env, aceleración cryptg + multi-conexión, control de espacio en disco y /actualizar con autoenlace GitHub.',
      content: MAIN_BOT_PY,
    },
    {
      filename: 'requirements.txt',
      title: 'Dependencias Python',
      description: 'Incluye telethon>=1.37.0, cryptg>=0.6.1 (Python 3.14), python-telegram-bot, python-dotenv y PySocks.',
      content: REQUIREMENTS_TXT,
    },
    {
      filename: '.env.example',
      title: 'Plantilla de Variables',
      description: 'Variables opcionales (TOKEN, API_ID, API_HASH, ALLOWED_CHAT_IDS) para PluggedHost.',
      content: ENV_EXAMPLE_PY,
    },
    {
      filename: 'README.md',
      title: 'Guía de Despliegue en PluggedHost',
      description: 'Pasos exactos para subir, configurar API_ID/API_HASH (2 GB) y arrancar en PluggedHost.',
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
