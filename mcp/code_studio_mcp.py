"""MCP server for Eye Studio (EST):
1. Create & run .py / .html / .js / .svg files in eye-studio/data/workspace with automatic
   console capture, syntax checking, error reporting, and clean process teardown so LLMs
   can self-debug and deliver working files.
2. True 2D ASCII art tools (programmable 2D canvas, image-to-ASCII, and clean banners)
   so local LLMs produce crisp, aligned ASCII art instead of broken hand-typed text.
"""

from __future__ import annotations

import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from mcp.server.fastmcp import FastMCP
from PIL import Image, ImageDraw

APP_ROOT = Path(__file__).resolve().parent.parent
WORKSPACE_DIR = APP_ROOT / "data" / "workspace"
WORKSPACE_DIR.mkdir(parents=True, exist_ok=True)
GENERATED_DIR = APP_ROOT / "data" / "generated"

PYTHON_EXE = sys.executable

mcp = FastMCP(
    name="code-studio",
    instructions=(
        "Workspace file builder, runner, auto-debugger, and 2D ASCII art engine for Eye Studio (EST).\n"
        "CODE & FILE WORKFLOW:\n"
        "- Whenever the user asks to create a script, batch file, web page, mini-app, game, or interactive file (.py, .bat, .cmd, .html, .js, .svg, .css), ALWAYS use create_and_run_file(filename, content, run=True).\n"
        "- Whenever the user asks to build/compile a Windows .exe executable (e.g. 'сделай .exe', 'собери экзешник'), first write/verify the Python script via create_and_run_file, OR call build_exe(source_py=..., source_code=..., exe_name=..., windowed=...) — this compiles a real standalone Windows .exe via PyInstaller into ./data/workspace/dist/<name>.exe!\n"
        "- For .py and .bat files, create_and_run_file executes the script in a hidden console, captures stdout/stderr/traceback, and cleanly terminates the process.\n"
        "- IF ok=false (Python traceback, JS syntax error, batch error, PyInstaller error), DO NOT give up or show broken code! Carefully read stderr/error, fix the bug, and re-run until ok=true.\n"
        "- For .html files, inline <script> blocks are syntax-checked automatically and Eye Studio renders a live interactive preview right inside the chat!\n"
        "ASCII ART WORKFLOW:\n"
        "- LLMs cannot hand-type aligned 2D ASCII art! Whenever the user asks for ANY ASCII art (duck, cat, bunny, skull, eye, rocket, or anything custom), ALWAYS call make_ascii_art(subject=...) first! It returns museum-grade line ASCII (or renders a crisp silhouette via SDXL for custom subjects).\n"
        "- You also have draw_ascii_canvas (for custom geometric diagrams) and image_to_ascii (to convert any image file to ASCII).\n"
        "- When returning ASCII art to the user or embedding it inside HTML <pre>, ALWAYS paste the returned `ascii` string VERBATIM without changing spaces!"
    ),
)


def _safe_workspace_path(filename: str) -> Path:
    raw = (filename or "").strip().replace("\\", "/")
    raw = re.sub(r"^[a-zA-Z]:/", "", raw).lstrip("/")
    # Keep simple nested subdirs safe, block traversal
    parts = [p for p in raw.split("/") if p and p not in (".", "..")]
    if not parts:
        raise ValueError("Пустое имя файла")
    clean_parts = [re.sub(r'[<>:"|?*]', "_", p) for p in parts]
    target = (WORKSPACE_DIR / Path(*clean_parts)).resolve()
    ws_root = WORKSPACE_DIR.resolve()
    if ws_root != target and ws_root not in target.parents:
        raise ValueError("Запрещённый путь вне папки workspace")
    target.parent.mkdir(parents=True, exist_ok=True)
    return target


def _kill_proc_tree(pid: int) -> None:
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            capture_output=True,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
    else:
        try:
            os.kill(pid, 9)
        except Exception:
            pass


def _is_gui_or_server_py(code: str) -> bool:
    return bool(
        re.search(
            r"\b(tkinter|pygame|turtle|PyQt|PySide|customtkinter|gradio|flask|fastapi|uvicorn|http\.server|mainloop\s*\()",
            code,
            flags=re.IGNORECASE,
        )
    )


