# AI Media Studio & NovelAI Image Tools

自己平时在本地画图、做视频顺手攒出来的一套工具。核心就一件事：不想在浏览器、终端、各个中转站后台和插件之间来回切，干脆用 Node.js 内置模块写了个零第三方依赖的本地工作台，顺带把命令行脚本和 DSH 插件也统一到同一套引擎和画师库里。

整个项目由三部分组成，可以一起用，也可以只挑需要的部分用：

- **本地 Web 工作台（`studio/`）**：打开 `http://127.0.0.1:3721` 就能用。除了 NovelAI，也接了 OpenAI 兼容图像中转站（含 Grok Imagine 格式）和异步视频接口；带无字连环漫拼页、多渠道密钥库、画师库管理和本地历史画廊。
- **NovelAI 命令行引擎（`scripts/`）**：直接传一个 JSON 请求文件就能跑文生图、图生图和串行出图，适合自己写脚本，或者给 AI Agent 当工具调用。
- **DSH 插件（`dsh-plugin/`）**：给 DeepSeek Harness（DSH）用的原生生图插件，支持 `@角色` 展开、先预览参数再出图、异步执行，以及中途断开后从本地目录把已经生成好的图找回来。

> 仓库里不包含任何预设 API Key、私人画师串或角色配置。第一次启动时，工作台会自动生成空白配置模板，画师库和角色库也默认为空，按自己的习惯填就行。

---

## 环境准备

不需要 `npm install`，核心功能全部靠 Node.js 原生模块跑起来：

- **Node.js 18+**（如果你要跑 `dsh-plugin`，建议 **Node.js 20+**）
- 系统里有 **`curl`**（用来发 HTTPS 请求和走代理）
- **Windows 用户**如果想用本机 DPAPI 加密保存密钥，或自动读取系统代理，需要系统自带的 Windows PowerShell
- **命令行图生图**（`scripts/prepare_image.py`）需要 **Python 3 + Pillow**，只用文生图或 Web 工作台可以不装

---

## 快速上手

### 1. 启动本地工作台

在仓库根目录直接跑：

```bash
node studio/server.mjs
```

Windows 也可以直接双击 `start-studio.bat`，或者在 PowerShell 里执行 `./start-studio.ps1`。服务默认只监听本机 `http://127.0.0.1:3721`，不会暴露到局域网。

### 2. 配好密钥

点开页面右上角的 **「密钥库」** 就能管理各个渠道的配置。钥匙怎么放看你的习惯：

- **推荐用环境变量**：在渠道里填环境变量名（比如 NovelAI 用 `NOVELAI_API_KEY`，自定义视频渠道默认读 `VIDEO_API_KEY`），配置文件里不留明文。
- **Windows 本地加密存储**：
  - 命令行跑 `node scripts/credential.mjs`，按提示输入 NovelAI token，会用当前 Windows 用户的 DPAPI 加密存到 `%USERPROFILE%/.zcode/secrets/novelai-image.dpapi`。
  - 在工作台「密钥库」里直接填的密钥，在 Windows 上同样会经由 `studio/vault.mjs` 转存为 DPAPI 加密凭据，`studio/profiles.json` 和导出的配置里只保留引用名，不写明文。

### 3. 命令行直接出图（NovelAI）

项目里的 `examples/` 放了文生图和图生图的请求样例，可以直接拿来改：

```bash
# 先测一下凭据和网络连通性（不会出图，也不扣费）
node scripts/generate.mjs --check

# 本地试跑一遍参数解析（不联网、不读密钥）
node scripts/generate.mjs --request examples/request.json --dry-run

# 正式出图 / 图生图
node scripts/generate.mjs --request examples/request.json
node scripts/generate.mjs --request examples/img2img-request.json
```

画师串可以和 Web 工作台共用，终端里也能查和加：

```bash
node scripts/artists.mjs --list
node scripts/artists.mjs --add "我的画师串" --tags-file artist-tags.txt
```

CLI 引擎的一些硬边界提前说清楚：

- 命令行固定跑 `nai-diffusion-5-full`（Web 工作台里可以切 V5 / V4.5 / V4）。
- 宽高必须是 64 的倍数，范围 `64–2048`，单张总像素不超过 `3,145,728`。
- `count` 支持 `1–8` 张串行生成，每张 seed 依次 `+1`（32 位无符号回绕）。
- 传了 `image_path` 就会切到图生图，脚本会自动修正 EXIF 方向并按目标比例居中铺白，保留完整构图不裁剪。

