<div align="center">

# EYE STUDIO (EST)

**Standalone local LLM desktop studio powered by `llama.cpp` — zero LM Studio dependency, zero npm dependencies.**

[![License: CC BY-NC-SA 4.0](https://img.shields.io/badge/License-CC%20BY--NC--SA%204.0-lightgrey.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933.svg)](https://nodejs.org/)
[![Engine](https://img.shields.io/badge/Engine-llama.cpp%20CUDA%20%2F%20Vulkan%20%2F%20CPU-black.svg)](https://github.com/ggml-org/llama.cpp)
[![Dependencies](https://img.shields.io/badge/npm%20dependencies-0-brightgreen.svg)](package.json)

*Interactive ASCII Eye · Built-in Hugging Face GGUF Model Store · Auto-GPU Profiles · Vision & Ctrl+V · MCP + Auto-Tools Router · In-Chat HTML / Python / `.bat` / `.exe` Runner · Local OpenAI API Server*

</div>

---

https://github.com/user-attachments/assets/c84c4700-b76d-4c5c-ad3e-7ca930a84e6b

## Highlights

- **Standalone `llama.cpp` Engine (Zero LM Studio / Ollama):** Runs `llama-server.exe` directly with CUDA, Vulkan, or CPU acceleration. Automatic one-click engine downloader included (`scripts/install-engine.ps1`).
- **Interactive ASCII Eye & AFK Peering Mode:** Full-screen real-time ASCII eye tracks cursor movement, pulses on every generated token, and smoothly zooms into a minimalist AFK peering screen (`F9` or idle timeout) with pure-ASCII status sprites (`X` generating, `✓` done, `Z` idle).
- **Built-in GGUF Model Store (Hugging Face):** Search models directly inside the app, filter by category (*Featured, Coding, Vision, Thinking, ≤4B, Installed*), see live **GPU VRAM fit badges** (`100% GPU` / `Hybrid GPU+RAM`), auto-download paired `mmproj` weights for Vision models, and monitor streaming downloads with speed, ETA, and 1-click GPU loading.
- **Automatic Hardware Profile Optimizer:** Reads binary GGUF headers (`gguf-meta.js`) + live GPU VRAM (`nvidia-smi`) to auto-detect capabilities (*Tools, Vision, Thinking*) and automatically pick the best context size, `-ngl` GPU offload layers, KV cache quantization (`q8_0`/`q4_0`), Flash Attention, and sampling parameters.
- **MCP Integration + Smart Auto-Tools Router:** Connects any STDIO MCP server (`data/mcp.json` or `~/.lmstudio/mcp.json`). Built-in **Auto-Tools** dynamically activates only the tool groups relevant to each prompt — saving thousands of context tokens on casual chat.
- **In-Chat Code Runner, Auto-Debug & `.exe` Builder:**
  - Live `<iframe>` preview for `.html` / `.svg` right inside chat messages.
  - Run `.py`, `.js`, and `.bat` scripts with hidden console capture, clean process teardown, and 1-click **Fix with AI** on errors.
  - 1-click **`pip install`** buttons detected automatically from AI messages and `ModuleNotFoundError` tracebacks.
  - Compile standalone Windows `.exe` binaries from Python via the bundled `code-studio` MCP (`PyInstaller`).
- **Multimodal Vision & Inline Media:** Paste screenshots directly with **`Ctrl+V`** or Drag & Drop; Vision models can automatically inspect generated images; full-screen image lightbox with 1-click disk cleanup.
- **Local OpenAI-Compatible API Server:** Built-in **Server** tab exposing `http://127.0.0.1:1234/v1` (CORS + JIT auto-load + live token/slot monitor) for bots, scripts, and IDEs.

---

## Quick Start (Windows)

### Prerequisites
- [Node.js 18+](https://nodejs.org/) (no `npm install` required — Eye Studio uses built-in Node modules only)
- Optional: Python 3.10+ if you want to run `.py` scripts in chat or use the bundled MCP servers

### 1. Clone & Launch
```bash
git clone https://github.com/lomerawenger-design/Eye-Studio.git
cd Eye-Studio
```

Double-click **`start.bat`** (or run from PowerShell):
```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-engine.ps1
node server.js
```

`start.bat` will automatically:
1. Check for Node.js.
2. Download the latest official `llama.cpp` Windows release (auto-detecting NVIDIA CUDA or Vulkan) into `./engine/`.
3. Launch Eye Studio in a clean frameless desktop app window (`http://127.0.0.1:47291`).

### 2. Download Your First Model
Open the **Магазин (Store)** tab inside Eye Studio, pick any GGUF model (e.g. *Qwen3*, *Gemma 3/4*, *DeepSeek-R1*, *Llama 3.3*), choose a quantization that shows **`100% GPU`**, and click **Скачать (Download)** → **Загрузить в GPU**.

*(Already have GGUF models from LM Studio? Eye Studio automatically scans `~/.lmstudio/models` and `./models`.)*

---

## Optional: Bundled MCP Servers (`code-studio` & `web-search`)

Eye Studio includes two portable MCP servers under `./mcp/`:
- **`mcp/code_studio_mcp.py`** — Create & execute `.py`/`.bat`/`.html`/`.js` files with auto-debugging feedback, compile standalone `.exe` files (`build_exe`), and render aligned 2D ASCII art (`make_ascii_art`, `draw_ascii_canvas`, `image_to_ascii`).
- **`mcp/web_search_mcp.py`** — Sub-second async `httpx` web search, news search, image search, and webpage reader.

To enable them:
```bash
pip install -r mcp/requirements.txt
copy mcp.example.json data\mcp.json
```
Then click **Переподключить MCP** in the top-bar Tools popover.

---

## Project Structure

```text
eye-studio/
├── server.js                 # Zero-dependency Node.js backend, llama-server manager, Store & API server
├── gguf-meta.js              # Fast binary GGUF v2/v3 header & capability reader
├── mcp-manager.js            # STDIO JSON-RPC 2.0 MCP client manager
├── launch.vbs                # Silent Windows desktop app launcher (no console window)
├── start.bat                 # First-run bootstrap & launcher
├── scripts/
│   └── install-engine.ps1    # Official llama.cpp CUDA/Vulkan/CPU downloader
├── mcp/
│   ├── code_studio_mcp.py    # Portable workspace runner, .exe builder & ASCII engine
│   ├── web_search_mcp.py     # Fast async web/image/news search MCP
│   └── requirements.txt
├── public/
│   ├── index.html            # Single-page UI + bespoke monochrome SVG icon sprite
│   ├── style.css             # Dark glassmorphism theme & responsive layout
│   ├── eye.js                # Real-time interactive ASCII Eye & AFK canvas engine
│   └── app.js                # Chat, streaming, Vision, Model Store, Auto-Tools & Server UI
├── mcp.example.json          # Sample MCP configuration
├── package.json
└── LICENSE
```

---

## License

Copyright (c) 2026 **lomerawenger-design** — [Eye Studio](https://github.com/lomerawenger-design/Eye-Studio)

Licensed under **[Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0)](LICENSE)**:
- **Modding & Forks Welcome:** You are free to modify, customize, and share your own forks/mods for the community.
- **Attribution Required:** You must credit `lomerawenger-design` and link back to the original repository.
- **Non-Commercial Only:** Commercial use, resale, or monetization without explicit permission from the author is prohibited.
- **ShareAlike:** Any distributed modifications must remain open under the same `CC BY-NC-SA 4.0` license.