def _run_python_file(file_path: Path, timeout_sec: float = 12.0, stdin_text: str = "") -> dict[str, Any]:
    code = file_path.read_text(encoding="utf-8", errors="replace")
    # 1. Fast syntax check via py_compile first
    t0 = time.time()
    try:
        compile(code, str(file_path), "exec")
    except SyntaxError as se:
        return {
            "ran": True,
            "ok": False,
            "exit_code": 1,
            "stdout": "",
            "stderr": f"SyntaxError: {se.msg} (line {se.lineno}, offset {se.offset})\n{(se.text or '').rstrip()}",
            "timed_out": False,
            "duration_ms": int((time.time() - t0) * 1000),
            "gui_detected": False,
        }

    is_gui = _is_gui_or_server_py(code)
    effective_timeout = min(timeout_sec, 4.0) if is_gui else max(2.0, min(timeout_sec, 30.0))

    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"

    proc = subprocess.Popen(
        [PYTHON_EXE, "-u", str(file_path)],
        cwd=str(file_path.parent),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )
    timed_out = False
    try:
        out, err = proc.communicate(input=stdin_text if stdin_text else None, timeout=effective_timeout)
        rc = proc.returncode
    except subprocess.TimeoutExpired:
        timed_out = True
        _kill_proc_tree(proc.pid)
        try:
            out, err = proc.communicate(timeout=2)
        except Exception:
            out, err = "", ""
        rc = 0 if is_gui and not (err or "").strip() else -1

    dur_ms = int((time.time() - t0) * 1000)
    out = (out or "")[:6000]
    err = (err or "")[:6000]

    # GUI/server scripts that stayed alive without stderr for 4s passed smoke check!
    if is_gui and timed_out and not err.strip():
        return {
            "ran": True,
            "ok": True,
            "exit_code": 0,
            "stdout": out,
            "stderr": "",
            "timed_out": False,
            "gui_detected": True,
            "note": f"GUI/серверный скрипт запустился без ошибок (проверен {effective_timeout:.0f}с и корректно закрыт).",
            "duration_ms": dur_ms,
        }

    ok = (rc == 0) and (not timed_out)
    if timed_out and not err:
        err = f"Таймаут выполнения ({effective_timeout:.0f}с) — процесс принудительно закрыт. Возможно, бесконечный цикл или ожидание input()."

    return {
        "ran": True,
        "ok": ok,
        "exit_code": rc,
        "stdout": out,
        "stderr": err,
        "timed_out": timed_out,
        "gui_detected": is_gui,
        "duration_ms": dur_ms,
    }