---

## 工作台里有什么

挑几个平时用得最多的功能：

- **多渠道图像生成**
  - **正负提示词一起粘贴**：复制含“正面提示词：/负面提示词：”或“Positive prompt: / Negative prompt:”的整段内容，在任一提示词框或工作台空白处按 Ctrl+V，会替换填入对应两栏。支持 Markdown 标题、代码块及包含 `prompt` / `negative_prompt` 的 JSON；普通文本仍按原方式粘贴。
  - **NovelAI 原生**：支持 V4/V5 角色提示词与手动坐标、画师串及其专属负面词、图生图、局部重绘遮罩，以及内置词典 + 可选 OpenAI 兼容模型的中译英。
  - **OpenAI 兼容 / Grok Imagine 中转站**：支持 `/v1/images/generations`、`/v1/images/edits`，也能直接点「拉取可用模型」按中转站 `/v1/models` 实时同步下拉列表。
- **无字连环漫（分镜拼页）**：支持单图多格直出，或者逐格生成再自动拼成条漫、2×2、2×3、横条，自动附带屏蔽气泡和文字的约束。
- **异步视频生成**：支持自定义视频协议、Grok / xAI、OpenAI Videos、Unified 等接口，支持文生视频和首帧/多参考图生视频；提交后后台轮询并自动下载到本地，如果中途关了页面，填 `request_id` 也能重新接管原任务。
- **本地历史画廊**：所有成品和参数都落在本地 `outputs/`，支持图片/视频筛选、一键回填参数、复用 seed、直接设为图生图底图或转成视频首帧，以及带路径边界校验的批量删除。

---

## DSH 插件（`dsh-plugin/`）

如果你在用 DeepSeek Harness（DSH），可以把 `dsh-plugin/` 打包成独立插件装进去：

```bash
cd dsh-plugin
npm run pack:local
```

插件暴露了 4 个原生工具：`novelai_list_configs`、`novelai_preview`、`novelai_generate`、`novelai_get_result`。日常在对话里用 `@角色名` 或 `@角色名+常服` 就能展开本地 `characters.json` 里的外貌和默认服装，也可以在项目工作目录下放一份自己的 `config_dir` 覆盖内置配置。

---

## 常用环境变量

| 变量名 | 默认值 | 用途 |
|---|---|---|
| `STUDIO_HOST` | `127.0.0.1` | 工作台监听地址 |
| `STUDIO_PORT` | `3721` | 工作台监听端口 |
| `STUDIO_PROFILES_PATH` | `studio/profiles.json` | 自定义渠道配置文件路径 |
| `STUDIO_VIDEO_TASKS_PATH` | `studio/video-tasks.json` | 异步视频任务记录路径 |
| `NOVELAI_API_KEY` | 无 | NovelAI 密钥（优先于本地 DPAPI 凭据） |
| `NOVELAI_PROXY` / `HTTPS_PROXY` | 系统代理 | HTTP/HTTPS 代理地址；设为 `direct` 可强制直连 |
| `NOVELAI_PYTHON` | 自动探测 | 指定带 Pillow 的 Python 解释器路径（图生图用） |

---

## 目录一览

```text
.
├── start-studio.bat / .ps1    # Windows 一键启动工作台
├── examples/                  # CLI 文生图、图生图请求示例
├── scripts/                   # NovelAI CLI 引擎、DPAPI 凭据、画师库、图生图预处理
├── studio/                    # 本地 Web 工作台（服务端、多渠道、视频任务、加密存储与前端）
├── dsh-plugin/                # DeepSeek Harness 原生插件与本地打包脚本
└── tests/                     # 自动化测试
```

---

## 跑一下测试

全部测试都用本地模拟服务和临时目录跑，不联网也不扣费：

```bash
# CLI 与 Web 工作台测试
node --test tests/*.test.mjs

# DSH 插件测试
node --test dsh-plugin/tests/*.test.mjs
```

---

## 关于本地数据

`.gitignore` 已经屏蔽了 `studio/*.json`、`studio-profiles-*.json`、`dsh-plugin/config/*`（保留 `.gitkeep`）、`outputs/`、`work/`、`*.dpapi` 和各类图片/视频文件。如果你要二次修改再推送，注意别把自己的密钥或本地配置强行 `git add -f` 进去。