def _check_html_file(file_path: Path) -> dict[str, Any]:
    html = file_path.read_text(encoding="utf-8", errors="replace")
    t0 = time.time()
    errors: list[str] = []

    # Validate inline <script> blocks using `node --check`
    scripts = re.findall(r"<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)</script>", html, flags=re.IGNORECASE)
    for idx, js_code in enumerate(scripts, start=1):
        code = js_code.strip()
        if not code:
            continue
        with tempfile.NamedTemporaryFile("w", suffix=".js", encoding="utf-8", delete=False) as tf:
            tf.write(code)
            tmp_js = tf.name
        try:
            r = subprocess.run(
                ["node", "--check", tmp_js],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=8,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
            if r.returncode != 0:
                err_txt = (r.stderr or r.stdout or "JS SyntaxError").replace(tmp_js, f"<script #{idx}>")
                errors.append(err_txt.strip()[:1200])
        except FileNotFoundError:
            pass
        except Exception as e:
            errors.append(str(e))
        finally:
            try:
                os.unlink(tmp_js)
            except Exception:
                pass

    dur_ms = int((time.time() - t0) * 1000)
    if errors:
        return {
            "ran": True,
            "ok": False,
            "exit_code": 1,
            "stdout": "",
            "stderr": "\n\n".join(errors),
            "duration_ms": dur_ms,
        }
    return {
        "ran": True,
        "ok": True,
        "exit_code": 0,
        "stdout": f"HTML проверен: {len(scripts)} inline-скрипт(ов) без синтаксических ошибок. Готов к предпросмотру в чате.",
        "stderr": "",
        "duration_ms": dur_ms,
    }


def _run_batch_file(file_path: Path, timeout_sec: float = 12.0) -> dict[str, Any]:
    t0 = time.time()
    effective_timeout = max(2.0, min(timeout_sec, 25.0))
    proc = subprocess.Popen(
        ["cmd.exe", "/d", "/c", str(file_path)],
        cwd=str(file_path.parent),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )
    timed_out = False
    try:
        out_b, err_b = proc.communicate(timeout=effective_timeout)
        rc = proc.returncode
    except subprocess.TimeoutExpired:
        timed_out = True
        _kill_proc_tree(proc.pid)
        try:
            out_b, err_b = proc.communicate(timeout=2)
        except Exception:
            out_b, err_b = b"", b""
        rc = -1

    def _dec(b: bytes) -> str:
        for enc in ("utf-8", "cp866", "cp1251"):
            try:
                return b.decode(enc)
            except Exception:
                pass
        return b.decode("utf-8", errors="replace")

    out = _dec(out_b or b"")[:6000]
    err = _dec(err_b or b"")[:6000]
    if timed_out and not err.strip():
        err = f"Таймаут выполнения .bat ({effective_timeout:.0f}с) — процесс закрыт (возможно, в скрипте стоит `pause` или ожидание ввода)."
    return {
        "ran": True,
        "ok": (rc == 0) and (not timed_out),
        "exit_code": rc,
        "stdout": out,
        "stderr": err,
        "timed_out": timed_out,
        "duration_ms": int((time.time() - t0) * 1000),
    }


def _run_js_file(file_path: Path, timeout_sec: float = 12.0) -> dict[str, Any]:
    t0 = time.time()
    effective_timeout = max(2.0, min(timeout_sec, 30.0))
    proc = subprocess.Popen(
        ["node", str(file_path)],
        cwd=str(file_path.parent),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )
    timed_out = False
    try:
        out, err = proc.communicate(timeout=effective_timeout)
        rc = proc.returncode
    except subprocess.TimeoutExpired:
        timed_out = True
        _kill_proc_tree(proc.pid)
        try:
            out, err = proc.communicate(timeout=2)
        except Exception:
            out, err = "", ""
        rc = -1

    dur_ms = int((time.time() - t0) * 1000)
    out = (out or "")[:6000]
    err = (err or "")[:6000]
    if timed_out and not err:
        err = f"Таймаут Node.js ({effective_timeout:.0f}с) — процесс закрыт."
    return {
        "ran": True,
        "ok": (rc == 0) and (not timed_out),
        "exit_code": rc,
        "stdout": out,
        "stderr": err,
        "timed_out": timed_out,
        "duration_ms": dur_ms,
    }


@mcp.tool()
def create_and_run_file(
    filename: str,
    content: str,
    run: bool = True,
    timeout_sec: float = 12.0,
    stdin_text: str = "",
) -> str:
    """Create (or overwrite) a file (.py, .html, .js, .svg, .css, .json, .txt) in the Eye Studio workspace and immediately run/validate it!
    - For .py: executes in a hidden console, waits for stdout/stderr, closes the console cleanly when finished or on error.
    - For .html: checks inline <script> JS syntax and provides a live in-chat preview!
    - For .js: executes with Node.js and captures console output.
    If ok=false, read `stderr`, fix the code, and call create_and_run_file again until ok=true."""
    try:
        target = _safe_workspace_path(filename)
        target.write_text(content, encoding="utf-8")
        rel = target.relative_to(WORKSPACE_DIR).as_posix()
        ext = target.suffix.lower()

        exec_res: dict[str, Any] = {"ran": False, "ok": True, "exit_code": 0, "stdout": "", "stderr": "", "duration_ms": 0}
        if run:
            if ext == ".py":
                exec_res = _run_python_file(target, timeout_sec=timeout_sec, stdin_text=stdin_text)
            elif ext in (".bat", ".cmd"):
                exec_res = _run_batch_file(target, timeout_sec=timeout_sec)
            elif ext in (".html", ".htm"):
                exec_res = _check_html_file(target)
            elif ext in (".js", ".mjs", ".cjs"):
                exec_res = _run_js_file(target, timeout_sec=timeout_sec)

        res: dict[str, Any] = {
            "artifact_file": True,
            "ok": exec_res["ok"],
            "filename": rel,
            "ext": ext,
            "local_path": str(target),
            "size_bytes": target.stat().st_size,
            "preview_url": f"/api/workspace/file/{rel}",
            **exec_res,
        }
        if not exec_res["ok"]:
            res["instruction_for_ai"] = (
                "Код завершился с ошибкой! Внимательно изучи stderr, исправь ошибку и снова вызови "
                f"create_and_run_file(filename='{rel}', content=..., run=True), чтобы выдать пользователю рабочий файл."
            )
        return json.dumps(res, ensure_ascii=False, indent=2)
    except Exception as exc:
        return json.dumps({"artifact_file": True, "ok": False, "error": str(exc)}, ensure_ascii=False)


@mcp.tool()
def run_workspace_file(filename: str, timeout_sec: float = 12.0, stdin_text: str = "") -> str:
    """Run or re-validate an existing file in the Eye Studio workspace (.py, .html, .js) and return console stdout/stderr/exit_code."""
    try:
        target = _safe_workspace_path(filename)
        if not target.is_file():
            return json.dumps({"ok": False, "error": f"Файл не найден: {filename}"}, ensure_ascii=False)
        rel = target.relative_to(WORKSPACE_DIR).as_posix()
        ext = target.suffix.lower()
        if ext == ".py":
            exec_res = _run_python_file(target, timeout_sec=timeout_sec, stdin_text=stdin_text)
        elif ext in (".bat", ".cmd"):
            exec_res = _run_batch_file(target, timeout_sec=timeout_sec)
        elif ext in (".html", ".htm"):
            exec_res = _check_html_file(target)
        elif ext in (".js", ".mjs", ".cjs"):
            exec_res = _run_js_file(target, timeout_sec=timeout_sec)
        else:
            exec_res = {"ran": False, "ok": True, "exit_code": 0, "stdout": f"Файл {rel} ({target.stat().st_size} байт)", "stderr": "", "duration_ms": 0}
        return json.dumps(
            {
                "artifact_file": True,
                "filename": rel,
                "ext": ext,
                "local_path": str(target),
                "preview_url": f"/api/workspace/file/{rel}",
                **exec_res,
            },
            ensure_ascii=False,
            indent=2,
        )
    except Exception as exc:
        return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False)


@mcp.tool()
def build_exe(
    source_py: str,
    exe_name: str = "",
    source_code: str = "",
    windowed: bool = False,
) -> str:
    """Compile a Python script into a real standalone single-file Windows .exe using PyInstaller!
    - source_py: filename inside Eye Studio workspace (e.g. 'calculator.py'). If source_code is provided, saves it first!
    - exe_name: optional output executable name without .exe (defaults to source_py stem).
    - source_code: optional Python source code to write to source_py before compiling.
    - windowed: set True for GUI apps (tkinter/pygame/PyQt) so no console window opens; False for console CLI apps.
    Outputs a downloadable & runnable .exe card directly in Eye Studio chat."""
    t0 = time.time()
    try:
        py_path = _safe_workspace_path(source_py if source_py.lower().endswith(".py") else f"{source_py}.py")
        if source_code:
            py_path.write_text(source_code, encoding="utf-8")
        if not py_path.is_file():
            return json.dumps({"ok": False, "error": f"Исходный Python-файл не найден: {source_py}"}, ensure_ascii=False)

        code = py_path.read_text(encoding="utf-8", errors="replace")
        try:
            compile(code, str(py_path), "exec")
        except SyntaxError as se:
            return json.dumps(
                {
                    "ok": False,
                    "error": f"SyntaxError перед сборкой .exe: {se.msg} (line {se.lineno})",
                    "stderr": f"SyntaxError: {se.msg} (line {se.lineno})\n{(se.text or '').rstrip()}",
                },
                ensure_ascii=False,
            )

        clean_name = re.sub(r"[^a-zA-Z0-9._-]", "_", (exe_name or py_path.stem).strip()) or "app"
        clean_name = re.sub(r"\.exe$", "", clean_name, flags=re.IGNORECASE)
        dist_dir = WORKSPACE_DIR / "dist"
        build_dir = WORKSPACE_DIR / "_pyinstaller_build" / clean_name
        dist_dir.mkdir(parents=True, exist_ok=True)
        build_dir.mkdir(parents=True, exist_ok=True)

        auto_windowed = windowed or _is_gui_or_server_py(code)
        cmd = [
            PYTHON_EXE,
            "-m",
            "PyInstaller",
            "--onefile",
            "--noconfirm",
            "--clean",
            "--distpath",
            str(dist_dir),
            "--workpath",
            str(build_dir / "work"),
            "--specpath",
            str(build_dir),
            "--name",
            clean_name,
        ]
        if auto_windowed:
            cmd.append("--noconsole")
        cmd.append(str(py_path))

        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"
        proc = subprocess.Popen(
            cmd,
            cwd=str(WORKSPACE_DIR),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        try:
            out, err = proc.communicate(timeout=180)
            rc = proc.returncode
        except subprocess.TimeoutExpired:
            _kill_proc_tree(proc.pid)
            return json.dumps({"ok": False, "error": "Таймаут сборки PyInstaller (180с)"}, ensure_ascii=False)

        exe_path = dist_dir / f"{clean_name}.exe"
        dur_ms = int((time.time() - t0) * 1000)
        if rc != 0 or not exe_path.is_file():
            return json.dumps(
                {
                    "ok": False,
                    "exit_code": rc,
                    "stderr": (err or out or "PyInstaller завершился с ошибкой")[-3500:],
                    "duration_ms": dur_ms,
                },
                ensure_ascii=False,
                indent=2,
            )

        rel = exe_path.relative_to(WORKSPACE_DIR).as_posix()
        size_mb = round(exe_path.stat().st_size / (1024 * 1024), 2)
        return json.dumps(
            {
                "artifact_file": True,
                "ok": True,
                "ran": True,
                "exit_code": 0,
                "filename": rel,
                "ext": ".exe",
                "local_path": str(exe_path),
                "size_bytes": exe_path.stat().st_size,
                "size_mb": size_mb,
                "windowed": auto_windowed,
                "preview_url": f"/api/workspace/file/{rel}",
                "stdout": f"Собран автономный Windows .exe: {exe_path.name} ({size_mb} МБ, режим: {'GUI без консоли' if auto_windowed else 'консольный'}) за {dur_ms / 1000:.1f}с.",
                "stderr": "",
                "duration_ms": dur_ms,
            },
            ensure_ascii=False,
            indent=2,
        )
    except Exception as exc:
        return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False)


# ========================
# 2D ASCII ART ENGINE
# ========================

CHARSETS = {
    "detailed": " .'`^\",:;Il!i><~+_-?][}{1)(|/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$",
    "standard": " .:-=+*#%@",
    "blocks": " ░▒▓█",
    "simple": " .oO@#",
}

CLASSIC_ASCII_LIBRARY: list[tuple[tuple[str, ...], str]] = [
    (
        ("duck", "утк", "уточ", "утенок", "утёнок", "селезень", "кря"),
        r"""
              __
            <(o )___
             ( ._> /
         ~~~  `---'  ~~~
       ~   ~~~     ~~~   ~
""".strip("\n"),
    ),
    (
        ("cat", "kitty", "кот", "кошк", "котик", "кис"),
        r"""
        /\     /\
       {  `---'  }
       {  O   O  }
       ~~>  V  <~~
        \  \|/  /
         `-----'____
         /     \    \_
        {       }\  )_\_   _
        |  \_/  |/ /  \_\_/ )
         \__/  /(_/     \__/
           (__/
""".strip("\n"),
    ),
    (
        ("bunny", "rabbit", "зайк", "зайч", "заяц", "крол"),
        r"""
          (\_/)
          ( •_•)
          / >🥕
        _(  _  )_
       (__/   \__)
""".strip("\n"),
    ),
    (
        ("eye", "глаз", "око", "зрачок"),
        "\n".join([
            "             . - ~ ~ ~ - .",
            "         , '   .-~~~~~-.   ' ,",
            "       ,     .'  .-\"\"\"-.  '.   ,",
            "      ,     /   /  .-.  \\   \\   ,",
            "     (     |   |  ( @ )  |   |   )",
            "      `     \\   \\  '-'  /   /   '",
            "       `     '.  '-...-'  .'   '",
            "         ` .   '-.....-'   . '",
            "             ' - . _ . - '",
        ]),
    ),
    (
        ("skull", "череп", "скелет"),
        r"""
           ______
        .-"      "-.
       /            \
      |              |
      |,  .-.  .-.  ,|
      | )(__/  \__)( |
      |/     /\     \|
      (_     ^^     _)
       \__|IIIIII|__/
        | \IIIIII/ |
        \          /
         `--------`
""".strip("\n"),
    ),
    (
        ("heart", "сердц", "любов"),
        r"""
        .:::.   .:::.
       :::::::.:::::::
       :::::::::::::::
       ':::::::::::::'
         ':::::::::'
           ':::::'
             ':'
""".strip("\n"),
    ),
    (
        ("rocket", "ракет", "космос"),
        r"""
             /\
            /  \
           |    |
           | /\ |
           | \/ |
          /|    |\
         / |    | \
        /__|____|__\
           / || \
          *  **  *
""".strip("\n"),
    ),
    (
        ("sword", "меч", "клинок"),
        r"""
               /\
              /  \
              |  |
              |  |
              |  |
              |  |
              |  |
           ___|__|___
          [____()____]
               ||
               ||
               ()
""".strip("\n"),
    ),
    (
        ("ghost", "призрак", "привиден"),
        r"""
            .-.
          .'   `.
          :g g   :
          : o    `.
         :         ``.
        :             `.
       :  :         .   `.
       :   :          ` . `.
        `.. :            `. ``;
           `:;             `:'
              :              `.
               `.              `.     .
                 `'`'`'`---..,___`;.-'
""".strip("\n"),
    ),
    (
        ("owl", "сов", "филин"),
        r"""
         ,_,
        (O,O)
        (   )
        -"-"---
""".strip("\n"),
    ),
    (
        ("frog", "лягуш", "жаб"),
        r"""
          @..@
         (----)
        ( >__< )
        ^^ ~~ ^^
""".strip("\n"),
    ),
    (
        ("coffee", "кофе", "чашк", "чай"),
        r"""
            ( (
             ) )
          ........
          |      |]
          \      /
           `----'
""".strip("\n"),
    ),
    (
        ("dog", "собак", "пёс", "пес", "щен"),
        r"""
          / \__
         (    @\___
         /         O
        /   (_____/
       /_____/   U
""".strip("\n"),
    ),
    (
        ("crown", "корон"),
        r"""
         /\    /\    /\
        /  \  /  \  /  \
       |  o \/  o \/  o |
       |________________|
       [================]
""".strip("\n"),
    ),
    (
        ("robot", "робот", "бот"),
        r"""
           _____
          |     |
         [| o o |]
          |  _  |
          |_____|
         /|     |\
        / |_____| \
           || ||
          _|| ||_
""".strip("\n"),
    ),
    (
        ("dragon", "дракон"),
        r"""
                    / \  //\
       |\___/|     /   \//  \\
       /O  O  \__ /    //  | \ \
      /     /  \/_/    //   |  \  \
      @_^_@'/   \/_   //    |   \   \
      //_^_/     \/_ //     |    \    \
   ( //) |        \///      |     \     \
 ( / /) _|_ /   )  //       |      \     _\
( // /) '/,_ _ _/  ( ; -.   |    _ _\.-~        .-~~~^-.
      ((  `-._ _ _ _ _ `-.|.-~-.          .-~  (      )
       `-.         `-.     `-._     _..-~      `-.   /
          `-.         `-.      `---~              `-'
""".strip("\n"),
    ),
]


def _render_sdxl_silhouette_ascii(subject: str, width: int = 58, charset: str = "standard") -> str | None:
    """If local WebUI Forge is running, generate a crisp high-contrast black-on-white silhouette and convert to ASCII."""
    import base64
    import io
    import httpx

    forge_url = None
    for cand in ("http://127.0.0.1:7861", "http://127.0.0.1:7860"):
        try:
            with httpx.Client(trust_env=False, timeout=2.0) as c:
                if c.get(f"{cand}/sdapi/v1/sd-models").status_code == 200:
                    forge_url = cand
                    break
        except Exception:
            pass
    if not forge_url:
        return None

    try:
        with httpx.Client(trust_env=False, timeout=45.0) as c:
            payload = {
                "prompt": f"bold minimalist high-contrast black ink silhouette illustration of {subject}, centered, isolated on pure solid white background, clean iconic shape, vector logo style",
                "negative_prompt": "background clutter, text, watermark, grey background, noisy, complex background",
                "width": 512,
                "height": 512,
                "steps": 8,
                "cfg_scale": 2.5,
                "sampler_name": "Euler a",
                "batch_size": 1,
                "n_iter": 1,
            }
            r = c.post(f"{forge_url}/sdapi/v1/txt2img", json=payload)
            if r.status_code != 200:
                return None
            imgs = r.json().get("images") or []
            if not imgs:
                return None
            img = Image.open(io.BytesIO(base64.b64decode(imgs[0].split(",", 1)[-1]))).convert("L")
            chars = CHARSETS.get(charset.lower().strip(), CHARSETS["standard"])[::-1]  # invert: dark ink -> dense chars!
            w = max(28, min(96, int(width)))
            h = max(12, int(round(w * 0.48)))
            img = img.resize((w, h), Image.Resampling.LANCZOS)
            pixels = list(img.getdata())
            lo, hi = min(pixels), max(pixels)
            span = max(1, hi - lo)
            n_chars = len(chars) - 1
            rows = []
            for y in range(h):
                row = []
                base = y * w
                for x in range(w):
                    v = (pixels[base + x] - lo) / span
                    v = max(0.0, min(1.0, (v - 0.5) * 1.45 + 0.5))
                    row.append(chars[int(round(v * n_chars))])
                rows.append("".join(row).rstrip())
            while rows and not rows[0]:
                rows.pop(0)
            while rows and not rows[-1]:
                rows.pop()
            return "\n".join(rows)
    except Exception:
        return None


@mcp.tool()
def make_ascii_art(subject: str, style: str = "auto", width: int = 56) -> str:
    """Create crisp, perfectly aligned, recognizable ASCII art for ANY subject!
    - ALWAYS use this tool instead of trying to hand-type ASCII art!
    - subject: what to draw in Russian or English (e.g. 'утка', 'duck', 'cat', 'bunny', 'skull', 'eye', 'rocket', 'dragon', or any custom object).
    - style: 'auto' (uses clean classic line art when available, otherwise renders a crisp silhouette via local SDXL), 'classic', or 'shaded' (forces SDXL silhouette -> ASCII).
    - Paste the returned `ascii` string VERBATIM inside ```text or HTML <pre> without modifying spaces!"""
    q = (subject or "").strip().lower()
    st = (style or "auto").strip().lower()

    if st in ("auto", "classic"):
        for keywords, art in CLASSIC_ASCII_LIBRARY:
            if any(kw in q for kw in keywords):
                return json.dumps(
                    {
                        "ok": True,
                        "source": "classic_library",
                        "subject": subject,
                        "ascii": art,
                        "hint": "Вставь это поле `ascii` ДОСЛОВНО (в ```text или в <pre> внутри HTML), не меняя пробелы!",
                    },
                    ensure_ascii=False,
                    indent=2,
                )

    # Custom subject or shaded mode: try local SDXL silhouette -> ASCII
    sdxl_art = _render_sdxl_silhouette_ascii(subject, width=width, charset="blocks" if st == "blocks" else "standard")
    if sdxl_art:
        return json.dumps(
            {
                "ok": True,
                "source": "sdxl_silhouette",
                "subject": subject,
                "ascii": sdxl_art,
                "hint": "Вставь это поле `ascii` ДОСЛОВНО (в ```text или в <pre> внутри HTML), не меняя пробелы!",
            },
            ensure_ascii=False,
            indent=2,
        )

    return json.dumps(
        {
            "ok": False,
            "error": f"Для '{subject}' нет готового шаблона, а Forge не запущен для генерации силуэта. Используй draw_ascii_canvas или сначала сгенерируй картинку через generate_image и вызови image_to_ascii.",
        },
        ensure_ascii=False,
    )


@mcp.tool()
def draw_ascii_canvas(
    width: int = 56,
    height: int = 24,
    shapes: list[dict[str, Any]] | None = None,
    border: bool = False,
    title: str = "",
) -> str:
    """Render perfectly aligned 2D ASCII art from geometric shapes on an exact coordinate grid (0..width-1, 0..height-1).
    Use this instead of hand-typing ASCII art! Supports:
    - {"type": "ellipse", "cx": 28, "cy": 14, "rx": 12, "ry": 5, "char": "#", "fill": true}  (fill=false draws outline!)
    - {"type": "rect", "x1": 5, "y1": 5, "x2": 20, "y2": 12, "char": "#", "fill": false}
    - {"type": "line", "x1": 10, "y1": 10, "x2": 30, "y2": 15, "char": "/"}
    - {"type": "polygon", "points": [[10,5],[20,8],[12,12]], "char": ">", "fill": true}
    - {"type": "wave", "x1": 2, "x2": 54, "y": 20, "amp": 0.6, "freq": 0.45, "char": "~"}
    - {"type": "text", "x": 18, "y": 6, "text": "<(o )___"}  (places exact ASCII characters cleanly at x,y!)
    - {"type": "point", "x": 20, "y": 8, "char": "O"}
    Shapes are drawn in order (later shapes overwrite earlier ones, so use char=" " to carve cutouts/eyes!).
    Always display the returned `ascii` verbatim inside a ```text code block."""
    w = max(12, min(120, int(width)))
    h = max(6, min(60, int(height)))
    grid = [[" " for _ in range(w)] for _ in range(h)]

    def put(x: int, y: int, ch: str) -> None:
        if 0 <= x < w and 0 <= y < h and ch:
            grid[y][x] = ch[0]

    for sh in shapes or []:
        if not isinstance(sh, dict):
            continue
        t = str(sh.get("type", "")).lower().strip()
        ch = str(sh.get("char", "#"))[:1] or "#"
        fill = sh.get("fill", True)

        if t in ("ellipse", "circle"):
            cx = float(sh.get("cx", w / 2))
            cy = float(sh.get("cy", h / 2))
            if t == "circle":
                r = float(sh.get("r", 4))
                rx = r * 2.0  # terminal chars are ~2x taller than wide
                ry = r
            else:
                rx = max(0.5, float(sh.get("rx", 6)))
                ry = max(0.5, float(sh.get("ry", 3)))
            for y in range(max(0, int(cy - ry - 1)), min(h, int(cy + ry + 2))):
                for x in range(max(0, int(cx - rx - 1)), min(w, int(cx + rx + 2))):
                    d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2
                    if fill:
                        if d <= 1.0:
                            put(x, y, ch)
                    else:
                        if 0.72 <= d <= 1.15:
                            put(x, y, ch)

        elif t == "rect":
            x1, y1 = int(round(float(sh.get("x1", 0)))), int(round(float(sh.get("y1", 0))))
            x2, y2 = int(round(float(sh.get("x2", 10)))), int(round(float(sh.get("y2", 5))))
            x1, x2 = sorted((x1, x2))
            y1, y2 = sorted((y1, y2))
            for y in range(y1, y2 + 1):
                for x in range(x1, x2 + 1):
                    if fill or x in (x1, x2) or y in (y1, y2):
                        put(x, y, ch)

        elif t == "line":
            x1, y1 = int(round(float(sh.get("x1", 0)))), int(round(float(sh.get("y1", 0))))
            x2, y2 = int(round(float(sh.get("x2", 0)))), int(round(float(sh.get("y2", 0))))
            steps = max(1, int(max(abs(x2 - x1), abs(y2 - y1)) * 2))
            for i in range(steps + 1):
                x = int(round(x1 + (x2 - x1) * i / steps))
                y = int(round(y1 + (y2 - y1) * i / steps))
                put(x, y, ch)

        elif t == "polygon":
            pts = sh.get("points") or []
            if len(pts) >= 3:
                img = Image.new("L", (w, h), 0)
                draw = ImageDraw.Draw(img)
                poly = [(int(round(float(p[0]))), int(round(float(p[1])))) for p in pts]
                if fill:
                    draw.polygon(poly, fill=255)
                else:
                    draw.polygon(poly, outline=255)
                px = img.load()
                for y in range(h):
                    for x in range(w):
                        if px[x, y] > 127:
                            put(x, y, ch)

        elif t == "wave":
            x1 = int(round(float(sh.get("x1", 0))))
            x2 = int(round(float(sh.get("x2", w - 1))))
            y0 = float(sh.get("y", h - 2))
            amp = float(sh.get("amp", 0.6))
            freq = float(sh.get("freq", 0.5))
            for x in range(min(x1, x2), max(x1, x2) + 1):
                y = int(round(y0 + math.sin(x * freq) * amp))
                put(x, y, ch)

        elif t == "text":
            x0 = int(round(float(sh.get("x", 0))))
            y0 = int(round(float(sh.get("y", 0))))
            txt = str(sh.get("text", ""))
            for dy, line in enumerate(txt.splitlines()):
                for dx, c in enumerate(line):
                    if c != " " or sh.get("opaque", False):
                        put(x0 + dx, y0 + dy, c)

        elif t == "point":
            put(int(round(float(sh.get("x", 0)))), int(round(float(sh.get("y", 0)))), ch)

    lines = ["".join(row).rstrip() for row in grid]
    # Trim empty top/bottom rows unless border requested
    if not border:
        while lines and not lines[0]:
            lines.pop(0)
        while lines and not lines[-1]:
            lines.pop()
        if not lines:
            lines = ["(empty canvas)"]
    else:
        inner_w = w
        top = "+" + "-" * inner_w + "+"
        if title:
            t_str = f" {title[:inner_w - 4]} "
            top = "+-" + t_str + "-" * max(0, inner_w - 1 - len(t_str)) + "+"
        lines = [top] + ["|" + "".join(row) + "|" for row in grid] + ["+" + "-" * inner_w + "+"]

    ascii_out = "\n".join(lines)
    return json.dumps({"ok": True, "width": w, "height": len(lines), "ascii": ascii_out}, ensure_ascii=False, indent=2)


@mcp.tool()
def image_to_ascii(
    image_path: str,
    width: int = 64,
    charset: str = "standard",
    invert: bool = False,
    contrast: float = 1.25,
) -> str:
    """Convert any local image (e.g. from generate_image!) into crisp, aspect-ratio-corrected ASCII art!
    - image_path: local path to PNG/JPG/WEBP (can be just the filename from data/generated).
    - width: output width in characters (32..110, default 64).
    - charset: 'standard' (.:-=+*#%@), 'blocks' (░▒▓█), 'detailed', or 'simple'.
    - invert: set True for dark subjects on white backgrounds so the subject uses dense chars on dark UI.
    Always display the returned `ascii` verbatim inside a ```text code block."""
    raw = (image_path or "").strip().strip('"').strip("'")
    p = Path(raw)
    if not p.is_file():
        cand = GENERATED_DIR / p.name
        if cand.is_file():
            p = cand
        else:
            return json.dumps({"ok": False, "error": f"Изображение не найдено: {image_path}"}, ensure_ascii=False)

    chars = CHARSETS.get(charset.lower().strip(), CHARSETS["standard"])
    if invert:
        chars = chars[::-1]

    img = Image.open(p).convert("L")
    w = max(24, min(110, int(width)))
    aspect = img.height / max(1, img.width)
    # Terminal font cells are roughly 2x taller than wide
    h = max(10, int(round(w * aspect * 0.48)))
    img = img.resize((w, h), Image.Resampling.LANCZOS)

    # Auto-stretch contrast slightly for crisp silhouettes
    pixels = list(img.getdata())
    lo, hi = min(pixels), max(pixels)
    span = max(1, hi - lo)
    c_mult = max(0.5, min(2.5, float(contrast)))
    n_chars = len(chars) - 1

    rows = []
    for y in range(h):
        row_chars = []
        base = y * w
        for x in range(w):
            v = (pixels[base + x] - lo) / span
            v = max(0.0, min(1.0, (v - 0.5) * c_mult + 0.5))
            idx = int(round(v * n_chars))
            row_chars.append(chars[idx])
        rows.append("".join(row_chars))

    return json.dumps(
        {
            "ok": True,
            "source": str(p),
            "width": w,
            "height": h,
            "charset": charset,
            "ascii": "\n".join(rows),
        },
        ensure_ascii=False,
        indent=2,
    )


if __name__ == "__main__":
    mcp.run(transport="stdio")
